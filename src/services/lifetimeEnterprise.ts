import type { ClientSession } from "mongoose";
import Role from "../models/Role";
import User from "../models/User";
import { Subscription } from "../models/Billing";

export async function lifetimeEnterprise(userId: string, session?: ClientSession) {
  const role = await Role.findOne({ key: "super_admin", bootstrapUserId: { $exists: true } })
    .select("bootstrapUserId lifetimeTeamMembers").session(session ?? null).lean();
  if (!role?.bootstrapUserId) return null;
  const owner = role.bootstrapUserId.equals(userId);
  const previousTeam = await Subscription.findOne({ _id: role.bootstrapUserId, planId: "enterprise" })
    .select("teamMembers").session(session ?? null).lean();
  const members = [...new Set([...(role.lifetimeTeamMembers ?? []), ...(previousTeam?.teamMembers ?? [])].map(String))];
  const included = owner || members.includes(userId);
  if (!included || !await User.exists({
    _id: role.bootstrapUserId, roleId: role._id, suspendedAt: null,
  }).session(session ?? null)) return null;
  return { role, members, teamRole: owner ? "owner" as const : "member" as const };
}
