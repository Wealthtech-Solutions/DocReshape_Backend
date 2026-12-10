import mongoose, { type ClientSession } from "mongoose";
import { billingPlans, freePeriod, teamMemberLimit } from "../config/billing";
import { supportsTransactions } from "../config/db";
import { Subscription, TeamEmail } from "../models/Billing";
import Role from "../models/Role";
import User from "../models/User";
import { lifetimeEnterprise } from "./lifetimeEnterprise";
import { BillingError } from "./paystackBilling";
import { changeEnterpriseSeat, enterpriseKey, enterpriseTeamUsage, setEnterpriseAllowance } from "./enterpriseQuota";

async function teamOwner(ownerId: string, session?: ClientSession) {
  const lifetime = await lifetimeEnterprise(ownerId, session);
  const included = lifetime?.teamRole === "owner";
  const filter = {
    _id: ownerId, planId: "enterprise" as const,
    ...(!included && { paidThrough: { $gt: new Date() } }),
  };
  const subscription = await Subscription.findOne(filter).select("teamMembers periodStart paidThrough").session(session ?? null).lean();
  if (!subscription && !included) throw new BillingError(403, "An active Enterprise owner can manage team members.");
  const period = included ? freePeriod(new Date()) : { start: subscription!.periodStart, end: subscription!.paidThrough };
  const members = included ? lifetime.members : (subscription!.teamMembers ?? []).map(String);
  return {
    subscription: subscription ? filter : undefined,
    role: included ? { _id: lifetime.role._id, bootstrapUserId: ownerId } : undefined,
    members,
    quota: { key: enterpriseKey(ownerId, period.start, included), ownerId, members, periodEnd: period.end },
  };
}

export async function enterpriseMembers(ownerId: string) {
  const team = await teamOwner(ownerId);
  const [accounts, usage] = await Promise.all([
    User.find({ _id: { $in: team.members } }).select("name email").sort({ name: 1 }).lean(),
    enterpriseTeamUsage(team.quota),
  ]);
  return {
    members: accounts.map(({ _id, name, email }) => ({ _id, name, email, ...usage.byMember.get(String(_id)) })),
    ownerRemaining: usage.ownerRemaining,
    periodEnd: team.quota.periodEnd,
    limit: teamMemberLimit,
  };
}

export async function updateEnterpriseMemberAllowance(ownerId: string, memberId: string, value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > billingPlans.enterprise.conversions) {
    throw new BillingError(400, "Enter a whole number from 0 to 11,000.");
  }
  const team = await teamOwner(ownerId);
  if (!team.members.includes(memberId)) throw new BillingError(404, "This account is not on your team.");
  if (!await setEnterpriseAllowance(team.quota, memberId, value)) {
    throw new BillingError(409, "The allowance must cover conversions already used or in progress. Any increase must fit your remaining balance.");
  }
}

export async function addEnterpriseMember(ownerId: string, value: unknown) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!supportsTransactions()) throw new BillingError(503, "Team changes are temporarily unavailable.");
  return mongoose.connection.transaction(async (session) => {
    const team = await teamOwner(ownerId, session);
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BillingError(400, "Enter a valid email address.");
    const eligible = { email, suspendedAt: null, "signupEmail.id": { $exists: false }, ownerSignupPending: { $ne: true } };
    const matches = await User.find(eligible).collation({ locale: "en", strength: 2 }).select("name email").limit(2).session(session ?? null).lean();
    if (matches.length > 1) throw new BillingError(409, "More than one account uses this email address. Ask the member to update their email.");
    const [member] = matches;
    if (!member) throw new BillingError(404, "Ask this person to create a DocReshape account first.");
    if (member._id.equals(ownerId)) throw new BillingError(400, "Your owner account already has access.");
    const memberId = String(member._id);
    if (team.members.includes(memberId)) return member;
    if (team.members.length >= teamMemberLimit) throw new BillingError(409, "The team is full.");
    // Concurrent team assignments must read the same membership state before claiming a seat.
    await User.updateOne({ _id: member._id }, { $inc: { teamAssignmentRevision: 1 } }, { session });
    const now = new Date();
    if (await Subscription.exists({ _id: member._id, paidThrough: { $gt: now } }).session(session ?? null)) {
      throw new BillingError(409, "This account already has a paid subscription.");
    }
    if (await lifetimeEnterprise(memberId, session) || await Subscription.exists({
      _id: { $ne: ownerId }, teamMembers: member._id, paidThrough: { $gt: now },
    }).session(session ?? null)) {
      throw new BillingError(409, "This account already has Enterprise access.");
    }
    if (!await changeEnterpriseSeat(team.quota, memberId, true, session)) {
      throw new BillingError(409, "Your remaining allowance cannot cover this seat. Remove a member or wait for the allowance to reset.");
    }
    if (team.subscription) await Subscription.updateMany({
      _id: { $ne: ownerId }, teamMembers: member._id, paidThrough: { $lte: now },
    }, { $pull: { teamMembers: member._id } }, { session });
    const updated = team.subscription ? await Subscription.updateOne({
      ...team.subscription, [`teamMembers.${teamMemberLimit - 1}`]: { $exists: false },
    }, { $addToSet: { teamMembers: member._id } }, { session }) : await Role.updateOne({
      ...team.role, [`lifetimeTeamMembers.${teamMemberLimit - 1}`]: { $exists: false },
    }, { $addToSet: { lifetimeTeamMembers: member._id } }, { session });
    if (!updated.matchedCount) throw new BillingError(409, "The team is full or its Enterprise access has ended.");
    await TeamEmail.create([{ to: member.email, action: "added", state: "queued", nextAttemptAt: now }], { session });
    return member;
  });
}

export async function removeEnterpriseMember(ownerId: string, memberId: string) {
  if (!supportsTransactions()) throw new BillingError(503, "Team changes are temporarily unavailable.");
  await mongoose.connection.transaction(async (session) => {
    const team = await teamOwner(ownerId, session);
    if (!team.members.includes(memberId)) return;
    await User.updateOne({ _id: memberId }, { $inc: { teamAssignmentRevision: 1 } }, { session });
    await changeEnterpriseSeat(team.quota, memberId, false, session);
    const paid = team.subscription && await Subscription.updateOne(team.subscription, { $pull: { teamMembers: memberId } }, { session });
    const included = team.role && await Role.updateOne(team.role, { $pull: { lifetimeTeamMembers: memberId } }, { session });
    if (!paid?.modifiedCount && !included?.modifiedCount) return;
    const member = await User.findById(memberId).select("email").session(session).lean();
    if (member) await TeamEmail.create([{ to: member.email, action: "removed", state: "queued", nextAttemptAt: new Date() }], { session });
  });
}
