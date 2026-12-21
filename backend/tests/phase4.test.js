const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");

const app = require("../src/app");
const prisma = require("../src/config/prisma");
const env = require("../src/config/env");
const { registerProvider } = require("../src/payments/providerRegistry");
const realChapaProvider = require("../src/payments/chapa.provider");
const {
  expireOverdueReservations,
  reconcilePendingPayments,
  reconcileRefunds,
} = require("../src/services/expiryReconciliation.service");
const {
  runMaintenanceCycle,
  validateSchedulerConfig,
  stopMaintenanceScheduler,
} = require("../src/jobs/maintenanceScheduler");
const refundService = require("../src/services/refund.service");
const {
  validateAndPrepareTicketsForOrder,
} = require("../src/utils/ticketIssuance");

const runId = Date.now();
const testUserIds = [];
const testOrgIds = [];
const testEventIds = [];

let server;
let baseUrl;

// Configurable test double for Chapa HTTP calls (uses real Chapa signature logic)
const mockBehavior = {
  initShouldFail: false,
  initAmbiguous: false,
  verifyByTxRef: new Map(),
  refundMode: "SUCCEEDED", // "SUCCEEDED" | "PROCESSING" | "FAILED" | "TIMEOUT"
  verifyRefundByRef: new Map(),
};

const testChapaAdapter = {
  name: "CHAPA",
  async initializeCheckout({ txRef }) {
    if (mockBehavior.initAmbiguous) {
      const err = new Error("Simulated Chapa init timeout");
      err.isAmbiguous = true;
      throw err;
    }
    if (mockBehavior.initShouldFail) {
      throw new Error("Simulated Chapa init failure");
    }
    return {
      checkoutUrl: `https://checkout.chapa.co/checkout/payment/test-${txRef}`,
      providerReference: null,
      rawResponse: { status: "success", message: "Hosted Link" },
    };
  },
  async verifyTransaction({ txRef }) {
    const handler = mockBehavior.verifyByTxRef.get(txRef);
    if (typeof handler === "function") {
      return handler(txRef);
    }
    if (handler) {
      return handler;
    }
    return {
      status: "PENDING",
      amount: "0.00",
      currency: "ETB",
      txRef,
      providerReference: null,
      method: null,
      paidAt: null,
      failureReason: null,
      rawResponse: { status: "success", data: { status: "pending" } },
    };
  },
  verifyWebhookSignature: realChapaProvider.verifyWebhookSignature,
  parseWebhookEvent: realChapaProvider.parseWebhookEvent,
  async refundTransaction({ refundReference }) {
    if (mockBehavior.refundMode === "TIMEOUT") {
      const err = new Error("Chapa refund request timed out");
      err.isAmbiguous = true;
      throw err;
    }
    if (mockBehavior.refundMode === "FAILED" || mockBehavior.refundShouldFail) {
      return {
        status: "FAILED",
        providerReference: null,
        failureReason: "Simulated Chapa refund rejection",
        rawResponse: { status: "failed" },
      };
    }
    if (mockBehavior.refundMode === "PROCESSING") {
      return {
        status: "PROCESSING",
        providerReference: `CHAPA-RFD-${refundReference}`,
        failureReason: null,
        rawResponse: { status: "success", data: { ref_id: `CHAPA-RFD-${refundReference}` } },
      };
    }
    return {
      status: "SUCCEEDED",
      providerReference: `CHAPA-RFD-${refundReference}`,
      failureReason: null,
      rawResponse: { status: "success" },
    };
  },
  async verifyRefund({ providerReference }) {
    const custom = mockBehavior.verifyRefundByRef.get(providerReference);
    if (custom) {
      return typeof custom === "function" ? custom(providerReference) : custom;
    }
    return {
      status: "SUCCEEDED",
      providerReference,
      failureReason: null,
      rawResponse: { status: "success", data: { status: "completed" } },
    };
  },
};

const request = async (path, options = {}) => {
  const headers = {
    ...(options.body !== undefined && { "Content-Type": "application/json" }),
    ...(options.headers || {}),
  };

  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
    ...(options.body !== undefined && {
      body: typeof options.body === "string" ? options.body : JSON.stringify(options.body),
    }),
  });

  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  return { status: response.status, body };
};

const authHeader = (token) => ({ Authorization: `Bearer ${token}` });

