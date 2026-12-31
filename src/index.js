import questionRoutes from './routes/questions.js';
import {startQuestionSheetSync} from './services/questionSheetSync.js';
import {startInterviewSheetSync} from './services/interviewSheetSync.js';
import pushRoutes, {startWebPushWorker} from './routes/webPush.js';
import "dotenv/config";
import {startSupportNotificationWorker} from "./services/supportNotifications.js";
import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import path from "path";
import interviewNotificationRoutes from "./routes/interviewNotifications.js";
import bookingRequestRoutes from "./routes/bookingRequests.js";
import authRoutes from "./routes/auth.js";
import interviewRoutes from "./routes/interviews.js";
import adminRoutes from "./routes/admin.js";
import googleSheetRoutes from "./routes/googleSheet.js";

import { securityHeaders, sanitizeNoSql, createRateLimiter } from "./middleware/security.js";

if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is required");
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(securityHeaders);
const allowedOrigins = [
  "http://localhost:5173",
  "https://smarthire-amber.vercel.app",
  "https://smarthire.nexusctc.com"
];

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    exposedHeaders: ["Content-Disposition"],
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));
app.use(sanitizeNoSql);

const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Too many authentication attempts. Please try again in a few minutes.",
});
app.use("/api/auth/login", authLimiter);
app.use("/api/auth/register", authLimiter);
app.use("/api/auth/forgot-password", authLimiter);
app.use("/api/auth/reset-password", authLimiter);

// SEC-01: Unauthenticated static /uploads route removed.
// Candidate documents are now served only via authenticated /api/interviews/:id/(resume|introduction).
const apiRouter = express.Router();
apiRouter.get("/health", (_, res) => res.json({ status: "ok" }));
apiRouter.use("/questions", questionRoutes);
apiRouter.use("/web-push", pushRoutes);
apiRouter.use("/booking-requests", bookingRequestRoutes);
apiRouter.use("/interview-notifications", interviewNotificationRoutes);
apiRouter.use("/auth", authRoutes);
apiRouter.use("/interviews", interviewRoutes);
apiRouter.use("/admin", adminRoutes);
apiRouter.use("/google-sheet", googleSheetRoutes);
// API-01: Versioned /api/v1 mount alongside backward-compatible /api mount.
app.use("/api/v1", apiRouter);
app.use("/api", apiRouter);
app.use((err, req, res, next) => {
  console.error(err);
  if (err.name === "ValidationError")
    return res.status(400).json({
      message: Object.values(err.errors)
        .map((e) => e.message)
        .join(", "),
    });
  res
    .status(err.status || 500)
    .json({ message: err.message || "Server error" });
});

mongoose
  .connect(process.env.MONGO_URI)
  .then(() => {
    console.log(`✅ MongoDB Connected Successfully`);
    console.log(`📂 Database: ${mongoose.connection.name}`);

    app.listen(process.env.PORT || 5000, () => {
      startSupportNotificationWorker();
      startWebPushWorker();
      startQuestionSheetSync();
      startInterviewSheetSync();
      console.log(`🚀 API running on port ${process.env.PORT || 5000}`);
    });
  })
  .catch((e) => {
    console.error("❌ Database connection failed:", e.message);
    process.exit(1);
  });
