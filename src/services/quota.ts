import { ClientSession, Types } from "mongoose";
import { billingPlans, freePeriod } from "../config/billing";
import { Subscription, Usage } from "../models/Billing";
import Conversion from "../models/Conversion";
import User from "../models/User";
import { lifetimeEnterprise } from "./lifetimeEnterprise";
import { activeReservations, enterpriseBucket, enterpriseKey, enterpriseRemainingExpr, enterpriseUsage, type EnterpriseQuota } from "./enterpriseQuota";

export async function getEntitlement(userId: string, now = new Date()) {
  const [personal, lifetime] = await Promise.all([Subscription.findById(userId).lean(), lifetimeEnterprise(userId)]);
  if (lifetime && (lifetime.teamRole === "owner" || !personal || personal.paidThrough <= now)) {
    const period = freePeriod(now);
    const ownerId = String(lifetime.role.bootstrapUserId);
    const key = enterpriseKey(ownerId, period.start, true);
    return {
      plan: billingPlans.enterprise, period,
      key, enterprise: { key, ownerId, members: lifetime.members, periodEnd: period.end } satisfies EnterpriseQuota,
      subscription: lifetime.teamRole === "owner" ? personal : null,
      teamRole: lifetime.teamRole, lifetime: true,
    };
  }
  const memberOf = personal && personal.paidThrough > now ? null : await Subscription.findOne({
    planId: "enterprise", teamMembers: userId, paidThrough: { $gt: now },
  }).lean();
  const subscription = memberOf ?? personal;
  const active = subscription && subscription.paidThrough > now ? subscription : null;
  const plan = active ? billingPlans[active.planId ?? "pro"] : billingPlans.free;
  const period = active ? { start: active.periodStart, end: active.paidThrough } : freePeriod(now);
  const key = (active?._id.toString() ?? userId) + ":" + plan.id + ":" + period.start.toISOString();
  const enterprise: EnterpriseQuota | undefined = active && plan.id === "enterprise"
    ? { key, ownerId: active._id.toString(), members: (active.teamMembers ?? []).map(String), periodEnd: period.end } : undefined;
  return { plan, period, key, subscription, enterprise, lifetime: false, teamRole: enterprise ? memberOf ? "member" as const : "owner" as const : null };
}

export type Entitlement = Awaited<ReturnType<typeof getEntitlement>>;

async function existingUsage(userId: string, entitlement: Entitlement) {
  if (entitlement.plan.id === "enterprise") return 0;
  return Conversion.countDocuments({
    userId, status: "completed", usageBucket: { $exists: false },
    createdAt: { $gte: entitlement.period.start, $lt: entitlement.period.end },
  });
}

export async function getUsage(userId: string, entitlement: Entitlement, now = new Date()) {
  if (entitlement.enterprise) return enterpriseUsage(entitlement.enterprise, userId, now);
  const bucket = await Usage.findById(entitlement.key).lean();
  const used = bucket?.completed ?? await existingUsage(userId, entitlement);
  const reserved = bucket?.reservations?.filter((item) => item.expiresAt > now).length ?? 0;
  return { used, remaining: Math.max(0, entitlement.plan.conversions - used - reserved), allowance: entitlement.plan.conversions };
}

async function ensureUsage(userId: string, entitlement: Entitlement) {
  if (entitlement.enterprise) {
    await enterpriseBucket(entitlement.enterprise);
    return;
  }
  if (!await Usage.exists({ _id: entitlement.key })) {
    const completed = await existingUsage(userId, entitlement);
    try {
      await Usage.updateOne({ _id: entitlement.key }, {
        $setOnInsert: { completed, periodEnd: entitlement.period.end, reservations: [] },
      }, { upsert: true });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }
}

export async function completeLocalConversion(userId: string, entitlement: Entitlement, requestId: string) {
  const receipt = `${userId}:${requestId}`;
  const recorded = () => Usage.exists({ $or: [{ conversionReceipts: receipt }, { localRequests: receipt, "localRequests.0": { $exists: true } }] });
  if (await recorded()) return true;
  await ensureUsage(userId, entitlement);
  const bucket = { _id: entitlement.key };
  const now = new Date();
  const capacity = entitlement.enterprise ?
    { $expr: { $gt: [enterpriseRemainingExpr(entitlement.enterprise.ownerId === userId, userId, now), 0] } } :
    { $expr: { $lt: [{ $add: ["$completed", { $size: activeReservations(now) }] }, entitlement.plan.conversions] } };
  const update = await Usage.updateOne({ ...bucket, conversionReceipts: { $ne: receipt }, ...capacity }, {
    $inc: { completed: 1, ...(entitlement.enterprise && { [`enterpriseUsed.${userId}`]: 1 }) }, $addToSet: { conversionReceipts: receipt },
  }).catch((error: unknown) => {
    if (!isDuplicateKey(error)) throw error;
    return undefined;
  });
  if (update?.modifiedCount) {
    await User.updateOne({ _id: userId }, { $inc: { totalConversions: 1 } }).catch(() => console.error("Could not update conversion totals."));
    return true;
  }
  return Boolean(await recorded());
}

export async function reserveConversion(userId: string, entitlement: Entitlement, requestId: string, claimId: string) {
  if (entitlement.plan.id === "enterprise") requestId = userId + ":" + requestId;
  await ensureUsage(userId, entitlement);

  const now = new Date();
  const active = activeReservations(now);
  const capacity = entitlement.enterprise
    ? { $gt: [enterpriseRemainingExpr(entitlement.enterprise.ownerId === userId, userId, now), 0] }
    : { $lt: [{ $add: ["$completed", { $size: active }] }, entitlement.plan.conversions] };
  const reservation = { id: claimId, requestId, expiresAt: new Date(now.getTime() + 30 * 60_000) };
  const updated = await Usage.findOneAndUpdate({
    _id: entitlement.key,
    $expr: {
      $and: [
        capacity,
        { $not: [{ $in: [requestId, { $map: { input: active, as: "slot", in: "$$slot.requestId" } }] }] },
      ],
    },
  }, [
    { $set: { reservations: { $concatArrays: [active, [reservation]] } } },
  ]);
  if (updated) return "reserved";
  const processing = await Usage.exists({
    _id: entitlement.key,
    reservations: { $elemMatch: { requestId, expiresAt: { $gt: now } } },
  });
  return processing ? "processing" : "limit";
}

export async function completeConversion(key: string, id: string, session?: ClientSession) {
  const enterprise = key.includes(":enterprise:") || key.includes(":lifetime-enterprise:");
  const reservation = enterprise && await Usage.findOne({ _id: key, "reservations.id": id }, { "reservations.$": 1 }).session(session ?? null).lean();
  const member = reservation ? reservation.reservations[0]?.requestId.split(":")[0] : undefined;
  const result = await Usage.updateOne({ _id: key, "reservations.id": id }, {
    $inc: { completed: 1, ...(member && validUserId(member) && { [`enterpriseUsed.${member}`]: 1 }) }, $pull: { reservations: { id } },
  }, { session });
  if (!result.modifiedCount) throw new Error("Conversion reservation expired.");
}

export async function releaseConversion(key: string, id: string) {
  await Usage.updateOne({ _id: key }, { $pull: { reservations: { id } } });
}

export async function refundConversion(key: string) {
  await Usage.updateOne({ _id: key, completed: { $gt: 0 } }, { $inc: { completed: -1 } });
}

export function isDuplicateKey(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

export function validUserId(value: unknown): value is string {
  return typeof value === "string" && Types.ObjectId.isValid(value);
}
