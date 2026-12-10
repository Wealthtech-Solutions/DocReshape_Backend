import type { ClientSession } from "mongoose";
import { billingPlans, enterpriseSeatAllowance } from "../config/billing";
import { Usage } from "../models/Billing";

export type EnterpriseQuota = {
  key: string;
  ownerId: string;
  members: string[];
  periodEnd: Date;
};

export function enterpriseKey(ownerId: string, periodStart: Date, lifetime: boolean) {
  return `${ownerId}:${lifetime ? "lifetime-enterprise" : "enterprise"}:${periodStart.toISOString()}`;
}

export const activeReservations = (now: Date) => ({
  $filter: { input: { $ifNull: ["$reservations", []] }, as: "slot", cond: { $gt: ["$$slot.expiresAt", now] } },
});

const memberIds = { $ifNull: ["$enterpriseMembers", []] };
const memberKey = (account: string) => ({ $concat: [account, ":"] });

function accountNumber(field: string, account: string, fallback: number) {
  return { $ifNull: [{ $first: { $map: {
    input: { $filter: { input: { $objectToArray: { $ifNull: [field, {}] } }, as: "entry", cond: { $eq: ["$$entry.k", account] } } },
    as: "entry", in: "$$entry.v",
  } } }, fallback] };
}

const memberAllowance = (account: string) => accountNumber("$enterpriseAllowances", account, enterpriseSeatAllowance);

function memberSpent(account: string, now: Date) {
  return { $add: [
    accountNumber("$enterpriseUsed", account, 0),
    { $size: { $filter: {
      input: activeReservations(now), as: "slot", cond: { $eq: [{ $substrBytes: ["$$slot.requestId", 0, 25] }, memberKey(account)] },
    } } },
  ] };
}

function balanceForMember(account: string, now: Date) {
  return { $max: [0, { $subtract: [memberAllowance(account), memberSpent(account, now)] }] };
}

export function enterpriseRemainingExpr(owner: boolean, userId: string, now: Date) {
  const teamRemaining = { $subtract: [billingPlans.enterprise.conversions, { $add: ["$completed", { $size: activeReservations(now) }] }] };
  if (!owner) return { $cond: [
    { $in: [userId, memberIds] },
    { $max: [0, { $min: [teamRemaining, balanceForMember(userId, now)] }] },
    0,
  ] };
  return { $max: [0, { $subtract: [
    teamRemaining, { $sum: { $map: { input: memberIds, as: "member", in: balanceForMember("$$member", now) } } },
  ] }] };
}

export async function enterpriseBucket(quota: EnterpriseQuota, session?: ClientSession) {
  const existing = await Usage.findById(quota.key).session(session ?? null).lean();
  if (existing?.enterpriseMembers) return existing;
  const used: Record<string, number> = {};
  for (const receipt of existing?.localRequests ?? []) {
    const account = receipt.slice(0, 24);
    if (/^[a-f0-9]{24}$/.test(account) && receipt[24] === ":") used[account] = (used[account] ?? 0) + 1;
  }
  if (existing) {
    await Usage.updateOne({ _id: quota.key, enterpriseMembers: { $exists: false } }, {
      $set: { enterpriseMembers: quota.members, enterpriseUsed: used },
    }, { session });
  } else {
    try {
      await Usage.updateOne({ _id: quota.key }, { $setOnInsert: {
        completed: 0, periodEnd: quota.periodEnd, enterpriseMembers: quota.members, enterpriseUsed: used,
      } }, { upsert: true, session });
    } catch (error) {
      if (session || (error as { code?: number }).code !== 11000) throw error;
    }
  }
  return Usage.findById(quota.key).session(session ?? null).lean().orFail();
}

function asRecord(values?: Map<string, number> | Record<string, number> | null): Record<string, number> {
  return values instanceof Map ? Object.fromEntries(values) : values ?? {};
}

function usageInBucket(bucket: Awaited<ReturnType<typeof enterpriseBucket>>, quota: EnterpriseQuota, userId: string, now: Date) {
  const tracked = asRecord(bucket.enterpriseUsed);
  const allocations = asRecord(bucket.enterpriseAllowances);
  const active = bucket.reservations?.filter((slot) => slot.expiresAt > now) ?? [];
  const allowanceFor = (member: string) => allocations[member] ?? enterpriseSeatAllowance;
  const balance = (member: string) => Math.max(0, allowanceFor(member) - (tracked[member] ?? 0) -
    active.filter((slot) => slot.requestId.startsWith(member + ":")).length);
  const teamRemaining = billingPlans.enterprise.conversions - bucket.completed - active.length;
  const owner = quota.ownerId === userId;
  const members = bucket.enterpriseMembers ?? [];
  const used = (tracked[userId] ?? 0) + (owner ? Math.max(0, bucket.completed - Object.values(tracked).reduce((sum, value) => sum + value, 0)) : 0);
  const ownReserved = active.filter((slot) => slot.requestId.startsWith(userId + ":")).length;
  const remaining = Math.max(0, owner ? teamRemaining - members.reduce((sum, member) => sum + balance(member), 0) :
    members.includes(userId) ? Math.min(teamRemaining, balance(userId)) : 0);
  return { used, remaining, allowance: owner ? used + ownReserved + remaining : allowanceFor(userId) };
}

export async function enterpriseUsage(quota: EnterpriseQuota, userId: string, now: Date) {
  return usageInBucket(await enterpriseBucket(quota), quota, userId, now);
}

export async function enterpriseTeamUsage(quota: EnterpriseQuota, now = new Date()) {
  const bucket = await enterpriseBucket(quota);
  return {
    ownerRemaining: usageInBucket(bucket, quota, quota.ownerId, now).remaining,
    byMember: new Map(quota.members.map((id) => [id, usageInBucket(bucket, quota, id, now)])),
  };
}

export async function setEnterpriseAllowance(quota: EnterpriseQuota, member: string, wanted: number) {
  await enterpriseBucket(quota);
  const now = new Date();
  const result = await Usage.updateOne({
    _id: quota.key,
    enterpriseMembers: member,
    $expr: { $and: [
      { $gte: [wanted, memberSpent(member, now)] },
      { $lte: [{ $subtract: [wanted, memberAllowance(member)] }, enterpriseRemainingExpr(true, quota.ownerId, now)] },
    ] },
  }, { $set: { [`enterpriseAllowances.${member}`]: wanted } });
  return Boolean(result.matchedCount);
}

export async function changeEnterpriseSeat(quota: EnterpriseQuota, member: string, add: boolean, session: ClientSession) {
  await enterpriseBucket(quota, session);
  const now = new Date();
  const result = add ? await Usage.updateOne({
    _id: quota.key,
    $expr: { $gte: [enterpriseRemainingExpr(true, quota.ownerId, now), balanceForMember(member, now)] },
  }, { $addToSet: { enterpriseMembers: member } }, { session }) :
    await Usage.updateOne({ _id: quota.key }, { $pull: { enterpriseMembers: member } }, { session });
  return Boolean(result.matchedCount);
}