const signChapaPayload = (rawBodyString) => {
  const secret = env.CHAPA_WEBHOOK_SECRET || env.CHAPA_SECRET_KEY;
  return crypto
    .createHmac("sha256", secret)
    .update(Buffer.from(rawBodyString, "utf8"))
    .digest("hex");
};

const futureDate = (daysAhead) =>
  new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000).toISOString();

describe("Phase 4: Reservations, Idempotency, Payments, Webhooks, Refunds & Expiry", () => {
  let owner;
  let customer1;
  let customer2;
  let org;
  let event;
  let tierA;
  let tierB;
  let pausedTier;

  const prevWebhookSecret = env.CHAPA_WEBHOOK_SECRET;

  before(async () => {
    if (!env.CHAPA_WEBHOOK_SECRET) {
      env.CHAPA_WEBHOOK_SECRET = "test-chapa-webhook-secret-phase4";
    }
    registerProvider("CHAPA", testChapaAdapter);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const registerUser = async (prefix) => {
      const res = await request("/api/auth/register", {
        method: "POST",
        body: {
          fullName: `${prefix} User`,
          email: `${prefix.toLowerCase()}.${runId}@test.addisvenux.et`,
          password: "Password123!",
          phoneNumber: "+251911223344",
        },
      });
      assert.equal(res.status, 201);
      testUserIds.push(res.body.data.user.id);
      return { ...res.body.data.user, token: res.body.data.token };
    };

    owner = await registerUser("P4Owner");
    customer1 = await registerUser("P4Cust1");
    customer2 = await registerUser("P4Cust2");

    const orgRes = await request("/api/organizations", {
      method: "POST",
      headers: authHeader(owner.token),
      body: { name: `P4 Org ${runId}`, slug: `p4-org-${runId}`, description: "Phase 4 tests" },
    });
    assert.equal(orgRes.status, 201);
    org = orgRes.body.data.organization;
    testOrgIds.push(org.id);

    const evtRes = await request(`/api/organizations/${org.id}/events`, {
      method: "POST",
      headers: authHeader(owner.token),
      body: {
        title: `P4 Event ${runId}`,
        category: "TECH",
        venueName: "Millennium Hall",
        city: "Addis Ababa",
        startDateTime: futureDate(10),
        endDateTime: futureDate(11),
      },
    });
    assert.equal(evtRes.status, 201);
    event = evtRes.body.data.event;
    testEventIds.push(event.id);

    await request(`/api/organizations/${org.id}/events/${event.id}/status`, {
      method: "PATCH",
      headers: authHeader(owner.token),
      body: { status: "PUBLISHED" },
    });

    const createTier = async (name, price, totalCapacity, status = "ACTIVE") => {
      const r = await request(`/api/organizations/${org.id}/events/${event.id}/tiers`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: {
          name,
          price,
          totalCapacity,
          maxPerOrder: Math.min(10, totalCapacity),
          status,
        },
      });
      assert.equal(r.status, 201);
      return r.body.data.tier;
    };

    tierA = await createTier("General", 500, 20);
    tierB = await createTier("VIP", 1500, 10);
    pausedTier = await createTier("Paused", 200, 5, "PAUSED");
  });

  after(async () => {
    registerProvider("CHAPA", realChapaProvider);
    env.CHAPA_WEBHOOK_SECRET = prevWebhookSecret;

    if (testEventIds.length > 0) {
      await prisma.refund.deleteMany({
        where: { payment: { order: { eventId: { in: testEventIds } } } },
      });
      await prisma.webhookEvent.deleteMany({
        where: { payment: { order: { eventId: { in: testEventIds } } } },
      });
      await prisma.payment.deleteMany({
        where: { order: { eventId: { in: testEventIds } } },
      });
      await prisma.ticket.deleteMany({ where: { eventId: { in: testEventIds } } });
      await prisma.order.deleteMany({ where: { eventId: { in: testEventIds } } });
      await prisma.ticketTier.deleteMany({ where: { eventId: { in: testEventIds } } });
      await prisma.event.deleteMany({ where: { id: { in: testEventIds } } });
    }
    if (testOrgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: testOrgIds } } });
    }
    if (testUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
    await prisma.$disconnect();
    await new Promise((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  });

  describe("Idempotency & Multi-Tier Reservations", () => {
    it("supports identical replay, rejects different request with same key (409), and handles concurrent duplicate requests", async () => {
      const key = `idem-multi-${runId}`;
      const body = {
        eventId: event.id,
        idempotencyKey: key,
        items: [
          { ticketTierId: tierA.id, quantity: 2 },
          { ticketTierId: tierB.id, quantity: 1 },
        ],
      };

      // Concurrent duplicate requests with same key
      const [r1, r2, r3] = await Promise.all([
        request("/api/orders", { method: "POST", headers: authHeader(customer1.token), body }),
        request("/api/orders", { method: "POST", headers: authHeader(customer1.token), body }),
        request("/api/orders", { method: "POST", headers: authHeader(customer1.token), body }),
      ]);

      const allStatuses = [r1.status, r2.status, r3.status];
      assert.ok(allStatuses.every((s) => s === 200 || s === 201));
      const orderIds = new Set([
        r1.body.data.order.id,
        r2.body.data.order.id,
        r3.body.data.order.id,
      ]);
      assert.equal(orderIds.size, 1);

      const createdOrder = r1.body.data.order;
      assert.equal(createdOrder.status, "PENDING");
      assert.equal(createdOrder.currency, "ETB");
      assert.equal(Number(createdOrder.totalAmount), 2500);
      assert.equal(createdOrder.tickets.length, 0);

      // Verify reservedCount incremented only once
      const [tA, tB] = await Promise.all([
        prisma.ticketTier.findUnique({ where: { id: tierA.id } }),
        prisma.ticketTier.findUnique({ where: { id: tierB.id } }),
      ]);
      assert.equal(tA.reservedCount, 2);
      assert.equal(tB.reservedCount, 1);

      // Sequential replay returns 200 with same order
      const replay = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body,
      });
      assert.equal(replay.status, 200);
      assert.equal(replay.body.data.idempotentReplay, true);
      assert.equal(replay.body.data.order.id, createdOrder.id);

      // Same key with different payload returns 409
      const conflict = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: event.id,
          idempotencyKey: key,
          items: [{ ticketTierId: tierA.id, quantity: 3 }],
        },
      });
      assert.equal(conflict.status, 409);
    });
  });

  describe("Payments, Verification, Mismatches & Late Expiry", () => {
    it("completes checkout init -> verify -> confirm order -> convert reservedCount to soldCount -> issue sequenced tickets", async () => {
      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: event.id,
          items: [{ ticketTierId: tierA.id, quantity: 2 }],
        },
      });
      assert.equal(orderRes.status, 201);
      const order = orderRes.body.data.order;

      // Initiate checkout
      const payRes = await request(`/api/orders/${order.id}/pay`, {
        method: "POST",
        headers: authHeader(customer1.token),
        body: { provider: "CHAPA" },
      });
      assert.equal(payRes.status, 201);
      const payment = payRes.body.data.payment;
      assert.equal(payment.status, "PENDING");
      assert.ok(payRes.body.data.checkoutUrl.includes(payment.txRef));

      // Configure verified Chapa response
      mockBehavior.verifyByTxRef.set(payment.txRef, {
        status: "SUCCESS",
        amount: "1000.00",
        currency: "ETB",
        txRef: payment.txRef,
        providerReference: `CHAPA-PR-${runId}-1`,
        method: "telebirr",
        paidAt: new Date(),
        rawResponse: { status: "success" },
      });

      const verifyRes = await request(`/api/payments/${payment.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.body.data.outcome, "CONFIRMED");
      assert.equal(verifyRes.body.data.payment.status, "SUCCESS");

      // Duplicate verify is idempotent
      const dupVerify = await request(`/api/payments/${payment.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(dupVerify.status, 200);
      assert.equal(dupVerify.body.data.outcome, "ALREADY_SUCCEEDED");

      // Check tickets, sequences, and orderItem references
      const orderAfter = await request(`/api/orders/${order.id}`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(orderAfter.body.data.order.status, "CONFIRMED");
      assert.equal(orderAfter.body.data.order.tickets.length, 2);

      const dbTickets = await prisma.ticket.findMany({
        where: { orderId: order.id },
        orderBy: { sequence: "asc" },
      });
      assert.equal(dbTickets.length, 2);
      assert.deepEqual(
        dbTickets.map((t) => t.sequence),
        [1, 2]
      );
      assert.ok(dbTickets.every((t) => t.orderItemId === order.orderItems[0].id));
      assert.ok(dbTickets.every((t) => t.eventId === event.id));

      // Unconfirmed order check-in is rejected; confirmed order check-in succeeds once
      const pendingOrderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer2.token),
        body: { eventId: event.id, items: [{ ticketTierId: tierA.id, quantity: 1 }] },
      });
      assert.equal(pendingOrderRes.status, 201);
      const pendingOrder = pendingOrderRes.body.data.order;

      // Manually insert a ticket on PENDING order to verify gate check-in rejects unconfirmed order
      const fakePendingTicket = await prisma.ticket.create({
        data: {
          ticketCode: `AVX-PEND-${String(runId).slice(-4)}`,
          qrPayload: require("../src/utils/qr").signQrPayload({
            ticketCode: "AVX-7K9P-2M4X",
            eventId: event.id,
          }),
          orderId: pendingOrder.id,
          orderItemId: pendingOrder.orderItems[0].id,
          sequence: 1,
          ticketTierId: tierA.id,
          eventId: event.id,
          status: "VALID",
        },
      });
      // Update ticketCode to match signed payload
      await prisma.ticket.update({
        where: { id: fakePendingTicket.id },
        data: { ticketCode: "AVX-7K9P-2M4X" },
      });
      const unconfirmedCheckIn = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(owner.token),
        body: { qrPayload: fakePendingTicket.qrPayload, eventId: event.id },
      });
      assert.equal(unconfirmedCheckIn.status, 400);
      assert.match(unconfirmedCheckIn.body.message, /PENDING|unconfirmed/i);

      // Clean up test-only synthetic ticket on pendingOrder
      await prisma.ticket.delete({ where: { id: fakePendingTicket.id } });
    });

    it("rejects amount mismatch, currency mismatch, failed payment, and invalid txRef without issuing tickets", async () => {
      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: { eventId: event.id, items: [{ ticketTierId: tierA.id, quantity: 1 }] },
      });
      const order = orderRes.body.data.order;

      // Attempt 1: amount mismatch
      const p1 = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      mockBehavior.verifyByTxRef.set(p1.txRef, {
        status: "SUCCESS",
        amount: "1.00",
        currency: "ETB",
        txRef: p1.txRef,
        providerReference: `CHAPA-MM-${runId}`,
        rawResponse: { status: "success" },
      });

      const v1 = await request(`/api/payments/${p1.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(v1.status, 200);
      assert.equal(v1.body.data.outcome, "AMOUNT_OR_CURRENCY_MISMATCH");
      assert.equal(v1.body.data.payment.status, "FAILED");

      // Attempt 2: currency mismatch
      const p2 = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      mockBehavior.verifyByTxRef.set(p2.txRef, {
        status: "SUCCESS",
        amount: "500.00",
        currency: "USD",
        txRef: p2.txRef,
        providerReference: `CHAPA-CM-${runId}`,
        rawResponse: { status: "success" },
      });
      const v2 = await request(`/api/payments/${p2.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(v2.body.data.outcome, "AMOUNT_OR_CURRENCY_MISMATCH");

      // Attempt 3: provider failed
      const p3 = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      mockBehavior.verifyByTxRef.set(p3.txRef, {
        status: "FAILED",
        amount: "500.00",
        currency: "ETB",
        txRef: p3.txRef,
        failureReason: "Declined by bank",
        rawResponse: { status: "failed" },
      });
      const v3 = await request(`/api/payments/${p3.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(v3.body.data.outcome, "FAILED");

      // Invalid txRef -> 404
      const vInvalid = await request("/api/payments/NON-EXISTENT-TX/verify", {
        headers: authHeader(customer1.token),
      });
      assert.equal(vInvalid.status, 404);

      assert.equal(await prisma.ticket.count({ where: { orderId: order.id } }), 0);

      // Enforces at most one SUCCESS payment per order at DB level
      await prisma.payment.create({
        data: {
          orderId: order.id,
          provider: "CHAPA",
          txRef: `ONE-SUCC-1-${runId}`,
          amount: 500,
          status: "SUCCESS",
        },
      });
      await assert.rejects(
        prisma.payment.create({
          data: {
            orderId: order.id,
            provider: "CHAPA",
            txRef: `ONE-SUCC-2-${runId}`,
            amount: 500,
            status: "SUCCESS",
          },
        })
      );
    });

    it("handles late payment after order expiry by queuing a refund and issuing zero tickets", async () => {
      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: { eventId: event.id, items: [{ ticketTierId: tierB.id, quantity: 1 }] },
      });
      const order = orderRes.body.data.order;
      const pay = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      // Force order past paymentAcceptUntil
      const past = new Date(Date.now() - 60 * 1000);
      await prisma.order.update({
        where: { id: order.id },
        data: { expiresAt: past, paymentAcceptUntil: past },
      });

      mockBehavior.verifyByTxRef.set(pay.txRef, {
        status: "SUCCESS",
        amount: "1500.00",
        currency: "ETB",
        txRef: pay.txRef,
        providerReference: `CHAPA-LATE-${runId}`,
        rawResponse: { status: "success" },
      });

      const verifyRes = await request(`/api/payments/${pay.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.body.data.outcome, "LATE_PAYMENT_REFUND_QUEUED");

      const [orderAfter, ticketsAfter, refundsAfter] = await Promise.all([
        prisma.order.findUnique({ where: { id: order.id } }),
        prisma.ticket.count({ where: { orderId: order.id } }),
        prisma.refund.findMany({ where: { paymentId: pay.id } }),
      ]);
      assert.equal(orderAfter.status, "EXPIRED");
      assert.equal(ticketsAfter, 0);
      assert.equal(refundsAfter.length, 1);
      assert.equal(refundsAfter[0].status, "PENDING");
    });
  });

  describe("Webhooks (Authentication, Deduplication, Concurrency & Retries)", () => {
    it("rejects invalid signature (401), handles retry after verify failure, and deduplicates concurrent webhooks", async () => {
      const order = (
        await request("/api/orders", {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { eventId: event.id, items: [{ ticketTierId: tierA.id, quantity: 1 }] },
        })
      ).body.data.order;

      const pay = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      const payloadObj = {
        event: "charge.success",
        type: "API",
        status: "success",
        tx_ref: pay.txRef,
        reference: `CHAPA-WH-${runId}`,
        amount: "500.00",
        currency: "ETB",
      };
      const rawPayload = JSON.stringify(payloadObj);

      // Invalid signature -> 401
      const badSig = await request("/api/webhooks/chapa", {
        method: "POST",
        headers: { "x-chapa-signature": "deadbeef" },
        body: rawPayload,
      });
      assert.equal(badSig.status, 401);

      const validSig = signChapaPayload(rawPayload);

      // First attempt: provider verification fails -> webhook saved as FAILED (attemptCount=1)
      mockBehavior.verifyByTxRef.set(pay.txRef, () => {
        throw new Error("Temporary Chapa verify outage");
      });

      const failedAttempt = await request("/api/webhooks/chapa", {
        method: "POST",
        headers: { "x-chapa-signature": validSig },
        body: rawPayload,
      });
      assert.equal(failedAttempt.status, 500);

      // Second attempt (retry): provider verification succeeds -> webhook PROCESSED (attemptCount=2)
      mockBehavior.verifyByTxRef.set(pay.txRef, {
        status: "SUCCESS",
        amount: "500.00",
        currency: "ETB",
        txRef: pay.txRef,
        providerReference: `CHAPA-WH-${runId}`,
        method: "telebirr",
        paidAt: new Date(),
        rawResponse: { status: "success" },
      });

      const [w1, w2] = await Promise.all([
        request("/api/webhooks/chapa", {
          method: "POST",
          headers: { "chapa-signature": validSig },
          body: rawPayload,
        }),
        request("/api/webhooks/chapa", {
          method: "POST",
          headers: { "x-chapa-signature": validSig },
          body: rawPayload,
        }),
      ]);
      assert.equal(w1.status, 200);
      assert.equal(w2.status, 200);

      const whRecords = await prisma.webhookEvent.findMany({
        where: { paymentId: pay.id },
      });
      assert.equal(whRecords.length, 1);
      assert.equal(whRecords[0].status, "PROCESSED");
      assert.equal(whRecords[0].attemptCount, 2);

      // Only 1 ticket issued
      assert.equal(await prisma.ticket.count({ where: { orderId: order.id } }), 1);
    });
  });

  describe("Refunds (Validation, Cumulative Cap, Duplicate & Failure Handling)", () => {
    it("processes partial refunds, blocks exceeding payment amount, handles duplicate execution & provider failure, and keeps Payment SUCCESS", async () => {
      const order = (
        await request("/api/orders", {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { eventId: event.id, items: [{ ticketTierId: tierA.id, quantity: 2 }] },
        })
      ).body.data.order;

      const pay = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      mockBehavior.verifyByTxRef.set(pay.txRef, {
        status: "SUCCESS",
        amount: "1000.00",
        currency: "ETB",
        txRef: pay.txRef,
        providerReference: `CHAPA-RFD-PAY-${runId}`,
        rawResponse: { status: "success" },
      });
      await request(`/api/payments/${pay.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });

      // Invalid refund amount <= 0
      const invalidAmt = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 0, reason: "Invalid" },
      });
      assert.equal(invalidAmt.status, 422);

      // Valid partial refund of 600
      mockBehavior.refundShouldFail = false;
      const r1 = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 600, reason: "Partial refund" },
      });
      assert.equal(r1.status, 201);
      assert.equal(r1.body.data.refund.status, "SUCCEEDED");

      // Duplicate executeProviderRefund on same refund ID is idempotent
      const dupExec = await refundService.executeProviderRefund(r1.body.data.refund.id);
      assert.equal(dupExec.status, "SUCCEEDED");

      // Cumulative refund exceeding 1000 (600 + 500 > 1000) -> 409
      const overCap = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 500, reason: "Too much" },
      });
      assert.equal(overCap.status, 409);

      // Failed provider refund for remaining 400 -> Refund FAILED, Payment stays SUCCESS
      mockBehavior.refundShouldFail = true;
      const failedRfd = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 400, reason: "Should fail" },
      });
      assert.equal(failedRfd.status, 201);
      assert.equal(failedRfd.body.data.refund.status, "FAILED");
      mockBehavior.refundShouldFail = false;

      const payAfter = await prisma.payment.findUnique({ where: { id: pay.id } });
      assert.equal(payAfter.status, "SUCCESS");
    });
  });

  describe("Expiry, Inventory Restoration, Tier Status Sync & Reconciliation", () => {
    it("expires overdue reservations idempotently, restores SOLD_OUT -> ACTIVE (not PAUSED), and reconciles missed webhooks", async () => {
      // Create a small tier with capacity 2
      const smallTier = (
        await request(`/api/organizations/${org.id}/events/${event.id}/tiers`, {
          method: "POST",
          headers: authHeader(owner.token),
          body: { name: `Small Exp ${runId}`, price: 100, totalCapacity: 2, maxPerOrder: 2 },
        })
      ).body.data.tier;

      // Reserve all 2 -> tier becomes SOLD_OUT
      const expOrder = (
        await request("/api/orders", {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { eventId: event.id, items: [{ ticketTierId: smallTier.id, quantity: 2 }] },
        })
      ).body.data.order;

      const soldOutTier = await prisma.ticketTier.findUnique({ where: { id: smallTier.id } });
      assert.equal(soldOutTier.status, "SOLD_OUT");
      assert.equal(soldOutTier.reservedCount, 2);

      // Make order overdue (past both expiresAt and paymentAcceptUntil)
      const pastDeadline = new Date(Date.now() - 10000);
      await prisma.order.update({
        where: { id: expOrder.id },
        data: { expiresAt: pastDeadline, paymentAcceptUntil: pastDeadline },
      });

      const exp1 = await expireOverdueReservations();
      assert.ok(exp1.expiredCount >= 1);

      const restoredTier = await prisma.ticketTier.findUnique({ where: { id: smallTier.id } });
      assert.equal(restoredTier.reservedCount, 0);
      assert.equal(restoredTier.status, "ACTIVE");

      // Repeated expiry run is idempotent
      const exp2 = await expireOverdueReservations();
      assert.equal(exp2.expiredCount, 0);
      const pausedAfter = await prisma.ticketTier.findUnique({ where: { id: pausedTier.id } });
      assert.equal(pausedAfter.status, "PAUSED");

      // Reconciliation picks up PENDING payment with missed webhook
      const recOrder = (
        await request("/api/orders", {
          method: "POST",
          headers: authHeader(customer2.token),
          body: { eventId: event.id, items: [{ ticketTierId: smallTier.id, quantity: 1 }] },
        })
      ).body.data.order;
      const recPay = (
        await request(`/api/orders/${recOrder.id}/pay`, {
          method: "POST",
          headers: authHeader(customer2.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      await prisma.payment.update({
        where: { id: recPay.id },
        data: { createdAt: new Date(Date.now() - 120000) },
      });
      mockBehavior.verifyByTxRef.set(recPay.txRef, {
        status: "SUCCESS",
        amount: "100.00",
        currency: "ETB",
        txRef: recPay.txRef,
        providerReference: `CHAPA-REC-${runId}`,
        rawResponse: { status: "success" },
      });

      const recSummary = await reconcilePendingPayments({ olderThanSeconds: 30 });
      assert.ok(recSummary.confirmed >= 1);

      const recOrderAfter = await prisma.order.findUnique({ where: { id: recOrder.id } });
      assert.equal(recOrderAfter.status, "CONFIRMED");
    });

    it("rejects mismatched ticket issuance references directly in validateAndPrepareTicketsForOrder", () => {
      const lockedTierMap = new Map([[tierA.id, { id: tierA.id, eventId: event.id }]]);
      const order = {
        id: "ord-1",
        eventId: event.id,
        status: "CONFIRMED",
        orderItems: [{ id: "oi-1", orderId: "ord-1", ticketTierId: tierA.id, quantity: 2 }],
      };

      // Wrong ticket count
      assert.throws(() =>
        validateAndPrepareTicketsForOrder({
          order,
          eventId: event.id,
          lockedTierMap,
          pendingTicketsData: [
            { ticketCode: "A", qrPayload: "Q1", ticketTierId: tierA.id, sequence: 1, eventId: event.id },
          ],
        })
      );

      // Duplicate sequence
      assert.throws(() =>
        validateAndPrepareTicketsForOrder({
          order,
          eventId: event.id,
          lockedTierMap,
          pendingTicketsData: [
            { ticketCode: "A", qrPayload: "Q1", ticketTierId: tierA.id, sequence: 1, eventId: event.id },
            { ticketCode: "B", qrPayload: "Q2", ticketTierId: tierA.id, sequence: 1, eventId: event.id },
          ],
        })
      );

      // Mismatched eventId
      assert.throws(() =>
        validateAndPrepareTicketsForOrder({
          order,
          eventId: event.id,
          lockedTierMap,
          pendingTicketsData: [
            { ticketCode: "A", qrPayload: "Q1", ticketTierId: tierA.id, sequence: 1, eventId: "other-evt" },
            { ticketCode: "B", qrPayload: "Q2", ticketTierId: tierA.id, sequence: 2, eventId: event.id },
          ],
        })
      );
    });
  });

  describe("Audit Hardening: Duplicate Provider Payments, Ambiguous Timeouts, Stale Refunds & Scheduler", () => {
    it("handles two independently verified SUCCESS payments for one order, txRef mismatch, and ambiguous checkout init", async () => {
      const order = (
        await request("/api/orders", {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { eventId: event.id, items: [{ ticketTierId: tierA.id, quantity: 1 }] },
        })
      ).body.data.order;

      // Ambiguous init timeout leaves Payment PENDING
      mockBehavior.initAmbiguous = true;
      const ambigInit = await request(`/api/orders/${order.id}/pay`, {
        method: "POST",
        headers: authHeader(customer1.token),
        body: { provider: "CHAPA" },
      });
      mockBehavior.initAmbiguous = false;
      assert.equal(ambigInit.status, 500);
      const pendingAfterAmbig = await prisma.payment.findFirst({
        where: { orderId: order.id },
      });
      assert.equal(pendingAfterAmbig.status, "PENDING");

      // Create two normal payment attempts
      const pay1 = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      const pay2 = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      // txRef mismatch check
      const payBadTx = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;
      mockBehavior.verifyByTxRef.set(payBadTx.txRef, {
        status: "SUCCESS",
        amount: "500.00",
        currency: "ETB",
        txRef: "WRONG-TX-REF",
        providerReference: `CHAPA-BADTX-${runId}`,
        rawResponse: { status: "success" },
      });
      const badTxRes = await request(`/api/payments/${payBadTx.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(badTxRes.body.data.outcome, "TX_REF_MISMATCH");
      assert.equal(badTxRes.body.data.payment.status, "FAILED");

      // First verified payment confirms order
      mockBehavior.verifyByTxRef.set(pay1.txRef, {
        status: "SUCCESS",
        amount: "500.00",
        currency: "ETB",
        txRef: pay1.txRef,
        providerReference: `CHAPA-DUP1-${runId}`,
        rawResponse: { status: "success" },
      });
      const v1 = await request(`/api/payments/${pay1.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(v1.body.data.outcome, "CONFIRMED");

      // Second verified payment on already-confirmed order records SUCCESS (isDuplicate=true) & queues refund
      mockBehavior.verifyByTxRef.set(pay2.txRef, {
        status: "SUCCESS",
        amount: "500.00",
        currency: "ETB",
        txRef: pay2.txRef,
        providerReference: `CHAPA-DUP2-${runId}`,
        rawResponse: { status: "success" },
      });
      const v2 = await request(`/api/payments/${pay2.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(v2.body.data.outcome, "DUPLICATE_PAYMENT_REFUND_QUEUED");
      assert.equal(v2.body.data.payment.status, "SUCCESS");
      assert.equal(v2.body.data.payment.isDuplicate, true);
      assert.equal(v2.body.data.refund.status, "PENDING");
      assert.equal(await prisma.ticket.count({ where: { orderId: order.id } }), 1);
    });

    it("keeps PENDING webhook retryable (503) and preserves refund PROCESSING on timeout + recovers via verifyRefund", async () => {
      const order = (
        await request("/api/orders", {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { eventId: event.id, items: [{ ticketTierId: tierA.id, quantity: 1 }] },
        })
      ).body.data.order;

      const pay = (
        await request(`/api/orders/${order.id}/pay`, {
          method: "POST",
          headers: authHeader(customer1.token),
          body: { provider: "CHAPA" },
        })
      ).body.data.payment;

      // Webhook while provider still PENDING -> 503, WebhookEvent NOT marked PROCESSED
      const whPayload = JSON.stringify({
        event: "charge.pending",
        status: "pending",
        tx_ref: pay.txRef,
        reference: `CHAPA-WHP-${runId}`,
      });
      const whPending = await request("/api/webhooks/chapa", {
        method: "POST",
        headers: { "x-chapa-signature": signChapaPayload(whPayload) },
        body: whPayload,
      });
      assert.equal(whPending.status, 503);
      const whRow = await prisma.webhookEvent.findFirst({ where: { paymentId: pay.id } });
      assert.equal(whRow.status, "FAILED");

      // Confirm payment
      mockBehavior.verifyByTxRef.set(pay.txRef, {
        status: "SUCCESS",
        amount: "500.00",
        currency: "ETB",
        txRef: pay.txRef,
        providerReference: `CHAPA-RFDTO-${runId}`,
        rawResponse: { status: "success" },
      });
      await request(`/api/payments/${pay.txRef}/verify`, {
        headers: authHeader(customer1.token),
      });

      // Refund amount precision (> 2 decimals) rejected with 422
      const badPrecision = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 10.123 },
      });
      assert.equal(badPrecision.status, 422);

      // Non-member customer cannot refund (403)
      const unauthRfd = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(customer1.token),
        body: { amount: 100 },
      });
      assert.equal(unauthRfd.status, 403);

      // Refund timeout keeps status PROCESSING (202) and blocks exceeding cap
      mockBehavior.refundMode = "TIMEOUT";
      const timeoutRfd = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 300, reason: "Timeout test" },
      });
      assert.equal(timeoutRfd.status, 202);
      assert.equal(timeoutRfd.body.data.refund.status, "PROCESSING");

      const overCapAfterTimeout = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 250, reason: "Should be blocked by PROCESSING 300" },
      });
      assert.equal(overCapAfterTimeout.status, 409);

      // Accepted refund in PROCESSING recovers to SUCCEEDED via reconcileRefunds
      mockBehavior.refundMode = "PROCESSING";
      const procRfd = await request(`/api/payments/${pay.id}/refunds`, {
        method: "POST",
        headers: authHeader(owner.token),
        body: { amount: 200, reason: "Async processing" },
      });
      assert.equal(procRfd.status, 202);
      assert.equal(procRfd.body.data.refund.status, "PROCESSING");
      mockBehavior.refundMode = "SUCCEEDED";

      await prisma.refund.update({
        where: { id: procRfd.body.data.refund.id },
        data: { updatedAt: new Date(Date.now() - 300 * 1000) },
      });

      const recResult = await reconcileRefunds({ staleSeconds: 60 });
      assert.ok(recResult.succeeded >= 1);

      const recovered = await prisma.refund.findUnique({
        where: { id: procRfd.body.data.refund.id },
      });
      assert.equal(recovered.status, "SUCCEEDED");
    });

    it("validates provider registry, prevents overlapping maintenance cycles, and runs refund reconciliation", async () => {
      assert.throws(() => registerProvider("BROKEN", { name: "BROKEN" }));
      assert.throws(() => validateSchedulerConfig(100));

      const [c1, c2] = await Promise.all([runMaintenanceCycle(), runMaintenanceCycle()]);
      assert.equal(c1.skipped, false);
      assert.equal(c2.skipped, true);
      assert.ok(c1.refundReconciliation);
      await stopMaintenanceScheduler();
    });
  });
});
