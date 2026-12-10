const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: pause } = require("node:timers/promises");
const { promisify } = require("node:util");
const test = require("node:test");
const bcrypt = require("bcryptjs");
const express = require("express");
const mongoose = require("mongoose");

const mongod = process.env.ADMIN_TEST_MONGOD;
const mongoUri = process.env.ADMIN_TEST_MONGO_URI;
const run = promisify(execFile);

async function launchMongo() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "docconvert-admin-test-"));
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(mongod, ["--dbpath", temp, "--port", String(port), "--bind_ip", "127.0.0.1",
    "--replSet", "docconvertTest", "--setParameter", "diagnosticDataCollectionEnabled=false", "--logpath", path.join(temp, "mongod.log")],
  { stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => { child.once("exit", resolve); child.once("error", resolve); });
  const stop = async () => {
    child.kill();
    await exited;
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  };
  const host = "127.0.0.1:" + port;
  const client = new mongoose.mongo.MongoClient("mongodb://" + host + "/?directConnection=true", {
    serverSelectionTimeoutMS: 45_000,
  });
  try {
    await client.connect();
    await client.db("admin").command({ replSetInitiate: {
      _id: "docconvertTest", members: [{ _id: 0, host }],
    } });
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await client.db("admin").command({ hello: 1 })).isWritablePrimary) {
        return { uri: "mongodb://" + host + "/?replicaSet=docconvertTest", stop };
      }
      await pause(100);
    }
    throw new Error("Test MongoDB replica set did not become primary.");
  } catch (error) {
    const log = await fs.readFile(path.join(temp, "mongod.log"), "utf8").catch(() => "No mongod log was created.");
    await stop();
    throw new Error("Test MongoDB startup failed: " + log.trim().split(/\r?\n/).slice(-5).join("\n"), { cause: error });
  } finally {
    await client.close();
  }
}

