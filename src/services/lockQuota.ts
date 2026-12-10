import { DocumentLock } from "../models/Billing";
import { isDuplicateKey, type Entitlement } from "./quota";

function periodKey(userId: string, entitlement: Entitlement) {
  return `${userId}:${entitlement.period.start.toISOString()}`;
}

export async function documentLocksRemaining(userId: string, entitlement: Entitlement) {
  if (entitlement.plan.documentLocks === null) return null;
  return await DocumentLock.exists({ _id: periodKey(userId, entitlement) }) ? 0 : entitlement.plan.documentLocks;
}

export async function completeDocumentLock(userId: string, entitlement: Entitlement, requestId: string) {
  if (entitlement.plan.documentLocks === null) return { accepted: true, remaining: null };
  const _id = periodKey(userId, entitlement);
  try {
    await DocumentLock.create({ _id, requestId, expiresAt: entitlement.period.end });
    return { accepted: true, remaining: 0 };
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    const existing = await DocumentLock.findById(_id).select("requestId").lean();
    return { accepted: existing?.requestId === requestId, remaining: 0 };
  }
}
