import "dotenv/config";
import express from "express";
import http from "http";
import cors from "cors";

import connectDB from "./config/db";
import { initializeDatabase } from "./config/initializeDatabase";
import authRoutes from "./routes/authRoutes";
import conversionRoutes from "./routes/fileRoutes";
import billingRoutes, { paystackWebhook } from "./routes/billingRoutes";
import vaultRoutes from "./routes/vaultRoutes";
import adminRoutes from "./routes/adminRoutes";
import supportRoutes from "./routes/supportRoutes";
import { startPromotionEmails } from "./services/promotionEmail";
import { startTeamEmails } from "./services/teamEmails";
import { startPendingSignupWorker } from "./services/pendingSignupWorker";

const port = Number(process.env.PORT || 8000);

const app = express();
const server = http.createServer(app);

// ✅ Middleware
app.use(cors());
app.post("/ducconverter/billing/webhook", express.raw({ type: "application/json", limit: "256kb" }), paystackWebhook);
app.use("/ducconverter/vault", vaultRoutes);
app.use("/ducconverter/admin", adminRoutes);
app.use("/ducconverter/support", supportRoutes);
app.use(express.json());

// ✅ Routes
app.use("/ducconverter/auth", authRoutes);
app.use("/duc/conversion", conversionRoutes);
app.use("/ducconverter/billing", billingRoutes);

// ✅ Fallback route
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

// ✅ Start server after DB connection
(async function startServer() {
  try {
    await connectDB();
    await initializeDatabase();
    startPromotionEmails();
    startTeamEmails();
    startPendingSignupWorker();
    server.listen(port, () => console.log(`🚀 Server running on port ${port}`));
  } catch (error) {
    console.error("❌ Could not start DocReshape:", error instanceof Error ? error.message : "Unknown error");
    process.exit(1);
  }
})();

// ✅ Graceful shutdown for production
process.on("SIGINT", async () => {
  console.log("🛑 Shutting down gracefully...");
  server.close(() => {
    console.log("✅ Closed out remaining connections.");
    process.exit(0);
  });
});
