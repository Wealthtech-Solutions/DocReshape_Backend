const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");

process.env.PAYSTACK_SECRET_KEY = "sk_test_fixture_billing";
delete process.env.PAYSTACK_WEBHOOK_SECRET;
process.env.PAYSTACK_PRO_PLAN_CODE = "PLN_pro_fixture";
process.env.PAYSTACK_ENTERPRISE_PLAN_CODE = "PLN_enterprise_fixture";
process.env.PRO_MONTHLY_NGN = "4500";
process.env.ENTERPRISE_MONTHLY_NGN = "30000";
process.env.FRONTEND_URL = "https://app.example.test";

const { Checkout, Payment, Subscription, Usage } = require("../dist/models/Billing");
const Role = require("../dist/models/Role").default;
const Conversion = require("../dist/models/Conversion").default;
const { billingPlans, addBillingMonth, checkoutAvailable } = require("../dist/config/billing");
const database = require("../dist/config/db");
const {
  applyPaystackEvent, confirmCheckout, manageBilling, paidPeriodEnd, startCheckout, validPaystackSignature,
} = require("../dist/services/paystackBilling");
const { completeConversion, getEntitlement, getUsage, releaseConversion, reserveConversion } = require("../dist/services/quota");

const query = (value) => ({
  lean: async () => value,
  session: async () => value,
});
const duplicate = () => Object.assign(new Error("Duplicate key fixture"), { code: 11000 });
function noLifetimeTeam(t) {
  t.mock.method(Role, "findOne", () => ({ select() { return this; }, session() { return this; }, lean: async () => null }));
}

test("NGN pricing, UTC month boundaries, and signed webhook payloads", () => {
  assert.equal(checkoutAvailable(), false);
  assert.equal(billingPlans.pro.priceMinor, 450_000);
  assert.equal(billingPlans.enterprise.priceMinor, 3_000_000);
  assert.equal(billingPlans.enterprise.teamMembers, 10);
  assert.equal(billingPlans.free.conversions, 10);
  assert.equal(billingPlans.pro.conversions, 100);
  assert.equal(addBillingMonth(new Date("2024-01-31T15:00:00Z")).toISOString(), "2024-02-29T15:00:00.000Z");
  assert.equal(paidPeriodEnd(new Date("2026-01-31T10:00:00Z"), "2026-05-01T10:00:00Z").toISOString(), "2026-02-28T10:00:00.000Z");
  const body = Buffer.from('{"event":"charge.success"}');
  const signature = createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
  assert.equal(validPaystackSignature(body, signature), true);
  assert.equal(validPaystackSignature(Buffer.concat([body, Buffer.from(" ")]), signature), false);
  assert.equal(validPaystackSignature(body, "invalid"), false);
});

test("Paystack signing secret verifies the raw body and timestamp", () => {
  const secret = "whsec_fixture_billing";
  process.env.PAYSTACK_WEBHOOK_SECRET = secret;
  try {
    const body = Buffer.from('{"event":"charge.success"}');
    const now = Math.floor(Date.now() / 1000);
    const sign = (timestamp) => createHmac("sha512", secret).update(`${timestamp}.`).update(body).digest("hex");
    const header = `t=${now},v1=whk_old:${"0".repeat(128)},v1=whk_current:${sign(now)}`;
    assert.equal(validPaystackSignature(body, undefined, header), true);
    assert.equal(validPaystackSignature(Buffer.concat([body, Buffer.from(" ")]), undefined, header), false);
    assert.equal(validPaystackSignature(body, undefined, `t=${now - 301},v1=whk_current:${sign(now - 301)}`), false);
    assert.equal(validPaystackSignature(body, undefined, `${header},t=${now}`), false);
    const legacy = createHmac("sha512", process.env.PAYSTACK_SECRET_KEY).update(body).digest("hex");
    assert.equal(validPaystackSignature(body, legacy), false);
  } finally {
    delete process.env.PAYSTACK_WEBHOOK_SECRET;
  }
});

