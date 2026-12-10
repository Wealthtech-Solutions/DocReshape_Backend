import mongoose from "mongoose";
import PasswordResetToken, { IPasswordResetToken } from "../models/PasswordResetToken";
import Role from "../models/Role";
import User, { IUser } from "../models/User";
import { adminChangesAvailable, adminEnabled, configuredSuperAdminEmail, isSuperAdminEmail, migrateAccountRoles, seedRoles } from "./accountRoles";
import { resetProofFilter, sendPasswordResetCode } from "./passwordResetCodes";
import { pendingRetentionMs } from "./pendingSignupPolicy";

export class OwnerVerificationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function sendOwnerVerification(user: IUser, challengeId: string) {
  const email = configuredSuperAdminEmail();
  if (!email || !isSuperAdminEmail(user.email)) return "unavailable" as const;
  const delivery = await sendPasswordResetCode(user, challengeId, email);
  if (delivery === "sent" && user.ownerSignupPending) {
    await User.updateOne({ _id: user._id, ownerSignupPending: true }, { $set: { "pendingFollowup.ownerCodeSentAt": new Date() } });
  }
  return delivery;
}

function validatedEmail(record: Pick<IPasswordResetToken, "issuedForEmail"> | null) {
  if (!record?.issuedForEmail || !isSuperAdminEmail(record.issuedForEmail)) {
    throw new OwnerVerificationError(400, "The verification code is invalid, expired, or used. Request a new code if needed.");
  }
  return record.issuedForEmail;
}

async function writeVerifiedPassword(record: Pick<IPasswordResetToken, "userId" | "issuedForEmail" | "sessionVersion">,
  password: string, session?: mongoose.ClientSession, roleId?: mongoose.Types.ObjectId) {
  const email = validatedEmail(record);
  const currentVersion = record.sessionVersion ?? (await User.findById(record.userId)
    .select("+sessionVersion").session(session ?? null).lean())?.sessionVersion ?? 0;
  const updated = await User.updateOne({
    _id: record.userId, email, suspendedAt: null,
    $or: [{ ownerSignupPending: { $ne: true } }, { createdAt: { $gt: new Date(Date.now() - pendingRetentionMs) } }],
    sessionVersion: currentVersion === 0 ? { $in: [0, null] } : currentVersion,
  }, {
    $set: {
      password, emailVerifiedAt: new Date(), ownerEmailVerified: true, ownerSignupPending: false, googleSignInOnly: false,
      ...(roleId && { roleId }),
    },
    $unset: { pendingFollowup: 1, signupEmail: 1 },
    $inc: { sessionVersion: 1 },
  }, { session });
  if (updated.matchedCount !== 1) throw new OwnerVerificationError(400, "This account is unavailable.");
  await PasswordResetToken.deleteMany({ userId: record.userId }, { session });
}

async function assignRoot(userId: mongoose.Types.ObjectId, session?: mongoose.ClientSession) {
  return Role.findOneAndUpdate({
    key: "super_admin",
    $or: [{ bootstrapUserId: { $exists: false } }, { bootstrapUserId: userId }],
  }, { $set: { bootstrapUserId: userId } }, { session }).lean();
}

export async function verifyOwnerPassword(tokenHash: string, password: string, challengeId?: string) {
  const email = configuredSuperAdminEmail();
  if (!email) throw new OwnerVerificationError(503, "Email verification is currently unavailable.");
  const proof = { ...resetProofFilter(tokenHash, challengeId), activationEmail: email };

  if (!adminChangesAvailable()) {
    const record = await PasswordResetToken.findOneAndUpdate(proof, { $set: { used: true } }).lean();
    if (!record) throw new OwnerVerificationError(400, "The verification code is invalid, expired, or used. Request a new code if needed.");
    await writeVerifiedPassword(record, password);
    if (!adminEnabled()) return false;
    const user = await User.findById(record.userId).select("+ownerEmailVerified +sessionVersion").orFail();
    const owner = await finishVerifiedOwnerSetup(user);
    return Boolean(await Role.exists({ _id: owner.roleId, key: "super_admin", bootstrapUserId: owner._id }));
  }

  await seedRoles();
  return mongoose.connection.transaction(async (session) => {
    const record = await PasswordResetToken.findOneAndDelete(proof, { session }).lean();
    if (!record) throw new OwnerVerificationError(400, "The verification code is invalid, expired, or used. Request a new code if needed.");
    validatedEmail(record);
    const root = await assignRoot(record.userId, session);
    await writeVerifiedPassword(record, password, session, root?._id);
    if (root && !root.bootstrapUserId) await migrateAccountRoles(session);
    return Boolean(root);
  });
}

export async function finishVerifiedOwnerSetup(user: IUser) {
  if (!adminEnabled() || !user.ownerEmailVerified || !isSuperAdminEmail(user.email)) return user;
  const assignVerifiedOwner = async (session?: mongoose.ClientSession) => {
    // Reserving the role first makes a standalone retry safe after an interrupted grant.
    const root = await assignRoot(user._id, session);
    if (root) {
      const owner = await User.findOneAndUpdate({
        _id: user._id, email: user.email, ownerEmailVerified: true, suspendedAt: null,
        ownerSignupPending: { $ne: true }, "signupEmail.id": { $exists: false }, roleId: { $ne: root._id },
      }, { $set: { roleId: root._id }, $inc: { sessionVersion: 1 } }, { new: true, session })
        .select("+sessionVersion +suspendedAt");
      if (owner) return owner;
    }
    return User.findById(user._id).select("+sessionVersion +suspendedAt").session(session ?? null).orFail();
  };
  await seedRoles();
  return adminChangesAvailable() ? mongoose.connection.transaction(assignVerifiedOwner) : assignVerifiedOwner();
}
