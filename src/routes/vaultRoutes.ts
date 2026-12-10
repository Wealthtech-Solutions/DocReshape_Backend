import express, { type Request, type Response, type ErrorRequestHandler } from "express";
import { createHmac, randomBytes, randomInt } from "node:crypto";
import auth from "../middleware/authMiddleware";
import Vault from "../models/Vault";
import User from "../models/User";
import { isDuplicateKey, validUserId } from "../services/quota";
import sendEmail, { emailAvailable } from "../utils/email";
import { docReshapeEmail } from "../utils/emailTemplate";

const router = express.Router();
const limits = { fileBytes: 5 * 1024 * 1024, totalBytes: 8 * 1024 * 1024, files: 20 };
const maxDetailsBytes = 4096;
const tagBytes = 16;
const verificationExpiryMs = 10 * 60_000;
const resendDelayMs = 60_000;
const codeWindowMs = 60 * 60_000;
const verificationFields = "revision password.salt +verificationEmail +passwordCodeWindowStart +passwordCodeWindowCount";
const eraseConfirmation = "DELETE HISTORY";
type VerificationPurpose = "password" | "erase";

class VaultError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function accountId(req: Request) {
  const id = (req as Request & { user?: string }).user;
  if (!validUserId(id)) throw new VaultError(401, "Sign in to use private history.");
  return id;
}

function base64Size(value: unknown, min: number, max = min): value is string {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4 || value.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(value)) return false;
  const bytes = Buffer.byteLength(value, "base64");
  return bytes >= min && bytes <= max;
}

function sealedBox(value: unknown, min: number, max = min) {
  const box = value as { iv?: unknown; data?: unknown } | null;
  if (!base64Size(box?.iv, 12) || !base64Size(box?.data, min, max)) throw new VaultError(400, "Invalid encrypted payload.");
  return { iv: box.iv, data: box.data };
}

function passwordBox(value: unknown) {
  const box = sealedBox(value, 32 + tagBytes);
  const salt = (value as { salt?: unknown }).salt;
  if (!base64Size(salt, 16)) throw new VaultError(400, "Invalid vault key salt.");
  return { ...box, salt };
}

function entryId(req: Request) {
  const { id } = req.params;
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw new VaultError(400, "Invalid file ID.");
  return id;
}

function verificationHash(...parts: (string | number)[]) {
  return createHmac("sha256", process.env.JWT_SECRET!).update(JSON.stringify(parts)).digest("hex");
}

function sessionHash(req: Request) {
  return verificationHash("vault-passphrase-session", req.get("Authorization") ?? "");
}

function codeDigest(purpose: VerificationPurpose, account: string, revision: number, id: string, code: string) {
  return verificationHash(purpose === "erase" ? "vault-erase-code" : "vault-passphrase-code", account, revision, id, code);
}

function vaultSalt(req: Request) {
  const salt = req.get("X-Vault-Salt");
  if (!base64Size(salt, 16)) throw new VaultError(409, "Refresh History and unlock your vault before trying again.");
  return salt;
}

