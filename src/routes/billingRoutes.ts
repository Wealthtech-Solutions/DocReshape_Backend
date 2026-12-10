import express, { Request, Response } from "express";
import auth from "../middleware/authMiddleware";
import User from "../models/User";
import { billingCurrency, billingPlans, checkoutAvailable, isPaidPlan } from "../config/billing";
import { addEnterpriseMember, enterpriseMembers, removeEnterpriseMember, updateEnterpriseMemberAllowance } from "../services/enterpriseTeam";
import { lifetimeEnterprise } from "../services/lifetimeEnterprise";
import { applyPaystackEvent, BillingError, confirmCheckout, manageBilling, startCheckout, validPaystackSignature } from "../services/paystackBilling";
import { completeLocalConversion, getEntitlement, getUsage, isDuplicateKey, validUserId } from "../services/quota";
import { completeDocumentLock, documentLocksRemaining } from "../services/lockQuota";

const router = express.Router();

function respondError(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json({ error: error.message });
  console.error("Billing request failed:", error instanceof Error ? error.name : "Unknown error");
  return res.status(500).json({ error: "Billing is temporarily unavailable." });
}

function requestUser(req: Request) {
  const id: unknown = (req as Request & { user?: string }).user;
  if (!validUserId(id)) throw new BillingError(401, "Sign in to manage billing.");
  return id;
}

router.get("/plans", (_req, res) => {
  res.json({ currency: billingCurrency, plans: Object.values(billingPlans).map((plan) => ({
    ...plan, checkoutAvailable: isPaidPlan(plan.id) && checkoutAvailable(plan.id),
  })) });
});

router.get("/account", auth, async (req, res) => {
  try {
    const userId = requestUser(req);
    const entitlement = await getEntitlement(userId);
    const { plan, period, subscription, teamRole, lifetime } = entitlement;
    const [usage, lockRemaining] = await Promise.all([getUsage(userId, entitlement), documentLocksRemaining(userId, entitlement)]);
    res.set("Cache-Control", "no-store");
    res.json({
      plan,
      currency: billingCurrency,
      status: lifetime ? "included" : plan.id !== "free" ? subscription?.status : subscription ? "expired" : "free",
      renewsAt: !lifetime && plan.id !== "free" && subscription?.status === "active" ? subscription.paidThrough : null,
      paidThrough: subscription?.paidThrough ?? null,
      periodEnd: period.end,
      checkoutAvailable: !lifetime && checkoutAvailable(),
      lifetime,
      canManageBilling: Boolean(subscription && teamRole !== "member" && checkoutAvailable(subscription.planId ?? "pro")),
      teamRole,
      lockRemaining,
      ...usage,
    });
  } catch (error) {
    respondError(res, error);
  }
});

router.post("/document-lock", auth, async (req, res) => {
  try {
    const userId = requestUser(req);
    const requestId = req.body?.requestId;
    if (typeof requestId !== "string" || !/^[a-f0-9]{32}$/i.test(requestId)) {
      throw new BillingError(400, "Invalid document lock request ID.");
    }
    const entitlement = await getEntitlement(userId);
    const { accepted, remaining } = await completeDocumentLock(userId, entitlement, requestId);
    res.set("Cache-Control", "no-store");
    res.status(accepted ? 200 : 429).json({ accepted, remaining });
  } catch (error) {
    respondError(res, error);
  }
});

router.post("/conversion", auth, async (req, res) => {
  try {
    const userId = requestUser(req);
    const requestId = req.body?.requestId;
    if (typeof requestId !== "string" || !/^[a-f0-9]{32}$/.test(requestId)) throw new BillingError(400, "Invalid conversion request ID.");
    const entitlement = await getEntitlement(userId);
    if (!await completeLocalConversion(userId, entitlement, requestId)) {
      throw new BillingError(429, "You’ve used your conversion allowance for this period.");
    }
    res.set("Cache-Control", "no-store");
    res.sendStatus(204);
  } catch (error) {
    respondError(res, error);
  }
});

router.post("/checkout", auth, async (req, res) => {
  try {
    const userId = requestUser(req);
    if ((await lifetimeEnterprise(userId))?.teamRole === "owner") {
      throw new BillingError(409, "Lifetime Enterprise is already active on your account.");
    }
    const planId = req.body?.planId ?? "pro";
    if (!isPaidPlan(planId)) throw new BillingError(400, "Choose Pro or Enterprise.");
    const user = await User.findById(userId).select("email").lean();
    if (!user?.email) throw new BillingError(404, "Account not found.");
    res.set("Cache-Control", "no-store");
    res.json(await startCheckout(userId, user.email, planId));
  } catch (error) {
    respondError(res, error);
  }
});

router.get("/team", auth, async (req, res) => {
  try {
    const team = await enterpriseMembers(requestUser(req));
    res.set("Cache-Control", "no-store");
    res.json(team);
  } catch (error) {
    respondError(res, error);
  }
});

router.post("/team", auth, async (req, res) => {
  try {
    const member = await addEnterpriseMember(requestUser(req), req.body?.email);
    res.set("Cache-Control", "no-store");
    res.json({ member });
  } catch (error) {
    respondError(res, isDuplicateKey(error) ? new BillingError(409, "This account already belongs to another team.") : error);
  }
});

router.delete("/team/:id", auth, async (req, res) => {
  try {
    if (!validUserId(req.params.id)) throw new BillingError(400, "Invalid team member.");
    await removeEnterpriseMember(requestUser(req), req.params.id);
    res.sendStatus(204);
  } catch (error) {
    respondError(res, error);
  }
});

router.patch("/team/:id/allowance", auth, async (req, res) => {
  try {
    if (!validUserId(req.params.id)) throw new BillingError(400, "Invalid team member.");
    await updateEnterpriseMemberAllowance(requestUser(req), req.params.id, req.body?.allowance);
    res.set("Cache-Control", "no-store");
    res.sendStatus(204);
  } catch (error) {
    respondError(res, error);
  }
});

router.post("/confirm", auth, async (req, res) => {
  try {
    const userId = requestUser(req);
    const reference = req.body?.reference;
    if (typeof reference !== "string" || !/^duc-[a-f0-9-]{36}$/i.test(reference)) {
      throw new BillingError(400, "Invalid checkout reference.");
    }
    const status = await confirmCheckout(reference, userId);
    if (status === "unknown") throw new BillingError(404, "Checkout not found for your account.");
    res.set("Cache-Control", "no-store");
    res.json({ status });
  } catch (error) {
    respondError(res, error);
  }
});

router.post("/manage", auth, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await manageBilling(requestUser(req)));
  } catch (error) {
    respondError(res, error);
  }
});

export async function paystackWebhook(req: Request, res: Response) {
  if (!Buffer.isBuffer(req.body) || !validPaystackSignature(req.body, req.get("x-paystack-signature"), req.get("paystack-signature"))) {
    return res.sendStatus(401);
  }
  try {
    const event = JSON.parse(req.body.toString("utf8"));
    if (!event || typeof event.event !== "string") return res.sendStatus(400);
    await applyPaystackEvent(event);
    res.sendStatus(200);
  } catch (error) {
    if (error instanceof SyntaxError) return res.sendStatus(400);
    respondError(res, error);
  }
}

export default router;
