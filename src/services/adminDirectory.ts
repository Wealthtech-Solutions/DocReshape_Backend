import { Model, PipelineStage, Types } from "mongoose";
import { AdminAudit, PromotionEmail } from "../models/AdminActivity";
import { Subscription } from "../models/Billing";
import Role from "../models/Role";
import User from "../models/User";
import SupportFeedback, { feedbackTypes } from "../models/SupportFeedback";
import { pendingRetentionMs, pendingSignupFilter, reminderIntervalMs } from "./pendingSignupPolicy";

const pageSize = 25;
const activeSubscription = (now: Date) => ({ $gt: ["$paidThrough", now] });
const subscriptionStatus = (now: Date) => ({ $cond: [activeSubscription(now), "$status", "expired"] });
const paidPlan = { $ifNull: ["$planId", "pro"] };
const subscriptionFields = { planId: 1, status: 1, paidThrough: 1 };
const newest = { createdAt: -1, _id: -1 } as const;
const roleName = () => ({ $ifNull: [{ $arrayElemAt: ["$roles.key", 0] }, "user"] });
type ItemStage = PipelineStage.FacetPipelineStage;

export const plans = ["free", "pro", "enterprise"] as const;
export const accountStates = ["active", "suspended"] as const;
export const subscriptionStates = ["active", "past_due", "canceling", "expired"] as const;

export class AdminError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && allowed.includes(value as T)) return value as T;
  throw new AdminError(400, "Choose a valid filter.");
}

export function adminId(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/i.test(value)) {
    throw new AdminError(400, "Invalid account ID.");
  }
  return new Types.ObjectId(value);
}

export function pageNumber(value: unknown) {
  if (value === undefined) return 1;
  if (typeof value !== "string" || !/^[1-9]\d{0,8}$/.test(value)) {
    throw new AdminError(400, "Choose a valid page number.");
  }
  return Number(value);
}

async function paginate(model: Model<any>, pipeline: PipelineStage[], page: number, items: ItemStage[] = []) {
  const [result] = await model.aggregate<{ items: unknown[]; counts: { total: number }[] }>([
    ...pipeline,
    { $facet: {
      items: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }, ...items],
      counts: [{ $count: "total" }],
    } },
  ]);
  return { items: result.items, total: result.counts[0]?.total ?? 0, page, pageSize };
}

const date30DaysAgo = (now: Date) => new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

export async function overview(now = new Date()) {
  const completed = { $nor: [pendingSignupFilter] };
  const [accounts, signups, suspended, pending, subscriptions] = await Promise.all([
    User.countDocuments(completed),
    User.countDocuments({ ...completed, createdAt: { $gte: date30DaysAgo(now) } }),
    User.countDocuments({ ...completed, suspendedAt: { $ne: null } }),
    User.countDocuments(pendingSignupFilter),
    Subscription.aggregate([
      { $group: { _id: { plan: paidPlan, status: subscriptionStatus(now) }, count: { $sum: 1 } } },
      { $project: { _id: 0, plan: "$_id.plan", status: "$_id.status", count: 1 } },
    ]),
  ]);
  return { accounts, signups, suspended, pending, subscriptions };
}

