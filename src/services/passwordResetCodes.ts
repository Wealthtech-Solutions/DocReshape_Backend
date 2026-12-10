import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import PasswordResetToken from "../models/PasswordResetToken";
import { IUser } from "../models/User";
import sendEmail, { emailAvailable } from "../utils/email";
import { docReshapeEmail } from "../utils/emailTemplate";

export const emailCodeLifetimeMs = 10 * 60 * 1000;
export const emailCodeResendDelayMs = 60 * 1000;

export const newResetChallengeId = () => randomBytes(16).toString("hex");
export const hashResetToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const newEmailCode = () => String(randomInt(1_000_000)).padStart(6, "0");

export function hashResetCode(challengeId: string, code: string) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("Password reset signing secret is unavailable.");
  return createHmac("sha256", secret).update(`password-reset-code:${challengeId}:${code}`).digest("hex");
}

export function resetProofFilter(tokenHash: string, challengeId?: string) {
  return {
    tokenHash, used: false, expiresAt: { $gt: new Date() },
    ...(challengeId ? { challengeId, attempts: { $gt: 0 } } : { challengeId: { $exists: false } }),
  };
}

export async function sendPasswordResetCode(user: IUser, challengeId: string, activationEmail?: string) {
  if (!emailAvailable()) return "unavailable" as const;
  const code = newEmailCode();
  const now = new Date();
  const codeFields = {
    challengeId, tokenHash: hashResetCode(challengeId, code), attempts: 5, used: false,
    sentAt: now, expiresAt: new Date(now.getTime() + emailCodeLifetimeMs),
    issuedForEmail: user.email, sessionVersion: user.sessionVersion ?? 0,
  };
  try {
    await PasswordResetToken.init();
    await PasswordResetToken.updateOne({
      userId: user._id, challengeId: { $exists: true },
      sentAt: { $lte: new Date(now.getTime() - emailCodeResendDelayMs) },
    }, {
      $set: { ...codeFields, ...(activationEmail && { activationEmail }) },
      ...(!activationEmail && { $unset: { activationEmail: 1 } }),
    }, { upsert: true });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) return "cooldown" as const;
    throw error;
  }

  try {
    await sendEmail({
      to: activationEmail ?? user.email,
      ...docReshapeEmail({
        subject: activationEmail ? "DocReshape Super Admin verification code" : "DocReshape password reset code",
        title: activationEmail ? "Verify Super Admin access" : "Reset your password",
        preview: activationEmail ? "Use your code to finish Super Admin setup." : "Use your code to choose a new DocReshape password.",
        paragraphs: [activationEmail
          ? "Enter this code on the Super Admin setup screen to verify this email address."
          : "Enter this code on the password reset screen to choose a new account password."],
        code: { value: code, label: activationEmail ? "Verification code" : "Password reset code", expiresIn: emailCodeLifetimeMs / 60_000 },
        note: "If you didn’t request this code, you can ignore this email.",
      }),
    });
    return "sent" as const;
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.warn("Password reset email delivery failed.", typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "");
    await PasswordResetToken.deleteOne({ challengeId });
    return "failed" as const;
  }
}
