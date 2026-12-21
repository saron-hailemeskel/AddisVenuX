const express = require("express");
const { sendSuccess } = require("../utils/response");
const authRoutes = require("./auth.routes");
const organizationRoutes = require("./organization.routes");
const eventRoutes = require("./event.routes");
const orderRoutes = require("./order.routes");
const ticketRoutes = require("./ticket.routes");
const paymentRoutes = require("./payment.routes");
const webhookRoutes = require("./webhook.routes");

const router = express.Router();

/**
 * Health check endpoint
 * GET /api/health
 */
router.get("/health", (req, res) => {
  return sendSuccess(res, {
    status: "ok",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  }, "AddisVenuX API is healthy and operational");
});

// Feature routers
router.use("/auth", authRoutes);
router.use("/organizations", organizationRoutes);
router.use("/events", eventRoutes);
router.use("/orders", orderRoutes);
router.use("/tickets", ticketRoutes);
router.use("/payments", paymentRoutes);
router.use("/webhooks", webhookRoutes);

module.exports = router;
