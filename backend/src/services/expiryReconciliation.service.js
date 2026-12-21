const prisma = require("../config/prisma");
const env = require("../config/env");
const paymentService = require("./payment.service");
const refundService = require("./refund.service");

/**
 * Expires overdue PENDING orders, releases reservedCount back to available
 * inventory exactly once, syncs SOLD_OUT -> ACTIVE (preserving PAUSED), and
 * expires any PENDING payment attempts on those orders.
 */
const expireOverdueReservations = async ({ batchSize = 50 } = {}) => {
  const overdueOrders = await prisma.$queryRaw`
    SELECT "id", "eventId"
    FROM "Order"
    WHERE "status" = 'PENDING'::"OrderStatus"
      AND COALESCE("paymentAcceptUntil", "expiresAt") IS NOT NULL
      AND COALESCE("paymentAcceptUntil", "expiresAt") <= clock_timestamp()
    ORDER BY COALESCE("paymentAcceptUntil", "expiresAt") ASC
    LIMIT ${batchSize}
  `;

  let expiredCount = 0;
  const errors = [];

  for (const candidate of overdueOrders) {
    try {
      const didExpire = await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event"
            WHERE "id" = ${candidate.eventId}
            FOR SHARE
          `;

          const lockedOrders = await tx.$queryRaw`
            SELECT "id", "status"::text AS "status", "expiresAt", "paymentAcceptUntil"
            FROM "Order"
            WHERE "id" = ${candidate.id}
            FOR UPDATE
          `;

          if (lockedOrders.length === 0) {
            return false;
          }

          const order = lockedOrders[0];
          const timeRows = await tx.$queryRaw`SELECT clock_timestamp() AS "dbNow"`;
          const dbNow = new Date(timeRows[0].dbNow);
          const cutoff = order.paymentAcceptUntil || order.expiresAt;

          if (
            order.status !== "PENDING" ||
            !cutoff ||
            new Date(cutoff) > dbNow
          ) {
            return false;
          }

          const orderItems = await tx.orderItem.findMany({
            where: { orderId: order.id },
            orderBy: { ticketTierId: "asc" },
            select: { id: true, ticketTierId: true, quantity: true },
          });

          await paymentService.releaseOrderReservationInTx(
            tx,
            order,
            orderItems,
            dbNow
          );
          return true;
        },
        { maxWait: 10000, timeout: 10000 }
      );

      if (didExpire) {
        expiredCount += 1;
      }
    } catch (err) {
      errors.push({ orderId: candidate.id, message: err.message });
    }
  }

  return {
    scannedCount: overdueOrders.length,
    expiredCount,
    errors,
  };
};

/**
 * Reconciles PENDING payments against their provider in case webhooks were
 * missed or delayed. Safe to run repeatedly.
 */
const reconcilePendingPayments = async ({
  olderThanSeconds = 60,
  batchSize = 50,
} = {}) => {
  const pendingPayments = await prisma.$queryRaw`
    SELECT "id", "txRef"
    FROM "Payment"
    WHERE "status" = 'PENDING'::"PaymentStatus"
      AND "createdAt" <= (clock_timestamp() - (${olderThanSeconds} * interval '1 second'))
    ORDER BY "createdAt" ASC
    LIMIT ${batchSize}
  `;

  const summary = {
    scannedCount: pendingPayments.length,
    confirmed: 0,
    failed: 0,
    lateRefundQueued: 0,
    duplicateRefundQueued: 0,
    stillPending: 0,
    errors: [],
  };

  for (const payment of pendingPayments) {
    try {
      const result = await paymentService.verifyPaymentByTxRef(payment.txRef);
      if (result.outcome === "CONFIRMED" || result.outcome === "ALREADY_SUCCEEDED") {
        summary.confirmed += 1;
      } else if (result.outcome === "LATE_PAYMENT_REFUND_QUEUED") {
        summary.lateRefundQueued += 1;
      } else if (result.outcome === "DUPLICATE_PAYMENT_REFUND_QUEUED") {
        summary.duplicateRefundQueued += 1;
      } else if (
        result.outcome === "FAILED" ||
        result.outcome === "AMOUNT_OR_CURRENCY_MISMATCH" ||
        result.outcome === "TX_REF_MISMATCH"
      ) {
        summary.failed += 1;
      } else {
        summary.stillPending += 1;
      }
    } catch (err) {
      summary.errors.push({ txRef: payment.txRef, message: err.message });
    }
  }

  return summary;
};

/**
 * Reconciles PENDING refunds (e.g. queued by late/duplicate payments) and
 * stale PROCESSING refunds (via provider verification, never blind resubmission).
 */
const reconcileRefunds = async ({
  staleSeconds = env.REFUND_STALE_SECONDS,
  batchSize = 50,
} = {}) => {
  const pendingRefunds = await prisma.refund.findMany({
    where: { status: "PENDING" },
    orderBy: { requestedAt: "asc" },
    take: batchSize,
    select: { id: true },
  });

  const staleProcessingRefunds = await prisma.$queryRaw`
    SELECT "id"
    FROM "Refund"
    WHERE "status" = 'PROCESSING'::"RefundStatus"
      AND "needsManualReview" = false
      AND "updatedAt" <= (clock_timestamp() - (${staleSeconds} * interval '1 second'))
    ORDER BY "updatedAt" ASC
    LIMIT ${batchSize}
  `;

  const summary = {
    pendingScanned: pendingRefunds.length,
    staleProcessingScanned: staleProcessingRefunds.length,
    succeeded: 0,
    failed: 0,
    processing: 0,
    errors: [],
  };

  for (const r of pendingRefunds) {
    try {
      const res = await refundService.executeProviderRefund(r.id);
      if (res.status === "SUCCEEDED") summary.succeeded += 1;
      else if (res.status === "FAILED") summary.failed += 1;
      else summary.processing += 1;
    } catch (err) {
      summary.errors.push({ refundId: r.id, message: err.message });
    }
  }

  for (const r of staleProcessingRefunds) {
    try {
      const res = await refundService.verifyAndReconcileRefund(r.id);
      if (res.status === "SUCCEEDED") summary.succeeded += 1;
      else if (res.status === "FAILED") summary.failed += 1;
      else summary.processing += 1;
    } catch (err) {
      summary.errors.push({ refundId: r.id, message: err.message });
    }
  }

  return summary;
};

module.exports = {
  expireOverdueReservations,
  reconcilePendingPayments,
  reconcileRefunds,
};
