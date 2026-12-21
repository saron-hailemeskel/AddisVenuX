const prisma = require("../config/prisma");
const env = require("../config/env");
const AppError = require("../utils/appError");
const { getProvider } = require("../payments/providerRegistry");
const paymentService = require("./payment.service");

const isWebhookProcessingStale = (
  webhookEvent,
  staleSeconds = env.WEBHOOK_STALE_SECONDS
) => {
  if (!webhookEvent || webhookEvent.status !== "PROCESSING") {
    return false;
  }
  if (!webhookEvent.processingStartedAt) {
    return true;
  }
  const elapsedMs = Date.now() - new Date(webhookEvent.processingStartedAt).getTime();
  return elapsedMs >= staleSeconds * 1000;
};

const isWebhookUniqueError = (err) => {
  if (!err || err.code !== "P2002") {
    return false;
  }
  const rawTarget = err.meta?.target;
  const targets = Array.isArray(rawTarget)
    ? rawTarget
    : typeof rawTarget === "string"
      ? [rawTarget]
      : [];
  return targets.some(
    (target) =>
      target.includes("eventKey") || target === "WebhookEvent_provider_eventKey_key"
  );
};

const receiveAndProcessWebhook = async ({
  provider = "CHAPA",
  rawBody,
  payload,
  headers,
}) => {
  const providerAdapter = getProvider(provider);

  // 1. Authenticate webhook request according to official provider documentation.
  const sigCheck = providerAdapter.verifyWebhookSignature({ rawBody, headers });
  if (!sigCheck.valid) {
    throw new AppError(sigCheck.reason || "Invalid webhook signature.", 401);
  }

  // 2. Parse deterministic event key and transaction reference.
  const parsed = providerAdapter.parseWebhookEvent({ rawBody, payload, headers });

  const linkedPayment = parsed.txRef
    ? await prisma.payment.findUnique({
        where: { txRef: parsed.txRef },
        select: { id: true },
      })
    : null;

  // 3. Persist event or locate existing event for idempotent / retryable handling.
  let webhookEvent;
  try {
    webhookEvent = await prisma.webhookEvent.create({
      data: {
        provider: providerAdapter.name,
        eventKey: parsed.eventKey,
        paymentId: linkedPayment?.id || null,
        payload: payload ?? {},
        status: "RECEIVED",
      },
    });
  } catch (err) {
    if (!isWebhookUniqueError(err)) {
      throw err;
    }

    webhookEvent = await prisma.webhookEvent.findUnique({
      where: {
        provider_eventKey: {
          provider: providerAdapter.name,
          eventKey: parsed.eventKey,
        },
      },
    });

    if (!webhookEvent) {
      throw err;
    }

    if (webhookEvent.status === "PROCESSED") {
      return {
        webhookEvent,
        duplicate: true,
        outcome: "ALREADY_PROCESSED",
      };
    }

    if (
      webhookEvent.status === "PROCESSING" &&
      !isWebhookProcessingStale(webhookEvent)
    ) {
      return {
        webhookEvent,
        duplicate: true,
        outcome: "IN_PROGRESS",
      };
    }
  }

  // 4. Atomically claim the event for processing (prevents concurrent duplicate processing,
  //    while allowing recovery of stale PROCESSING events after worker crash/timeout).
  const staleSeconds = env.WEBHOOK_STALE_SECONDS;
  const claimedRows = await prisma.$executeRaw`
    UPDATE "WebhookEvent"
    SET "status" = 'PROCESSING'::"WebhookStatus",
        "attemptCount" = "attemptCount" + 1,
        "processingStartedAt" = clock_timestamp()
    WHERE "id" = ${webhookEvent.id}
      AND (
        "status" IN ('RECEIVED'::"WebhookStatus", 'FAILED'::"WebhookStatus")
        OR (
          "status" = 'PROCESSING'::"WebhookStatus"
          AND (
            "processingStartedAt" IS NULL
            OR "processingStartedAt" <= (clock_timestamp() - (${staleSeconds} * interval '1 second'))
          )
        )
      )
  `;

  if (claimedRows !== 1) {
    const current = await prisma.webhookEvent.findUnique({
      where: { id: webhookEvent.id },
    });
    return {
      webhookEvent: current,
      duplicate: true,
      outcome: current?.status === "PROCESSED" ? "ALREADY_PROCESSED" : "IN_PROGRESS",
    };
  }

  // 5. Never trust webhook payload alone: verify transaction server-side with provider.
  try {
    if (!parsed.txRef) {
      throw new AppError("Webhook payload is missing tx_ref.", 400);
    }

    const payment = await prisma.payment.findUnique({
      where: { txRef: parsed.txRef },
      select: { id: true },
    });

    if (!payment) {
      throw new AppError(`Payment not found for tx_ref: ${parsed.txRef}`, 404);
    }

    const result = await paymentService.verifyPaymentByTxRef(parsed.txRef);

    // Do not mark unresolved PENDING transactions as PROCESSED; keep retryable.
    if (result.outcome === "PENDING") {
      throw new AppError("Payment transaction is still PENDING at provider.", 503);
    }

    const processedEvent = await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        paymentId: payment.id,
        status: "PROCESSED",
        lastError: null,
        processingStartedAt: null,
        processedAt: new Date(),
      },
    });

    return {
      webhookEvent: processedEvent,
      duplicate: false,
      outcome: result.outcome,
      payment: result.payment,
    };
  } catch (err) {
    // Preserve the original processing error even if recording FAILED fails.
    try {
      await prisma.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: {
          ...(linkedPayment?.id ? { paymentId: linkedPayment.id } : {}),
          status: "FAILED",
          processingStartedAt: null,
          lastError: err.message || "Webhook processing failed.",
        },
      });
    } catch (recordErr) {
      console.error("[WebhookService] Failed to record FAILED webhook status:", recordErr.message);
    }
    throw err;
  }
};

module.exports = {
  receiveAndProcessWebhook,
};
