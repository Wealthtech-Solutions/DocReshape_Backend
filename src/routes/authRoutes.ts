import express from "express";
import * as authController from "../controllers/authController";
import auth from "../middleware/authMiddleware";
import { exchangeSocialCode, finishSocialAuth, startSocialAuth } from "../controllers/socialAuthController";
import { stopPendingReminders } from "../services/pendingSignupWorker";

const router = express.Router();

router.post("/signup", authController.signup);
router.post("/signup/resend", authController.resendSignupVerification);
router.post("/signup/verify", authController.verifySignup);
router.post("/signup/reminders/stop", async (req, res) => {
  if (!await stopPendingReminders(req.body?.token)) {
    return res.status(400).json({ message: "This reminder link is invalid." });
  }
  res.sendStatus(204);
});
router.get("/oauth/:provider/start", startSocialAuth);
router.get("/oauth/:provider/callback", finishSocialAuth);
router.post("/oauth/:provider/callback", express.urlencoded({ extended: false, limit: "16kb" }), finishSocialAuth);
router.post("/oauth/exchange", exchangeSocialCode);
router.post("/login", authController.login);
router.post("/forgot-password", authController.forgotPassword);
router.post("/reset-password", authController.resetPassword);

// Protected routes
router.get("/user", auth, authController.getUser);
router.put("/update", auth, authController.updateUser);
router.put("/update/:id", auth, authController.updateUser);
router.post("/logout", auth, authController.logout);
router.post("/change-password", auth, authController.changePassword);

export = router;
