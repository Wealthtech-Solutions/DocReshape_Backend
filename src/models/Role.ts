import { model, Schema } from "mongoose";

export const roleKeys = ["user", "admin", "super_admin"] as const;
export type RoleKey = typeof roleKeys[number];

const roleSchema = new Schema({
  key: { type: String, enum: roleKeys, required: true, unique: true },
  bootstrapUserId: { type: Schema.Types.ObjectId, ref: "User" },
  lifetimeTeamMembers: { type: [Schema.Types.ObjectId], default: [] },
});

export default model("Role", roleSchema);
