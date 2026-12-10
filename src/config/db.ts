import mongoose from "mongoose";

let transactionsSupported = false;

export const supportsTransactions = () => transactionsSupported;

export async function detectTransactionSupport() {
  const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
  transactionsSupported = Boolean(hello.setName || hello.msg === "isdbgrid");
}

const connectDB = async () => {
  try {
    const uri = process.env.MONGO_DB_URL;
    if (!uri) throw new Error("MONGO_DB_URL is required.");
    await mongoose.connect(uri);
    await detectTransactionSupport();
    console.log("✅ MongoDB connected successfully");
  } catch (err) {
    console.error("❌ MongoDB connection failed", err);
    process.exit(1);
  }
};

export default connectDB;
