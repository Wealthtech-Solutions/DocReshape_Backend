import { billingCurrency, isPaidPlan, type PaidPlan } from "../config/billing";
import { Checkout, Payment, Subscription } from "../models/Billing";
import { AdminError } from "./adminDirectory";

const dayMs = 86_400_000;
const lagosOffsetMs = 3_600_000;
const paidPlans = ["pro", "enterprise"] as const;

type Totals = { grossMinor: number; payments: number; missingAmounts: number };
type Group = { _id: { day: string; plan: PaidPlan | null }; grossMinor: number; count: number };

const emptyTotals = (): Totals => ({ grossMinor: 0, payments: 0, missingAmounts: 0 });
const lagosDay = (time: number) => new Date(time + lagosOffsetMs).toISOString().slice(0, 10);

export async function revenue(filter: unknown, now = new Date()) {
  if (filter !== undefined && filter !== "7" && filter !== "30" && filter !== "90") {
    throw new AdminError(400, "Choose a revenue period of 7, 30, or 90 days.");
  }
  const days = Number(filter ?? 30);
  const today = Date.parse(lagosDay(now.getTime())) - lagosOffsetMs;
  const start = today - (days - 1) * dayMs;
  const previousStart = start - days * dayMs;

  const groups = await Payment.aggregate<Group>([
    { $match: { paidAt: { $gte: new Date(previousStart), $lte: now } } },
    { $set: { legacyReference: { $cond: [{ $eq: [{ $ifNull: ["$amount", null] }, null] }, "$_id", null] } } },
    { $lookup: {
      from: Checkout.collection.name, localField: "legacyReference", foreignField: "_id",
      let: { payer: "$userId" },
      pipeline: [
        { $match: { state: "confirmed", $expr: { $eq: ["$userId", "$$payer"] } } },
        { $project: { _id: 0, amount: 1, planId: { $ifNull: ["$planId", "pro"] }, currency: { $literal: billingCurrency } } },
      ],
      as: "checkout",
    } },
    { $lookup: {
      from: Subscription.collection.name, localField: "userId", foreignField: "_id",
      let: { reference: "$legacyReference", subscription: "$subscriptionCode" },
      pipeline: [
        { $match: { $expr: { $and: [
          { $ne: ["$$reference", null] }, { $eq: ["$lastReference", "$$reference"] }, { $eq: ["$subscriptionCode", "$$subscription"] },
        ] } } },
        { $project: { _id: 0, amount: 1, planId: { $ifNull: ["$planId", "pro"] }, currency: { $literal: billingCurrency } } },
      ],
      as: "subscription",
    } },
    // Older records can only use a checkout or subscription with the same payment reference.
    { $set: { charge: { $cond: [
      { $ne: ["$legacyReference", null] },
      { $ifNull: [{ $first: "$checkout" }, { $first: "$subscription" }] },
      { amount: "$amount", planId: "$planId", currency: "$currency" },
    ] } } },
    { $set: { known: { $and: [
      { $isNumber: "$charge.amount" }, { $gt: ["$charge.amount", 0] },
      { $eq: ["$charge.currency", billingCurrency] }, { $in: [{ $ifNull: ["$charge.planId", null] }, paidPlans] },
    ] } } },
    { $group: {
      _id: {
        day: { $dateToString: { date: "$paidAt", format: "%Y-%m-%d", timezone: "Africa/Lagos" } },
        plan: { $cond: ["$known", "$charge.planId", null] },
      },
      grossMinor: { $sum: { $cond: ["$known", "$charge.amount", 0] } },
      count: { $sum: 1 },
    } },
  ]).option({ maxTimeMS: 10_000 });

  const current = emptyTotals();
  const previous = emptyTotals();
  const plans = {
    pro: { plan: "pro" as const, grossMinor: 0, payments: 0 },
    enterprise: { plan: "enterprise" as const, grossMinor: 0, payments: 0 },
  };
  const bucketDays = days === 90 ? 7 : 1;
  const trend = Array.from({ length: Math.ceil(days / bucketDays) }, (_, index) => {
    const offset = index * bucketDays;
    return { start: lagosDay(start + offset * dayMs), end: lagosDay(start + Math.min(days - 1, offset + bucketDays - 1) * dayMs), grossMinor: 0 };
  });
  const startDay = lagosDay(start);
  for (const group of groups) {
    const inCurrentPeriod = group._id.day >= startDay;
    const totals = inCurrentPeriod ? current : previous;
    totals.payments += group.count;
    totals.grossMinor += group.grossMinor;
    if (!isPaidPlan(group._id.plan)) {
      totals.missingAmounts += group.count;
    } else if (inCurrentPeriod) {
      const plan = plans[group._id.plan];
      plan.grossMinor += group.grossMinor;
      plan.payments += group.count;
      const dayOffset = (Date.parse(group._id.day) - Date.parse(startDay)) / dayMs;
      trend[Math.floor(dayOffset / bucketDays)].grossMinor += group.grossMinor;
    }
  }

  return { currency: billingCurrency, days, start: startDay, end: lagosDay(today), bucketDays, current, previous, plans: Object.values(plans), trend };
}
