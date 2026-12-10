import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import User, { IUser } from "../models/User";
import OAuthHandoff from "../models/OAuthHandoff";
import generateToken from "../utils/generateToken";
import {
  challenge, isChallenge, isProvider, providerConfig, randomCode,
  readState, sealState, verifyAuthorization, Provider,
} from "../services/socialAuth";
import { JwtPayload } from "jsonwebtoken";
import { claimConfiguredSuperAdmin, defaultRoleId, isSuperAdminEmail } from "../services/accountRoles";
import { accountProfile } from "./authController";

function frontendUrl(path: string, params: Record<string, string>) {
  const frontend = new URL(path, process.env.FRONTEND_URL || "http://localhost:8080");
  frontend.hash = new URLSearchParams(params).toString();
  return frontend.href;
}

function stateCookie(provider: Provider, redirectUri: string) {
  return {
    httpOnly: true,
    secure: new URL(redirectUri).protocol === "https:",
    sameSite: provider === "apple" ? "none" as const : "lax" as const,
    path: "/ducconverter/auth/oauth/" + provider + "/callback",
  };
}

function readCookie(req: Request, name: string) {
  const prefix = name + "=";
  return req.headers.cookie?.split(/;\s*/).find((cookie) => cookie.startsWith(prefix))?.slice(prefix.length);
}

function duplicateKey(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

function profileName(provider: Provider, identity: JwtPayload, appleUser: unknown) {
  if (provider === "google" && typeof identity.name === "string") {
    return identity.name.trim().slice(0, 100) || "Google user";
  }
  if (provider === "apple" && typeof appleUser === "string") {
    try {
      const { name } = JSON.parse(appleUser);
      const fullName = [name?.firstName, name?.lastName]
        .filter((part) => typeof part === "string")
        .join(" ").trim().slice(0, 100);
      if (fullName) return fullName;
    } catch {
      // Apple sends the name on the first authorization only.
    }
  }
  return provider === "google" ? "Google user" : "Apple user";
}

async function resolveAccount(provider: Provider, identity: JwtPayload, appleUser: unknown) {
  const field = provider === "google" ? "googleSubject" : "appleSubject";
  const providerMatch = { [field]: identity.sub };
  const existing = await User.findOne(providerMatch).select("+suspendedAt +sessionVersion");
  if (existing) return existing;

  const email = typeof identity.email === "string" ? identity.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      (identity.email_verified !== true && identity.email_verified !== "true")) return null;
  if (provider !== "google" && isSuperAdminEmail(email)) return null;

  // Require a separate, authenticated linking flow before joining two accounts.
  if (await User.exists({ email }).collation({ locale: "en", strength: 2 })) return null;

  const name = profileName(provider, identity, appleUser);
  try {
    return await User.create({
      ...providerMatch,
      name,
      email,
      emailVerifiedAt: new Date(),
      password: await bcrypt.hash(randomCode(), 10),
      roleId: await defaultRoleId(),
    });
  } catch (error) {
    if (!duplicateKey(error)) throw error;
    return User.findOne(providerMatch).select("+suspendedAt +sessionVersion");
  }
}

export const startSocialAuth = (req: Request, res: Response) => {
  const { provider } = req.params;
  const browserChallenge = req.query.challenge;
  const mode = req.query.mode === "signin" ? "signin" : "signup";
  const authPath = "/" + mode;
  if (!isProvider(provider) || !isChallenge(browserChallenge)) {
    return res.redirect(303, frontendUrl(authPath, { error: "restart" }));
  }

  const config = providerConfig(provider);
  if (!config) return res.redirect(303, frontendUrl(authPath, { error: provider + "-unavailable" }));

  const attempt = sealState(provider, browserChallenge, mode);
  res.set("Cache-Control", "no-store");
  res.cookie("oauth_" + provider, attempt.cookie, {
    ...stateCookie(provider, config.redirectUri), maxAge: 10 * 60 * 1000,
  });
  const authorize = new URL(config.authorize);
  authorize.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: config.scope,
    state: attempt.state,
    nonce: attempt.nonce,
    ...(provider === "google"
      ? { code_challenge: challenge(attempt.verifier), code_challenge_method: "S256" }
      : { response_mode: "form_post" }),
  }).toString();
  res.redirect(authorize.href);
};

export const finishSocialAuth = async (req: Request, res: Response) => {
  const { provider } = req.params;
  res.set("Cache-Control", "no-store");
  if (!isProvider(provider)) return res.redirect(303, frontendUrl("/signup", { error: "restart" }));
  const config = providerConfig(provider);
  if (!config) return res.redirect(303, frontendUrl("/signup", { error: provider + "-unavailable" }));

  const values = provider === "apple" ? req.body : req.query;
  const cookie = readCookie(req, "oauth_" + provider);
  let attempt;
  try {
    if (!cookie || typeof values?.state !== "string") throw new Error("Missing authorization state");
    attempt = readState(cookie, provider, values.state);
  } catch {
    return res.redirect(303, frontendUrl("/signup", { error: "restart" }));
  }
  const authPath = "/" + attempt.mode;
  res.clearCookie("oauth_" + provider, stateCookie(provider, config.redirectUri));
  if (typeof values.code !== "string" || !values.code) {
    return res.redirect(303, frontendUrl(authPath, { error: "cancelled" }));
  }

  try {
    const identity = await verifyAuthorization(provider, config, values.code, attempt.nonce, attempt.verifier);
    let user: IUser | null = await resolveAccount(provider, identity, values.user);
    if (!user || user.suspendedAt) return res.redirect(303, frontendUrl(authPath, { error: "account-unavailable" }));
    if (provider === "google" && typeof identity.email === "string" &&
        (identity.email_verified === true || identity.email_verified === "true") && typeof identity.sub === "string") {
      user = await claimConfiguredSuperAdmin(user, identity.email, identity.sub);
      if (user.suspendedAt) return res.redirect(303, frontendUrl(authPath, { error: "account-unavailable" }));
    }

    const code = randomCode();
    await OAuthHandoff.create({
      codeHash: challenge(code),
      browserChallenge: attempt.browserChallenge,
      userId: user._id,
      sessionVersion: user.sessionVersion ?? 0,
      expiresAt: new Date(Date.now() + 2 * 60 * 1000),
    });
    return res.redirect(303, frontendUrl("/oauth/complete", { provider, code, mode: attempt.mode }));
  } catch {
    console.error("Social sign-in failed for " + provider);
    return res.redirect(303, frontendUrl(authPath, { error: "failed" }));
  }
};

export const exchangeSocialCode = async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const { code, verifier } = req.body ?? {};
  if (!isChallenge(code) || !isChallenge(verifier)) {
    return res.status(400).json({ message: "Start a new sign-in from the sign-up page." });
  }

  const handoff = await OAuthHandoff.findOneAndDelete({
    codeHash: challenge(code),
    browserChallenge: challenge(verifier),
    expiresAt: { $gt: new Date() },
  });
  const user = handoff && await User.findById(handoff.userId).select("+suspendedAt +sessionVersion");
  if (!user || user.suspendedAt || (user.sessionVersion ?? 0) !== (handoff?.sessionVersion ?? 0)) {
    return res.status(400).json({ message: "This sign-in request expired or the account is unavailable." });
  }

  res.json({
    token: generateToken(user._id.toString(), user.sessionVersion),
    user: await accountProfile(user),
  });
};
