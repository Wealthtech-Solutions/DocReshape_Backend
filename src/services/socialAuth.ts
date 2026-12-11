import jwt from "jsonwebtoken";
import { createHash, createHmac, createPublicKey, randomBytes, JsonWebKey } from "node:crypto";
import { isIP } from "node:net";

export type Provider = "google" | "apple";
export type AuthMode = "signin" | "signup";

export function isProvider(value: unknown): value is Provider {
  return value === "google" || value === "apple";
}

export function randomCode() {
  return randomBytes(32).toString("base64url");
}

export function challenge(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

export function isChallenge(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function stateKey() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is missing");
  return createHmac("sha256", secret).update("docconvert-oauth-state").digest();
}

export function sealState(provider: Provider, browserChallenge: string, mode: AuthMode) {
  const state = {
    provider,
    browserChallenge,
    mode,
    state: randomCode(),
    nonce: randomCode(),
    verifier: randomCode(),
  };
  return { ...state, cookie: jwt.sign(state, stateKey(), { algorithm: "HS256", expiresIn: "10m" }) };
}

export function readState(cookie: string, provider: Provider, returnedState: string) {
  const state = jwt.verify(cookie, stateKey(), { algorithms: ["HS256"] });
  if (
    typeof state === "string" || state.provider !== provider || state.state !== returnedState ||
    !isChallenge(state.browserChallenge) || !isChallenge(state.nonce) || !isChallenge(state.verifier)
  ) {
    throw new Error("Invalid authorization state");
  }
  const mode: AuthMode = state.mode === "signin" ? "signin" : "signup";
  return { browserChallenge: state.browserChallenge, nonce: state.nonce, verifier: state.verifier, mode };
}

function appleSecret(clientId: string, teamId: string, keyId: string, key: string) {
  return jwt.sign({}, key.replace(/\\n/g, "\n"), {
    algorithm: "ES256",
    issuer: teamId,
    subject: clientId,
    audience: "https://appleid.apple.com",
    keyid: keyId,
    expiresIn: "5m",
  });
}

export interface ProviderConfig {
  clientId: string;
  redirectUri: string;
  secret: () => string;
  authorize: string;
  token: string;
  keys: string;
  issuer: string | [string, ...string[]];
  scope: string;
}

export class OAuthVerificationError extends Error {
  constructor(public readonly reason: string, public readonly httpStatus?: number) {
    super(reason);
    this.name = "OAuthVerificationError";
  }
}

const tokenErrorCodes = new Set([
  "invalid_client", "invalid_grant", "invalid_request", "unauthorized_client", "redirect_uri_mismatch",
]);

export function providerConfig(provider: Provider): ProviderConfig | null {
  const base = process.env.OAUTH_API_URL || "http://localhost:" + (process.env.PORT || "8000");
  const callback = new URL("/ducconverter/auth/oauth/" + provider + "/callback", base);
  const redirectUri = callback.href;

  if (provider === "google") {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const secret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !secret || (process.env.NODE_ENV === "production" && callback.protocol !== "https:")) return null;
    return {
      clientId, redirectUri, secret: () => secret,
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
      keys: "https://www.googleapis.com/oauth2/v3/certs",
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      scope: "openid email profile",
    };
  }

  const { APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY } = process.env;
  if (
    !APPLE_CLIENT_ID || !APPLE_TEAM_ID || !APPLE_KEY_ID || !APPLE_PRIVATE_KEY ||
    callback.protocol !== "https:" || !callback.hostname.includes(".") || isIP(callback.hostname)
  ) return null;
  return {
    clientId: APPLE_CLIENT_ID, redirectUri,
    secret: () => appleSecret(APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY),
    authorize: "https://appleid.apple.com/auth/authorize",
    token: "https://appleid.apple.com/auth/token",
    keys: "https://appleid.apple.com/auth/keys",
    issuer: "https://appleid.apple.com",
    scope: "name email",
  };
}

export async function verifyAuthorization(
  provider: Provider,
  config: ProviderConfig,
  code: string,
  nonce: string,
  verifier: string,
) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: config.clientId,
    client_secret: config.secret(),
    redirect_uri: config.redirectUri,
  });
  if (provider === "google") body.set("code_verifier", verifier);

  const response = await fetch(config.token, {
    method: "POST", body, signal: AbortSignal.timeout(10000), redirect: "error",
  });
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    const providerError = typeof failure === "object" && failure !== null && "error" in failure ? failure.error : undefined;
    const reason = typeof providerError === "string" && tokenErrorCodes.has(providerError)
      ? providerError : "token-exchange-rejected";
    throw new OAuthVerificationError(reason, response.status);
  }
  const { id_token } = await response.json() as { id_token?: unknown };
  if (typeof id_token !== "string") throw new OAuthVerificationError("missing-id-token");

  const decoded = jwt.decode(id_token, { complete: true });
  if (!decoded?.header.kid || decoded.header.alg !== "RS256") throw new OAuthVerificationError("invalid-id-token-header");

  const keyResponse = await fetch(config.keys, { signal: AbortSignal.timeout(10000), redirect: "error" });
  if (!keyResponse.ok) throw new OAuthVerificationError("provider-keys-unavailable", keyResponse.status);
  const { keys } = await keyResponse.json() as { keys: Array<JsonWebKey & { kid?: string }> };
  const matchingKey = keys.find((key) => key.kid === decoded.header.kid);
  if (!matchingKey) throw new OAuthVerificationError("missing-provider-key");

  const identity = jwt.verify(id_token, createPublicKey({ key: matchingKey, format: "jwk" }), {
    algorithms: ["RS256"],
    audience: config.clientId,
    issuer: config.issuer,
  });
  if (
    typeof identity === "string" || typeof identity.exp !== "number" ||
    typeof identity.sub !== "string" || !identity.sub || identity.nonce !== nonce ||
    (identity.azp !== undefined && identity.azp !== config.clientId)
  ) throw new OAuthVerificationError("invalid-id-token-claims");

  return identity;
}
