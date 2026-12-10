import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import mongoose from "mongoose";
import { addBillingMonth, billingCurrency, billingPlans, checkoutAvailable, paystackPlanCode, type PaidPlan } from "../config/billing";
import { Checkout, Payment, Subscription } from "../models/Billing";
import { isDuplicateKey } from "./quota";

export class BillingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface ProviderPlan {
  plan_code: string;
  amount: number;
  currency: string;
  interval: string;
  is_deleted?: boolean;
}

interface ProviderSubscription {
  subscription_code: string;
  status: string;
  createdAt: string;
  next_payment_date?: string;
  plan: { plan_code: string };
  authorization?: { authorization_code?: string };
}

interface Transaction {
  status: string;
  reference: string;
  amount: number;
  currency: string;
  paid_at?: string;
  paidAt?: string;
  customer: { id: number; email: string; customer_code: string };
  authorization?: { authorization_code?: string };
}

async function paystack<T>(endpoint: string, body?: Record<string, unknown>): Promise<T> {
  const key = process.env.PAYSTACK_SECRET_KEY?.trim();
  if (!key) throw new BillingError(503, "Payments are not configured yet.");
  let outcome: { status?: boolean; data?: T };
  try {
    const response = await fetch("https://api.paystack.co/" + endpoint, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Provider request failed");
    outcome = await response.json() as typeof outcome;
  } catch {
    throw new BillingError(502, "Could not reach Paystack. Please try again.");
  }
  if (!outcome.status || outcome.data == null) throw new BillingError(502, "Paystack could not complete the request.");
  return outcome.data;
}

function providerLink(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password &&
        (url.hostname === "paystack.com" || url.hostname.endsWith(".paystack.com"))) return url.href;
  } catch {
    // Treat malformed payment links as an upstream error.
  }
  throw new BillingError(502, "Paystack returned an invalid link.");
}

