import User from "../models/User";
import sendEmail, { emailAvailable } from "../utils/email";
import { docReshapeEmail } from "../utils/emailTemplate";
import { emailCodeLifetimeMs, emailCodeResendDelayMs, hashResetCode, newEmailCode } from "./passwordResetCodes";
import { currentPendingSignup } from "./pendingSignupPolicy";

export const isSignupChallengeId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

function signupCodeHash(challengeId: string, code: string) {
  return hashResetCode("signup:" + challengeId, code);
}

export async function sendSignupCode(challengeId: string) {
  if (!emailAvailable()) return "unavailable" as const;
  const code = newEmailCode();
  const now = new Date();
  const codeHash = signupCodeHash(challengeId, code);
  const match = { ...currentPendingSignup(now), "signupEmail.id": challengeId, suspendedAt: null };
  const account = await User.findOneAndUpdate({
    $and: [match, {
    $or: [
      { "signupEmail.sentAt": { $exists: false } },
      { "signupEmail.sentAt": { $lte: new Date(now.getTime() - emailCodeResendDelayMs) } },
    ],
    }],
  }, {
    $set: {
      "signupEmail.codeHash": codeHash,
      "signupEmail.attempts": 5,
      "signupEmail.sentAt": now,
      "signupEmail.expiresAt": new Date(now.getTime() + emailCodeLifetimeMs),
    },
  }).select("email").lean();
  if (!account) return await User.exists(match) ? "cooldown" as const : "invalid" as const;

  try {
    await sendEmail({
      to: account.email,
      ...docReshapeEmail({
        subject: "Verify your DocReshape email",
        title: "Verify your email",
        preview: "Use your verification code to finish setting up DocReshape.",
        paragraphs: ["Enter this code on the signup verification screen to finish setting up your DocReshape account."],
        code: { value: code, label: "Verification code", expiresIn: emailCodeLifetimeMs / 60_000 },
        note: "If you didn’t create this account, you can ignore this email.",
      }),
    });
    return "sent" as const;
  } catch {
    await User.updateOne({
      ...match, "signupEmail.codeHash": codeHash,
    }, { $unset: { "signupEmail.codeHash": 1, "signupEmail.expiresAt": 1, "signupEmail.attempts": 1 } });
    return "failed" as const;
  }
}

export async function verifySignupCode(challengeId: string, code: string) {
  const now = new Date();
  const match = {
    ...currentPendingSignup(now),
    "signupEmail.id": challengeId, suspendedAt: null,
    "signupEmail.expiresAt": { $gt: now }, "signupEmail.attempts": { $gt: 0 },
  };
  const codeHash = signupCodeHash(challengeId, code);
  const user = await User.findOneAndUpdate({
    ...match, "signupEmail.codeHash": codeHash,
  }, {
    $set: { emailVerifiedAt: now }, $unset: { signupEmail: 1, pendingFollowup: 1 }, $inc: { sessionVersion: 1 },
  }, { new: true }).select("+sessionVersion");
  if (!user) {
    await User.updateOne({
      ...match, "signupEmail.codeHash": { $ne: codeHash },
    }, { $inc: { "signupEmail.attempts": -1 } });
  }
  return user;
}
