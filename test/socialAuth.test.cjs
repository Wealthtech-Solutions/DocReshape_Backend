const assert = require("node:assert/strict");
const { generateKeyPairSync } = require("node:crypto");
const test = require("node:test");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const OAuthHandoff = require("../dist/models/OAuthHandoff").default;
const User = require("../dist/models/User").default;
const { exchangeSocialCode, finishSocialAuth } = require("../dist/controllers/socialAuthController");
const { challenge, randomCode, sealState } = require("../dist/services/socialAuth");

process.env.JWT_SECRET = "google-link-test-secret";
process.env.ADMIN_DASHBOARD_ENABLED = "false";
process.env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
process.env.FRONTEND_URL = "https://frontend.example.com";
process.env.OAUTH_API_URL = "https://api.example.com";

function googleCallback() {
  const browserChallenge = randomCode();
  const attempt = sealState("google", browserChallenge, "signin");
  const request = {
    params: { provider: "google" }, query: { state: attempt.state, code: "google-authorization-code" },
    headers: { cookie: `oauth_google=${attempt.cookie}` },
  };
  const response = {
    set() {},
    clearCookie() {},
    redirect(status, location) { return { status, target: new URL(location) }; },
  };
  return { request, response, attempt, browserChallenge };
}

test("Google callback verifies the token and prepares a password handoff for an existing account", async (t) => {
  const { request, response, attempt, browserChallenge } = googleCallback();
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const email = "existing@example.com";
  const token = jwt.sign({ nonce: attempt.nonce, email, email_verified: true }, privateKey, {
    algorithm: "RS256", keyid: "google-key", issuer: "https://accounts.google.com",
    audience: process.env.GOOGLE_CLIENT_ID, subject: "google-user", expiresIn: 60,
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "https://oauth2.googleapis.com/token") {
      assert.equal(options.body.get("code_verifier"), attempt.verifier);
      assert.equal(options.body.get("redirect_uri"), "https://api.example.com/ducconverter/auth/oauth/google/callback");
      return Response.json({ id_token: token });
    }
    assert.equal(url, "https://www.googleapis.com/oauth2/v3/certs");
    return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "google-key" }] });
  });
  t.mock.method(User, "findOne", () => ({ select: async () => null }));
  t.mock.method(User, "find", () => ({ collation: () => ({ limit: () => ({
    select: async () => [{ _id: "existing-user", email }],
  }) }) }));
  const create = t.mock.method(OAuthHandoff, "create", async () => {});

  const { status, target } = await finishSocialAuth(request, response);
  assert.equal(status, 303);
  assert.equal(target.pathname, "/oauth/complete");
  const code = new URLSearchParams(target.hash.slice(1)).get("code");
  const [handoff] = create.mock.calls[0].arguments;
  assert.equal(handoff.codeHash, challenge(code));
  assert.equal(handoff.browserChallenge, browserChallenge);
  assert.equal(handoff.userId, "existing-user");
  assert.deepEqual(handoff.googleLink, { subject: "google-user", email });
});

test("Rejected Google credentials produce a diagnostic without logging Google response details", async (t) => {
  const { request, response } = googleCallback();
  t.mock.method(globalThis, "fetch", async () => Response.json({
    error: "invalid_client", error_description: "provider reply with confidential values",
  }, { status: 401 }));
  const log = t.mock.method(console, "error", () => {});

  const result = await finishSocialAuth(request, response);
  assert.equal(result.target.hash, "#error=failed");
  assert.deepEqual(log.mock.calls[0].arguments, ["Social sign-in failed", {
    provider: "google", stage: "verify-provider", errorType: "OAuthVerificationError",
    reason: "invalid_client", status: 401,
  }]);
});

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