export function validPaystackSignature(raw: Buffer, signature: string | undefined, signedHeader?: string) {
  const webhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET?.trim();
  if (webhookSecret) {
    if (!signedHeader) return false;
    const fields = signedHeader.split(",").map((field) => field.trim());
    const timestamps = fields.filter((field) => field.startsWith("t="));
    const timestamp = timestamps[0]?.slice(2);
    if (timestamps.length !== 1 || !timestamp || !/^\d+$/.test(timestamp) ||
        Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
    const digest = createHmac("sha512", webhookSecret).update(`${timestamp}.`).update(raw).digest();
    return fields.some((field) => {
      const hex = /^v1=whk_[^:\s]+:([a-f0-9]{128})$/i.exec(field)?.[1];
      return Boolean(hex && timingSafeEqual(digest, Buffer.from(hex, "hex")));
    });
  }
  const key = process.env.PAYSTACK_SECRET_KEY?.trim();
  if (!key || !signature || !/^[a-f0-9]{128}$/i.test(signature)) return false;
  const digest = createHmac("sha512", key).update(raw).digest();
  return timingSafeEqual(digest, Buffer.from(signature, "hex"));
}

export async function startCheckout(userId: string, email: string, planId: PaidPlan = "pro") {
  if (!checkoutAvailable(planId)) throw new BillingError(503, "Payments are not configured for this plan yet.");
  const active = await Subscription.exists({ _id: userId, paidThrough: { $gt: new Date() } });
  if (active) throw new BillingError(409, "You already have a paid period. Manage it from Profile.");
  if (await Subscription.exists({ planId: "enterprise", teamMembers: userId, paidThrough: { $gt: new Date() } })) {
    throw new BillingError(409, "Your account already has paid access through a team.");
  }

  const pendingFilter = { userId, state: "pending" as const };
  const callback = new URL("/billing/return", process.env.FRONTEND_URL || "http://localhost:8080");
  let pending = await Checkout.findOne(pendingFilter).lean();
  const resuming = Boolean(pending);
  if (!pending) {
    const planCode = paystackPlanCode(planId)!;
    const plan = await paystack<ProviderPlan>("plan/" + encodeURIComponent(planCode));
    if (plan.plan_code !== planCode || plan.amount !== billingPlans[planId].priceMinor ||
        plan.currency !== billingCurrency || plan.interval !== "monthly" || plan.is_deleted) {
      throw new BillingError(503, "The Paystack plan does not match the current subscription price.");
    }
    try {
      await Checkout.create({
        _id: "duc-" + randomUUID(), userId, email, amount: plan.amount, planCode, planId, state: "pending",
      });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
    pending = await Checkout.findOne(pendingFilter).lean();
    if (!pending) throw new BillingError(409, "The checkout changed. Refresh your billing page.");
  }
  if ((pending.planId ?? "pro") !== planId) {
    throw new BillingError(409, `Resume your pending ${billingPlans[pending.planId ?? "pro"].name} checkout before choosing a different plan.`);
  }
  if (pending.url) return { url: pending.url };

  const reference = pending._id;
  const initializationId = randomUUID();
  const now = new Date();
  const open = { _id: reference, state: "pending" as const, url: { $exists: false } };
  const lease = await Checkout.updateOne({ ...open, $or: [
    { initializationUntil: { $exists: false } }, { initializationUntil: { $lte: now } },
  ] }, { $set: { initializationId, initializationUntil: new Date(now.getTime() + 45_000) } });
  if (!lease.modifiedCount) {
    const ready = await Checkout.findOne({ _id: reference, state: "pending" }).lean();
    if (ready?.url) return { url: ready.url };
    throw new BillingError(409, "Checkout is being prepared. Try again shortly.");
  }
  const claimed = { ...open, initializationId };
  try {
    if (await Subscription.exists({ _id: userId, paidThrough: { $gt: new Date() } })) {
      await Checkout.updateOne(claimed, { $set: { state: "abandoned" } });
      throw new BillingError(409, "You already have a paid period. Manage it from Profile.");
    }
    const response = await paystack<{ authorization_url: string; reference: string }>("transaction/initialize", {
      amount: pending.amount,
      currency: billingCurrency,
      channels: ["card"],
      email: pending.email,
      reference,
      plan: pending.planCode,
      callback_url: callback.href,
    });
    if (response.reference !== reference) throw new BillingError(502, "Unexpected checkout reference.");
    const url = providerLink(response.authorization_url);
    const published = await Checkout.updateOne(claimed, { $set: { url }, $unset: { initializationId: 1, initializationUntil: 1 } });
    if (!published.modifiedCount) throw new BillingError(409, "The checkout changed. Try again shortly.");
    return { url };
  } catch (error) {
    // Paystack may have accepted the reference before the response failed.
    // Retire it only if no checkout link was published and Paystack confirms it was unpaid or reversed.
    let abandon = false;
    if (resuming && error instanceof BillingError && error.status === 502) {
      const transaction = await paystack<Transaction>("transaction/verify/" + encodeURIComponent(reference)).catch(() => undefined);
      abandon = transaction?.reference === reference && ["abandoned", "failed", "reversed"].includes(transaction.status);
    }
    await Checkout.updateOne(claimed, {
      ...(abandon && { $set: { state: "abandoned" } }),
      $unset: { initializationId: 1, initializationUntil: 1 },
    });
    throw error;
  }
}

function validatePayment(transaction: Transaction, reference: string, amount: number) {
  const paidAt = new Date(transaction.paid_at || transaction.paidAt || "");
  if (transaction.status !== "success" || transaction.reference !== reference ||
      transaction.amount !== amount || transaction.currency !== billingCurrency ||
      !Number.isFinite(paidAt.getTime()) || paidAt.getTime() > Date.now() + 300_000) {
    throw new BillingError(409, "The payment could not be verified for this plan.");
  }
  return paidAt;
}

export function paidPeriodEnd(paidAt: Date, nextPayment?: string) {
  const fallback = addBillingMonth(paidAt);
  const next = new Date(nextPayment || "");
  return next > paidAt && next.getTime() <= fallback.getTime() + 86_400_000 ? next : fallback;
}

async function acceptPayment(input: {
  userId: string; reference: string; paidAt: Date; amount: number; planCode: string; planId: PaidPlan;
  customerCode: string; provider: ProviderSubscription; checkout?: boolean;
}) {
  try {
    await mongoose.connection.transaction(async (session) => {
      const recorded = await Payment.findById(input.reference).session(session);
      if (recorded) {
        if (recorded.userId.toString() !== input.userId || recorded.subscriptionCode !== input.provider.subscription_code) {
          throw new BillingError(409, "The payment does not match this subscription.");
        }
        if (input.checkout) {
          await Checkout.updateOne({ _id: input.reference }, { $set: { state: "confirmed" } }, { session });
        }
        return;
      }
      const previous = await Subscription.findById(input.userId).session(session);
      if (input.checkout && previous && previous.paidThrough > input.paidAt &&
          previous.subscriptionCode !== input.provider.subscription_code) {
        throw new BillingError(409, "This account already has another paid subscription.");
      }
      if (!input.checkout && previous?.subscriptionCode !== input.provider.subscription_code) {
        throw new BillingError(409, "The payment belongs to an older subscription.");
      }
      const nextEnd = paidPeriodEnd(input.paidAt, input.provider.next_payment_date);
      if (!previous || (input.paidAt >= previous.periodStart && nextEnd > previous.paidThrough)) {
        await Subscription.updateOne({ _id: input.userId }, {
          $set: {
            customerCode: input.customerCode,
            subscriptionCode: input.provider.subscription_code,
            planCode: input.planCode,
            planId: input.planId,
            ...(input.planId === "pro" ? { teamMembers: [] } : {}),
            amount: input.amount,
            periodStart: input.paidAt,
            paidThrough: nextEnd,
            lastReference: input.reference,
            status: input.provider.status === "non-renewing" ? "canceling" : "active",
          },
        }, { upsert: true, session });
      }
      await Payment.create([{
        _id: input.reference, userId: input.userId, paidAt: input.paidAt,
        subscriptionCode: input.provider.subscription_code,
        amount: input.amount, planId: input.planId, currency: billingCurrency,
      }], { session });
      if (input.checkout) {
        await Checkout.updateOne({ _id: input.reference }, { $set: { state: "confirmed" } }, { session });
      }
    });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    const recorded = await Payment.findById(input.reference).lean();
    if (!recorded || recorded.userId.toString() !== input.userId ||
        recorded.subscriptionCode !== input.provider.subscription_code) throw error;
  }
}

export async function confirmCheckout(reference: string, userId?: string) {
  const checkout = await Checkout.findOne({ _id: reference, ...(userId && { userId }) }).lean();
  if (!checkout) return "unknown";
  if (checkout.state === "confirmed") return "confirmed";

  const tx = await paystack<Transaction>("transaction/verify/" + encodeURIComponent(reference));
  if (tx.status === "failed" || tx.status === "reversed") {
    await Checkout.updateOne({ _id: reference, state: "pending" }, { $set: { state: "abandoned" } });
    return "failed";
  }
  if (tx.status !== "success") return "pending";
  const paidAt = validatePayment(tx, reference, checkout.amount);
  if (!tx.customer?.id || !tx.customer.customer_code || tx.customer.email?.toLowerCase() !== checkout.email.toLowerCase()) {
    throw new BillingError(409, "The payment belongs to a different customer.");
  }

  const subscriptions = await paystack<ProviderSubscription[]>(
    "subscription?customer=" + encodeURIComponent(String(tx.customer.id)) + "&perPage=50",
  );
  const provider = subscriptions
    .filter((entry) => entry.plan?.plan_code === checkout.planCode &&
      (!tx.authorization?.authorization_code || entry.authorization?.authorization_code === tx.authorization.authorization_code) &&
      entry.subscription_code && Date.parse(entry.createdAt) >= checkout.createdAt.getTime() - 5000 &&
      Math.abs(Date.parse(entry.createdAt) - paidAt.getTime()) <= 300_000)
    .sort((a, b) => Math.abs(Date.parse(a.createdAt) - paidAt.getTime()) - Math.abs(Date.parse(b.createdAt) - paidAt.getTime()))[0];
  if (!provider) return "pending";
  await acceptPayment({
    userId: checkout.userId.toString(), reference, paidAt, amount: checkout.amount,
    planCode: checkout.planCode, planId: checkout.planId ?? "pro", customerCode: tx.customer.customer_code, provider, checkout: true,
  });
  return "confirmed";
}

export async function manageBilling(userId: string) {
  const subscription = await Subscription.findById(userId).lean();
  if (!subscription) throw new BillingError(404, "There is no subscription to manage.");
  const response = await paystack<{ link: string }>(
    "subscription/" + encodeURIComponent(subscription.subscriptionCode) + "/manage/link",
  );
  return { url: providerLink(response.link) };
}

interface PaystackEvent {
  event?: string;
  data?: {
    reference?: string;
    paid?: boolean | number;
    transaction?: { reference?: string };
    subscription?: { subscription_code?: string };
    subscription_code?: string;
    created_at?: string;
  };
}

export async function applyPaystackEvent({ event, data }: PaystackEvent) {
  if (!data) return;
  const paidInvoice = event === "invoice.update" && (data.paid === true || data.paid === 1);
  const checkoutReference = event === "charge.success" ? data.reference : paidInvoice ? data.transaction?.reference : undefined;
  if (typeof checkoutReference === "string") {
    const result = await confirmCheckout(checkoutReference);
    if (result === "pending") throw new BillingError(503, "Subscription confirmation is still pending.");
    if (event === "charge.success" || result !== "unknown") return;
  }
  if (!event || !["invoice.update", "invoice.payment_failed", "subscription.not_renew", "subscription.disable"].includes(event)) return;
  const code = data.subscription?.subscription_code || data.subscription_code;
  if (typeof code !== "string") return;
  const account = await Subscription.findOne({ subscriptionCode: code }).lean();
  if (!account) return;

  if (paidInvoice && typeof checkoutReference === "string") {
    const reference = checkoutReference;
    if (await Payment.exists({ _id: reference })) return;
    const tx = await paystack<Transaction>("transaction/verify/" + encodeURIComponent(reference));
    const paidAt = validatePayment(tx, reference, account.amount);
    if (tx.customer?.customer_code !== account.customerCode) throw new BillingError(409, "Unexpected renewal customer.");
    const provider = await paystack<ProviderSubscription>("subscription/" + encodeURIComponent(code));
    if (provider.subscription_code !== code || provider.plan?.plan_code !== account.planCode) {
      throw new BillingError(409, "Unexpected renewal subscription.");
    }
    await acceptPayment({
      userId: account._id.toString(), reference, paidAt, amount: account.amount,
      planCode: account.planCode, planId: account.planId ?? "pro", customerCode: account.customerCode, provider,
    });
    return;
  }

  if (event === "invoice.payment_failed") {
    // The current provider status avoids applying an old failure after recovery.
    const current = await paystack<ProviderSubscription>("subscription/" + encodeURIComponent(code));
    if (current.status === "attention" || current.status === "past_due") {
      await Subscription.updateOne({ subscriptionCode: code, lastReference: account.lastReference }, { $set: { status: "past_due" } });
    }
  } else if (event === "subscription.not_renew" || event === "subscription.disable") {
    await Subscription.updateOne({ subscriptionCode: code }, { $set: { status: "canceling" } });
  }
}
