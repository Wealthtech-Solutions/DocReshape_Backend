import { randomUUID } from "node:crypto";
import { PromotionEmail } from "../models/AdminActivity";
import Role from "../models/Role";
import User from "../models/User";
import sendEmail, { emailAvailable } from "../utils/email";
import { docReshapeEmail, emailAppUrl } from "../utils/emailTemplate";
import { adminEnabled } from "./accountRoles";

const retryAfter = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

export async function deliverPromotionEmail(now = new Date(), email = sendEmail) {
  const leaseId = randomUUID();
  const job = await PromotionEmail.findOneAndUpdate({
    $or: [
      { state: "queued", nextAttemptAt: { $lte: now } },
      { state: "sending", leaseUntil: { $lte: now } },
    ],
  }, { $set: { state: "sending", leaseId, leaseUntil: new Date(now.getTime() + 5 * 60_000) } }, {
    sort: { nextAttemptAt: 1 }, new: true,
  }).lean();
  if (!job) return false;

  const result = { _id: job._id, leaseId };
  const clearLease = { leaseId: 1, leaseUntil: 1 };
  const account = await User.findById(job.targetId).select("email roleId +suspendedAt").lean();
  const admin = await Role.findOne({ key: "admin" }).select("_id").lean();
  if (!account || account.suspendedAt || !admin || !account.roleId?.equals(admin._id)) {
    await PromotionEmail.updateOne(result, { $set: { state: "skipped" }, $unset: clearLease });
    return true;
  }

  try {
    await email({
      to: account.email,
      ...docReshapeEmail({
        subject: "You’re now a DocReshape admin",
        title: "Your admin access is ready",
        preview: "You can now open the DocReshape admin dashboard.",
        paragraphs: ["You’ve been given admin access to DocReshape. Sign in with your existing account to open the dashboard."],
        action: { label: "Open Admin dashboard", url: emailAppUrl("/admin") },
      }),
    });
  } catch {
    const delay = retryAfter[job.attempts];
    await PromotionEmail.updateOne(result, {
      $inc: { attempts: 1 },
      $set: delay ? { state: "queued", nextAttemptAt: new Date(now.getTime() + delay) } : { state: "failed" },
      $unset: clearLease,
    });
    return true;
  }
  await PromotionEmail.updateOne(result, {
    $inc: { attempts: 1 }, $set: { state: "sent", sentAt: new Date() }, $unset: clearLease,
  });
  return true;
}

export function startPromotionEmails() {
  if (!adminEnabled() || !emailAvailable()) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 10; i++) {
        if (!await deliverPromotionEmail()) break;
      }
    } catch {
      console.error("Admin promotion email worker failed.");
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => { void tick(); }, 15_000).unref();
}
