import { model, Schema } from "mongoose";

export const feedbackTypes = ["complaint", "suggestion"] as const;
const feedbackSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true },
  name: { type: String, required: true },
  email: { type: String, required: true },
  type: { type: String, enum: feedbackTypes, required: true },
  message: { type: String, required: true, maxlength: 3000 },
}, { timestamps: { createdAt: true, updatedAt: false } });

feedbackSchema.index({ createdAt: -1, _id: -1 });
feedbackSchema.index({ type: 1, createdAt: -1, _id: -1 });

export default model("SupportFeedback", feedbackSchema);
