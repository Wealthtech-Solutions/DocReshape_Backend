import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import User, { IUser } from "../models/User";
import generateToken from "../utils/generateToken";
import jwt from "jsonwebtoken";
import TokenBlacklist from "../models/TokenBlacklist";
import PasswordResetToken from "../models/PasswordResetToken";
import Vault from "../models/Vault";
import { adminAccess, defaultRoleId, isSuperAdminEmail } from "../services/accountRoles";
import { AuthenticatedRequest } from "../middleware/authMiddleware";
import { finishVerifiedOwnerSetup, OwnerVerificationError, sendOwnerVerification, verifyOwnerPassword } from "../services/ownerVerification";
import { hashResetCode, hashResetToken, newResetChallengeId, resetProofFilter, sendPasswordResetCode } from "../services/passwordResetCodes";
import { isSignupChallengeId, sendSignupCode, verifySignupCode } from "../services/signupVerification";
import { currentPendingSignup, pendingRetentionMs } from "../services/pendingSignupPolicy";
import { emailAvailable } from "../utils/email";

export async function accountProfile(user: IUser) {
  return {
    id: user._id, _id: user._id, name: user.name, email: user.email, avatar: user.avatar,
    country: user.country, plan: user.plan, createdAt: user.createdAt,
    conversionsThisMonth: user.conversionsThisMonth, totalConversions: user.totalConversions,
    adminAccess: await adminAccess(user.roleId),
  };
}

// Simple in-memory rate limit for forgot-password (per email)
const FORGOT_PASSWORD_WINDOW_MS = 60 * 1000; // 1 minute
const forgotPasswordAttempts = new Map<string, number>();
const versionFilter = (version: number) => version === 0 ? { $in: [0, null] } : version;

// Basic password strength check
// const validatePasswordStrength = (
//   password: string
// ): { ok: boolean; message?: string } => {
//   if (!password || password.length < 8)
//     return {
//       ok: false,
//       message: "Password must be at least 8 characters long",
//     };
//   if (!/[a-z]/.test(password))
//     return {
//       ok: false,
//       message: "Password must contain at least one lowercase letter",
//     };
//   if (!/[A-Z]/.test(password))
//     return {
//       ok: false,
//       message: "Password must contain at least one uppercase letter",
//     };
//   if (!/[0-9]/.test(password))
//     return { ok: false, message: "Password must contain at least one number" };
//   if (!/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(password))
//     return {
//       ok: false,
//       message: "Password must contain at least one special character",
//     };
//   return { ok: true };
// };

async function pendingVerification(user: IUser) {
  if (user.ownerSignupPending) {
    const active = await PasswordResetToken.findOne({
      userId: user._id, activationEmail: user.email.trim().toLowerCase(), challengeId: { $exists: true },
      sessionVersion: user.sessionVersion ?? 0, used: false,
      attempts: { $gt: 0 }, expiresAt: { $gt: new Date() },
    }).select("challengeId").lean();
    if (active?.challengeId) return { ownerSetup: true, challengeId: active.challengeId, verification: "sent" };
    const challengeId = newResetChallengeId();
    return { ownerSetup: true, challengeId, verification: await sendOwnerVerification(user, challengeId) };
  }
  const challenge = user.signupEmail!;
  const verification = challenge.codeHash && (challenge.attempts ?? 0) > 0 &&
    challenge.expiresAt && challenge.expiresAt > new Date()
    ? "sent" : await sendSignupCode(challenge.id);
  return { ownerSetup: false, challengeId: challenge.id, verification };
}

function pendingSignupExpired(createdAt: Date) {
  return createdAt.getTime() <= Date.now() - pendingRetentionMs;
}

