const crypto = require("node:crypto");
const { Prisma } = require("@prisma/client");
const prisma = require("../config/prisma");
const env = require("../config/env");
const AppError = require("../utils/appError");
const { getProvider } = require("../payments/providerRegistry");
const { generateMerchantReference } = require("./refund.service");
const {
  buildPendingTickets,
  validateAndPrepareTicketsForOrder,
} = require("../utils/ticketIssuance");

const generateTxRef = () => {
  return `AVX-PAY-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
};

const PAYMENT_DETAIL_SELECT = {
  id: true,
  orderId: true,
  provider: true,
  txRef: true,
  providerReference: true,
  amount: true,
  currency: true,
  status: true,
  isDuplicate: true,
  checkoutUrl: true,
  method: true,
  failureReason: true,
  expiresAt: true,
  paidAt: true,
  verifiedAt: true,
  createdAt: true,
  updatedAt: true,
};

const initiatePayment = async (
  userId,
  orderId,
  { provider = "CHAPA", returnUrl } = {}
) => {
  const providerAdapter = getProvider(provider);

  const prep = await prisma.$transaction(
    async (tx) => {
      const orderRows = await tx.$queryRaw`
        SELECT "id", "orderNumber", "userId", "eventId", "totalAmount",
               "currency", "status"::text AS "status", "expiresAt", "paymentAcceptUntil"
        FROM "Order"
        WHERE "id" = ${orderId}
        FOR UPDATE
      `;

      if (orderRows.length === 0 || orderRows[0].userId !== userId) {
        throw new AppError("Order not found.", 404);
      }

      const order = orderRows[0];
      if (order.status !== "PENDING") {
        throw new AppError(
          `Cannot initiate payment for an order with status ${order.status}.`,
          409
        );
      }

      const timeRows = await tx.$queryRaw`SELECT clock_timestamp() AS "dbNow"`;
      const dbNow = new Date(timeRows[0].dbNow);

      if (order.expiresAt && new Date(order.expiresAt) <= dbNow) {
        throw new AppError("Order reservation has expired.", 409);
      }

      const existingSuccess = await tx.payment.findFirst({
        where: { orderId: order.id, status: "SUCCESS" },
        select: { id: true },
      });
      if (existingSuccess) {
        throw new AppError("Order already has a successful payment.", 409);
      }

      const [customer, event] = await Promise.all([
        tx.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, fullName: true, phoneNumber: true },
        }),
        tx.event.findUnique({
          where: { id: order.eventId },
          select: { id: true, title: true },
        }),
      ]);

      const payment = await tx.payment.create({
        data: {
          orderId: order.id,
          provider: providerAdapter.name,
          txRef: generateTxRef(),
          amount: order.totalAmount,
          currency: order.currency,
          status: "PENDING",
          expiresAt: order.expiresAt,
        },
        select: PAYMENT_DETAIL_SELECT,
      });

      return { payment, order, customer, event };
    },
    { maxWait: 10000, timeout: 10000 }
  );

  const callbackUrl = `${env.APP_BASE_URL}/api/webhooks/${providerAdapter.name.toLowerCase()}`;

  let initResult;
  try {
    initResult = await providerAdapter.initializeCheckout({
      txRef: prep.payment.txRef,
      amount: prep.payment.amount.toString(),
      currency: prep.payment.currency,
      customer: prep.customer,
      event: prep.event,
      order: prep.order,
      callbackUrl,
      returnUrl,
    });
  } catch (err) {
    // Only mark definitively FAILED if the provider rejected the request;
    // ambiguous timeouts/5xx remain PENDING for reconciliation.
    if (!err?.isAmbiguous) {
      await prisma.payment.updateMany({
        where: { id: prep.payment.id, status: "PENDING" },
        data: {
          status: "FAILED",
          failureReason: err.message || "Provider checkout initialization failed.",
        },
      });
    } else {
      await prisma.payment.updateMany({
        where: { id: prep.payment.id, status: "PENDING" },
        data: {
          failureReason: `Ambiguous checkout init outcome: ${err.message}`,
        },
      });
    }
    throw err;
  }

  // Provider checkout succeeded: persist details without ever marking status FAILED on DB error.
  const updateData = {
    checkoutUrl: initResult.checkoutUrl,
    ...(initResult.providerReference
      ? { providerReference: initResult.providerReference }
      : {}),
    rawResponse: initResult.rawResponse ?? undefined,
  };

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await prisma.payment.update({
        where: { id: prep.payment.id },
        data: updateData,
        select: PAYMENT_DETAIL_SELECT,
      });
    } catch (persistErr) {
      if (attempt === 2) {
        console.error(
          `[PaymentService] Failed to persist initialized checkout for txRef=${prep.payment.txRef}:`,
          persistErr.message
        );
        throw new AppError(
          "Payment checkout was initialized with the provider, but failed to persist session details. Please retry verification.",
          503
        );
      }
    }
  }
};

/**
 * Releases reserved inventory for an expired PENDING order inside an existing
 * transaction where Event (FOR SHARE) and Order (FOR UPDATE) are already held.
 */
const releaseOrderReservationInTx = async (tx, order, orderItems, dbNow) => {
  const sortedItems = [...orderItems].sort((a, b) =>
    a.ticketTierId.localeCompare(b.ticketTierId)
  );

  for (const item of sortedItems) {
    await tx.$queryRaw`
      SELECT "id" FROM "TicketTier"
      WHERE "id" = ${item.ticketTierId}
      FOR UPDATE
    `;

    const released = await tx.$executeRaw`
      UPDATE "TicketTier"
      SET "reservedCount" = "reservedCount" - ${item.quantity},
          "status" = CASE
            WHEN "status" = 'PAUSED'::"TicketTierStatus" THEN 'PAUSED'::"TicketTierStatus"
            WHEN ("totalCapacity" - ("reservedCount" - ${item.quantity}) - "soldCount") > 0 THEN 'ACTIVE'::"TicketTierStatus"
            ELSE 'SOLD_OUT'::"TicketTierStatus"
          END,
          "updatedAt" = ${dbNow}
      WHERE "id" = ${item.ticketTierId}
        AND "reservedCount" >= ${item.quantity}
    `;

    if (released !== 1) {
      throw new AppError(
        `Failed to release reserved inventory for tier ${item.ticketTierId}.`,
        500
      );
    }
  }

  const expiredRows = await tx.$executeRaw`
    UPDATE "Order"
    SET "status" = 'EXPIRED'::"OrderStatus",
        "updatedAt" = ${dbNow}
    WHERE "id" = ${order.id}
      AND "status" = 'PENDING'::"OrderStatus"
  `;

  if (expiredRows !== 1) {
    throw new AppError("Failed to transition order to EXPIRED.", 409);
  }

  await tx.$executeRaw`
    UPDATE "Payment"
    SET "status" = 'EXPIRED'::"PaymentStatus",
        "failureReason" = COALESCE("failureReason", 'Order reservation expired'),
        "updatedAt" = ${dbNow}
    WHERE "orderId" = ${order.id}
      AND "status" = 'PENDING'::"PaymentStatus"
  `;
};

const applyVerifiedPaymentResult = async (txRef, verification) => {
  return prisma.$transaction(
    async (tx) => {
      const paymentLookup = await tx.payment.findUnique({
        where: { txRef },
        select: {
          id: true,
          orderId: true,
          order: { select: { id: true, eventId: true } },
        },
      });

      if (!paymentLookup) {
        throw new AppError("Payment transaction reference not found.", 404);
      }

      // Lock hierarchy: Event (FOR SHARE) -> Order (FOR UPDATE) -> Payment (FOR UPDATE) -> TicketTier (FOR UPDATE sorted)
      await tx.$queryRaw`
        SELECT "id" FROM "Event"
        WHERE "id" = ${paymentLookup.order.eventId}
        FOR SHARE
      `;

      const lockedOrderRows = await tx.$queryRaw`
        SELECT "id", "orderNumber", "userId", "eventId", "totalAmount",
               "currency", "status"::text AS "status", "expiresAt", "paymentAcceptUntil"
        FROM "Order"
        WHERE "id" = ${paymentLookup.orderId}
        FOR UPDATE
      `;
      const order = lockedOrderRows[0];

      const lockedPaymentRows = await tx.$queryRaw`
        SELECT "id", "orderId", "provider"::text AS "provider", "txRef",
               "providerReference", "amount", "currency", "status"::text AS "status"
        FROM "Payment"
        WHERE "id" = ${paymentLookup.id}
        FOR UPDATE
      `;
      const payment = lockedPaymentRows[0];

      const timeRows = await tx.$queryRaw`SELECT clock_timestamp() AS "dbNow"`;
      const dbNow = new Date(timeRows[0].dbNow);

      if (payment.status === "SUCCESS") {
        const currentPayment = await tx.payment.findUnique({
          where: { id: payment.id },
          select: PAYMENT_DETAIL_SELECT,
        });
        return { payment: currentPayment, outcome: "ALREADY_SUCCEEDED" };
      }

      if (verification.status === "PENDING") {
        const currentPayment = await tx.payment.findUnique({
          where: { id: payment.id },
          select: PAYMENT_DETAIL_SELECT,
        });
        return { payment: currentPayment, outcome: "PENDING" };
      }

      if (verification.status === "FAILED") {
        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "FAILED",
            ...(verification.providerReference
              ? { providerReference: verification.providerReference }
              : {}),
            ...(verification.method ? { method: verification.method } : {}),
            failureReason: verification.failureReason || "Provider reported payment failure.",
            rawResponse: verification.rawResponse ?? undefined,
            verifiedAt: dbNow,
          },
          select: PAYMENT_DETAIL_SELECT,
        });
        return { payment: updated, outcome: "FAILED" };
      }

      // verification.status === "SUCCESS"
      // 0. Verify provider-confirmed txRef exactly matches our expected payment.txRef.
      if (!verification.txRef || verification.txRef !== payment.txRef) {
        const mismatchedTxRef = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "FAILED",
            ...(verification.providerReference
              ? { providerReference: verification.providerReference }
              : {}),
            failureReason: `Transaction reference mismatch: expected ${payment.txRef}, got ${verification.txRef || "NULL"}`,
            rawResponse: verification.rawResponse ?? undefined,
            verifiedAt: dbNow,
          },
          select: PAYMENT_DETAIL_SELECT,
        });
        return { payment: mismatchedTxRef, outcome: "TX_REF_MISMATCH" };
      }

      // 1. Verify amount and currency match the authoritative DB payment & order.
      let verifiedAmountDecimal;
      try {
        verifiedAmountDecimal = new Prisma.Decimal(String(verification.amount));
      } catch {
        verifiedAmountDecimal = null;
      }

      const expectedAmount = new Prisma.Decimal(payment.amount);
      const orderAmount = new Prisma.Decimal(order.totalAmount);
      const verifiedCurrency = String(verification.currency || "").toUpperCase();

      if (
        !verifiedAmountDecimal ||
        !verifiedAmountDecimal.equals(expectedAmount) ||
        !expectedAmount.equals(orderAmount) ||
        verifiedCurrency !== String(payment.currency).toUpperCase() ||
        payment.currency !== order.currency
      ) {
        const mismatched = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "FAILED",
            ...(verification.providerReference
              ? { providerReference: verification.providerReference }
              : {}),
            failureReason: `Amount/currency mismatch: expected ${expectedAmount.toFixed(2)} ${payment.currency}, got ${verification.amount} ${verification.currency}`,
            rawResponse: verification.rawResponse ?? undefined,
            verifiedAt: dbNow,
          },
          select: PAYMENT_DETAIL_SELECT,
        });
        return { payment: mismatched, outcome: "AMOUNT_OR_CURRENCY_MISMATCH" };
      }

      // 2. Check if order is already confirmed by another payment:
      //    Record the second provider-confirmed collection accurately (isDuplicate=true),
      //    do NOT issue duplicate tickets, and queue a separate refund.
      if (order.status === "CONFIRMED") {
        const duplicatePayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "SUCCESS",
            isDuplicate: true,
            ...(verification.providerReference
              ? { providerReference: verification.providerReference }
              : {}),
            ...(verification.method ? { method: verification.method } : {}),
            paidAt: verification.paidAt || dbNow,
            verifiedAt: dbNow,
            rawResponse: verification.rawResponse ?? undefined,
            failureReason:
              "Duplicate verified payment received for an already-confirmed order; queued for refund.",
          },
          select: PAYMENT_DETAIL_SELECT,
        });

        const duplicateRefund = await tx.refund.create({
          data: {
            paymentId: duplicatePayment.id,
            merchantReference: generateMerchantReference(),
            amount: duplicatePayment.amount,
            currency: duplicatePayment.currency,
            status: "PENDING",
            reason: "Duplicate successful payment for an already-confirmed order",
          },
        });

        return {
          payment: duplicatePayment,
          refund: duplicateRefund,
          outcome: "DUPLICATE_PAYMENT_REFUND_QUEUED",
        };
      }

      const orderItems = await tx.orderItem.findMany({
        where: { orderId: order.id },
        orderBy: { ticketTierId: "asc" },
        select: { id: true, orderId: true, ticketTierId: true, quantity: true },
      });

      const cutoff = order.paymentAcceptUntil || order.expiresAt;
      const isExpiredNow =
        order.status === "EXPIRED" ||
        order.status === "CANCELLED" ||
        (order.status === "PENDING" && cutoff && new Date(cutoff) <= dbNow);

      // 3. Handle late successful payment after reservation expiry/cancellation:
      //    Never issue tickets! Record payment SUCCESS and queue a PENDING Refund.
      if (isExpiredNow) {
        if (order.status === "PENDING") {
          await releaseOrderReservationInTx(tx, order, orderItems, dbNow);
        }

        const latePayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "SUCCESS",
            ...(verification.providerReference
              ? { providerReference: verification.providerReference }
              : {}),
            ...(verification.method ? { method: verification.method } : {}),
            paidAt: verification.paidAt || dbNow,
            verifiedAt: dbNow,
            rawResponse: verification.rawResponse ?? undefined,
            failureReason: "Late payment received after reservation expiry; queued for refund.",
          },
          select: PAYMENT_DETAIL_SELECT,
        });

        const lateRefund = await tx.refund.create({
          data: {
            paymentId: latePayment.id,
            merchantReference: generateMerchantReference(),
            amount: latePayment.amount,
            currency: latePayment.currency,
            status: "PENDING",
            reason: "Late payment received after order reservation expired",
          },
        });

        return {
          payment: latePayment,
          refund: lateRefund,
          outcome: "LATE_PAYMENT_REFUND_QUEUED",
        };
      }

      // 4. Normal confirmation path: lock TicketTiers in sorted order, convert
      //    reservedCount -> soldCount, confirm Order, and issue Tickets exactly once.
      const lockedTierMap = new Map();
      for (const item of orderItems) {
        const tierRows = await tx.$queryRaw`
          SELECT "id", "eventId", "reservedCount", "soldCount", "totalCapacity"
          FROM "TicketTier"
          WHERE "id" = ${item.ticketTierId}
          FOR UPDATE
        `;
        if (tierRows.length === 0) {
          throw new AppError(`TicketTier ${item.ticketTierId} not found.`, 404);
        }
        lockedTierMap.set(tierRows[0].id, tierRows[0]);

        const converted = await tx.$executeRaw`
          UPDATE "TicketTier"
          SET "reservedCount" = "reservedCount" - ${item.quantity},
              "soldCount" = "soldCount" + ${item.quantity},
              "updatedAt" = ${dbNow}
          WHERE "id" = ${item.ticketTierId}
            AND "reservedCount" >= ${item.quantity}
        `;
        if (converted !== 1) {
          throw new AppError(
            `Insufficient reserved inventory on tier ${item.ticketTierId} during confirmation.`,
            409
          );
        }
      }

      const paidRows = await tx.$executeRaw`
        UPDATE "Payment"
        SET "status" = 'SUCCESS'::"PaymentStatus",
            "providerReference" = COALESCE(${verification.providerReference}, "providerReference"),
            "method" = COALESCE(${verification.method}, "method"),
            "paidAt" = ${verification.paidAt || dbNow},
            "verifiedAt" = ${dbNow},
            "rawResponse" = COALESCE(${verification.rawResponse ? JSON.stringify(verification.rawResponse) : null}::jsonb, "rawResponse"),
            "updatedAt" = ${dbNow}
        WHERE "id" = ${payment.id}
          AND "status" = 'PENDING'::"PaymentStatus"
      `;
      if (paidRows !== 1) {
        throw new AppError("Payment could not transition from PENDING to SUCCESS.", 409);
      }

      const confirmedRows = await tx.$executeRaw`
        UPDATE "Order"
        SET "status" = 'CONFIRMED'::"OrderStatus",
            "updatedAt" = ${dbNow}
        WHERE "id" = ${order.id}
          AND "status" = 'PENDING'::"OrderStatus"
      `;
      if (confirmedRows !== 1) {
        throw new AppError("Order could not transition from PENDING to CONFIRMED.", 409);
      }

      const buyer = await tx.user.findUnique({
        where: { id: order.userId },
        select: { fullName: true, email: true },
      });

      const pendingTicketsData = buildPendingTickets({
        items: orderItems,
        eventId: order.eventId,
        attendeeName: buyer?.fullName || null,
        attendeeEmail: buyer?.email || null,
      });

      const ticketsToCreate = validateAndPrepareTicketsForOrder({
        order: {
          id: order.id,
          eventId: order.eventId,
          status: "CONFIRMED",
          orderItems,
        },
        eventId: order.eventId,
        lockedTierMap,
        pendingTicketsData,
      });

      await tx.ticket.createMany({
        data: ticketsToCreate,
      });

      const updatedPayment = await tx.payment.findUnique({
        where: { id: payment.id },
        select: PAYMENT_DETAIL_SELECT,
      });

      return { payment: updatedPayment, outcome: "CONFIRMED" };
    },
    { maxWait: 10000, timeout: 15000 }
  );
};

const verifyPaymentByTxRef = async (txRef, { userId } = {}) => {
  const existing = await prisma.payment.findUnique({
    where: { txRef },
    select: {
      id: true,
      provider: true,
      status: true,
      order: { select: { userId: true, status: true } },
    },
  });

  if (!existing || (userId && existing.order.userId !== userId)) {
    throw new AppError("Payment not found.", 404);
  }

  if (existing.status === "SUCCESS" && existing.order.status === "CONFIRMED") {
    const payment = await prisma.payment.findUnique({
      where: { id: existing.id },
      select: PAYMENT_DETAIL_SELECT,
    });
    return { payment, outcome: "ALREADY_SUCCEEDED" };
  }

  const providerAdapter = getProvider(existing.provider);
  const verification = await providerAdapter.verifyTransaction({ txRef });

  return applyVerifiedPaymentResult(txRef, verification);
};

module.exports = {
  PAYMENT_DETAIL_SELECT,
  initiatePayment,
  verifyPaymentByTxRef,
  applyVerifiedPaymentResult,
  releaseOrderReservationInTx,
};
