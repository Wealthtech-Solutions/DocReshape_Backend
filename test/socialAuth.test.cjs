const assert = require("node:assert/strict");
const test = require("node:test");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const OAuthHandoff = require("../dist/models/OAuthHandoff").default;
const User = require("../dist/models/User").default;
const { exchangeSocialCode } = require("../dist/controllers/socialAuthController");
const { challenge, randomCode } = require("../dist/services/socialAuth");

process.env.JWT_SECRET = "google-link-test-secret";
process.env.ADMIN_DASHBOARD_ENABLED = "false";

async function googleLink(t) {
  const code = randomCode();
  const verifier = randomCode();
  const email = "existing@example.com";
  const account = { _id: "64d400000000000000000001", email, password: await bcrypt.hash("current password", 4) };
  let handoff = {
    codeHash: challenge(code), browserChallenge: challenge(verifier), userId: account._id,
    googleLink: { subject: "verified-google-subject", email },
  };
  const matches = (filter) => handoff && filter.codeHash === handoff.codeHash && filter.browserChallenge === handoff.browserChallenge;
  t.mock.method(OAuthHandoff, "exists", async (filter) => matches(filter));
  t.mock.method(OAuthHandoff, "findOneAndDelete", async (filter) => {
    if (!matches(filter) || filter.googleLink.$exists === false) return null;
    const result = handoff;
    handoff = null;
    return result;
  });
  t.mock.method(User, "findById", () => ({ select: async () => account }));
  const update = t.mock.method(User, "findOneAndUpdate", (filter, mutation) => {
    assert.equal(filter._id, account._id);
    assert.equal(filter.email, email);
    assert.equal(filter.password, account.password);
    assert.equal(filter.googleSubject, null);
    assert.deepEqual(filter.sessionVersion, { $in: [0, null] });
    assert.deepEqual(mutation, { $set: { googleSubject: "verified-google-subject" } });
    return { select: async () => ({ ...account, ...mutation.$set }) };
  });

  async function exchange(body) {
    const response = {
      statusCode: 200,
      set() { return this; },
      status(statusCode) { this.statusCode = statusCode; return this; },
      json(payload) { this.body = payload; return this; },
    };
    await exchangeSocialCode({ body: { code, verifier, ...body } }, response);
    return response;
  }

  return { account, exchange, update };
}

test("Google login links the existing account after one browser-bound password confirmation", async (t) => {
  const { account, exchange, update } = await googleLink(t);
  assert.equal((await exchange({ verifier: randomCode() })).statusCode, 400);
  const prompt = await exchange();
  assert.equal(prompt.statusCode, 409);
  assert.equal(prompt.body.code, "google-password-required");
  assert.equal(update.mock.callCount(), 0);

  const signedIn = await exchange({ password: "current password" });
  assert.equal(signedIn.body.user.id, account._id);
  assert.equal(jwt.decode(signedIn.body.token).id, account._id);
  assert.equal(update.mock.callCount(), 1);
  assert.equal((await exchange({ password: "current password" })).statusCode, 400);
});

test("A wrong password consumes the Google handoff without connecting the account", async (t) => {
  const { exchange, update } = await googleLink(t);
  assert.equal((await exchange({ password: "wrong password" })).statusCode, 400);
  assert.equal((await exchange({ password: "current password" })).statusCode, 400);
  assert.equal(update.mock.callCount(), 0);
});

test("Google linking stops if the account email changes after Google authentication", async (t) => {
  const { account, exchange, update } = await googleLink(t);
  account.email = "changed@example.com";
  assert.equal((await exchange({ password: "current password" })).statusCode, 400);
  assert.equal(update.mock.callCount(), 0);
});