export const signup = async (req: Request, res: Response) => {
  try {
    const { name, email: submittedEmail, password, country } = req.body ?? {};
    if (typeof submittedEmail !== "string" || submittedEmail.trim().length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(submittedEmail.trim())) {
      return res.status(400).json({ message: "Enter a valid email address." });
    }
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
      return res.status(400).json({ message: "Enter a name of up to 100 characters." });
    }
    if (typeof password !== "string" || password.length < 6 || Buffer.byteLength(password) > 72) {
      return res.status(400).json({ message: "Use a password of at least 6 characters and at most 72 bytes." });
    }
    const email = submittedEmail.trim().toLowerCase();
    const ownerSignupPending = isSuperAdminEmail(email);
    const details = { name: name.trim(), country: typeof country === "string" ? country.trim().slice(0, 100) : "" };
    const existing = await User.findOne({ email }).collation({ locale: "en", strength: 2 })
      .select("+ownerSignupPending +signupEmail +suspendedAt +sessionVersion");
    if (existing && (existing.emailVerifiedAt || (!existing.signupEmail && !existing.ownerSignupPending) || existing.suspendedAt)) {
      return res.status(400).json({ message: "User already exists" });
    }
    if (existing && pendingSignupExpired(existing.createdAt)) {
      return res.status(410).json({ message: "This pending signup expired. Try signing up again in a minute." });
    }
    if (existing && existing.name === details.name && (existing.country ?? "") === details.country &&
        Boolean(existing.ownerSignupPending) === ownerSignupPending && await bcrypt.compare(password, existing.password)) {
      return res.set("Cache-Control", "no-store").status(200).json(await pendingVerification(existing));
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const signupEmail = { id: newResetChallengeId(), ...(existing?.signupEmail?.sentAt && { sentAt: existing.signupEmail.sentAt }) };
    if (existing) {
      const roleId = await defaultRoleId();
      const updated = await User.findOneAndUpdate({
        _id: existing._id, ...currentPendingSignup(), suspendedAt: null,
        roleId: { $in: [roleId, null] }, sessionVersion: versionFilter(existing.sessionVersion ?? 0),
      }, {
        $set: {
          ...details, password: passwordHash, ownerSignupPending, "pendingFollowup.lastSignupAt": new Date(),
          ...(!ownerSignupPending && { signupEmail }),
        },
        ...(ownerSignupPending && { $unset: { signupEmail: 1 } }),
        $inc: { sessionVersion: 1 },
      }, { new: true }).select("+ownerSignupPending +signupEmail +sessionVersion");
      if (!updated) return res.status(409).json({ message: "This account has changed. Try signing up or signing in again." });
      return res.set("Cache-Control", "no-store").status(200).json(await pendingVerification(updated));
    }

    const user = await User.create({
      ...details, email, password: passwordHash, roleId: await defaultRoleId(),
      ...(ownerSignupPending ? { ownerSignupPending: true } : { signupEmail }),
    });
    return res.set("Cache-Control", "no-store").status(201).json(await pendingVerification(user));
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      return res.status(409).json({ message: "This signup has changed. Try again." });
    }
    console.error("Signup error:", error instanceof Error ? error.name : "Unknown error");
    return res.status(500).json({ message: "Could not complete signup." });
  }
};
export const resendSignupVerification = async (req: Request, res: Response) => {
  const { challengeId } = req.body ?? {};
  if (!isSignupChallengeId(challengeId)) return res.status(400).json({ message: "This signup session is invalid." });
  const delivery = await sendSignupCode(challengeId);
  if (delivery === "invalid") return res.status(400).json({ message: "This signup session has ended. Try signing in or resetting your password." });
  if (delivery === "cooldown") return res.status(429).json({ message: "Wait one minute before requesting another code." });
  if (delivery !== "sent") return res.status(503).json({ message: "Couldn’t send the verification code. Try again in a minute." });
  return res.sendStatus(204);
};

