import { Schema, model } from "mongoose";

const handoffSchema = new Schema({
  codeHash: { type: String, required: true, unique: true },
  browserChallenge: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, required: true, ref: "User" },
  sessionVersion: { type: Number, default: 0 },
  googleLink: new Schema({
    subject: { type: String, required: true },
    email: { type: String, required: true },
  }, { _id: false }),
  expiresAt: { type: Date, required: true, expires: 0 },
});

export default model("OAuthHandoff", handoffSchema);
