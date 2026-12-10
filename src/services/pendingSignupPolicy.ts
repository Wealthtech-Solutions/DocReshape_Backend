export const reminderIntervalMs = 12 * 60 * 60 * 1000;
export const pendingRetentionMs = 60 * 24 * 60 * 60 * 1000;

export const pendingSignupFilter = {
  emailVerifiedAt: null,
  $or: [{ "signupEmail.id": { $exists: true } }, { ownerSignupPending: true }],
};

export const currentPendingSignup = (now = new Date()) => ({
  ...pendingSignupFilter,
  createdAt: { $gt: new Date(now.getTime() - pendingRetentionMs) },
});