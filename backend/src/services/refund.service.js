const crypto = require("node:crypto");
const { Prisma } = require("@prisma/client");
const prisma = require("../config/prisma");
const AppError = require("../utils/appError");
const { getProvider } = require("../payments/providerRegistry");

const ACTIVE_REFUND_STATUSES = ["PENDING", "PROCESSING", "SUCCEEDED"];

const generateMerchantReference = () => {
  return `AVX-REF-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
};

const REFUND_SELECT = {
  id: true,
  paymentId: true,
  merchantReference: true,
  providerReference: true,
  amount: true,
  currency: true,
  status: true,
  needsManualReview: true,
  reconciliationNote: true,
  reason: true,
  requestedAt: true,
  processedAt: true,
  updatedAt: true,
};

/**
 * Creates and executes a refund against a SUCCESS payment while keeping
 * Payment.status = 'SUCCESS' and preventing cumulative refunds from exceeding
 * the original payment amount.
 */
const createAndProcessRefund = async (paymentId, { amount, reason } = {}) => {
  const created = await prisma.$transaction(
    async (tx) => {
      const lockedPayments = await tx.$queryRaw`
        SELECT "id", "provider"::text AS "provider", "txRef", "providerReference",
               "amount", "currency", "status"::text AS "status"
        FROM "Payment"
        WHERE "id" = ${paymentId}
        FOR UPDATE
      `;

      if (lockedPayments.length === 0) {
        throw new AppError("Payment not found.", 404);
      }

      const payment = lockedPayments[0];
      if (payment.status !== "SUCCESS") {
        throw new AppError(
          `Cannot refund a payment with status ${payment.status}. Only SUCCESS payments can be refunded.`,
          409
        );
      }

      const paymentAmount = new Prisma.Decimal(payment.amount);

      const existingRefunds = await tx.refund.findMany({
        where: {
          paymentId: payment.id,
          status: { in: ACTIVE_REFUND_STATUSES },
        },
        select: { amount: true },
      });

      const alreadyRefunded = existingRefunds.reduce(
        (acc, r) => acc.add(new Prisma.Decimal(r.amount)),
        new Prisma.Decimal("0.00")
      );

      let refundAmount;
      if (amount !== undefined) {
        try {
          refundAmount = new Prisma.Decimal(String(amount));
        } catch {
          throw new AppError("Invalid refund amount.", 422);
        }
      } else {
        refundAmount = paymentAmount.sub(alreadyRefunded);
      }

      if (!refundAmount.isFinite() || refundAmount.lte(0)) {
        throw new AppError("Refund amount must be greater than zero.", 422);
      }

      if (refundAmount.dp() > 2) {
        throw new AppError(
          "Refund amount must have at most 2 decimal places.",
          422
        );
      }

      if (alreadyRefunded.add(refundAmount).gt(paymentAmount)) {
        throw new AppError(
          `Cumulative refund amount (${alreadyRefunded.add(refundAmount).toFixed(2)}) exceeds original payment amount (${paymentAmount.toFixed(2)}).`,
          409
        );
      }

      const refund = await tx.refund.create({
        data: {
          paymentId: payment.id,
          merchantReference: generateMerchantReference(),
          amount: refundAmount,
          currency: payment.currency,
          status: "PENDING",
          reason: reason || null,
        },
        select: REFUND_SELECT,
      });

      return { payment, refund };
    },
    { maxWait: 10000, timeout: 10000 }
  );

  return executeProviderRefund(created.refund.id);
};

/**
 * Executes a PENDING refund against the payment provider using an atomic
 * PENDING -> PROCESSING claim so duplicate calls cannot refund twice.
 * Ambiguous network/timeout errors keep the refund in PROCESSING so it remains
 * counted in cumulative active refunds and can be verified via verifyRefund.
 */
const executeProviderRefund = async (refundId) => {
  const claimedRows = await prisma.$executeRaw`
    UPDATE "Refund"
    SET "status" = 'PROCESSING'::"RefundStatus",
        "updatedAt" = clock_timestamp()
    WHERE "id" = ${refundId}
      AND "status" = 'PENDING'::"RefundStatus"
  `;

  if (claimedRows !== 1) {
    const existing = await prisma.refund.findUnique({
      where: { id: refundId },
      select: REFUND_SELECT,
    });
    if (!existing) {
      throw new AppError("Refund not found.", 404);
    }
    return existing;
  }

  const refundWithPayment = await prisma.refund.findUnique({
    where: { id: refundId },
    select: {
      ...REFUND_SELECT,
      payment: {
        select: {
          id: true,
          provider: true,
          txRef: true,
          providerReference: true,
        },
      },
    },
  });

  const providerAdapter = getProvider(refundWithPayment.payment.provider);

  try {
    const merchantRef = refundWithPayment.merchantReference || refundWithPayment.id;
    const result = await providerAdapter.refundTransaction({
      txRef: refundWithPayment.payment.txRef,
      providerReference: refundWithPayment.payment.providerReference,
      amount: refundWithPayment.amount.toString(),
      currency: refundWithPayment.currency,
      reason: refundWithPayment.reason,
      merchantReference: merchantRef,
      refundReference: merchantRef,
    });

    const nextStatus =
      result.status === "SUCCEEDED"
        ? "SUCCEEDED"
        : result.status === "FAILED"
          ? "FAILED"
          : "PROCESSING";

    return prisma.refund.update({
      where: { id: refundId },
      data: {
        status: nextStatus,
        ...(result.providerReference
          ? { providerReference: result.providerReference }
          : {}),
        rawResponse: result.rawResponse ?? undefined,
        ...(nextStatus === "SUCCEEDED" ? { processedAt: new Date() } : {}),
      },
      select: REFUND_SELECT,
    });
  } catch (err) {
    // Ambiguous errors (network timeout, connection drop, 5xx) MUST keep the
    // refund in PROCESSING so it is never resubmitted blindly or excluded from
    // cumulative refund caps.
    if (err?.isAmbiguous) {
      return prisma.refund.update({
        where: { id: refundId },
        data: {
          status: "PROCESSING",
          rawResponse: {
            ambiguousError: err.message || "Ambiguous provider refund outcome",
          },
        },
        select: REFUND_SELECT,
      });
    }

    return prisma.refund.update({
      where: { id: refundId },
      data: {
        status: "FAILED",
        rawResponse: { error: err.message || "Provider refund rejected" },
      },
      select: REFUND_SELECT,
    });
  }
};

/**
 * Verifies a PROCESSING refund with the provider's refund verification API.
 * Never resubmits a refund; only transitions based on verified provider status.
 */
const verifyAndReconcileRefund = async (refundId) => {
  const refundWithPayment = await prisma.refund.findUnique({
    where: { id: refundId },
    select: {
      ...REFUND_SELECT,
      payment: {
        select: {
          id: true,
          provider: true,
          txRef: true,
        },
      },
    },
  });

  if (!refundWithPayment) {
    throw new AppError("Refund not found.", 404);
  }

  if (refundWithPayment.status !== "PROCESSING") {
    return refundWithPayment;
  }

  if (!refundWithPayment.providerReference && !refundWithPayment.merchantReference) {
    return prisma.refund.update({
      where: { id: refundId },
      data: {
        needsManualReview: true,
        reconciliationNote:
          "Missing both providerReference and merchantReference; manual review required.",
      },
      select: REFUND_SELECT,
    });
  }

  const providerAdapter = getProvider(refundWithPayment.payment.provider);
  let verification;
  try {
    verification = await providerAdapter.verifyRefund({
      providerReference: refundWithPayment.providerReference,
      merchantReference: refundWithPayment.merchantReference,
      txRef: refundWithPayment.payment.txRef,
    });
  } catch (err) {
    if (!err?.isAmbiguous) {
      return prisma.refund.update({
        where: { id: refundId },
        data: {
          needsManualReview: true,
          reconciliationNote:
            err?.message ||
            "Provider refund verification failed with non-ambiguous error; manual review required.",
          ...(err?.rawResponse ? { rawResponse: err.rawResponse } : {}),
        },
        select: REFUND_SELECT,
      });
    }

    return prisma.refund.update({
      where: { id: refundId },
      data: {
        reconciliationNote:
          err?.message || "Ambiguous refund verification error; will retry.",
      },
      select: REFUND_SELECT,
    });
  }

  const resolvedProviderRef =
    verification.providerReference || refundWithPayment.providerReference || null;

  if (verification.status === "SUCCEEDED") {
    const updated = await prisma.refund.updateMany({
      where: { id: refundId, status: "PROCESSING" },
      data: {
        status: "SUCCEEDED",
        ...(resolvedProviderRef ? { providerReference: resolvedProviderRef } : {}),
        processedAt: new Date(),
        needsManualReview: false,
        reconciliationNote: null,
        rawResponse: verification.rawResponse ?? undefined,
      },
    });
    if (updated.count === 1) {
      return prisma.refund.findUnique({ where: { id: refundId }, select: REFUND_SELECT });
    }
  } else if (verification.status === "FAILED") {
    const updated = await prisma.refund.updateMany({
      where: { id: refundId, status: "PROCESSING" },
      data: {
        status: "FAILED",
        ...(resolvedProviderRef ? { providerReference: resolvedProviderRef } : {}),
        needsManualReview: false,
        reconciliationNote: null,
        rawResponse: verification.rawResponse ?? undefined,
      },
    });
    if (updated.count === 1) {
      return prisma.refund.findUnique({ where: { id: refundId }, select: REFUND_SELECT });
    }
  } else if (
    verification.providerReference &&
    !refundWithPayment.providerReference
  ) {
    await prisma.refund.updateMany({
      where: { id: refundId, status: "PROCESSING", providerReference: null },
      data: { providerReference: verification.providerReference },
    });
  }

  return prisma.refund.findUnique({ where: { id: refundId }, select: REFUND_SELECT });
};

module.exports = {
  REFUND_SELECT,
  generateMerchantReference,
  createAndProcessRefund,
  executeProviderRefund,
  verifyAndReconcileRefund,
};
