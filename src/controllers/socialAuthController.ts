import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import User, { IUser } from "../models/User";
import OAuthHandoff from "../models/OAuthHandoff";
import generateToken from "../utils/generateToken";
import {
  challenge, isChallenge, isProvider, providerConfig, randomCode,
  readState, sealState, verifyAuthorization, OAuthVerificationError, Provider,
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

async function resolveAccount(provider: Provider, identity: JwtPayload, appleUser: unknown): Promise<{
  user: IUser;
  googleLink?: { subject: string; email: string };
} | null> {
  if (typeof identity.sub !== "string" || !identity.sub) return null;
  const field = provider === "google" ? "googleSubject" : "appleSubject";
  const providerMatch = { [field]: identity.sub };
  const existing = await User.findOne(providerMatch).select("+suspendedAt +sessionVersion");
  if (existing) return { user: existing };

  const email = typeof identity.email === "string" ? identity.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      (identity.email_verified !== true && identity.email_verified !== "true")) return null;
  if (provider !== "google" && isSuperAdminEmail(email)) return null;

  const [account, duplicate] = await User.find({ email }).collation({ locale: "en", strength: 2 }).limit(2)
    .select("-password +suspendedAt +sessionVersion +googleSubject +googleSignInOnly +ownerSignupPending +signupEmail");
  if (account) {
    if (provider !== "google" || duplicate || account.googleSubject != null || account.googleSignInOnly ||
        account.suspendedAt || account.ownerSignupPending || account.signupEmail) return null;
    return { user: account, googleLink: { subject: identity.sub, email: account.email } };
  }

  const name = profileName(provider, identity, appleUser);
  try {
    const user = await User.create({
      ...providerMatch,
      name,
      email,
      emailVerifiedAt: new Date(),
      password: await bcrypt.hash(randomCode(), 10),
      roleId: await defaultRoleId(),
    });
    return { user };
  } catch (error) {
    if (!duplicateKey(error)) throw error;
    const user = await User.findOne(providerMatch).select("+suspendedAt +sessionVersion");
    return user ? { user } : null;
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

  let stage = "verify-provider";
  try {
    const identity = await verifyAuthorization(provider, config, values.code, attempt.nonce, attempt.verifier);
    stage = "resolve-account";
    const account = await resolveAccount(provider, identity, values.user);
    if (!account || account.user.suspendedAt) return res.redirect(303, frontendUrl(authPath, { error: "account-unavailable" }));
    let { user } = account;
    if (!account.googleLink && provider === "google" && typeof identity.email === "string" &&
        (identity.email_verified === true || identity.email_verified === "true") && typeof identity.sub === "string") {
      stage = "check-admin-role";
      user = await claimConfiguredSuperAdmin(user, identity.email, identity.sub);
      if (user.suspendedAt) return res.redirect(303, frontendUrl(authPath, { error: "account-unavailable" }));
    }

    stage = "create-handoff";
    const code = randomCode();
    await OAuthHandoff.create({
      codeHash: challenge(code),
      browserChallenge: attempt.browserChallenge,
      userId: user._id,
      sessionVersion: user.sessionVersion ?? 0,
      googleLink: account.googleLink,
      expiresAt: new Date(Date.now() + (account.googleLink ? 5 : 2) * 60 * 1000),
    });
    stage = "redirect-to-frontend";
    return res.redirect(303, frontendUrl("/oauth/complete", { provider, code, mode: attempt.mode }));
  } catch (error) {
    console.error("Social sign-in failed", {
      provider,
      stage,
      errorType: error instanceof Error ? error.name : "UnknownError",
      ...(error instanceof OAuthVerificationError ? { reason: error.reason, status: error.httpStatus } : {}),
      ...(typeof error === "object" && error !== null && "code" in error && typeof error.code === "number"
        ? { code: error.code } : {}),
    });
    return res.redirect(303, frontendUrl(authPath, { error: "failed" }));
  }
};

async function linkGoogleAccount(user: IUser, link: { subject: string; email: string }, password: string) {
  if (user.email !== link.email || user.googleSubject != null || user.googleSignInOnly ||
      user.ownerSignupPending || user.signupEmail || !await bcrypt.compare(password, user.password)) return null;

  const version = user.sessionVersion ?? 0;
  try {
    return await User.findOneAndUpdate({
      _id: user._id,
      email: link.email,
      password: user.password,
      sessionVersion: version === 0 ? { $in: [0, null] } : version,
      suspendedAt: null,
      googleSubject: null,
      googleSignInOnly: { $ne: true },
      ownerSignupPending: { $ne: true },
      signupEmail: null,
    }, { $set: { googleSubject: link.subject } }, { new: true }).select("+sessionVersion");
  } catch (error) {
    if (duplicateKey(error)) return null;
    throw error;
  }
}

export const exchangeSocialCode = async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const { code, verifier, password } = req.body ?? {};
  if (!isChallenge(code) || !isChallenge(verifier) || (password !== undefined && (typeof password !== "string" || !password))) {
    return res.status(400).json({ message: "Start a new Google sign-in or enter your current password." });
  }

  const match = {
    codeHash: challenge(code),
    browserChallenge: challenge(verifier),
    expiresAt: { $gt: new Date() },
  };
  const handoff = await OAuthHandoff.findOneAndDelete({ ...match, googleLink: { $exists: password !== undefined } });
  if (!handoff && password === undefined && await OAuthHandoff.exists({ ...match, "googleLink.subject": { $exists: true } })) {
    return res.status(409).json({ code: "google-password-required", message: "Confirm your DocReshape password to connect Google." });
  }

  let user = handoff && await User.findById(handoff.userId)
    .select("+suspendedAt +sessionVersion +googleSubject +googleSignInOnly +ownerSignupPending +signupEmail");
  if (!handoff || !user || user.suspendedAt || (user.sessionVersion ?? 0) !== (handoff.sessionVersion ?? 0)) {
    return res.status(400).json({ message: "This sign-in request expired or the account is unavailable." });
  }
  if (handoff.googleLink) {
    user = await linkGoogleAccount(user, handoff.googleLink, password);
    if (!user) {
      return res.status(400).json({ message: "Could not connect Google. Check your password and start again." });
    }
  }

  res.json({
    token: generateToken(user._id.toString(), user.sessionVersion),
    user: await accountProfile(user),
  });
};