export const verifySignup = async (req: Request, res: Response) => {
  const { challengeId, code } = req.body ?? {};
  if (!isSignupChallengeId(challengeId) || typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ message: "Enter the six-digit code from your email." });
  }
  const user = await verifySignupCode(challengeId, code);
  if (!user) return res.status(400).json({ message: "That code is incorrect, expired, or already used. Request a new code if needed." });
  return res.set("Cache-Control", "no-store").json({
    token: generateToken(user._id.toString(), user.sessionVersion),
    user: await accountProfile(user),
  });
};

// 🧩 Login
export const login = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password } = req.body;
    if (typeof email !== "string" || typeof password !== "string") {
      res.status(400).json({ message: "Enter an email and password." });
      return;
    }

    const accountFields = "+suspendedAt +sessionVersion +googleSignInOnly +ownerEmailVerified +ownerSignupPending +signupEmail";
    const address = email.trim();
    const user = await User.findOne({ email: address }).select(accountFields)
      ?? await User.findOne({ email: address }).collation({ locale: "en", strength: 2 }).select(accountFields);
    if (!user) {
      res.status(404).json({ message: "User not found" });
      return;
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      res.status(400).json({ message: "Invalid credentials" });
      return;
    }

    if (user.suspendedAt) {
      res.status(403).json({ message: "This account is suspended." });
      return;
    }
    if (user.ownerSignupPending || user.signupEmail) {
      if (pendingSignupExpired(user.createdAt)) {
        res.status(410).json({ message: "This pending signup expired. Try signing up again in a minute." });
        return;
      }
      res.set("Cache-Control", "no-store").json(await pendingVerification(user));
      return;
    }
    if (user.googleSignInOnly) {
      res.status(403).json({ message: "Use Forgot password to verify your email and set your sign-in password." });
      return;
    }
    const account = await finishVerifiedOwnerSetup(user);
    if (account.suspendedAt ||
        (account.sessionVersion !== user.sessionVersion && !await bcrypt.compare(password, account.password))) {
      res.status(401).json({ message: "Sign in again with your current password." });
      return;
    }
    const token = generateToken(account._id.toString(), account.sessionVersion);

    res.status(200).json({
      message: "Login successful",
      token,
      user: await accountProfile(account),
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// 🧩 Get current user
export const getUser = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = (req as any).user;
    const user = await User.findById(userId).select("-password");

    if (!user) {
      res.status(404).json({ message: "User not found" });
      return;
    }

    res.set("Cache-Control", "private, no-store").status(200).json(await accountProfile(user));
  } catch (error) {
    console.error("Get user error:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// 🧩 Update user (can also change avatar)
export const updateUser = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user;
    if (req.params.id && req.params.id !== userId) {
      return res.status(403).json({ message: "You can only update your own profile" });
    }
    const { name, email, country, avatar } = req.body ?? {};
    const updates: Record<string, string> = {};
    if (name !== undefined) {
      if (typeof name !== "string" || !name.trim()) {
        return res.status(400).json({ message: "Name is required" });
      }
      updates.name = name.trim();
    }
    if (email !== undefined) {
      if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        return res.status(400).json({ message: "Enter a valid email address" });
      }
      updates.email = email.trim().toLowerCase();
      const account = await User.findById(userId).select("email +googleSignInOnly +ownerEmailVerified").lean();
      if (!account) return res.status(404).json({ message: "User not found" });
      const currentEmail = account.email.trim().toLowerCase();
      if (isSuperAdminEmail(updates.email) && currentEmail !== updates.email) {
        return res.status(400).json({ message: "This email is reserved for Super Admin signup." });
      }
      if (currentEmail !== updates.email && (account.googleSignInOnly || account.ownerEmailVerified || isSuperAdminEmail(currentEmail))) {
        return res.status(400).json({ message: "The configured super admin email is managed on the server." });
      }
    }
    if (country !== undefined) {
      if (typeof country !== "string") {
        return res.status(400).json({ message: "Country must be text" });
      }
      updates.country = country.trim();
    }
    if (typeof avatar === "string" && avatar) {
      updates.avatar = avatar;
    }

    if (updates.email && await Vault.exists({ _id: userId, verificationEmail: { $exists: false } })) {
      const previous = await User.findById(userId).select("email").lean();
      if (previous?.email) {
        await Vault.updateOne({ _id: userId, verificationEmail: { $exists: false } }, { $set: { verificationEmail: previous.email } });
      }
    }

    const user = await User.findOneAndUpdate({
      _id: userId, sessionVersion: versionFilter((req as AuthenticatedRequest).accountSessionVersion),
    }, updates, {
      new: true,
      runValidators: true,
    }).select("-password");

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({
      message: "User updated successfully",
      user: await accountProfile(user),
    });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      return res.status(409).json({ message: "This email is already in use" });
    }
    console.error("❌ Error updating user:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// 🧩 Logout
export const logout = async (req: Request, res: Response): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(400).json({ message: "No token provided" });
      return;
    }

    const token = authHeader.split(" ")[1];

    // Decode the token to get its expiry time
    const decoded = jwt.decode(token) as { exp?: number } | null;
    const expiresAt = decoded?.exp ? new Date(decoded.exp * 1000) : new Date();

    // Save the token in the blacklist until it naturally expires
    await TokenBlacklist.create({ token, expiresAt });

    res.status(200).json({
      message: "Logout successful — token invalidated",
    });
  } catch (error) {
    console.error("Logout error:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// Request an email code. Unknown addresses receive the same response.
export const forgotPassword = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ message: "Enter a valid email address." });
    }
    if (!emailAvailable()) {
      return res.status(503).json({ message: "Password reset email is temporarily unavailable. Try again later." });
    }

    const key = email.trim().toLowerCase();
    const now = Date.now();
    if (now - (forgotPasswordAttempts.get(key) ?? 0) < FORGOT_PASSWORD_WINDOW_MS) {
      return res.status(429).json({ message: "Wait one minute before requesting another code." });
    }
    forgotPasswordAttempts.set(key, now);
    for (const [address, requestedAt] of forgotPasswordAttempts) {
      if (now - requestedAt >= FORGOT_PASSWORD_WINDOW_MS) forgotPasswordAttempts.delete(address);
    }

    const owner = isSuperAdminEmail(email);
    const user = await User.findOne({ email: email.trim() }).collation({ locale: "en", strength: 2 })
      .select("+sessionVersion +suspendedAt +googleSignInOnly +ownerSignupPending +signupEmail");
    const challengeId = newResetChallengeId();
    if (user && !user.suspendedAt && !((user.signupEmail || user.ownerSignupPending) && pendingSignupExpired(user.createdAt))) {
      if (owner) await sendOwnerVerification(user, challengeId);
      else if (!user.googleSignInOnly) await sendPasswordResetCode(user, challengeId);
    }
    return res.set("Cache-Control", "no-store").status(200).json({
      challengeId,
      message: "If the account is eligible, a six-digit code will arrive by email.",
    });
  } catch (error) {
    console.error("Forgot password error:", error instanceof Error ? error.name : "Unknown error");
    res.status(500).json({ message: "Could not request a reset code." });
  }
};