function userBilling(now: Date): ItemStage[] {
  return [
    { $lookup: {
      from: Subscription.collection.name, localField: "_id", foreignField: "_id", as: "personal",
      pipeline: [{ $project: subscriptionFields }],
    } },
    { $lookup: {
      from: Subscription.collection.name, localField: "_id", foreignField: "teamMembers", as: "team",
      pipeline: [
        { $match: { planId: "enterprise", paidThrough: { $gt: now } } },
        { $limit: 1 }, { $project: subscriptionFields },
      ],
    } },
    { $lookup: {
      from: Role.collection.name, as: "lifetime",
      pipeline: [
        { $match: { key: "super_admin", bootstrapUserId: { $exists: true } } },
        { $lookup: {
          from: User.collection.name, localField: "bootstrapUserId", foreignField: "_id", as: "owner",
          let: { role: "$_id" },
          pipeline: [{ $match: { suspendedAt: null, $expr: { $eq: ["$roleId", "$$role"] } } }, { $project: { _id: 1 } }],
        } },
        { $match: { "owner.0": { $exists: true } } },
        { $lookup: {
          from: Subscription.collection.name, localField: "bootstrapUserId", foreignField: "_id", as: "previousTeam",
          pipeline: [{ $match: { planId: "enterprise" } }, { $project: { _id: 0, teamMembers: 1 } }],
        } },
        { $project: { _id: 0, owner: "$bootstrapUserId", members: {
          $setUnion: [{ $ifNull: ["$lifetimeTeamMembers", []] }, { $ifNull: [{ $first: "$previousTeam.teamMembers" }, []] }],
        } } },
      ],
    } },
    { $set: { personal: { $arrayElemAt: ["$personal", 0] }, team: { $arrayElemAt: ["$team", 0] } } },
    { $set: { lifetime: { $first: "$lifetime" } } },
    { $set: { lifetimeAccess: { $switch: {
      branches: [
        { case: { $eq: ["$_id", "$lifetime.owner"] }, then: "owner" },
        { case: { $and: [
          { $in: ["$_id", { $ifNull: ["$lifetime.members", []] }] },
          { $not: [{ $gt: ["$personal.paidThrough", now] }] },
        ] }, then: "member" },
      ],
      default: null,
    } } } },
    { $set: {
      membership: { $ifNull: ["$lifetimeAccess", { $cond: [
        { $gt: ["$personal.paidThrough", now] },
        { $cond: [{ $eq: ["$personal.planId", "enterprise"] }, "owner", null] },
        { $cond: [{ $ifNull: ["$team", false] }, "member", null] },
      ] }] },
      subscription: { $cond: [
        { $gt: ["$personal.paidThrough", now] }, "$personal", { $ifNull: ["$team", "$personal"] },
      ] },
    } },
    { $set: {
      plan: { $cond: [
        "$lifetimeAccess", "enterprise",
        { $cond: [{ $gt: ["$subscription.paidThrough", now] }, { $ifNull: ["$subscription.planId", "pro"] }, "free"] },
      ] },
      billingStatus: { $cond: [
        { $and: ["$lifetimeAccess", { $not: [{ $gt: ["$personal.paidThrough", now] }] }] }, "included",
        { $cond: [{ $gt: ["$subscription.paidThrough", now] }, "$subscription.status",
          { $cond: [{ $ifNull: ["$subscription", false] }, "expired", "free"] },
        ] },
      ] },
    } },
  ];
}

const userIdentity: ItemStage[] = [
  { $lookup: { from: Role.collection.name, localField: "roleId", foreignField: "_id", as: "roles" } },
  { $project: {
    _id: 0, id: "$_id", name: 1, email: 1, createdAt: 1, role: roleName(), plan: 1,
    membership: 1, billingStatus: 1, paidThrough: { $cond: [
      { $eq: ["$billingStatus", "included"] }, null, { $ifNull: ["$subscription.paidThrough", null] },
    ] },
    status: { $cond: [{ $ifNull: ["$suspendedAt", false] }, "suspended", "active"] },
  } },
];

function accountBilling(now: Date): ItemStage[] {
  return [{ $project: { name: 1, email: 1, createdAt: 1, suspendedAt: 1, roleId: 1 } }, ...userBilling(now)];
}

function nameOrEmailFilter(search: unknown) {
  if (search !== undefined && (typeof search !== "string" || search.length > 100)) {
    throw new AdminError(400, "Search must be at most 100 characters.");
  }
  if (typeof search === "string" && search.trim()) {
    const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const literal = { $regex: escaped, $options: "i" };
    return { $or: [{ name: literal }, { email: literal }] };
  }
  return {};
}

export function supportFeedback(query: Record<string, unknown>) {
  const type = oneOf(query.type, feedbackTypes);
  const match = { ...(type && { type }), ...nameOrEmailFilter(query.search) };
  return paginate(SupportFeedback, [
    { $match: match },
    { $sort: newest },
  ], pageNumber(query.page), [
    { $project: { _id: 0, id: "$_id", name: 1, email: 1, type: 1, message: 1, createdAt: 1 } },
  ]);
}

