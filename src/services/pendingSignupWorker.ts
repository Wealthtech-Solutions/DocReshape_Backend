import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Types } from "mongoose";
import { Subscription } from "../models/Billing";
import PasswordResetToken from "../models/PasswordResetToken";
import Role from "../models/Role";
import User from "../models/User";
import sendEmail, { emailAvailable } from "../utils/email";
import { docReshapeEmail, emailAppUrl } from "../utils/emailTemplate";
import { AdminError } from "./adminDirectory";
import { currentPendingSignup, pendingRetentionMs, pendingSignupFilter, reminderIntervalMs } from "./pendingSignupPolicy";

const leaseMs = 5 * 60 * 1000;
const retryMs = 30 * 60 * 1000;

function reminderSignature(userId: string) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("Signup reminder signing key is unavailable.");
  return createHmac("sha256", secret).update("stop-signup-reminders:" + userId).digest("hex");
}

export async function stopPendingReminders(token: unknown) {
  if (typeof token !== "string" || !/^[a-f0-9]{24}\.[a-f0-9]{64}$/.test(token)) return false;
  const [userId, received] = token.split(".");
  if (!timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(reminderSignature(userId), "hex"))) return false;
  await User.updateOne({ _id: userId, ...pendingSignupFilter }, {
    $set: { "pendingFollowup.remindersStoppedAt": new Date() },
  });
  return true;
}

export async function sendPendingReminder(now = new Date(), deliver = sendEmail) {
  const leaseId = randomUUID();
  const eligible = { ...currentPendingSignup(now), suspendedAt: null, "pendingFollowup.remindersStoppedAt": null };
  const account = await User.findOneAndUpdate({
    $and: [
      eligible,
      { $or: [
        { "pendingFollowup.nextReminderAt": { $lte: now } },
        { "pendingFollowup.nextReminderAt": null, createdAt: { $lte: new Date(now.getTime() - reminderIntervalMs) } },
      ] },
      { $or: [{ "pendingFollowup.leaseUntil": null }, { "pendingFollowup.leaseUntil": { $lte: now } }] },
    ],
  }, { $set: {
    "pendingFollowup.leaseId": leaseId, "pendingFollowup.leaseUntil": new Date(now.getTime() + leaseMs),
  } }, { sort: { "pendingFollowup.nextReminderAt": 1, createdAt: 1 } }).select("email").lean();
  if (!account) return false;

  const claimed = { ...eligible, _id: account._id, "pendingFollowup.leaseId": leaseId };
  const clearLease = { "pendingFollowup.leaseId": 1, "pendingFollowup.leaseUntil": 1 };
  if (!await User.exists(claimed)) return true;
  try {
    await deliver({
      to: account.email,
      ...docReshapeEmail({
        subject: "Finish setting up your DocReshape account",
        title: "Finish verifying your email",
        preview: "Your DocReshape account is waiting for email verification.",
        paragraphs: ["Sign in to finish setting up your DocReshape account. You can request a fresh verification code on the next screen."],
        action: { label: "Finish setup", url: emailAppUrl("/signin") },
        note: "Pending accounts are removed after 60 days.",
        preference: { label: "Stop these reminders", url: emailAppUrl(`/verify-email#stop=${account._id}.${reminderSignature(String(account._id))}`) },
      }),
    });
  } catch {
    await User.updateOne(claimed, {
      $set: { "pendingFollowup.reminderStatus": "failed", "pendingFollowup.nextReminderAt": new Date(now.getTime() + retryMs) },
      $unset: clearLease,
    });
    return true;
  }
  await User.updateOne(claimed, {
    $set: {
      "pendingFollowup.lastReminderAt": now, "pendingFollowup.reminderStatus": "sent",
      "pendingFollowup.nextReminderAt": new Date(now.getTime() + reminderIntervalMs),
    },
    $inc: { "pendingFollowup.remindersSent": 1 }, $unset: clearLease,
  });
  return true;
}

export async function purgeExpiredSignups(now = new Date()) {
  const userRole = await Role.findOne({ key: "user" }).select("_id").lean();
  const eligible = {
    ...pendingSignupFilter,
    createdAt: { $lte: new Date(now.getTime() - pendingRetentionMs) },
    roleId: { $in: userRole ? [userRole._id, null] : [null] },
  };
  const expired = await User.find(eligible).select("_id").sort({ createdAt: 1 }).limit(100).lean();
  let removed = 0;
  for (const { _id } of expired) {
    if (await Subscription.exists({ _id })) continue;
    const deleted = await User.deleteOne({ _id, ...eligible });
    if (deleted.deletedCount) {
      removed++;
      await PasswordResetToken.deleteMany({ userId: _id });
      await Subscription.updateMany({ teamMembers: _id }, { $pull: { teamMembers: _id } });
    }
  }
  return removed;
}

export async function mailPendingUser(id: Types.ObjectId, actorId: string, subject: unknown, message: unknown, deliver = sendEmail) {
  if (typeof subject !== "string" || !subject.trim() || subject.length > 120 || /[\r\n]/.test(subject) ||
      typeof message !== "string" || !message.trim() || message.length > 1500) {
    throw new AdminError(400, "Enter a subject up to 120 characters and a message up to 1,500 characters.");
  }
  if (!emailAvailable()) throw new AdminError(503, "Email sending is currently unavailable.");
  const actor = await User.findById(actorId).select("name").lean();
  const now = new Date();
  const pending = { _id: id, ...currentPendingSignup(now), suspendedAt: null };
  const account = await User.findOneAndUpdate({
    $and: [pending, { $or: [
      { "pendingFollowup.lastAdminEmailAt": null },
      { "pendingFollowup.lastAdminEmailAt": { $lte: new Date(now.getTime() - 60_000) } },
    ] }, { $or: [
      { "pendingFollowup.lastAdminEmailStatus": { $ne: "sending" } },
      { "pendingFollowup.lastAdminEmailAt": { $lte: new Date(now.getTime() - leaseMs) } },
    ] }],
  }, { $set: {
    "pendingFollowup.lastAdminEmailAt": now,
    "pendingFollowup.lastAdminEmailBy": actor?.name ?? "Admin",
    "pendingFollowup.lastAdminEmailStatus": "sending",
  } }).select("email").lean();
  if (!account) {
    if (!await User.exists(pending)) throw new AdminError(409, "This signup is no longer available for email.");
    throw new AdminError(429, "Wait one minute before emailing this user again.");
  }
  const delivery = { ...pending, "pendingFollowup.lastAdminEmailAt": now };
  if (!await User.exists(delivery)) throw new AdminError(409, "This signup is no longer pending.");
  try {
    const title = subject.trim();
    await deliver({
      to: account.email,
      ...docReshapeEmail({
        subject: title,
        title,
        preview: "A message from the DocReshape team about your account.",
        paragraphs: message.trim().split(/\r?\n[ \t]*(?:\r?\n)+/),
      }),
    });
  } catch {
    await User.updateOne(delivery, { $set: { "pendingFollowup.lastAdminEmailStatus": "failed" } });
    throw new AdminError(502, "The email could not be sent.");
  }
  await User.updateOne(delivery, { $set: { "pendingFollowup.lastAdminEmailStatus": "sent" } });
}

export function startPendingSignupWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await purgeExpiredSignups();
      if (emailAvailable()) {
        for (let i = 0; i < 20; i++) {
          if (!await sendPendingReminder()) break;
        }
      }
    } catch {
      console.error("Pending signup worker failed.");
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => { void tick(); }, 60_000).unref();
}
