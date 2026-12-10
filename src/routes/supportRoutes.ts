import { json, Router, type ErrorRequestHandler } from "express";
import auth, { type AuthenticatedRequest } from "../middleware/authMiddleware";
import User from "../models/User";
import SupportFeedback from "../models/SupportFeedback";

const router = Router();
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.post("/feedback", auth, json({ limit: "24kb" }), async (req, res) => {
  const { type, message } = req.body ?? {};
  const text = typeof message === "string" ? message.trim() : "";
  if ((type !== "complaint" && type !== "suggestion") || !text || text.length > 3000) {
    return res.status(400).json({ error: "Choose a feedback type and enter a message up to 3,000 characters." });
  }

  const session = req as AuthenticatedRequest;
  const version = session.accountSessionVersion;
  const account = await User.findOne({
    _id: session.user, suspendedAt: null, ownerSignupPending: { $ne: true },
    "signupEmail.id": { $exists: false }, sessionVersion: version === 0 ? { $in: [0, null] } : version,
  }).select("name email").lean();
  if (!account) return res.status(401).json({ error: "Your session has ended. Sign in again." });
  await SupportFeedback.create({ userId: account._id, name: account.name, email: account.email, type, message: text });
  res.sendStatus(201);
});

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error?.type === "entity.too.large" || error?.type === "entity.parse.failed") {
    res.status(error.type === "entity.too.large" ? 413 : 400).json({ error: "Invalid or oversized feedback message." });
    return;
  }
  console.error("Support submission failed:", error instanceof Error ? error.name : "Unknown error");
  res.status(500).json({ error: "Couldn’t send your message. Try again." });
};
router.use(handleError);

export default router;
