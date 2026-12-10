import mongoose, { ClientSession, Types } from "mongoose";
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { supportsTransactions } from "../config/db";
import Role, { roleKeys } from "../models/Role";
import User, { IUser } from "../models/User";
import PasswordResetToken from "../models/PasswordResetToken";

export const adminEnabled = () => process.env.ADMIN_DASHBOARD_ENABLED === "true";
export const adminChangesAvailable = () => adminEnabled() && supportsTransactions();
export const configuredSuperAdminEmail = () => process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase() || undefined;
export const isSuperAdminEmail = (email: string) => email.trim().toLowerCase() === configuredSuperAdminEmail();

export async function seedRoles() {
  await Role.init();
  for (const key of roleKeys) {
    await Role.updateOne({ key }, { $setOnInsert: { key } }, { upsert: true });
  }
}

export async function migrateAccountRoles(session?: ClientSession) {
  const role = await Role.findOne({ key: "user" }).orFail().session(session ?? null);
  await User.updateMany({
    $or: [{ roleId: null }, { role: { $exists: true } }],
  }, [
    { $set: { roleId: { $ifNull: ["$roleId", role._id] } } },
    { $unset: "role" },
  ], { session });
}

export async function claimConfiguredSuperAdmin(user: IUser, verifiedEmail: string, googleSubject: string) {
  if (!adminChangesAvailable() || !isSuperAdminEmail(verifiedEmail) || !isSuperAdminEmail(user.email)) return user;

  await seedRoles();
  const root = await Role.findOne({ key: "super_admin" }).orFail().lean();
  if (root.bootstrapUserId) {
    return root.bootstrapUserId.equals(user._id)
      ? User.findById(user._id).select("+suspendedAt +sessionVersion").orFail()
      : user;
  }

  const password = await bcrypt.hash(randomBytes(32).toString("base64url"), 10);
  return mongoose.connection.transaction(async (session) => {
    const root = await Role.findOneAndUpdate({
      key: "super_admin", bootstrapUserId: { $exists: false },
    }, { $set: { bootstrapUserId: user._id } }, { new: true, session });
    if (!root) {
      return User.findById(user._id).select("+suspendedAt +sessionVersion").session(session).orFail();
    }

    const account = await User.findOneAndUpdate({
      _id: user._id, googleSubject, email: user.email, suspendedAt: null,
    }, {
      $set: { roleId: root._id, password, googleSignInOnly: true }, $inc: { sessionVersion: 1 },
    }, { new: true, session }).select("+suspendedAt +sessionVersion").orFail();
    await PasswordResetToken.deleteMany({ userId: user._id }, { session });
    await migrateAccountRoles(session);
    return account;
  });
}

export async function defaultRoleId() {
  const role = await Role.findOneAndUpdate(
    { key: "user" }, { $setOnInsert: { key: "user" } }, { upsert: true, new: true },
  );
  return role._id;
}

export async function adminAccess(roleId?: Types.ObjectId): Promise<"admin" | "super_admin" | null> {
  if (!adminEnabled() || !roleId) return null;
  const role = await Role.findById(roleId).select("key").lean();
  const key = role?.key;
  return key === "admin" || key === "super_admin" ? key : null;
}