for (const [planId, amount, planCode] of [
  ["pro", 450_000, process.env.PAYSTACK_PRO_PLAN_CODE],
  ["enterprise", 3_000_000, process.env.PAYSTACK_ENTERPRISE_PLAN_CODE],
]) test(`${planId} checkout, renewal replay, failed payment and cancellation`, async (t) => {
  noLifetimeTeam(t);
  t.mock.method(database, "supportsTransactions", () => true);
  assert.equal(checkoutAvailable(), true);
  const userId = new mongoose.Types.ObjectId().toString();
  const otherUser = new mongoose.Types.ObjectId().toString();
  const email = "subscriber@example.test";
  const periodStart = new Date(Date.now() - 27 * 86_400_000);
  const renewedAt = new Date(Date.now() - 60_000);
  const customer = { id: 42, email, customer_code: "CUS_fixture" };

  const checkouts = new Map();
  const subscriptions = new Map();
  const payments = new Map();
  const transaction = { plan: planCode, currency: "NGN", amount, customer };
  const provider = {
    subscription_code: "SUB_fixture",
    plan: { plan_code: planCode },
    createdAt: periodStart.toISOString(),
    next_payment_date: addBillingMonth(periodStart).toISOString(),
    status: "active",
  };
  let reference;
  let initialPaid = false;
  let offeredAmount = 500_000;
  let initializationCount = 0;
  let dropInitializationResponse = true;
  let lastVerification;
  let activeSession = { fixture: true };

  t.mock.method(Checkout, "findOne", (filter) => query(
    [...checkouts.values()].find((entry) => Object.entries(filter).every(([name, value]) => entry[name] === value)),
  ));
  t.mock.method(Checkout, "create", async (entry) => {
    if ([...checkouts.values()].some((item) => item.userId === entry.userId && item.state === "pending")) throw duplicate();
    checkouts.set(entry._id, { ...entry, createdAt: periodStart });
  });
  t.mock.method(Checkout, "updateOne", async (filter, update) => {
    const entry = checkouts.get(filter._id);
    if (!entry || (filter.state && entry.state !== filter.state) || (filter.url && entry.url) ||
        (filter.initializationId && entry.initializationId !== filter.initializationId) ||
        (filter.$or && entry.initializationUntil > filter.$or[1].initializationUntil.$lte)) return { modifiedCount: 0 };
    Object.assign(entry, update.$set);
    for (const field of Object.keys(update.$unset ?? {})) delete entry[field];
    return { modifiedCount: 1 };
  });
  t.mock.method(Subscription, "exists", async (filter) => {
    const existing = subscriptions.get(filter._id);
    return Boolean(existing && existing.paidThrough > filter.paidThrough.$gt);
  });
  t.mock.method(Subscription, "findById", (id) => query(subscriptions.get(id)));
  t.mock.method(Subscription, "findOne", (filter) => query(
    [...subscriptions.values()].find((entry) => entry.subscriptionCode === filter.subscriptionCode),
  ));
  t.mock.method(Subscription, "updateOne", async (filter, update) => {
    const entry = filter._id ? subscriptions.get(filter._id) : [...subscriptions.values()].find((item) =>
      item.subscriptionCode === filter.subscriptionCode && (!filter.lastReference || item.lastReference === filter.lastReference));
    if (entry) Object.assign(entry, update.$set);
    else if (filter._id) subscriptions.set(filter._id, { _id: filter._id, ...update.$set });
  });
  t.mock.method(Payment, "findById", (id) => query(payments.get(id)));
  t.mock.method(Payment, "exists", async ({ _id }) => payments.has(_id));
  t.mock.method(Payment, "create", async ([entry], options) => {
    assert.equal(options.session, activeSession);
    if (payments.has(entry._id)) throw duplicate();
    payments.set(entry._id, entry);
  });
  t.mock.method(mongoose.connection, "transaction", (operation) => operation(activeSession));
  t.mock.method(global, "fetch", async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.paystack.co");
    assert.equal(options.headers.Authorization, "Bearer sk_test_fixture_billing");
    const name = url.pathname;
    let data;
    if (name === "/plan/" + planCode) {
      data = { plan_code: planCode, amount: offeredAmount, currency: "NGN", interval: "monthly" };
    } else if (name === "/transaction/initialize") {
      const body = JSON.parse(options.body);
      initializationCount++;
      assert.equal(body.amount, amount);
      assert.equal(body.plan, planCode);
      assert.equal(body.currency, "NGN");
      assert.equal(body.email, email);
      assert.equal(body.callback_url, "https://app.example.test/billing/return");
      if (reference) assert.equal(body.reference, reference);
      reference = body.reference;
      if (dropInitializationResponse) {
        dropInitializationResponse = false;
        throw new Error("Checkout setup response lost");
      }
      data = { reference, authorization_url: "https://checkout.paystack.com/fixture" };
    } else if (name.startsWith("/transaction/verify/")) {
      const paymentReference = name.split("/").at(-1);
      lastVerification = paymentReference;
      const initial = paymentReference === reference;
      data = { ...transaction, reference: paymentReference, status: initial && !initialPaid ? "ongoing" : "success",
        paid_at: (initial ? periodStart : renewedAt).toISOString() };
    } else if (name === "/subscription") {
      assert.equal(url.searchParams.get("customer"), "42");
      data = [provider];
    } else if (name === "/subscription/SUB_fixture") {
      data = provider;
    } else if (name === "/subscription/SUB_fixture/manage/link") {
      data = { link: "https://paystack.com/manage/subscriptions/fixture" };
    } else {
      assert.fail("Unexpected provider request " + name);
    }
    return Response.json({ status: true, data });
  });

  await assert.rejects(startCheckout(userId, email, planId), /does not match/);
  assert.equal(initializationCount, 0);
  offeredAmount = amount;
  await assert.rejects(startCheckout(userId, email, planId), /reach Paystack/);
  assert.equal(checkouts.size, 1);
  assert.equal(checkouts.get(reference).state, "pending");
  assert.match((await startCheckout(userId, email, planId)).url, /checkout\.paystack\.com/);
  assert.equal((await startCheckout(userId, email, planId)).url, "https://checkout.paystack.com/fixture");
  assert.equal(initializationCount, 2);
  assert.equal(await confirmCheckout(reference, otherUser), "unknown");
  assert.equal(await confirmCheckout(reference, userId), "pending");
  initialPaid = true;
  await applyPaystackEvent({ event: "invoice.update", data: { paid: true, subscription: provider, transaction: { reference } } });
  await applyPaystackEvent({ event: "charge.success", data: { reference } });
  assert.equal(await confirmCheckout(reference, userId), "confirmed");
  assert.equal(await confirmCheckout(reference, userId), "confirmed");
  assert.equal(payments.size, 1);
  assert.deepEqual(
    [payments.get(reference).amount, payments.get(reference).planId, payments.get(reference).currency],
    [amount, planId, "NGN"],
  );
  assert.equal((await getEntitlement(userId)).plan.id, planId);
  await assert.rejects(startCheckout(userId, email, planId), /already have/);

  provider.next_payment_date = addBillingMonth(renewedAt).toISOString();
  const renewal = { event: "invoice.update", data: { paid: 1, subscription: provider, transaction: { reference: "renewal-fixture" } } };
  await applyPaystackEvent(renewal);
  assert.equal(lastVerification, "renewal-fixture");
  assert.equal(subscriptions.get(userId).paidThrough.toISOString(), provider.next_payment_date);
  await applyPaystackEvent(renewal);
  assert.equal(payments.size, 2);
  assert.deepEqual(
    [payments.get("renewal-fixture").amount, payments.get("renewal-fixture").planId, payments.get("renewal-fixture").currency],
    [amount, planId, "NGN"],
  );

  provider.status = "attention";
  const paidThrough = subscriptions.get(userId).paidThrough;
  await applyPaystackEvent({ event: "invoice.payment_failed", data: { subscription: provider } });
  assert.equal(subscriptions.get(userId).status, "past_due");
  assert.equal(subscriptions.get(userId).paidThrough, paidThrough);
  assert.match((await manageBilling(userId)).url, /paystack.com\/manage/);
  await applyPaystackEvent({ event: "subscription.not_renew", data: provider });
  assert.equal(subscriptions.get(userId).status, "canceling");
  assert.equal((await getEntitlement(userId, new Date(paidThrough.getTime() - 1))).plan.id, planId);
  assert.equal((await getEntitlement(userId, paidThrough)).plan.id, "free");
});

