import mongoose, { Schema, Document } from "mongoose";

interface SignupEmailChallenge {
  id: string;
  codeHash?: string;
  attempts?: number;
  expiresAt?: Date;
  sentAt?: Date;
}

interface PendingFollowup {
  lastSignupAt?: Date;
  ownerCodeSentAt?: Date;
  nextReminderAt?: Date;
  lastReminderAt?: Date;
  remindersSent?: number;
  remindersStoppedAt?: Date;
  reminderStatus?: "sent" | "failed";
  leaseId?: string;
  leaseUntil?: Date;
  lastAdminEmailAt?: Date;
  lastAdminEmailBy?: string;
  lastAdminEmailStatus?: "sending" | "sent" | "failed";
}

export interface IUser extends Document {
  _id: mongoose.Types.ObjectId;
  name: string;
  email: string;
  emailVerifiedAt?: Date;
  signupEmail?: SignupEmailChallenge;
  pendingFollowup?: PendingFollowup;
  password: string;
  googleSubject?: string;
  googleSignInOnly?: boolean;
  ownerEmailVerified?: boolean;
  ownerSignupPending?: boolean;
  appleSubject?: string;
  avatar?: string;
  country?: string;
  plan?: string;
  roleId?: mongoose.Types.ObjectId;
  suspendedAt?: Date | null;
  sessionVersion?: number;
  adminRevision?: number;
  teamAssignmentRevision?: number;
  conversionsThisMonth?: number;
  totalConversions?: number;
  createdAt: Date;
}

const userSchema = new Schema<IUser>(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    emailVerifiedAt: Date,
    signupEmail: {
      type: new Schema<SignupEmailChallenge>({
        id: { type: String, required: true },
        codeHash: String,
        attempts: Number,
        expiresAt: Date,
        sentAt: Date,
      }, { _id: false }),
      select: false,
    },
    pendingFollowup: {
      type: new Schema<PendingFollowup>({
        lastSignupAt: Date, ownerCodeSentAt: Date, nextReminderAt: Date, lastReminderAt: Date,
        remindersSent: Number, remindersStoppedAt: Date, reminderStatus: String,
        leaseId: String, leaseUntil: Date, lastAdminEmailAt: Date, lastAdminEmailBy: String, lastAdminEmailStatus: String,
      }, { _id: false }),
      select: false,
    },
    password: { type: String, required: true },
    googleSubject: { type: String, unique: true, sparse: true, select: false },
    googleSignInOnly: { type: Boolean, select: false },
    ownerEmailVerified: { type: Boolean, select: false },
    ownerSignupPending: { type: Boolean, select: false },
    appleSubject: { type: String, unique: true, sparse: true, select: false },
    avatar: { type: String, default: "" },
    country: { type: String, default: "" },
    roleId: { type: Schema.Types.ObjectId, ref: "Role", index: true },
    suspendedAt: { type: Date, default: null, select: false },
    sessionVersion: { type: Number, default: 0, select: false },
    adminRevision: { type: Number, select: false },
    teamAssignmentRevision: { type: Number, select: false },
    plan: { type: String, default: "free" },
    conversionsThisMonth: { type: Number, default: 0 },
    totalConversions: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

userSchema.index({ createdAt: -1, _id: -1 });
userSchema.index({ "signupEmail.id": 1 }, { unique: true, sparse: true });
userSchema.index({ "pendingFollowup.nextReminderAt": 1, createdAt: 1, _id: 1 }, {
  name: "pending_signup_reminder_schedule",
  partialFilterExpression: { "pendingFollowup.nextReminderAt": { $exists: true } },
});

export default mongoose.model<IUser>("User", userSchema);