test("admin dashboard routes, database roles, session revocation, and private account boundaries", {
  skip: !mongod && !mongoUri && "Set ADMIN_TEST_MONGOD or ADMIN_TEST_MONGO_URI for a disposable MongoDB replica set.",
  timeout: 120_000,
}, async (t) => {
  process.env.ADMIN_DASHBOARD_ENABLED = "true";
  process.env.SUPER_ADMIN_EMAIL = "owner@example.test";
  process.env.EXPOSE_PASSWORD_RESET_LINK = "true";
  process.env.JWT_SECRET = "admin-integration-test-signing-secret";
  const localMongo = mongoUri ? null : await launchMongo();
  const baseUri = mongoUri || localMongo.uri;
  const dbName = "docconvert_admin_test_" + new mongoose.Types.ObjectId();
  t.after(async () => {
    try {
      if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    } finally {
      await localMongo?.stop();
    }
  });
  await mongoose.connect(baseUri, { dbName, serverSelectionTimeoutMS: 10_000 });

  const database = require("../dist/config/db");
  await database.detectTransactionSupport();
  assert.equal(database.supportsTransactions(), true);
  let adminTransactions = false;
  t.mock.method(database, "supportsTransactions", () => adminTransactions);
  const User = require("../dist/models/User").default;
  const Role = require("../dist/models/Role").default;
  const { Checkout, Payment, Subscription, TeamEmail, Usage } = require("../dist/models/Billing");
  const OAuthHandoff = require("../dist/models/OAuthHandoff").default;
  const { AdminAudit, PromotionEmail } = require("../dist/models/AdminActivity");
  const { deliverPromotionEmail } = require("../dist/services/promotionEmail");
  const { challenge } = require("../dist/services/socialAuth");
  const generateToken = require("../dist/utils/generateToken").default;
  const password = "fixture password";
  const hash = await bcrypt.hash(password, 4);
  const createdAt = new Date();
  const userDoc = (name, email, extra = {}) => ({ name, email, password: hash, createdAt, ...extra });
  const { insertedIds } = await User.collection.insertMany([
    userDoc("Future Admin", "staff@example.test", { role: "admin" }),
    userDoc("Pro Account [VIP]", "pro@example.test"),
    userDoc("Enterprise Owner", "enterprise@example.test"),
    userDoc("Enterprise Member", "member@example.test"),
    userDoc("Expired Account", "expired@example.test", { createdAt: new Date("2020-01-01") }),
    ...Array.from({ length: 23 }, (_, i) => userDoc("Free " + i, "free" + i + "@example.test")),
  ]);
  const [staff, pro, enterprise, teammate, former] = Object.values(insertedIds);
  const script = path.join(__dirname, "../dist/scripts/bootstrapAdmin.js");
  const bootstrapUri = new URL(baseUri);
  bootstrapUri.pathname = "/" + dbName;
  const bootstrap = (id) => run(process.execPath, [script, String(id)], { env: { ...process.env, MONGO_DB_URL: bootstrapUri.href } });
  const now = Date.now();
  function subscription(id, planId, status, days, teamMembers = []) {
    return {
      _id: id, customerCode: "private-customer-" + id, subscriptionCode: "private-subscription-" + id,
      planCode: "private-paystack-plan", planId, status, amount: planId === "pro" ? 450000 : 3000000,
      paidThrough: new Date(now + days * 86_400_000), periodStart: new Date(now - 15 * 86_400_000),
      lastReference: "private-payment-ref", teamMembers,
    };
  }
  await Subscription.create([
    subscription(pro, "pro", "past_due", 4),
    subscription(enterprise, "enterprise", "active", 10, [teammate]),
    subscription(former, "pro", "canceling", -3),
  ]);

  const serverApp = express();
  serverApp.use("/ducconverter/admin", require("../dist/routes/adminRoutes").default);
  serverApp.use("/ducconverter/vault", require("../dist/routes/vaultRoutes").default);
  serverApp.use("/ducconverter/support", require("../dist/routes/supportRoutes").default);
  serverApp.use(express.json());
  const billingRoutes = require("../dist/routes/billingRoutes").default;
  serverApp.use("/ducconverter/billing", billingRoutes);
  serverApp.use("/ducconverter/auth", require("../dist/routes/authRoutes"));
  serverApp.use("/duc/conversion", require("../dist/routes/fileRoutes").default);
  const server = serverApp.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  async function request(route, token, method = "GET", body, headers = {}) {
    const response = await fetch(base + route, {
      method,
      headers: { ...(token && { Authorization: "Bearer " + token }), ...(body && { "Content-Type": "application/json" }), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (route.startsWith("/ducconverter/admin")) assert.equal(response.headers.get("cache-control"), "private, no-store");
    return { status: response.status, data: response.headers.get("content-type")?.includes("json") ? await response.json() : await response.text() };
  }
  const admin = (route, ...args) => request("/ducconverter/admin" + route, ...args);
  const auth = (route, ...args) => request("/ducconverter/auth" + route, ...args);
  const messages = [];
  const email = require("../dist/utils/email");
  t.mock.method(email, "emailAvailable", () => true);
  t.mock.method(email, "default", async (message) => { messages.push(message); });
  const ownerSignup = await auth("/signup", null, "POST", { name: "DocReshape Owner", email: "OWNER@example.test", password });
  assert.equal(ownerSignup.status, 201);
  assert.equal(ownerSignup.data.verification, "sent");
  assert.match(ownerSignup.data.challengeId, /^[0-9a-f]{32}$/);
  assert.equal(messages[0].to, "owner@example.test");
  const owner = (await User.findOne({ email: "owner@example.test" }).orFail())._id;
  assert.equal((await auth("/user", generateToken(String(owner)))).status, 401);
  assert.equal((await auth("/login", null, "POST", { email: "owner@example.test", password })).data.ownerSetup, true);
  const codeFrom = (message) => {
    assert.doesNotMatch(message.text, /https?:\/\//);
    const code = message.text.match(/code is (\d{6})/)[1];
    assert.match(message.html, new RegExp(`>${code}<`));
    assert.doesNotMatch(message.html, /href=/);
    return code;
  };
  const signupCode = codeFrom(messages[0]);
  const PasswordResetToken = require("../dist/models/PasswordResetToken").default;
  await PasswordResetToken.updateOne({ userId: owner }, { $set: { sentAt: new Date(Date.now() - 61_000) } });
  const resend = await auth("/forgot-password", null, "POST", { email: "OWNER@example.test" });
  assert.equal(resend.status, 200);
  assert.match(resend.data.challengeId, /^[0-9a-f]{32}$/);
  assert.equal(resend.data.resetToken, undefined);
  assert.equal(resend.data.code, undefined);
  const validPassword = "New-owner-password-42!";
  const activate = (challengeId, code) => auth("/reset-password", null, "POST", { challengeId, code, newPassword: validPassword });
  assert.equal((await activate(ownerSignup.data.challengeId, signupCode)).status, 400);
  const ownerCode = codeFrom(messages[1]);
  assert.equal((await activate(resend.data.challengeId, ownerCode === "000000" ? "111111" : "000000")).status, 400);
  const verifiedOwner = await activate(resend.data.challengeId, ownerCode);
  assert.equal(verifiedOwner.data.ownerVerified, true);
  assert.equal(verifiedOwner.data.adminReady, true);
  const standaloneLogin = await auth("/login", null, "POST", { email: "owner@example.test", password: validPassword });
  assert.equal(standaloneLogin.status, 200);
  assert.equal(standaloneLogin.data.user.adminAccess, "super_admin");
  assert.equal((await auth("/user", standaloneLogin.data.token)).status, 200);
  assert.equal((await admin("/overview", standaloneLogin.data.token)).status, 200);
  assert.equal((await admin("/users", standaloneLogin.data.token)).data.accountChangesAvailable, false);
  assert.equal((await admin(`/users/${staff}`, standaloneLogin.data.token)).data.accountChangesAvailable, false);
  assert.equal((await admin(`/users/${staff}/role`, standaloneLogin.data.token, "PATCH", { role: "admin" })).status, 503);
  adminTransactions = true;
  assert.equal((await activate(resend.data.challengeId, ownerCode)).status, 400);
  assert.equal((await auth("/login", null, "POST", { email: "owner@example.test", password })).status, 400);
  const ownerLogin = await auth("/login", null, "POST", { email: "OWNER@example.test", password: validPassword });
  assert.equal(ownerLogin.data.user.adminAccess, "super_admin");
  const ownerToken = ownerLogin.data.token;
  assert.equal((await auth("/user", standaloneLogin.data.token)).status, 200);
  await bootstrap(owner);
  await bootstrap(owner);
  await assert.rejects(bootstrap(staff), /different super admin/);
  assert.equal(await User.collection.countDocuments({ role: { $exists: true } }), 0);
  const baseRole = await Role.findOne({ key: "user" }).orFail();
  assert.equal(await User.countDocuments({ roleId: baseRole._id }), 28);
  const staffToken = generateToken(String(staff));
  const proToken = generateToken(String(pro));
  const role = (actor, id, role) => admin("/users/" + id + "/role", actor, "PATCH", { role });
  const status = (actor, id, status, reason = "Access review") => admin("/users/" + id + "/status", actor, "PATCH", { status, reason });

  assert.equal((await admin("/overview")).status, 401);
  assert.equal((await admin("/overview", staffToken)).status, 403);
  assert.equal((await admin("/revenue")).status, 401);
  assert.equal((await admin("/revenue", staffToken)).status, 403);
  assert.equal((await admin("/revenue?days=31", ownerToken)).status, 400);
  assert.equal((await admin("/revenue?days=7", ownerToken)).data.currency, "NGN");
  {
    const billing = (route, token, method, body) => request("/ducconverter/billing" + route, token, method, body);
    const ownerAccount = (await billing("/account", ownerToken)).data;
    assert.equal(ownerAccount.plan.id, "enterprise");
    assert.equal(ownerAccount.teamRole, "owner");
    assert.equal(ownerAccount.lifetime, true);
    assert.equal(ownerAccount.renewsAt, null);
    assert.equal(ownerAccount.lockRemaining, null);
    assert.equal(ownerAccount.plan.editableWord, true);
    assert.equal(ownerAccount.remaining, 11000);
    assert.equal((await billing("/checkout", ownerToken, "POST", { planId: "pro" })).status, 409);
    assert.equal(await Subscription.exists({ _id: owner }), null);
    const target = await User.findOne({ email: "free0@example.test" }).orFail();
    const teamToken = generateToken(String(target._id));
    assert.equal((await billing("/team", ownerToken)).data.limit, 10);
    assert.equal((await billing("/team", ownerToken, "POST", { email: "member@example.test" })).status, 409);
    assert.equal((await billing("/team", ownerToken, "POST", { email: target.email })).status, 200);
    assert.equal((await billing("/team", ownerToken, "POST", { email: target.email })).status, 200);
    assert.equal((await billing("/team", ownerToken)).data.members.length, 1);
    const memberAccount = (await billing("/account", teamToken)).data;
    assert.equal(memberAccount.teamRole, "member");
    assert.equal(memberAccount.remaining, 1000);
    assert.equal((await billing("/account", ownerToken)).data.remaining, 10000);
    const conversion = { requestId: "1".repeat(32) };
    const duplicates = await Promise.all([billing("/conversion", teamToken, "POST", conversion), billing("/conversion", teamToken, "POST", conversion)]);
    assert.ok(duplicates.every((response) => response.status === 204));
    assert.equal((await billing("/account", teamToken)).data.remaining, 999);
    assert.equal((await billing("/account", ownerToken)).data.remaining, 10000);
    const allowancePath = "/team/" + target.id + "/allowance";
    const changeAllowance = (token, allowance) => billing(allowancePath, token, "PATCH", { allowance });
    assert.equal((await changeAllowance(teamToken, 1500)).status, 403);
    assert.equal((await changeAllowance(ownerToken, 11000)).status, 204);
    assert.equal((await changeAllowance(ownerToken, 11001)).status, 400);
    assert.equal((await changeAllowance(ownerToken, 1500)).status, 204);
    let team = (await billing("/team", ownerToken)).data;
    let { used, remaining, allowance } = team.members[0];
    assert.deepEqual({ used, remaining, allowance }, { used: 1, remaining: 1499, allowance: 1500 });
    assert.equal(team.ownerRemaining, 9500);
    assert.equal((await billing("/account", teamToken)).data.remaining, 1499);
    assert.equal((await changeAllowance(ownerToken, 500)).status, 204);
    assert.equal((await changeAllowance(ownerToken, 0)).status, 409);
    team = (await billing("/team", ownerToken)).data;
    ({ used, remaining, allowance } = team.members[0]);
    assert.deepEqual({ used, remaining, allowance }, { used: 1, remaining: 499, allowance: 500 });
    assert.equal(team.ownerRemaining, 10500);
    const profile = (await admin("/users/" + target.id, ownerToken)).data;
    assert.equal(profile.plan, "enterprise");
    assert.equal(profile.billingStatus, "included");
    assert.equal((await billing("/team/" + target.id, ownerToken, "DELETE")).status, 204);
    assert.equal((await billing("/team/" + target.id, ownerToken, "DELETE")).status, 204);
    assert.equal((await billing("/account", teamToken)).data.plan.id, "free");
    assert.equal((await billing("/account", ownerToken)).data.remaining, 10999);
    assert.equal((await billing("/conversion", teamToken, "POST", conversion)).status, 204);
    assert.equal((await billing("/account", teamToken)).data.used, 0);
    const { completeLocalConversion, getEntitlement } = require("../dist/services/quota");
    const free = await getEntitlement(target.id);
    const nextMonth = await getEntitlement(target.id, new Date(free.period.end.getTime() + 1));
    const crossing = "2".repeat(32);
    assert.deepEqual(await Promise.all([completeLocalConversion(target.id, free, crossing), completeLocalConversion(target.id, nextMonth, crossing)]), [true, true]);
    assert.equal(await Usage.countDocuments({ conversionReceipts: `${target.id}:${crossing}` }), 1);
    const legacyReceipt = "4".repeat(32);
    await Usage.updateOne({ _id: free.key }, { $set: { completed: free.plan.conversions }, $addToSet: { localRequests: `${target.id}:${legacyReceipt}` } });
    assert.equal((await billing("/conversion", teamToken, "POST", { requestId: crossing })).status, 204);
    assert.equal((await billing("/conversion", teamToken, "POST", { requestId: legacyReceipt })).status, 204);
    assert.equal((await billing("/conversion", teamToken, "POST", { requestId: "3".repeat(32) })).status, 429);
    const { key } = await getEntitlement(String(owner));
    await Usage.updateOne({ _id: key }, { $set: { completed: 10501, [`enterpriseUsed.${owner}`]: 10500 } });
    assert.equal((await billing("/team", ownerToken, "POST", { email: "free1@example.test" })).status, 409);
    assert.equal(await TeamEmail.countDocuments(), 2);
    const { deliverTeamEmail } = require("../dist/services/teamEmails");
    const captured = [];
    await deliverTeamEmail(new Date(), async () => {
      throw Object.assign(new Error("Temporary SMTP failure"), { code: "ESOCKET", responseCode: 421 });
    });
    assert.ok(await TeamEmail.exists({ state: "queued", attempts: 1, lastError: "ESOCKET (421)" }));
    const later = new Date(Date.now() + 120_000);
    for (let index = 0; index < 2; index++) await deliverTeamEmail(later, async (mail) => { captured.push(mail); });
    assert.equal(captured.length, 2);
    assert.ok(captured.every((mail) => mail.to === target.email && mail.html.includes("DocReshape")));
    assert.ok(captured.some((mail) => mail.subject.includes("added")));
    assert.ok(captured.some((mail) => mail.subject.includes("removed")));
    assert.equal(await TeamEmail.countDocuments({ state: "sent" }), 2);
    assert.equal(await TeamEmail.countDocuments({ lastError: { $exists: true } }), 0);
  }
  {
    const support = "/ducconverter/support/feedback";
    const complaint = { type: "complaint", message: "  My conversion stalled.  ", name: "Forged", email: "fake@example.test" };
    assert.equal((await request(support, null, "POST", complaint)).status, 401);
    assert.equal((await request(support, proToken, "POST", { ...complaint, message: " " })).status, 400);
    assert.equal((await request(support, proToken, "POST", complaint)).status, 201);
    assert.equal((await request(support, staffToken, "POST", { type: "suggestion", message: "Add a progress estimate." })).status, 201);
    assert.equal((await admin("/feedback", proToken)).status, 403);
    assert.equal((await admin("/feedback?type=unknown", ownerToken)).status, 400);
    const inbox = (await admin("/feedback?type=complaint&search=PRO%40EXAMPLE.TEST", ownerToken)).data;
    assert.equal(inbox.total, 1);
    assert.equal(inbox.items[0].name, "Pro Account [VIP]");
    assert.equal(inbox.items[0].email, "pro@example.test");
    assert.equal(inbox.items[0].message, "My conversion stalled.");
    assert.deepEqual(Object.keys(inbox.items[0]).sort(), ["createdAt", "email", "id", "message", "name", "type"]);
    assert.equal((await admin("/feedback?type=suggestion", ownerToken)).data.items[0].message, "Add a progress estimate.");
  }
  assert.equal((await auth("/users", ownerToken)).status, 404);
  assert.equal((await auth("/user", staffToken)).data.adminAccess, null);
  assert.equal((await auth("/user", ownerToken)).data.adminAccess, "super_admin");
  assert.equal((await auth("/user", generateToken(String(owner)))).status, 401);
  assert.equal((await auth("/signup", null, "POST", { name: "Unverified", email: "OWNER@example.test", password })).status, 400);
  assert.equal((await auth("/update", staffToken, "PUT", { email: "OWNER@example.test" })).status, 400);
  assert.equal((await auth("/update", ownerToken, "PUT", { email: "other@example.test" })).status, 400);
  let signup = await auth("/signup", null, "POST", { name: "New User", email: "new@example.test", password });
  assert.equal(signup.status, 201);
  assert.equal(signup.data.verification, "sent");
  assert.equal(signup.data.ownerSetup, false);
  assert.equal(signup.data.token, undefined);
  assert.equal(signup.data.code, undefined);
  const customer = await User.findOne({ email: "new@example.test" }).orFail();
  assert.equal(String(customer.roleId), String(baseRole._id));
  assert.equal((await auth("/user", generateToken(String(customer._id)))).status, 401);
  const firstChallenge = signup.data.challengeId;
  const firstCode = codeFrom(messages.at(-1));
  const resumed = await auth("/login", null, "POST", { email: "new@example.test", password });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.challengeId, firstChallenge);
  assert.equal(resumed.data.token, undefined);
  const sameSignup = await auth("/signup", null, "POST", { name: "New User", email: "NEW@example.test", password });
  assert.equal(sameSignup.data.challengeId, firstChallenge);
  const replacementPassword = "Changed-pending-password";
  signup = await auth("/signup", null, "POST", {
    name: "Updated Customer", email: "NEW@example.test", password: replacementPassword, country: "Nigeria",
  });
  assert.equal(signup.status, 200);
  assert.notEqual(signup.data.challengeId, firstChallenge);
  assert.equal((await User.findById(customer._id)).name, "Updated Customer");
  assert.equal(await User.countDocuments({ email: "new@example.test" }), 1);
  assert.equal((await auth("/login", null, "POST", { email: "new@example.test", password })).status, 400);
  assert.equal((await auth("/signup/verify", null, "POST", { challengeId: firstChallenge, code: firstCode })).status, 400);

  const verifySignup = (code) => auth("/signup/verify", null, "POST", { challengeId: signup.data.challengeId, code });
  const resendSignup = () => auth("/signup/resend", null, "POST", { challengeId: signup.data.challengeId });
  assert.equal((await activate(signup.data.challengeId, firstCode)).status, 400);
  assert.equal((await resendSignup()).status, 429);
  await User.updateOne({ _id: customer._id }, { $set: {
    "signupEmail.expiresAt": new Date(Date.now() - 1000),
    "signupEmail.sentAt": new Date(Date.now() - 61_000),
  } });
  assert.equal((await verifySignup(firstCode)).status, 400);
  assert.equal((await resendSignup()).status, 204);
  const confirmationCode = codeFrom(messages.at(-1));

  const pending = await admin("/pending-users?search=new%40example.test", ownerToken);
  assert.equal(pending.data.total, 1);
  assert.equal(pending.data.items[0].email, "new@example.test");
  assert.equal(pending.data.items[0].remindersSent, 0);
  assert.equal(pending.data.items[0].signupEmail, undefined);
  assert.equal((await admin("/users?search=new%40example.test", ownerToken)).data.total, 0);
  assert.equal((await admin("/pending-users", staffToken)).status, 403);
  const mailRoute = "/pending-users/" + customer._id + "/email";
  assert.equal((await admin(mailRoute, ownerToken, "POST", { subject: "Need help?", message: "Sign in to verify your email." })).status, 204);
  assert.equal(messages.at(-1).to, "new@example.test");
  assert.equal((await admin(mailRoute, ownerToken, "POST", { subject: "Again", message: "Duplicate send" })).status, 429);
  assert.equal((await admin("/pending-users?search=new%40example.test", ownerToken)).data.items[0].lastAdminEmailStatus, "sent");

  const { sendPendingReminder, purgeExpiredSignups } = require("../dist/services/pendingSignupWorker");
  const reminders = [];
  const clock = new Date(customer.createdAt.getTime() + 12 * 60 * 60 * 1000 + 1);
  const deliver = async (message) => { reminders.push(message); };
  assert.equal(await sendPendingReminder(clock, deliver), true);
  assert.equal(await sendPendingReminder(clock, deliver), false);
  const secondTime = new Date(clock.getTime() + 12 * 60 * 60 * 1000);
  assert.equal(await sendPendingReminder(secondTime, deliver), true);
  assert.equal(reminders.length, 2);
  const preferenceUrl = new URL(reminders[0].text.match(/https?:\/\/\S+\/verify-email#stop=\S+/)[0]);
  assert.ok(reminders[0].html.includes(preferenceUrl.href));
  assert.match(reminders[0].html, />Finish setup</);
  const stopToken = new URLSearchParams(preferenceUrl.hash.slice(1)).get("stop");
  assert.equal((await auth("/signup/reminders/stop", null, "POST", { token: stopToken })).status, 204);
  assert.equal(await sendPendingReminder(new Date(secondTime.getTime() + 12 * 60 * 60 * 1000), deliver), false);

  assert.equal((await verifySignup(confirmationCode === "000000" ? "111111" : "000000")).status, 400);
  const verified = await verifySignup(confirmationCode);
  assert.equal(verified.status, 200);
  assert.equal((await auth("/user", verified.data.token)).status, 200);
  assert.equal((await verifySignup(confirmationCode)).status, 400);
  const beforeMissing = messages.length;

  const missing = await auth("/forgot-password", null, "POST", { email: "unknown@example.test" });
  assert.equal(missing.status, 200);
  assert.match(missing.data.challengeId, /^[0-9a-f]{32}$/);
  assert.equal(messages.length, beforeMissing);

  const reset = await auth("/forgot-password", null, "POST", { email: "new@example.test" });
  assert.equal(reset.data.message, missing.data.message);
  const code = codeFrom(messages.at(-1));
  assert.equal(reset.data.code, undefined);
  assert.deepEqual((await Promise.all([
    activate(reset.data.challengeId, code), activate(reset.data.challengeId, code),
  ])).map((result) => result.status).sort(), [200, 400]);
  assert.equal((await auth("/user", verified.data.token)).status, 401);
  assert.equal((await auth("/login", null, "POST", { email: "new@example.test", password: validPassword })).status, 200);

  const recoveryEmail = "pending-recovery@example.test";
  const newPending = await auth("/signup", null, "POST", { name: "Recovery Fixture", email: recoveryEmail, password });
  assert.equal(newPending.data.verification, "sent");
  assert.equal((await auth("/login", null, "POST", { email: recoveryEmail, password })).data.token, undefined);
  const recovery = await auth("/forgot-password", null, "POST", { email: recoveryEmail });
  assert.equal((await activate(recovery.data.challengeId, codeFrom(messages.at(-1)))).status, 200);
  assert.equal((await auth("/login", null, "POST", { email: recoveryEmail, password: validPassword })).status, 200);
   const attempts = await auth("/forgot-password", null, "POST", { email: "free0@example.test" });
  const limitedCode = codeFrom(messages.at(-1));
  const wrongCode = limitedCode === "000000" ? "111111" : "000000";
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await activate(attempts.data.challengeId, wrongCode)).status, 400);
  }
  assert.equal((await activate(attempts.data.challengeId, limitedCode)).status, 400);

  const expiring = await auth("/forgot-password", null, "POST", { email: "free1@example.test" });
  const expiredCode = codeFrom(messages.at(-1));
  await PasswordResetToken.updateOne({ challengeId: expiring.data.challengeId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await activate(expiring.data.challengeId, expiredCode)).status, 400);

  const abandonedEmail = "abandoned@example.test";
  assert.equal((await auth("/signup", null, "POST", { name: "Abandoned", email: abandonedEmail, password })).status, 201);
  const abandoned = await User.findOne({ email: abandonedEmail }).orFail();
  const deletionTime = new Date(abandoned.createdAt.getTime() + 60 * 24 * 60 * 60 * 1000);
  assert.equal(await purgeExpiredSignups(new Date(deletionTime.getTime() - 1)), 0);
  assert.equal(await purgeExpiredSignups(deletionTime), 1);
  assert.equal(await User.exists({ _id: abandoned._id }), null);
  assert.ok(await User.exists({ _id: customer._id }));
  assert.ok(await User.exists({ _id: former }));
  const overview = (await admin("/overview", ownerToken)).data;
  const { revenue } = require("../dist/services/adminRevenue");
  const reportDate = new Date("2026-03-13T12:00:00.000Z");
  const snapshot = (amount, planId) => ({ amount, planId, currency: "NGN" });
  const receipt = (_id, userId, paidAt, data = {}) => ({
    _id, userId, paidAt: new Date(paidAt), subscriptionCode: "private-subscription-" + userId, ...data,
  });
  await Checkout.collection.insertMany([
    { _id: "legacy-checkout", userId: pro, state: "confirmed", amount: 250_000, email: "private@example.test" },
    { _id: "wrong-checkout-owner", userId: enterprise, state: "confirmed", amount: 999_999, planId: "enterprise" },
  ]);
  await Payment.create([
    receipt("previous-period", pro, "2026-03-06T22:59:59.999Z", snapshot(100_000, "pro")),
    receipt("lagos-midnight", pro, "2026-03-06T23:00:00.000Z", snapshot(450_075, "pro")),
    receipt("new-enterprise", enterprise, "2026-03-08T15:00:00.000Z", snapshot(3_000_000, "enterprise")),
    receipt("legacy-checkout", pro, "2026-03-09T15:00:00.000Z"),
    receipt("private-payment-ref", former, "2026-03-10T15:00:00.000Z"),
    receipt("old-renewal", enterprise, "2026-03-11T15:00:00.000Z"),
    receipt("wrong-checkout-owner", pro, "2026-03-12T15:00:00.000Z"),
    receipt("future-today", pro, "2026-03-13T12:01:00.000Z", snapshot(999_999, "pro")),
  ]);
  const report = await revenue("7", reportDate);
  assert.deepEqual(report.current, { grossMinor: 4_150_075, payments: 6, missingAmounts: 2 });
  assert.deepEqual(report.previous, { grossMinor: 100_000, payments: 1, missingAmounts: 0 });
  assert.deepEqual(report.plans, [
    { plan: "pro", grossMinor: 1_150_075, payments: 3 },
    { plan: "enterprise", grossMinor: 3_000_000, payments: 1 },
  ]);
  assert.deepEqual(report.trend[0], { start: "2026-03-07", end: "2026-03-07", grossMinor: 450_075 });
  assert.equal(report.trend.length, 7);
  assert.equal(report.trend.at(-1).grossMinor, 0);
  assert.doesNotMatch(JSON.stringify(report), /private-|userId|subscriptionCode|email/);
  const longerReport = await revenue("90", reportDate);
  assert.equal(longerReport.bucketDays, 7);
  assert.equal(longerReport.trend.length, 13);
  assert.equal(longerReport.trend.at(-1).end, "2026-03-13");
  assert.equal(longerReport.trend.reduce((sum, bucket) => sum + bucket.grossMinor, 0), longerReport.current.grossMinor);
  assert.equal(overview.accounts, 31);
  assert.equal(overview.signups, 30);
  assert.equal(overview.suspended, 0);
  assert.deepEqual(overview.subscriptions.find((entry) => entry.plan === "enterprise"), { plan: "enterprise", status: "active", count: 1 });
  assert.ok(overview.subscriptions.some((entry) => entry.plan === "pro" && entry.status === "expired"));
  const directory = (await admin("/users", ownerToken)).data;
  assert.equal(directory.accountChangesAvailable, true);
  assert.equal(directory.items.length, 25);
  assert.equal((await admin("/users?page=2", ownerToken)).data.items.length, 6);
  assert.equal((await admin("/users?recent=30d", ownerToken)).data.total, 30);
  assert.equal((await admin("/users?search=%5BVIP%5D&plan=pro", ownerToken)).data.items[0].id, String(pro));
  assert.equal((await admin("/users?plan=enterprise", ownerToken)).data.total, 3);
  assert.equal((await admin("/users/" + teammate, ownerToken)).data.membership, "member");
  const proDetails = (await admin("/users/" + pro, ownerToken)).data;
  assert.equal(proDetails.accountChangesAvailable, true);
  assert.deepEqual(Object.keys(proDetails).sort(), [
    "accountChangesAvailable", "billingStatus", "createdAt", "email", "id", "membership", "name", "paidThrough", "plan", "role", "status",
  ]);
  const subs = (await admin("/subscriptions?plan=enterprise&status=active", ownerToken)).data;
  assert.equal(subs.total, 1);
  assert.equal(subs.items[0].seats, 1);
  assert.doesNotMatch(JSON.stringify(subs), /private-|teamMembers|customerCode|subscriptionCode/);

  assert.equal((await role(ownerToken, staff, "super_admin")).status, 400);
  const promotion = await Promise.all([role(ownerToken, staff, "admin"), role(ownerToken, staff, "admin")]);
  assert.deepEqual(promotion.map((result) => result.data.changed).sort(), [false, true]);
  assert.equal(await PromotionEmail.countDocuments(), 1);
  assert.equal((await auth("/user", staffToken)).data.adminAccess, "admin");
  assert.equal((await auth("/login", null, "POST", { email: "staff@example.test", password })).data.user.adminAccess, "admin");
  assert.equal((await admin("/overview", staffToken)).status, 200);
  assert.equal((await admin("/revenue", staffToken)).status, 403);
  assert.equal((await admin("/audit", staffToken)).status, 403);
  assert.equal((await role(staffToken, pro, "admin")).status, 403);
  assert.equal((await status(staffToken, owner, "suspended")).status, 403);
  assert.equal((await status(staffToken, pro, "suspended", "   ")).status, 400);

  const job = await PromotionEmail.findOne().orFail();
  await deliverPromotionEmail(new Date(), async () => { throw new Error("fixture SMTP failure"); });
  assert.equal((await PromotionEmail.findById(job._id)).state, "queued");
  assert.equal((await PromotionEmail.findById(job._id)).attempts, 1);
  const mail = [];
  await deliverPromotionEmail(new Date(Date.now() + 120_000), async (message) => { mail.push(message); });
  assert.equal(mail[0].to, "staff@example.test");
  assert.match(mail[0].html, /\/admin">|\/admin" style=/);
  assert.equal((await admin("/audit", ownerToken)).data.items[0].email.state, "sent");

  const socialCode = "a".repeat(43);
  const verifier = "b".repeat(43);
  async function handoff() {
    await OAuthHandoff.create({
      codeHash: challenge(socialCode), browserChallenge: challenge(verifier), userId: pro,
      sessionVersion: 0, expiresAt: new Date(Date.now() + 60_000),
    });
  }
  const socialExchange = () => auth("/oauth/exchange", null, "POST", { code: socialCode, verifier });
  const vault = (token) => request("/ducconverter/vault", token);
  const legacy = (token) => request("/duc/conversion/history", token);
  assert.equal((await vault(proToken)).status, 200);
  assert.equal((await legacy(proToken)).status, 200);
  await handoff();
  const priorBill = (await Subscription.findById(pro).lean()).paidThrough.getTime();
  assert.equal((await status(staffToken, pro, "suspended")).status, 200);
  assert.equal((await admin("/users?status=suspended", ownerToken)).data.items[0].id, String(pro));
  assert.equal((await vault(proToken)).status, 401);
  assert.equal((await legacy(proToken)).status, 401);
  assert.equal((await auth("/login", null, "POST", { email: "pro@example.test", password })).status, 403);
  assert.equal((await socialExchange()).status, 400);
  await handoff();
  assert.equal((await status(staffToken, pro, "active")).status, 200);
  assert.equal((await vault(proToken)).status, 401);
  assert.equal((await socialExchange()).status, 400);
  assert.equal((await Subscription.findById(pro).lean()).paidThrough.getTime(), priorBill);
  const restored = await auth("/login", null, "POST", { email: "pro@example.test", password });
  assert.equal((await vault(restored.data.token)).status, 200);

  const Vault = require("../dist/models/Vault").default;
  const secondSession = (await auth("/login", null, "POST", { email: "pro@example.test", password })).data.token;
  const targetToken = restored.data.token;
  const makeBox = (size) => ({ iv: Buffer.alloc(12, 1).toString("base64"), data: Buffer.alloc(size, 2).toString("base64") });
  const envelope = (value) => ({
    version: 1,
    password: { ...makeBox(48), salt: Buffer.alloc(16, value).toString("base64") },
    recovery: makeBox(48),
  });
  const originalVault = envelope(3);
  const otherVault = envelope(4);
  const freshVault = envelope(5);
  const vaultRequest = (route, token, method, body, salt) => request("/ducconverter/vault" + route, token, method, body, salt ? { "X-Vault-Salt": salt } : {});
  const oldSalt = originalVault.password.salt;
  const file = "/files/" + "d".repeat(32);
  const entry = { details: makeBox(20), file: makeBox(25) };
  const confirmation = "DELETE HISTORY";
  const sendReset = (token) => vaultRequest("/reset/code", token, "POST", undefined, oldSalt);
  const eraseVault = (token, proof, code, words = confirmation) => vaultRequest("/reset", token, "POST",
    { revision: proof.revision, challengeId: proof.challengeId, code, confirmation: words }, oldSalt);
  assert.equal((await vaultRequest("", targetToken, "POST", originalVault)).status, 201);
  assert.equal((await vaultRequest("", ownerToken, "POST", otherVault)).status, 201);
  assert.equal((await vaultRequest(file, targetToken, "PUT", entry, oldSalt)).status, 204);
  assert.equal((await vaultRequest(file, ownerToken, "PUT", entry, otherVault.password.salt)).status, 204);
  assert.equal((await sendReset(null)).status, 401);
  assert.equal((await sendReset(ownerToken)).status, 409);
  const passwordProof = await vaultRequest("/password/code", targetToken, "POST");
  assert.equal(passwordProof.status, 200);
  const passwordCode = codeFrom(messages.at(-1));
  assert.equal((await eraseVault(targetToken, passwordProof.data, passwordCode)).status, 400);
  assert.equal((await vaultRequest("/password", targetToken, "PUT", {
    revision: passwordProof.data.revision, challengeId: passwordProof.data.challengeId, code: passwordCode, password: originalVault.password,
  })).status, 204);

  const unlockResend = () => Vault.updateOne({ _id: pro }, { $set: { passwordCodeSentAt: new Date(Date.now() - 61_000) } });
  await unlockResend();
  const expired = await sendReset(targetToken);
  assert.equal(expired.status, 200);
  assert.equal(messages.at(-1).to, "pro@example.test");
  assert.match(messages.at(-1).text, /permanently delete/);
  assert.equal((await sendReset(targetToken)).status, 429);
  await Vault.updateOne({ _id: pro }, { $set: { "passwordChallenge.expiresAt": new Date(0) } });
  assert.equal((await eraseVault(targetToken, expired.data, codeFrom(messages.at(-1)))).status, 400);

  await unlockResend();
  const eraseProof = await sendReset(targetToken);
  assert.equal(eraseProof.status, 200);
  const eraseCode = codeFrom(messages.at(-1));
  assert.equal((await eraseVault(secondSession, eraseProof.data, eraseCode)).status, 400);
  assert.equal((await eraseVault(targetToken, eraseProof.data, eraseCode, "delete")).status, 400);
  assert.equal((await eraseVault(targetToken, eraseProof.data, eraseCode === "000000" ? "111111" : "000000")).status, 400);
  assert.equal((await vaultRequest("/password", targetToken, "PUT", {
    revision: eraseProof.data.revision, challengeId: eraseProof.data.challengeId, code: eraseCode, password: originalVault.password,
  })).status, 400);
  assert.equal((await vault(targetToken)).data.vault.entries.length, 1);
  const deletions = await Promise.all([eraseVault(targetToken, eraseProof.data, eraseCode), eraseVault(targetToken, eraseProof.data, eraseCode)]);
  assert.deepEqual(deletions.map(({ status }) => status).sort(), [204, 409]);
  assert.equal((await vault(targetToken)).data.vault, null);
  assert.equal((await vaultRequest(file, targetToken)).status, 404);
  assert.equal((await vault(ownerToken)).data.vault.entries.length, 1);
  assert.equal((await auth("/user", targetToken)).status, 200);
  assert.equal((await Subscription.findById(pro).lean()).paidThrough.getTime(), priorBill);
  assert.equal((await vaultRequest("", targetToken, "POST", freshVault)).status, 201);
  assert.equal((await eraseVault(targetToken, eraseProof.data, eraseCode)).status, 409);
  assert.equal((await vaultRequest(file, targetToken, "PUT", entry, oldSalt)).status, 409);
  assert.equal((await vaultRequest(file, targetToken, "PUT", entry, freshVault.password.salt)).status, 204);
  assert.equal((await vaultRequest(file, targetToken, "DELETE", undefined, oldSalt)).status, 409);
  assert.equal((await vault(targetToken)).data.vault.entries.length, 1);

  assert.equal((await status(ownerToken, staff, "suspended")).status, 200);
  assert.equal((await admin("/users", staffToken)).status, 401);
  assert.equal((await role(ownerToken, staff, "admin")).data.changed, false);
  assert.equal((await status(ownerToken, staff, "active")).status, 200);
  const signedInStaff = await auth("/login", null, "POST", { email: "staff@example.test", password });
  assert.equal((await admin("/users", signedInStaff.data.token)).status, 200);
  assert.equal((await role(ownerToken, staff, "user")).status, 200);
  assert.equal((await admin("/users", signedInStaff.data.token)).status, 403);
  assert.equal((await auth("/user", signedInStaff.data.token)).data.adminAccess, null);
  assert.equal(await AdminAudit.countDocuments(), 6);
});
