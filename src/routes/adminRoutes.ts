import { json, Router, type NextFunction, type Request, type Response } from "express";
import auth, { AuthenticatedRequest } from "../middleware/authMiddleware";
import { adminAccess, adminChangesAvailable, adminEnabled } from "../services/accountRoles";
import { accessChange, changeAccount, roleChange } from "../services/adminActions";
import { AdminError, adminId, audit, overview, pendingUsers, subscriptions, supportFeedback, userDetails, users } from "../services/adminDirectory";
import { mailPendingUser } from "../services/pendingSignupWorker";
import { revenue } from "../services/adminRevenue";

const router = Router();
router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  if (!adminEnabled()) return res.status(404).json({ error: "Admin is unavailable." });
  next();
});
router.use(auth, async (req, res, next) => {
  const role = await adminAccess((req as AuthenticatedRequest).accountRoleId);
  if (!role) return res.status(403).json({ error: "Admin access required." });
  res.locals.adminRole = role;
  next();
});
router.use(json({ limit: "8kb" }));

function requireSuperAdmin(_req: Request, res: Response, next: NextFunction) {
  if (res.locals.adminRole !== "super_admin") throw new AdminError(403, "Super admin access required.");
  next();
}

router.get("/overview", async (_req, res) => { res.json(await overview()); });
router.get("/revenue", requireSuperAdmin, async (req, res) => { res.json(await revenue(req.query.days)); });
router.get("/users", async (req, res) => {
  res.json({ ...await users(req.query), accountChangesAvailable: adminChangesAvailable() });
});
router.get("/pending-users", async (req, res) => { res.json(await pendingUsers(req.query)); });
router.post("/pending-users/:id/email", async (req, res) => {
  await mailPendingUser(adminId(req.params.id), (req as AuthenticatedRequest<{ id: string }>).user, req.body?.subject, req.body?.message);
  res.sendStatus(204);
});
router.get("/users/:id", async (req, res) => {
  res.json({ ...await userDetails(adminId(req.params.id)), accountChangesAvailable: adminChangesAvailable() });
});
router.get("/subscriptions", async (req, res) => { res.json(await subscriptions(req.query)); });
router.get("/feedback", async (req, res) => { res.json(await supportFeedback(req.query)); });
router.get("/audit", requireSuperAdmin, async (req, res) => {
  res.json(await audit(req.query));
});
router.patch("/users/:id/role", requireSuperAdmin, async (req, res) => {
  res.json(await changeAccount(req as AuthenticatedRequest<{ id: string }>, adminId(req.params.id), roleChange(req.body?.role)));
});
router.patch("/users/:id/status", async (req, res) => {
  res.json(await changeAccount(req as AuthenticatedRequest<{ id: string }>, adminId(req.params.id), accessChange(req.body?.status, req.body?.reason)));
});

router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof AdminError) return res.status(error.status).json({ error: error.message });
  const status = (error as { status?: number } | null)?.status;
  if (status === 400 || status === 413) return res.status(status).json({ error: "Invalid request body." });
  console.error("Admin request failed:", error instanceof Error ? error.name : "Unknown error");
  res.status(500).json({ error: "Admin is temporarily unavailable." });
});
export default router;