export function pendingUsers(query: Record<string, unknown>) {
  return paginate(User, [
    { $match: { $and: [pendingSignupFilter, nameOrEmailFilter(query.search)] } }, { $sort: newest },
  ], pageNumber(query.page), [{
    $project: {
      _id: 0, id: "$_id", name: 1, email: 1, country: 1, createdAt: 1,
      ownerSetup: { $eq: ["$ownerSignupPending", true] },
      lastSignupAt: { $ifNull: ["$pendingFollowup.lastSignupAt", "$createdAt"] },
      expiresAt: { $add: ["$createdAt", pendingRetentionMs] },
      lastCodeAt: { $ifNull: ["$signupEmail.sentAt", "$pendingFollowup.ownerCodeSentAt", null] },
      remindersSent: { $ifNull: ["$pendingFollowup.remindersSent", 0] },
      lastReminderAt: "$pendingFollowup.lastReminderAt",
      reminderStatus: "$pendingFollowup.reminderStatus",
      remindersStoppedAt: "$pendingFollowup.remindersStoppedAt",
      nextReminderAt: { $cond: [
        { $or: [{ $ifNull: ["$pendingFollowup.remindersStoppedAt", false] }, { $ifNull: ["$suspendedAt", false] }] },
        null, { $ifNull: ["$pendingFollowup.nextReminderAt", { $add: ["$createdAt", reminderIntervalMs] }] },
      ] },
      lastAdminEmailAt: "$pendingFollowup.lastAdminEmailAt",
      lastAdminEmailBy: "$pendingFollowup.lastAdminEmailBy",
      lastAdminEmailStatus: "$pendingFollowup.lastAdminEmailStatus",
      suspended: { $ne: [{ $ifNull: ["$suspendedAt", null] }, null] },
    },
  }]);
}

export async function users(query: Record<string, unknown>, now = new Date()) {
  const page = pageNumber(query.page);
  const plan = oneOf(query.plan, plans);
  const status = oneOf(query.status, accountStates);
  const recent = oneOf(query.recent, ["30d"]);
  const filter: Record<string, unknown> = { $nor: [pendingSignupFilter], ...nameOrEmailFilter(query.search) };
  if (status) filter.suspendedAt = status === "active" ? null : { $ne: null };
  if (recent) filter.createdAt = { $gte: date30DaysAgo(now) };
  const base: PipelineStage[] = [{ $match: filter }, { $sort: newest }];
  const billing = accountBilling(now);
  if (!plan) return paginate(User, base, page, [...billing, ...userIdentity]);
  return paginate(User, [...base, ...billing, { $match: { plan } }], page, userIdentity);
}

export async function userDetails(id: Types.ObjectId, now = new Date()) {
  const [account] = await User.aggregate([
    { $match: { _id: id, $nor: [pendingSignupFilter] } },
    ...accountBilling(now),
    ...userIdentity,
  ]);
  if (!account) throw new AdminError(404, "Account not found.");
  return account;
}

export function subscriptions(query: Record<string, unknown>, now = new Date()) {
  const planFilter = oneOf(query.plan, ["pro", "enterprise"]);
  const statusFilter = oneOf(query.status, subscriptionStates);
  return paginate(Subscription, [
    { $project: { ...subscriptionFields, createdAt: 1, amount: 1, seats: { $size: { $ifNull: ["$teamMembers", []] } } } },
    { $set: { plan: paidPlan, status: subscriptionStatus(now) } },
    { $match: { ...(planFilter && { plan: planFilter }), ...(statusFilter && { status: statusFilter }) } },
    { $sort: newest },
  ], pageNumber(query.page), [
    { $lookup: {
      from: User.collection.name, localField: "_id", foreignField: "_id", as: "owner",
      pipeline: [{ $project: { _id: 0, name: 1, email: 1 } }],
    } },
    { $project: {
      _id: 0, id: "$_id", plan: 1, status: 1, amount: 1, paidThrough: 1, seats: 1,
      owner: { $ifNull: [{ $arrayElemAt: ["$owner", 0] }, null] },
    } },
  ]);
}

export function audit(query: Record<string, unknown>) {
  return paginate(AdminAudit, [{ $sort: newest }], pageNumber(query.page), [
    { $lookup: {
      from: PromotionEmail.collection.name, localField: "_id", foreignField: "_id", as: "mail",
      pipeline: [{ $project: { _id: 0, state: 1, attempts: 1, sentAt: 1 } }],
    } },
    { $project: {
      _id: 0, id: "$_id", actorId: 1, actorName: 1, targetId: 1, targetName: 1,
      action: 1, before: 1, after: 1, createdAt: 1, reason: 1,
      email: { $ifNull: [{ $arrayElemAt: ["$mail", 0] }, null] },
    } },
  ]);
}