function maskEmail(email: string) {
  const at = email.lastIndexOf("@");
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.use(auth, express.json({ limit: "8mb" }));

router.get("/", async (req, res) => {
  const vault = await Vault.findById(accountId(req)).select("-_id -entries.file").lean();
  res.json({ vault, limits });
});

router.post("/", async (req, res) => {
  if (req.body?.version !== 1) throw new VaultError(400, "Invalid vault version.");
  const password = passwordBox(req.body.password);
  const recovery = sealedBox(req.body.recovery, 32 + tagBytes);
  const _id = accountId(req);
  const user = await User.findById(_id).select("email").lean();
  if (!user?.email) throw new VaultError(404, "Your account email couldn’t be found.");
  try {
    await Vault.create({ _id, version: 1, password, recovery, verificationEmail: user.email });
  } catch (error) {
    if (isDuplicateKey(error)) throw new VaultError(409, "A private vault already exists. Refresh to unlock it.");
    throw error;
  }
  res.sendStatus(201);
});

async function sendVerificationCode(req: Request, res: Response, purpose: VerificationPurpose) {
  const _id = accountId(req);
  const requestedVault = purpose === "erase" ? { _id, "password.salt": vaultSalt(req) } : { _id };
  if (!emailAvailable()) throw new VaultError(503, "Email verification is currently unavailable. Try again later.");
  let vault = await Vault.findOne(requestedVault).select(verificationFields).lean();
  if (!vault) {
    if (purpose === "erase") throw new VaultError(409, "The vault changed. Refresh History and try again.");
    throw new VaultError(404, "Set up your private vault first.");
  }
  const scope = { _id, "password.salt": vault.password.salt };
  if (!vault.verificationEmail) {
    const user = await User.findById(_id).select("email").lean();
    if (!user?.email) throw new VaultError(404, "Your account email couldn’t be found.");
    await Vault.updateOne({ ...scope, verificationEmail: { $exists: false } }, { $set: { verificationEmail: user.email } });
    vault = await Vault.findOne(scope).select(verificationFields).lean();
  }
  if (!vault?.verificationEmail) throw new VaultError(409, "The vault changed. Refresh and try again.");

  const now = new Date();
  const withinWindow = vault.passwordCodeWindowStart && now.getTime() - vault.passwordCodeWindowStart.getTime() < codeWindowMs;
  const sentInWindow = withinWindow ? vault.passwordCodeWindowCount ?? 0 : 0;
  if (sentInWindow >= 5) throw new VaultError(429, "You’ve requested five codes in the last hour. Wait before requesting another.");
  const id = randomBytes(16).toString("hex");
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const { revision, verificationEmail } = vault;
  if (!/^[^\s@,;<>:]+@[^\s@,;<>:]+\.[^\s@,;<>:]+$/.test(verificationEmail)) {
    throw new VaultError(409, "The vault verification email is invalid.");
  }
  const challenge = {
    id, purpose, sessionHash: sessionHash(req), codeHash: codeDigest(purpose, _id, revision, id, code),
    expiresAt: new Date(now.getTime() + verificationExpiryMs), attempts: 5,
  };
  const updated = await Vault.updateOne({
    ...scope, revision, $or: [{ passwordCodeSentAt: { $exists: false } }, { passwordCodeSentAt: { $lte: new Date(now.getTime() - resendDelayMs) } }],
  }, { $set: {
    passwordChallenge: challenge, passwordCodeSentAt: now,
    passwordCodeWindowStart: withinWindow ? vault.passwordCodeWindowStart : now, passwordCodeWindowCount: sentInWindow + 1,
  } });
  if (!updated.matchedCount) throw new VaultError(429, "Wait one minute before requesting another email code.");
  try {
    await sendEmail({
      to: verificationEmail,
      ...docReshapeEmail({
        subject: purpose === "erase" ? "Confirm deletion of your DocReshape history" : "DocReshape vault verification code",
        title: purpose === "erase" ? "Confirm deletion of encrypted History" : "Verify your vault passphrase change",
        preview: purpose === "erase" ? "A request was made to delete your encrypted History." : "Use your code to set a new vault passphrase.",
        paragraphs: [purpose === "erase"
          ? "Enter this code only if you want to permanently delete every file saved in your encrypted History vault."
          : "Enter this code in the encrypted History screen to set a new vault passphrase."],
        code: { value: code, label: purpose === "erase" ? "Deletion code" : "Vault verification code", expiresIn: verificationExpiryMs / 60_000 },
        note: purpose === "erase" ? "If you didn’t request deletion, you can ignore this email." : "If you didn’t request this code, you can ignore this email.",
        tone: purpose === "erase" ? "danger" : undefined,
      }),
    });
  } catch {
    await Vault.updateOne({ _id, "passwordChallenge.id": id }, { $unset: { passwordChallenge: 1 } });
    throw new VaultError(502, "Couldn’t send the verification email. Wait one minute and try again.");
  }
  res.json({ challengeId: id, maskedEmail: maskEmail(verificationEmail), revision });
}

router.post("/password/code", (req, res) => sendVerificationCode(req, res, "password"));
router.post("/reset/code", (req, res) => sendVerificationCode(req, res, "erase"));

function verificationProof(req: Request, purpose: VerificationPurpose) {
  const revision = req.body?.revision;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new VaultError(400, "Invalid vault revision.");
  const { challengeId, code } = req.body ?? {};
  if (typeof challengeId !== "string" || !/^[0-9a-f]{32}$/.test(challengeId) || typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new VaultError(400, "Enter the six-digit code from your email.");
  }
  const _id = accountId(req);
  const scope = purpose === "erase" ? { _id, revision, "password.salt": vaultSalt(req) } : { _id, revision };
  const filter = {
    ...scope, version: 1, "passwordChallenge.id": challengeId, "passwordChallenge.sessionHash": sessionHash(req),
    "passwordChallenge.expiresAt": { $gt: new Date() }, "passwordChallenge.attempts": { $gt: 0 },
    "passwordChallenge.purpose": purpose === "password" ? { $in: ["password", null] } : "erase",
  };
  const codeHash = codeDigest(purpose, _id, revision, challengeId, code);
  return { scope, filter, codeHash };
}

async function rejectVerification({ scope, filter, codeHash }: ReturnType<typeof verificationProof>) {
  await Vault.updateOne({ ...filter, "passwordChallenge.codeHash": { $ne: codeHash } }, { $inc: { "passwordChallenge.attempts": -1 } });
  if (!await Vault.exists(scope)) throw new VaultError(409, "The vault changed. Reopen this page and request a new code.");
  throw new VaultError(400, "That email code is incorrect, expired, or already used. Request a new code if needed.");
}

router.put("/password", async (req, res) => {
  const proof = verificationProof(req, "password");
  const { filter, codeHash } = proof;
  const updated = await Vault.updateOne({ ...filter, "passwordChallenge.codeHash": codeHash }, {
    $set: { password: passwordBox(req.body.password) }, $inc: { revision: 1 }, $unset: { passwordChallenge: 1 },
  });
  if (!updated.matchedCount) await rejectVerification(proof);
  res.sendStatus(204);
});

router.post("/reset", async (req, res) => {
  if (req.body?.confirmation !== eraseConfirmation) throw new VaultError(400, `Type ${eraseConfirmation} to confirm permanent deletion.`);
  const proof = verificationProof(req, "erase");
  const removed = await Vault.deleteOne({ ...proof.filter, "passwordChallenge.codeHash": proof.codeHash });
  if (!removed.deletedCount) await rejectVerification(proof);
  res.sendStatus(204);
});

router.get("/files/:id", async (req, res) => {
  const id = entryId(req);
  const vault = await Vault.findOne({ _id: accountId(req), "entries.id": id }, { "entries.$": 1 }).lean();
  if (!vault) throw new VaultError(404, "This file is no longer in your vault.");
  res.json(vault.entries[0].file);
});

router.put("/files/:id", async (req, res) => {
  const id = entryId(req);
  const _id = accountId(req);
  const scope = { _id, "password.salt": vaultSalt(req) };
  const details = sealedBox(req.body?.details, tagBytes + 1, maxDetailsBytes);
  const file = sealedBox(req.body?.file, tagBytes, limits.fileBytes + tagBytes);
  const bytes = Buffer.byteLength(details.data, "base64") + Buffer.byteLength(file.data, "base64");
  const updated = await Vault.updateOne({
    ...scope, version: 1, "entries.id": { $ne: id }, [`entries.${limits.files - 1}`]: { $exists: false },
    bytes: { $lte: limits.totalBytes - bytes },
  }, { $push: { entries: { id, details, file, bytes } }, $inc: { bytes } });
  if (updated.matchedCount || await Vault.exists({ ...scope, "entries.id": id })) {
    res.sendStatus(204);
    return;
  }
  if (!await Vault.exists(scope)) throw new VaultError(409, "The vault changed. Open History to unlock it again.");
  throw new VaultError(409, "Your private vault is full. Delete a saved file to make room.");
});

router.delete("/files/:id", async (req, res) => {
  const id = entryId(req);
  const scope = { _id: accountId(req), "password.salt": vaultSalt(req) };
  const vault = await Vault.findOne({ ...scope, "entries.id": id }, { "entries.$": 1 }).lean();
  const entry = vault?.entries[0];
  if (entry) await Vault.updateOne({ ...scope, entries: { $elemMatch: { id, bytes: entry.bytes } } }, {
    $pull: { entries: { id } }, $inc: { bytes: -entry.bytes },
  });
  if (!await Vault.exists(scope)) throw new VaultError(409, "The vault changed. Open History to unlock it again.");
  res.sendStatus(204);
});

const handleVaultError: ErrorRequestHandler = (error: unknown, _req, res: Response, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof VaultError) { res.status(error.status).json({ error: error.message }); return; }
  const parseType = (error as { type?: string } | null)?.type;
  if (parseType === "entity.too.large" || parseType === "entity.parse.failed") {
    res.status(parseType === "entity.too.large" ? 413 : 400).json({ error: "Invalid or oversized encrypted request." });
    return;
  }
  console.error("Private vault request failed:", error instanceof Error ? error.name : "Unknown error");
  res.status(500).json({ error: "Private history is temporarily unavailable." });
};
router.use(handleVaultError);

export default router;
