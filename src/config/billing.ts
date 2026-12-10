import { maxUploadMb } from "./conversionStorage";
import { supportsTransactions } from "./db";

function monthlyPrice(value: string | undefined, fallback: number) {
  const price = Number(value);
  return Number.isSafeInteger(price) && price > 0 && price <= 1_000_000 ? price : fallback;
}

export const proMonthlyNaira = monthlyPrice(process.env.PRO_MONTHLY_NGN, 4500);
export const teamMemberLimit = 10;
export const enterpriseSeatAllowance = 1000;

export const billingPlans = {
  free: { id: "free", name: "Free", priceMinor: 0, conversions: 10, uploadMb: Math.min(5, maxUploadMb), editableWord: false, teamMembers: 0, documentLocks: 1 },
  pro: { id: "pro", name: "Pro", priceMinor: proMonthlyNaira * 100, conversions: 100, uploadMb: Math.min(25, maxUploadMb), editableWord: true, teamMembers: 0, documentLocks: null },
  enterprise: { id: "enterprise", name: "Enterprise", priceMinor: monthlyPrice(process.env.ENTERPRISE_MONTHLY_NGN, 30_000) * 100, conversions: (teamMemberLimit + 1) * enterpriseSeatAllowance, uploadMb: Math.min(25, maxUploadMb), editableWord: true, teamMembers: teamMemberLimit, documentLocks: null },
} as const;

export const billingCurrency = "NGN";
export type PaidPlan = "pro" | "enterprise";
export const isPaidPlan = (value: unknown): value is PaidPlan => value === "pro" || value === "enterprise";
export const paystackPlanCode = (plan: PaidPlan) =>
  (plan === "enterprise" ? process.env.PAYSTACK_ENTERPRISE_PLAN_CODE : process.env.PAYSTACK_PRO_PLAN_CODE)?.trim();
export const checkoutAvailable = (plan: PaidPlan = "pro") => supportsTransactions() &&
  Boolean(process.env.PAYSTACK_SECRET_KEY?.trim() && paystackPlanCode(plan));

export function addBillingMonth(date: Date) {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const next = new Date(date);
  next.setUTCDate(1);
  next.setUTCMonth(m + 1);
  const lastDay = new Date(Date.UTC(y, m + 2, 0)).getUTCDate();
  next.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return next;
}

export function freePeriod(now: Date) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { start, end: addBillingMonth(start) };
}
