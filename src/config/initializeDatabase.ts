import mongoose from "mongoose";
import User from "../models/User";
import { adminEnabled, configuredSuperAdminEmail, migrateAccountRoles, seedRoles } from "../services/accountRoles";
import { finishVerifiedOwnerSetup } from "../services/ownerVerification";

export async function initializeDatabase() {
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  if (!adminEnabled()) return;

  await seedRoles();
  await migrateAccountRoles();

  const email = configuredSuperAdminEmail();
  if (!email) return;
  const user = await User.findOne({
    email, ownerEmailVerified: true, ownerSignupPending: { $ne: true },
    "signupEmail.id": { $exists: false }, suspendedAt: null,
  }).collation({ locale: "en", strength: 2 }).select("+ownerEmailVerified +sessionVersion");
  if (user) await finishVerifiedOwnerSetup(user);
}