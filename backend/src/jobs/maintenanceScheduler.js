const env = require("../config/env");
const AppError = require("../utils/appError");
const expiryReconciliationService = require("../services/expiryReconciliation.service");

let activeTimer = null;
let inFlightCycle = null;

const validateSchedulerConfig = (intervalMs) => {
  if (!Number.isInteger(intervalMs) || intervalMs < 1000) {
    throw new AppError(
      `Invalid maintenance scheduler intervalMs (${intervalMs}). Must be an integer >= 1000.`,
      500
    );
  }
};

/**
 * Executes one maintenance cycle (reservation expiry, payment reconciliation,
 * and refund reconciliation). Prevents overlapping cycles within the same
 * process; multi-worker safety is guaranteed by PostgreSQL FOR UPDATE row
 * locks and atomic conditional claims in each service.
 */
const runMaintenanceCycle = async () => {
  if (inFlightCycle) {
    return { skipped: true, reason: "Cycle already in progress" };
  }

  inFlightCycle = (async () => {
    const webhookRecovery =
      await expiryReconciliationService.recoverStuckWebhooks();
    const paymentReconciliation =
      await expiryReconciliationService.reconcilePendingPayments();
    const expiry =
      await expiryReconciliationService.expireOverdueReservations();
    const refundReconciliation =
      await expiryReconciliationService.reconcileRefunds();
    return {
      skipped: false,
      webhookRecovery,
      expiry,
      paymentReconciliation,
      refundReconciliation,
    };
  })();

  try {
    return await inFlightCycle;
  } finally {
    inFlightCycle = null;
  }
};

const startMaintenanceScheduler = ({
  intervalMs = env.MAINTENANCE_INTERVAL_MS,
} = {}) => {
  if (env.NODE_ENV === "test") {
    return null;
  }
  validateSchedulerConfig(intervalMs);

  if (activeTimer) {
    return activeTimer;
  }

  activeTimer = setInterval(() => {
    runMaintenanceCycle().catch((err) => {
      console.error("[MaintenanceScheduler] Cycle error:", err.message);
    });
  }, intervalMs);

  if (typeof activeTimer.unref === "function") {
    activeTimer.unref();
  }

  return activeTimer;
};

const stopMaintenanceScheduler = async () => {
  if (activeTimer) {
    clearInterval(activeTimer);
    activeTimer = null;
  }
  if (inFlightCycle) {
    await inFlightCycle.catch(() => {});
  }
};

const isSchedulerRunning = () => Boolean(activeTimer);

module.exports = {
  validateSchedulerConfig,
  runMaintenanceCycle,
  startMaintenanceScheduler,
  stopMaintenanceScheduler,
  isSchedulerRunning,
};
