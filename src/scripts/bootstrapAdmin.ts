import "dotenv/config";
import mongoose, { Types } from "mongoose";
import connectDB, { supportsTransactions } from "../config/db";
import { AdminAudit, PromotionEmail } from "../models/AdminActivity";
import Role from "../models/Role";
import User from "../models/User";
import { migrateAccountRoles, seedRoles } from "../services/accountRoles";
import { pendingSignupFilter } from "../services/pendingSignupPolicy";

async function main() {
  const id = process.argv[2];
  if (!id || !/^[a-f0-9]{24}$/i.test(id)) throw new Error("Supply the existing super admin account’s MongoDB user ID.");
  await connectDB();
  if (!supportsTransactions()) throw new Error("Admin setup needs a MongoDB replica set or sharded cluster.");
  await seedRoles();
  await Promise.all([AdminAudit.createCollection(), PromotionEmail.createCollection()]);
  const accountId = new Types.ObjectId(id);
  await mongoose.connection.transaction(async (session) => {
    const superAdmin = await Role.findOneAndUpdate({
      key: "super_admin", $or: [{ bootstrapUserId: { $exists: false } }, { bootstrapUserId: accountId }],
    }, { $set: { bootstrapUserId: accountId } }, { new: true, session });
    if (!superAdmin) throw new Error("A different super admin has already been configured.");

    const target = await User.findOneAndUpdate({ _id: accountId, suspendedAt: null, $nor: [pendingSignupFilter] }, {
      $set: { roleId: superAdmin._id }, $unset: { role: 1 },
    }, { session, strict: false });
    if (!target) throw new Error("The super admin account must exist and be active.");
    await migrateAccountRoles(session);
  });
  console.log("Admin roles initialized and existing accounts migrated.");
}

void main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
