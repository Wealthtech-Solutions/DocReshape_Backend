import { model, Schema } from "mongoose";

const auditSchema = new Schema({
  actorId: { type: Schema.Types.ObjectId, required: true },
  actorName: { type: String, required: true },
  targetId: { type: Schema.Types.ObjectId, required: true },
  targetName: { type: String, required: true },
  action: { type: String, enum: ["role", "status"], required: true },
  before: { type: String, required: true },
  after: { type: String, required: true },
  reason: String,
  createdAt: { type: Date, required: true },
});
auditSchema.index({ createdAt: -1, _id: -1 });

const promotionSchema = new Schema({
  _id: { type: Schema.Types.ObjectId, ref: "AdminAudit", required: true },
  targetId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  state: { type: String, enum: ["queued", "sending", "sent", "failed", "skipped"], required: true },
  attempts: { type: Number, required: true },
  nextAttemptAt: { type: Date, required: true },
  leaseId: String,
  leaseUntil: Date,
  sentAt: Date,
});
promotionSchema.index({ state: 1, nextAttemptAt: 1 });
promotionSchema.index({ state: 1, leaseUntil: 1 });

export const AdminAudit = model("AdminAudit", auditSchema);
export const PromotionEmail = model("PromotionEmail", promotionSchema);