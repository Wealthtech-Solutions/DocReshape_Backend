import { randomUUID } from "node:crypto";
import { enterpriseSeatAllowance } from "../config/billing";
import { TeamEmail } from "../models/Billing";
import sendEmail, { emailAvailable } from "../utils/email";
import { docReshapeEmail, emailAppUrl } from "../utils/emailTemplate";

const retryAfter = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
const retentionMs = 30 * 86_400_000;

function deliveryFailure(error: unknown) {
  const result = error as { code?: unknown; responseCode?: unknown };
  const code = typeof result?.code === "string" && /^[A-Z0-9_]{1,32}$/.test(result.code) ? result.code : "DELIVERY_FAILED";
  return Number.isInteger(result?.responseCode) ? `${code} (${result.responseCode})` : code;
}

export async function deliverTeamEmail(now = new Date(), deliver = sendEmail) {
  const leaseId = randomUUID();
  const job = await TeamEmail.findOneAndUpdate({
    $or: [{ state: "queued", nextAttemptAt: { $lte: now } }, { state: "sending", leaseUntil: { $lte: now } }],
  }, {
    $set: { state: "sending", leaseId, leaseUntil: new Date(now.getTime() + 5 * 60_000) },
  }, { sort: { nextAttemptAt: 1, _id: 1 }, new: true }).lean();
  if (!job) return false;
  const claim = { _id: job._id, leaseId };
  const release = { leaseId: 1, leaseUntil: 1 };
  const expiry = new Date(now.getTime() + retentionMs);
  const added = job.action === "added";
  try {
    await deliver({
      to: job.to,
      ...docReshapeEmail({
        subject: added ? "You’ve been added to a DocReshape Enterprise team" : "Your DocReshape Enterprise team access was removed",
        title: added ? "Your Enterprise seat is ready" : "Your Enterprise team access ended",
        preview: added ? "Sign in to view your Enterprise conversion allowance." : "Your account is available through your usual sign-in.",
        paragraphs: [added
          ? `You’ve been added to a DocReshape Enterprise team. New seats start with ${enterpriseSeatAllowance.toLocaleString("en-NG")} conversions per period. Your owner can adjust your allowance, and you can see your current balance in DocReshape.`
          : "The Enterprise owner removed your seat. Sign in with your usual account to see your current plan. You can still open your encrypted History."],
        action: { label: added ? "Open DocReshape" : "View your account", url: emailAppUrl("/signin") },
      }),
    });
  } catch (error) {
    const delay = retryAfter[job.attempts];
    const lastError = deliveryFailure(error);
    console.warn("Enterprise team email delivery failed:", lastError);
    await TeamEmail.updateOne(claim, {
      $inc: { attempts: 1 }, $unset: release,
      $set: delay ? { state: "queued", nextAttemptAt: new Date(now.getTime() + delay), lastError } : { state: "failed", expireAt: expiry, lastError },
    });
    return true;
  }
  await TeamEmail.updateOne(claim, { $inc: { attempts: 1 }, $unset: { ...release, lastError: 1 }, $set: { state: "sent", expireAt: expiry } });
  return true;
}

export function startTeamEmails() {
  if (!emailAvailable()) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 10; i++) if (!await deliverTeamEmail()) break;
    } catch {
      console.error("Enterprise team email worker failed.");
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => { void tick(); }, 15_000).unref();
}