test("quota counts successes and protects the last free slot", async (t) => {
  noLifetimeTeam(t);
  const userId = new mongoose.Types.ObjectId().toString();
  const buckets = new Map();
  t.mock.method(Subscription, "findById", () => query(null));
  t.mock.method(Subscription, "findOne", () => query(null));
  t.mock.method(Conversion, "countDocuments", async (filter) => {
    assert.deepEqual(filter.usageBucket, { $exists: false });
    return 9;
  });
  t.mock.method(Usage, "exists", async ({ _id, reservations }) => {
    const bucket = buckets.get(_id);
    if (!reservations) return Boolean(bucket);
    const { requestId, expiresAt } = reservations.$elemMatch;
    return bucket?.reservations.some((item) => item.requestId === requestId && item.expiresAt > expiresAt.$gt);
  });
  t.mock.method(Usage, "findById", (key) => query(buckets.get(key)));
  t.mock.method(Usage, "findOneAndUpdate", async (filter, [update]) => {
    const bucket = buckets.get(filter._id);
    const [limitCheck, uniqueCheck] = filter.$expr.$and;
    const date = limitCheck.$lt[0].$add[1].$size.$filter.cond.$gt[1];
    const ceiling = limitCheck.$lt[1];
    const requestId = uniqueCheck.$not[0].$in[0];
    const reservation = update.$set.reservations.$concatArrays[1][0];
    const active = bucket.reservations.filter((item) => item.expiresAt > date);
    if (bucket.completed + active.length >= ceiling || active.some((item) => item.requestId === requestId)) return null;
    bucket.reservations = [...active, reservation];
    return bucket;
  });
  t.mock.method(Usage, "updateOne", async (filter, update) => {
    if (update.$setOnInsert) {
      if (!buckets.has(filter._id)) buckets.set(filter._id, update.$setOnInsert);
      return { modifiedCount: 0 };
    }
    const bucket = buckets.get(filter._id);
    const request = update.$pull.reservations.id;
    const present = bucket.reservations.some(({ id }) => id === request);
    bucket.reservations = bucket.reservations.filter(({ id }) => id !== request);
    if (present && update.$inc) bucket.completed += update.$inc.completed;
    return { modifiedCount: Number(present) };
  });

  const access = await getEntitlement(userId, new Date("2026-02-10T12:00:00Z"));
  assert.equal(access.period.end.toISOString(), "2026-03-01T00:00:00.000Z");
  const slots = await Promise.all([
    reserveConversion(userId, access, "first-request", "first-claim"),
    reserveConversion(userId, access, "second-request", "second-claim"),
  ]);
  assert.deepEqual(slots.sort(), ["limit", "reserved"]);
  const original = buckets.get(access.key).reservations[0];
  assert.equal(await reserveConversion(userId, access, original.requestId, "duplicate-claim"), "processing");
  await releaseConversion(access.key, original.id);
  assert.deepEqual(await getUsage(userId, access), { used: 9, remaining: 1, allowance: 10 });

  assert.equal(await reserveConversion(userId, access, "retry-request", "claimed-retry"), "reserved");
  await completeConversion(access.key, "claimed-retry", {});
  assert.deepEqual(await getUsage(userId, access), { used: 10, remaining: 0, allowance: 10 });
  assert.equal(await reserveConversion(userId, access, "over-limit", "denied-claim"), "limit");
});
