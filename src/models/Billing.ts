import { model, Schema } from "mongoose";

const checkoutSchema = new Schema({
  _id: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  email: { type: String, required: true },
  amount: { type: Number, required: true },
  planCode: { type: String, required: true },
  planId: { type: String, enum: ["pro", "enterprise"] as const, default: "pro" },
  state: { type: String, enum: ["pending", "confirmed", "abandoned"], required: true },
  url: String,
  initializationId: String,
  initializationUntil: Date,
}, { timestamps: true });
checkoutSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { state: "pending" } });

const subscriptionSchema = new Schema({
  _id: { type: Schema.Types.ObjectId, required: true },
  customerCode: { type: String, required: true },
  subscriptionCode: { type: String, required: true, unique: true },
  planCode: { type: String, required: true },
  planId: { type: String, enum: ["pro", "enterprise"] as const, default: "pro" },
  teamMembers: { type: [Schema.Types.ObjectId], default: [] },
  amount: { type: Number, required: true },
  periodStart: { type: Date, required: true },
  paidThrough: { type: Date, required: true },
  lastReference: { type: String, required: true },
  status: { type: String, enum: ["active", "past_due", "canceling"], required: true },
}, { timestamps: true });
subscriptionSchema.index({ teamMembers: 1 }, { unique: true, partialFilterExpression: { "teamMembers.0": { $exists: true } } });

const paymentSchema = new Schema({
  _id: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  subscriptionCode: { type: String, required: true },
  paidAt: { type: Date, required: true },
  amount: { type: Number, min: 1, validate: Number.isSafeInteger },
  planId: { type: String, enum: ["pro", "enterprise"] as const },
  currency: { type: String, enum: ["NGN"] },
}, { timestamps: true });
paymentSchema.index({ paidAt: 1 });

const usageSchema = new Schema({
  _id: { type: String, required: true },
  completed: { type: Number, required: true },
  localRequests: { type: [String], default: [] },
  conversionReceipts: { type: [String], default: undefined },
  enterpriseMembers: { type: [String], default: undefined },
  enterpriseUsed: { type: Map, of: Number },
  enterpriseAllowances: { type: Map, of: Number },
  reservations: { type: [new Schema({
    id: { type: String, required: true },
    requestId: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  }, { _id: false })], default: [] },
  periodEnd: { type: Date, required: true },
});

// New receipts are unique across billing periods. Older receipts remain readable.
usageSchema.index({ conversionReceipts: 1 }, { unique: true, sparse: true });
usageSchema.index({ localRequests: 1 }, { partialFilterExpression: { "localRequests.0": { $exists: true } } });

const documentLockSchema = new Schema({
  _id: { type: String, required: true },
  requestId: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

const teamEmailSchema = new Schema({
  to: { type: String, required: true },
  action: { type: String, enum: ["added", "removed"] as const, required: true },
  state: { type: String, enum: ["queued", "sending", "sent", "failed"] as const, required: true },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, required: true },
  leaseId: String,
  leaseUntil: Date,
  lastError: String,
  expireAt: { type: Date, expires: 0 },
});
teamEmailSchema.index({ state: 1, nextAttemptAt: 1 });
teamEmailSchema.index({ state: 1, leaseUntil: 1 });

export const Checkout = model("BillingCheckout", checkoutSchema);
export const Subscription = model("BillingSubscription", subscriptionSchema);
export const Payment = model("BillingPayment", paymentSchema);
export const Usage = model("ConversionUsage", usageSchema);
export const DocumentLock = model("DocumentLock", documentLockSchema);
export const TeamEmail = model("EnterpriseTeamEmail", teamEmailSchema);