// Reset with an emailed code or a legacy link issued before the change.
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { token, code, challengeId, newPassword } = req.body;
    const usingCode = challengeId !== undefined || code !== undefined;
    if (usingCode && (typeof challengeId !== "string" || !/^[0-9a-f]{32}$/.test(challengeId) ||
        typeof code !== "string" || !/^\d{6}$/.test(code))) {
      return res.status(400).json({ message: "Enter the six-digit code from your email." });
    }
    if (!usingCode && (typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token))) {
      return res.status(400).json({ message: "Request a password reset code." });
    }
    if (typeof newPassword !== "string" || newPassword.length < 8 || Buffer.byteLength(newPassword) > 72) {
      return res.status(400).json({ message: "Use a password of at least 8 characters and at most 72 bytes." });
    }

    const challenge = usingCode ? challengeId : undefined;
    const tokenHash = usingCode ? hashResetCode(challengeId, code) : hashResetToken(token);
    const proof = resetProofFilter(tokenHash, challenge);
    const invalid = usingCode
      ? "That code is incorrect, expired, or already used. Request a new code if needed."
      : "This reset link is invalid or has expired. Request a code to reset your password.";
    const resetRecord = await PasswordResetToken.findOne(proof).lean();
    if (!resetRecord) {
      if (usingCode) {
        await PasswordResetToken.updateOne({
          ...proof, tokenHash: { $ne: tokenHash },
        }, { $inc: { attempts: -1 } });
      }
      return res.status(400).json({ message: invalid });
    }

    if (resetRecord.activationEmail) {
      const adminReady = await verifyOwnerPassword(tokenHash, await bcrypt.hash(newPassword, 10), challenge);
      return res.status(200).json({ message: "Email verified. Sign in with your new password.", ownerVerified: true, adminReady });
    }

    const user = await User.findById(resetRecord.userId)
      .select("+sessionVersion +suspendedAt +googleSignInOnly +ownerEmailVerified +signupEmail").lean();
    const version = user?.sessionVersion ?? 0;
    if (!user || user.suspendedAt || (user.signupEmail && pendingSignupExpired(user.createdAt)) ||
        isSuperAdminEmail(user.email) || user.googleSignInOnly ||
        ((resetRecord.issuedForEmail === undefined || resetRecord.sessionVersion === undefined) && user.ownerEmailVerified) ||
        (resetRecord.issuedForEmail !== undefined && resetRecord.issuedForEmail !== user.email) ||
        (resetRecord.sessionVersion !== undefined && resetRecord.sessionVersion !== version)) {
      return res.status(400).json({ message: invalid });
    }

    const password = await bcrypt.hash(newPassword, 10);
    const consumed = await PasswordResetToken.updateOne({ _id: resetRecord._id, ...resetProofFilter(tokenHash, challenge) }, { $set: { used: true } });
    const changed = consumed.modifiedCount === 1 && await User.updateOne({
      _id: user._id, email: user.email, suspendedAt: null, sessionVersion: versionFilter(version),
    }, {
      $set: { password, ...(user.signupEmail && { emailVerifiedAt: new Date() }) },
      ...(user.signupEmail && { $unset: { signupEmail: 1, pendingFollowup: 1 } }),
      $inc: { sessionVersion: 1 },
    });
    if (!changed || changed.matchedCount !== 1) return res.status(400).json({ message: invalid });
    return res.status(200).json({ message: "Password has been reset successfully." });
  } catch (error) {
    if (error instanceof OwnerVerificationError) return res.status(error.status).json({ message: error.message });
    console.error("Reset password error:", error instanceof Error ? error.name : "Unknown error");
    res.status(500).json({ message: "Could not reset your password." });
  }
};

//  Change password for logged-in user
export const changePassword = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res
        .status(400)
        .json({ message: "Current password and new password are required" });
    }

    // const strength = validatePasswordStrength(newPassword);
    // if (!strength.ok) {
    //   return res.status(400).json({ message: strength.message });
    // }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const changed = await User.updateOne({
      _id: userId, sessionVersion: versionFilter((req as AuthenticatedRequest).accountSessionVersion),
    }, { $set: { password: hashedPassword } });
    if (changed.matchedCount !== 1) return res.status(401).json({ message: "Sign in again to change your password." });

    return res.status(200).json({ message: "Password updated successfully" });
  } catch (error) {
    console.error("Change password error:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// CommonJS style exports for compatibility
exports.signup = signup;
exports.login = login;
exports.getUser = getUser;
exports.logout = logout;
exports.updateUser = updateUser;
exports.forgotPassword = forgotPassword;
exports.resetPassword = resetPassword;
exports.changePassword = changePassword;
