import { model, Schema } from "mongoose";

const box = new Schema({ iv: { type: String, required: true }, data: { type: String, required: true } }, { _id: false });
const passwordBox = new Schema({
  iv: { type: String, required: true }, data: { type: String, required: true }, salt: { type: String, required: true },
}, { _id: false });
const vaultFile = new Schema({
  id: { type: String, required: true },
  details: { type: box, required: true },
  file: { type: box, required: true },
  bytes: { type: Number, required: true },
}, { _id: false });
const passwordChallenge = new Schema({
  id: { type: String, required: true },
  purpose: { type: String, enum: ["password", "erase"] },
  codeHash: { type: String, required: true },
  sessionHash: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, required: true },
}, { _id: false });

const vaultSchema = new Schema({
  _id: { type: Schema.Types.ObjectId, required: true },
  version: { type: Number, required: true },
  revision: { type: Number, default: 0 },
  password: { type: passwordBox, required: true },
  recovery: { type: box, required: true },
  verificationEmail: { type: String, select: false },
  passwordChallenge: { type: passwordChallenge, select: false },
  passwordCodeSentAt: { type: Date, select: false },
  passwordCodeWindowStart: { type: Date, select: false },
  passwordCodeWindowCount: { type: Number, select: false },
  entries: { type: [vaultFile], default: [] },
  bytes: { type: Number, default: 0 },
});

export default model("PrivateVault", vaultSchema);
