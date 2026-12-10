import mongoose, { Document, Schema } from "mongoose";

export interface IPasswordResetToken extends Document {
  userId: mongoose.Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  used: boolean;
  activationEmail?: string;
  issuedForEmail?: string;
  sessionVersion?: number;
  challengeId?: string;
  attempts?: number;
  sentAt?: Date;
}

const passwordResetTokenSchema = new Schema<IPasswordResetToken>({
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
  used: { type: Boolean, default: false },
  activationEmail: String,
  issuedForEmail: String,
  sessionVersion: Number,
  challengeId: String,
  attempts: Number,
  sentAt: Date,
});

// Automatically remove expired tokens
passwordResetTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
passwordResetTokenSchema.index({ userId: 1 }, {
  unique: true, partialFilterExpression: { challengeId: { $exists: true } },
});
passwordResetTokenSchema.index({ challengeId: 1 }, { sparse: true });

export default mongoose.model<IPasswordResetToken>(
  "PasswordResetToken",
  passwordResetTokenSchema
);
