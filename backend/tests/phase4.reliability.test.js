const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const env = require("../src/config/env");
const prisma = require("../src/config/prisma");
const chapaProvider = require("../src/payments/chapa.provider");
const { registerProvider } = require("../src/payments/providerRegistry");
const refundService = require("../src/services/refund.service");
const paymentService = require("../src/services/payment.service");
const webhookService = require("../src/services/webhook.service");
const expiryReconciliationService = require("../src/services/expiryReconciliation.service");
const maintenanceScheduler = require("../src/jobs/maintenanceScheduler");

describe("Phase 4 Reliability Fixes (Unit Tests)", () => {
  const originalFetch = global.fetch;
  const originalChapaKey = env.CHAPA_SECRET_KEY;

  beforeEach(() => {
    env.CHAPA_SECRET_KEY = "test-chapa-secret";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    env.CHAPA_SECRET_KEY = originalChapaKey;
    registerProvider("CHAPA", chapaProvider);
  });

  it("1. Separates providerReference from merchantReference in Chapa refundTransaction and verifyRefund", async () => {
    let seenBody = null;
    let seenVerifyUrl = null;

    global.fetch = async (url, opts) => {
      if (String(url).includes("/verify")) {
        seenVerifyUrl = String(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: "success",
            data: { status: "completed", ref_id: "CHAPA-REF-999" },
          }),
        };
      }
      seenBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: "success",
          data: { status: "processing" },
        }),
      };
    };

    const initRes = await chapaProvider.refundTransaction({
      txRef: "AVX-PAY-1",
      amount: "100.00",
      reason: "Test",
      merchantReference: "AVX-REF-1",
    });

    assert.equal(seenBody.reference, "AVX-REF-1");
    assert.equal(initRes.providerReference, null);
    assert.equal(initRes.status, "PROCESSING");

    const verifyRes = await chapaProvider.verifyRefund({
      providerReference: null,
      merchantReference: "AVX-REF-1",
    });

    assert.ok(seenVerifyUrl.endsWith("/v1/refund/AVX-REF-1/verify"));
    assert.equal(verifyRes.status, "SUCCEEDED");
    assert.equal(verifyRes.providerReference, "CHAPA-REF-999");
  });

  it("2. Maps failed/cancelled refund statuses to FAILED and ignores outer envelope success", async () => {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: "success",
        data: { status: "rejected" },
      }),
    });

    const rejected = await chapaProvider.refundTransaction({
      txRef: "AVX-PAY-2",
      amount: "50.00",
      merchantReference: "AVX-REF-2",
    });
    assert.equal(rejected.status, "FAILED");

    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: "success",
        data: {},
      }),
    });

    const pendingEnvelope = await chapaProvider.verifyRefund({
      providerReference: "CHAPA-REF-2",
    });
    assert.equal(pendingEnvelope.status, "PROCESSING");
  });

  it("3. Recovers ambiguous PROCESSING refund via merchantReference and flags manual review on non-ambiguous failure", async () => {
    const origFindUnique = prisma.refund.findUnique;
    const origUpdateMany = prisma.refund.updateMany;
    const origUpdate = prisma.refund.update;

    try {
      let verifyCalledWith = null;
      registerProvider("CHAPA", {
        ...chapaProvider,
        verifyRefund: async (args) => {
          verifyCalledWith = args;
          return {
            status: "SUCCEEDED",
            providerReference: "CHAPA-RECOVERED-1",
            rawResponse: { status: "success", data: { status: "completed" } },
          };
        },
      });

      const baseRow = {
        id: "rfd-1",
        paymentId: "pay-1",
        merchantReference: "AVX-REF-AMB-1",
        providerReference: null,
        amount: "200.00",
        currency: "ETB",
        status: "PROCESSING",
        needsManualReview: false,
        reconciliationNote: null,
        payment: { id: "pay-1", provider: "CHAPA", txRef: "AVX-PAY-AMB-1" },
      };

      let updatedPayload = null;
      prisma.refund.findUnique = async () =>
        updatedPayload ? { ...baseRow, ...updatedPayload } : baseRow;
      prisma.refund.updateMany = async ({ data }) => {
        updatedPayload = data;
        return { count: 1 };
      };

      const recovered = await refundService.verifyAndReconcileRefund("rfd-1");
      assert.equal(verifyCalledWith.merchantReference, "AVX-REF-AMB-1");
      assert.equal(recovered.status, "SUCCEEDED");
      assert.equal(recovered.providerReference, "CHAPA-RECOVERED-1");

      // Non-ambiguous 404 verification error flags needsManualReview=true
      registerProvider("CHAPA", {
        ...chapaProvider,
        verifyRefund: async () => {
          const err = new Error("Refund not found at provider");
          err.isAmbiguous = false;
          throw err;
        },
      });

      updatedPayload = null;
      prisma.refund.findUnique = async () => baseRow;
      prisma.refund.update = async ({ data }) => ({ ...baseRow, ...data });

      const flagged = await refundService.verifyAndReconcileRefund("rfd-1");
      assert.equal(flagged.status, "PROCESSING");
      assert.equal(flagged.needsManualReview, true);
      assert.match(flagged.reconciliationNote, /not found/i);
    } finally {
      prisma.refund.findUnique = origFindUnique;
      prisma.refund.updateMany = origUpdateMany;
      prisma.refund.update = origUpdate;
    }
  });

  it("4. Keeps payment PENDING (never FAILED) when DB persistence fails after checkout initialization succeeds", async () => {
    const origTx = prisma.$transaction;
    const origUpdate = prisma.payment.update;
    const origUpdateMany = prisma.payment.updateMany;

    try {
      let markedFailed = false;
      prisma.$transaction = async () => ({
        payment: { id: "pay-init-1", txRef: "AVX-PAY-INIT-1", amount: "100.00", currency: "ETB" },
        order: { id: "ord-1", orderNumber: "AVX-2026-0001" },
        customer: { email: "a@b.com", fullName: "Test User" },
        event: { title: "Test Event" },
      });

      registerProvider("CHAPA", {
        ...chapaProvider,
        initializeCheckout: async () => ({
          checkoutUrl: "https://checkout.chapa.co/test",
          providerReference: "CHAPA-INIT-1",
          rawResponse: { status: "success" },
        }),
      });

      prisma.payment.update = async () => {
        throw new Error("Transient DB connection lost");
      };
      prisma.payment.updateMany = async ({ data }) => {
        if (data?.status === "FAILED") {
          markedFailed = true;
        }
        return { count: 1 };
      };

      await assert.rejects(
        () => paymentService.initiatePayment("user-1", "ord-1", { provider: "CHAPA" }),
        (err) => err.statusCode === 503
      );
      assert.equal(markedFailed, false);
    } finally {
      prisma.$transaction = origTx;
      prisma.payment.update = origUpdate;
      prisma.payment.updateMany = origUpdateMany;
    }
  });

  it("5. Sequences maintenance cycle: webhookRecovery -> paymentReconciliation -> expiry -> refundReconciliation", async () => {
    const origRecover = expiryReconciliationService.recoverStuckWebhooks;
    const origPayRec = expiryReconciliationService.reconcilePendingPayments;
    const origExpire = expiryReconciliationService.expireOverdueReservations;
    const origRefundRec = expiryReconciliationService.reconcileRefunds;

    try {
      const orderOfCalls = [];
      expiryReconciliationService.recoverStuckWebhooks = async () => {
        orderOfCalls.push("webhookRecovery");
        return { scannedCount: 0 };
      };
      expiryReconciliationService.reconcilePendingPayments = async () => {
        orderOfCalls.push("paymentReconciliation");
        return { scannedCount: 0 };
      };
      expiryReconciliationService.expireOverdueReservations = async () => {
        orderOfCalls.push("expiry");
        return { scannedCount: 0 };
      };
      expiryReconciliationService.reconcileRefunds = async () => {
        orderOfCalls.push("refundReconciliation");
        return { pendingScanned: 0 };
      };

      const cycle = await maintenanceScheduler.runMaintenanceCycle();
      assert.equal(cycle.skipped, false);
      assert.deepEqual(orderOfCalls, [
        "webhookRecovery",
        "paymentReconciliation",
        "expiry",
        "refundReconciliation",
      ]);
    } finally {
      expiryReconciliationService.recoverStuckWebhooks = origRecover;
      expiryReconciliationService.reconcilePendingPayments = origPayRec;
      expiryReconciliationService.expireOverdueReservations = origExpire;
      expiryReconciliationService.reconcileRefunds = origRefundRec;
    }
  });

  it("6. Reclaims stale PROCESSING webhooks and recovers them via recoverStuckWebhooks", async () => {
    const origFindPayment = prisma.payment.findUnique;
    const origWhCreate = prisma.webhookEvent.create;
    const origWhFindUnique = prisma.webhookEvent.findUnique;
    const origWhUpdate = prisma.webhookEvent.update;
    const origExecRaw = prisma.$executeRaw;
    const origQueryRaw = prisma.$queryRaw;
    const origVerifyByTxRef = paymentService.verifyPaymentByTxRef;

    try {
      registerProvider("CHAPA", {
        ...chapaProvider,
        verifyWebhookSignature: () => ({ valid: true }),
        parseWebhookEvent: () => ({
          eventKey: "charge.success:AVX-PAY-STALE:ref:success",
          txRef: "AVX-PAY-STALE",
        }),
      });

      prisma.payment.findUnique = async () => ({ id: "pay-stale-1" });
      prisma.webhookEvent.create = async () => {
        const err = new Error("Unique");
        err.code = "P2002";
        err.meta = { target: ["provider", "eventKey"] };
        throw err;
      };
      prisma.webhookEvent.findUnique = async () => ({
        id: "wh-stale-1",
        status: "PROCESSING",
        processingStartedAt: new Date(Date.now() - 300 * 1000),
      });
      prisma.$executeRaw = async () => 1;
      paymentService.verifyPaymentByTxRef = async () => ({
        outcome: "CONFIRMED",
        payment: { id: "pay-stale-1" },
      });
      prisma.webhookEvent.update = async ({ data }) => ({
        id: "wh-stale-1",
        ...data,
      });

      const whRes = await webhookService.receiveAndProcessWebhook({
        provider: "CHAPA",
        rawBody: "{}",
        payload: { tx_ref: "AVX-PAY-STALE" },
        headers: {},
      });
      assert.equal(whRes.duplicate, false);
      assert.equal(whRes.outcome, "CONFIRMED");
      assert.equal(whRes.webhookEvent.status, "PROCESSED");

      // Also verify recoverStuckWebhooks recovers a stuck PROCESSING row
      prisma.$queryRaw = async () => [
        { id: "wh-stuck-2", paymentId: "pay-stale-1", payload: { tx_ref: "AVX-PAY-STALE" } },
      ];
      const recSummary = await expiryReconciliationService.recoverStuckWebhooks({
        staleSeconds: 60,
      });
      assert.equal(recSummary.scannedCount, 1);
      assert.equal(recSummary.processed, 1);
    } finally {
      prisma.payment.findUnique = origFindPayment;
      prisma.webhookEvent.create = origWhCreate;
      prisma.webhookEvent.findUnique = origWhFindUnique;
      prisma.webhookEvent.update = origWhUpdate;
      prisma.$executeRaw = origExecRaw;
      prisma.$queryRaw = origQueryRaw;
      paymentService.verifyPaymentByTxRef = origVerifyByTxRef;
    }
  });
});
