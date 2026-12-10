import mongoose, { Types } from "mongoose";
import { AdminAudit, PromotionEmail } from "../models/AdminActivity";
import Role from "../models/Role";
import User from "../models/User";
import { adminChangesAvailable } from "./accountRoles";
import { AdminError } from "./adminDirectory";
import { pendingSignupFilter } from "./pendingSignupPolicy";

export type AdminChange =
  | { action: "role"; value: "user" | "admin" }
  | { action: "status"; value: "active" | "suspended"; reason: string };

export function roleChange(value: unknown): AdminChange {
  if (value !== "user" && value !== "admin") throw new AdminError(400, "Choose User or Admin.");
  return { action: "role", value };
}

export function accessChange(value: unknown, reason: unknown): AdminChange {
  if (value !== "active" && value !== "suspended") throw new AdminError(400, "Choose Active or Suspended.");
  if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 300) {
    throw new AdminError(400, "Enter a reason of 1 to 300 characters.");
  }
  return { action: "status", value, reason: reason.trim() };
}

export async function changeAccount(actor: { user: string; accountSessionVersion: number }, targetId: Types.ObjectId, change: AdminChange) {
  if (targetId.equals(actor.user)) throw new AdminError(403, "You cannot change your own access.");
  if (!adminChangesAvailable()) throw new AdminError(503, "Changing account access requires MongoDB transaction support.");

  return mongoose.connection.transaction(async (session) => {
    const roles = await Role.find().select("key").session(session).lean();
    const roleId = (key: string) => roles.find((role) => role.key === key)?._id;
    const admin = roleId("admin");
    const superAdmin = roleId("super_admin");
    if (!admin || !superAdmin || !roleId("user")) throw new AdminError(503, "Admin roles have not been initialized.");
    const actorRoles = change.action === "role" ? [superAdmin] : [superAdmin, admin];
    const operator = await User.findOneAndUpdate({
      _id: actor.user, roleId: { $in: actorRoles }, suspendedAt: null,
      sessionVersion: actor.accountSessionVersion === 0 ? { $in: [0, null] } : actor.accountSessionVersion,
    }, { $inc: { adminRevision: 1 } }, { session }).select("name roleId").lean();
    if (!operator) throw new AdminError(403, "You do not have permission for this action.");

    const target = await User.findOne({ _id: targetId, $nor: [pendingSignupFilter] })
      .select("name roleId +suspendedAt").session(session).lean();
    if (!target) throw new AdminError(404, "Account not found.");
    const targetRole = roles.find((role) => role._id.equals(target.roleId))?.key ?? "user";
    if (targetRole === "super_admin" || (targetRole === "admin" && !operator.roleId?.equals(superAdmin))) {
      throw new AdminError(403, "You cannot change this account.");
    }

    const roleAction = change.action === "role";
    const before = roleAction ? targetRole : target.suspendedAt ? "suspended" : "active";
    if (before === change.value) return { changed: false };
    if (roleAction && change.value === "admin" && target.suspendedAt) {
      throw new AdminError(409, "Restore this account before promoting it.");
    }

    const now = new Date();
    const suspending = !roleAction && change.value === "suspended";
    const update = roleAction
      ? { $set: { roleId: roleId(change.value) } }
      : { $set: { suspendedAt: suspending ? now : null }, ...(suspending && { $inc: { sessionVersion: 1 } }) };
    await User.updateOne({ _id: targetId }, update, { session });
    const [event] = await AdminAudit.create([{
      actorId: actor.user, actorName: operator.name, targetId, targetName: target.name,
      action: change.action, before, after: change.value, createdAt: now,
      reason: "reason" in change ? change.reason : undefined,
    }], { session });
    if (roleAction && change.value === "admin") {
      await PromotionEmail.create([{
        _id: event._id, targetId, state: "queued", attempts: 0, nextAttemptAt: now,
      }], { session });
    }
    return { changed: true };
  });
}
