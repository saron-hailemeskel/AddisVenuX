const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const app = require("../src/app");
const prisma = require("../src/config/prisma");
const { verifyQrPayload } = require("../src/utils/qr");
const { executeWithCodeCollisionRetry, getOrderById } = require("../src/services/order.service");
const paymentService = require("../src/services/payment.service");
const tierService = require("../src/services/tier.service");

const confirmReservedOrder = async (order) => {
  const txRef = `TEST-TX-${order.id}`;
  await prisma.payment.create({
    data: {
      orderId: order.id,
      provider: "CHAPA",
      txRef,
      amount: order.totalAmount,
      currency: order.currency || "ETB",
      status: "PENDING",
      expiresAt: order.expiresAt,
    },
  });
  const result = await paymentService.applyVerifiedPaymentResult(txRef, {
    status: "SUCCESS",
    amount: String(order.totalAmount),
    currency: order.currency || "ETB",
    txRef,
    providerReference: `CHAPA-REF-${order.id}`,
    method: "telebirr",
    paidAt: new Date(),
    rawResponse: { status: "success" },
  });
  assert.equal(result.outcome, "CONFIRMED");
  return getOrderById(order.userId, order.id);
};
const errorHandler = require("../src/middleware/errorHandler");
const AppError = require("../src/utils/appError");

const runId = Date.now();
const testUserIds = [];
const testOrgIds = [];
const testEventIds = [];

let server;
let baseUrl;

const request = async (path, options = {}) => {
  const headers = {
    ...(options.body !== undefined && { "Content-Type": "application/json" }),
    ...(options.headers || {}),
  };

  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
  });

  const body = await response.json();
  return { status: response.status, body };
};

const authHeader = (token) => ({ Authorization: `Bearer ${token}` });

const futureDate = (daysAhead) =>
  new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000).toISOString();

/**
 * Polls PostgreSQL's pg_stat_activity until a backend in the current database
 * is genuinely blocked by the exact lock-holding transaction backend PID.
 */
const waitForBlockedLock = async (blockerPid, timeoutMs = 5000) => {
  assert.equal(typeof blockerPid, "number", "blockerPid must be a PostgreSQL backend PID");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRaw`
      SELECT COUNT(*)::int AS "blockedCount"
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND ${blockerPid} = ANY(pg_blocking_pids(pid))
    `;
    if (rows[0].blockedCount > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for a PostgreSQL lock blocked by PID ${blockerPid}`);
};

/**
 * Runs a controlled lock-holding transaction and guarantees release + settlement
 * in a finally block even if an assertion or wait throws.
 */
const runWithHeldLock = async (txWork, whileLocked) => {
  let releaseLock;
  let markReady;
  const readyPromise = new Promise((resolve) => {
    markReady = resolve;
  });
  const releasePromise = new Promise((resolve) => {
    releaseLock = resolve;
  });

  let holderPid;
  let released = false;
  const safeRelease = () => {
    if (!released) {
      released = true;
      releaseLock();
    }
  };

  let txPromise;
  try {
    txPromise = prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS "pid"`;
      holderPid = Number(pid);
      await txWork(tx);
      markReady();
      await releasePromise;
    });

    await Promise.race([
      readyPromise,
      txPromise.then(() => {
        throw new Error("Lock-holding transaction exited before signaling ready");
      }),
    ]);

    return await whileLocked({ holderPid, release: safeRelease, txPromise });
  } finally {
    safeRelease();
    if (txPromise) {
      await Promise.allSettled([txPromise]);
    }
  }
};

const registerUser = async (label) => {
  const email = `phase3-${runId}-${label}@example.com`;
  const res = await request("/api/auth/register", {
    method: "POST",
    body: {
      fullName: `Phase3 ${label}`,
      email,
      password: "StrongPassword123",
    },
  });
  assert.equal(res.status, 201, `Register failed for ${label}: ${JSON.stringify(res.body)}`);
  testUserIds.push(res.body.data.user.id);
  return {
    id: res.body.data.user.id,
    email: res.body.data.user.email,
    token: res.body.data.token,
  };
};

describe("Phase 3: Ticketing Engine, Concurrency & Digital Entry", () => {
  let ownerA;
  let adminA;
  let staffA;
  let ownerB;
  let customer1;
  let customer2;
  let orgA;
  let orgB;
  let publishedEventA;
  let draftEventA;
  let eventB;

  before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;

    ownerA = await registerUser("ownerA");
    adminA = await registerUser("adminA");
    staffA = await registerUser("staffA");
    ownerB = await registerUser("ownerB");
    customer1 = await registerUser("customer1");
    customer2 = await registerUser("customer2");

    const createOrg = async (token, name, slug) => {
      const res = await request("/api/organizations", {
        method: "POST",
        headers: authHeader(token),
        body: { name, slug },
      });
      assert.equal(res.status, 201);
      testOrgIds.push(res.body.data.organization.id);
      return res.body.data.organization;
    };

    orgA = await createOrg(ownerA.token, "Phase3 Org A", `p3-org-a-${runId}`);
    orgB = await createOrg(ownerB.token, "Phase3 Org B", `p3-org-b-${runId}`);

    await request(`/api/organizations/${orgA.id}/members`, {
      method: "POST",
      headers: authHeader(ownerA.token),
      body: { email: adminA.email, role: "ADMIN" },
    });
    await request(`/api/organizations/${orgA.id}/members`, {
      method: "POST",
      headers: authHeader(ownerA.token),
      body: { email: staffA.email, role: "STAFF" },
    });

    const createEvent = async (token, orgId, title, publish = true) => {
      const res = await request(`/api/organizations/${orgId}/events`, {
        method: "POST",
        headers: authHeader(token),
        body: {
          title,
          category: "TECH",
          venueName: "Millennium Hall",
          city: "Addis Ababa",
          startDateTime: futureDate(20),
          endDateTime: futureDate(21),
        },
      });
      assert.equal(res.status, 201);
      const evt = res.body.data.event;
      testEventIds.push(evt.id);

      if (publish) {
        const pub = await request(
          `/api/organizations/${orgId}/events/${evt.id}/status`,
          {
            method: "PATCH",
            headers: authHeader(token),
            body: { status: "PUBLISHED" },
          }
        );
        assert.equal(pub.status, 200);
      }
      return evt;
    };

    publishedEventA = await createEvent(ownerA.token, orgA.id, `P3 Published ${runId}`, true);
    draftEventA = await createEvent(ownerA.token, orgA.id, `P3 Draft ${runId}`, false);
    eventB = await createEvent(ownerB.token, orgB.id, `P3 Org B Event ${runId}`, true);
  });

  after(async () => {
    // Delete only records created by this test run in reverse FK dependency order.
    if (testEventIds.length > 0) {
      await prisma.refund.deleteMany({ where: { payment: { order: { eventId: { in: testEventIds } } } } });
      await prisma.webhookEvent.deleteMany({ where: { payment: { order: { eventId: { in: testEventIds } } } } });
      await prisma.payment.deleteMany({ where: { order: { eventId: { in: testEventIds } } } });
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

  describe("Ticket Tier Management", () => {
    let regularTier;
    let vipTier;
    let pausedTier;
    let draftTier;

    it("OWNER and ADMIN can create ticket tiers with availableCapacity = totalCapacity", async () => {
      const regRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: {
            name: "Regular",
            description: "General admission",
            price: 500,
            totalCapacity: 20,
            maxPerOrder: 5,
          },
        }
      );
      assert.equal(regRes.status, 201);
      regularTier = regRes.body.data.tier;
      assert.equal(regularTier.totalCapacity, 20);
      assert.equal(regularTier.availableCapacity, 20);
      assert.equal(regularTier.status, "ACTIVE");

      const vipRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(adminA.token),
          body: {
            name: "VIP",
            price: 1500,
            totalCapacity: 10,
            maxPerOrder: 3,
          },
        }
      );
      assert.equal(vipRes.status, 201);
      vipTier = vipRes.body.data.tier;

      const pausedRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: {
            name: "Paused Early Bird",
            price: 200,
            totalCapacity: 10,
            status: "PAUSED",
          },
        }
      );
      assert.equal(pausedRes.status, 201);
      pausedTier = pausedRes.body.data.tier;
      assert.equal(pausedTier.status, "PAUSED");

      const draftTierRes = await request(
        `/api/organizations/${orgA.id}/events/${draftEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: {
            name: "Draft Tier",
            price: 100,
            totalCapacity: 10,
          },
        }
      );
      assert.equal(draftTierRes.status, 201);
      draftTier = draftTierRes.body.data.tier;
    });

    it("rejects invalid prices and capacities with 422", async () => {
      const badPrice = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Bad Price", price: -10, totalCapacity: 5 },
        }
      );
      assert.equal(badPrice.status, 422);

      const zeroCap = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Zero Cap", price: 100, totalCapacity: 0 },
        }
      );
      assert.equal(zeroCap.status, 422);

      const floatCap = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Float Cap", price: 100, totalCapacity: 2.5 },
        }
      );
      assert.equal(floatCap.status, 422);
    });

    it("STAFF can list tiers but cannot create, update, or delete tiers", async () => {
      const listRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        { headers: authHeader(staffA.token) }
      );
      assert.equal(listRes.status, 200);
      assert.ok(listRes.body.data.tiers.length >= 3);

      const createRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(staffA.token),
          body: { name: "Staff Tier", price: 100, totalCapacity: 5 },
        }
      );
      assert.equal(createRes.status, 403);

      const patchRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${regularTier.id}`,
        {
          method: "PATCH",
          headers: authHeader(staffA.token),
          body: { price: 1 },
        }
      );
      assert.equal(patchRes.status, 403);

      const delRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${regularTier.id}`,
        {
          method: "DELETE",
          headers: authHeader(staffA.token),
        }
      );
      assert.equal(delRes.status, 403);
    });

    it("blocks cross-tenant tier access and updates", async () => {
      const res = await request(
        `/api/organizations/${orgA.id}/events/${eventB.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Cross Tenant Tier", price: 100, totalCapacity: 5 },
        }
      );
      assert.equal(res.status, 404);
    });

    it("allows updating tier and deleting unused tier", async () => {
      const tempRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Temp Tier", price: 300, totalCapacity: 5 },
        }
      );
      const tempTierId = tempRes.body.data.tier.id;

      const patchRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${tempTierId}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { price: 350, status: "PAUSED" },
        }
      );
      assert.equal(patchRes.status, 200);
      assert.equal(Number(patchRes.body.data.tier.price), 350);
      assert.equal(patchRes.body.data.tier.status, "PAUSED");

      const delRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${tempTierId}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(delRes.status, 200);
    });

    it("handles orders, server-side pricing, multi-tier rollback, capacity & delete protection", async () => {
      // Multi-tier order: 2 Regular (500) + 1 VIP (1500) = 2500 ETB (forged price ignored)
      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: publishedEventA.id,
          totalAmount: 1, // MUST be ignored
          status: "CONFIRMED",
          items: [
            { ticketTierId: regularTier.id, quantity: 2, unitPrice: 0 },
            { ticketTierId: vipTier.id, quantity: 1, unitPrice: 0 },
          ],
        },
      });
      assert.equal(orderRes.status, 201);
      const reservedOrder = orderRes.body.data.order;
      assert.match(reservedOrder.orderNumber, /^AVX-\d{4}-[0-9A-F]{16}$/);
      assert.equal(Number(reservedOrder.totalAmount), 2500);
      assert.equal(reservedOrder.status, "PENDING");
      assert.equal(reservedOrder.orderItems.length, 2);
      assert.equal(reservedOrder.tickets.length, 0);

      // Confirm via verified payment to issue tickets
      const order = await confirmReservedOrder(reservedOrder);
      assert.equal(order.status, "CONFIRMED");
      assert.equal(order.tickets.length, 3);

      // Verify QR signature & absence of PII in qrPayload
      for (const ticket of order.tickets) {
        assert.match(ticket.ticketCode, /^AVX-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
        assert.ok(!ticket.qrPayload.includes(customer1.email));
        const verified = verifyQrPayload(ticket.qrPayload);
        assert.equal(verified.ticketCode, ticket.ticketCode);
        assert.equal(verified.eventId, publishedEventA.id);
      }

      // Cannot reduce capacity below sold quantity (2 sold on regularTier)
      const reduceFail = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${regularTier.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { totalCapacity: 1 },
        }
      );
      assert.equal(reduceFail.status, 409);

      // Cannot delete tier with historical orders/tickets
      const deleteWithHistory = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${regularTier.id}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(deleteWithHistory.status, 409);

      // Cannot bypass maxPerOrder (5) by splitting the same tier across 2 lines
      const splitBypass = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: publishedEventA.id,
          items: [
            { ticketTierId: regularTier.id, quantity: 3 },
            { ticketTierId: regularTier.id, quantity: 3 },
          ],
        },
      });
      assert.equal(splitBypass.status, 422);

      // Cannot purchase invalid quantities
      const zeroQty = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: publishedEventA.id,
          items: [{ ticketTierId: regularTier.id, quantity: 0 }],
        },
      });
      assert.equal(zeroQty.status, 422);

      // Cannot purchase inactive (PAUSED) tier
      const pausedBuy = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: publishedEventA.id,
          items: [{ ticketTierId: pausedTier.id, quantity: 1 }],
        },
      });
      assert.equal(pausedBuy.status, 400);

      // Cannot purchase tickets for unpublished (DRAFT) event
      const draftBuy = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: draftEventA.id,
          items: [{ ticketTierId: draftTier.id, quantity: 1 }],
        },
      });
      assert.equal(draftBuy.status, 400);

      // Multi-tier rollback: create Tiny with totalCapacity=2, maxPerOrder=2, buy 1 so only 1 remains,
      // then request 1 Regular + 2 Tiny so Tiny fails with 409 and Regular is rolled back.
      const limitedRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Tiny", price: 100, totalCapacity: 2, maxPerOrder: 2 },
        }
      );
      assert.equal(limitedRes.status, 201);
      const tinyTier = limitedRes.body.data.tier;

      const seedTinyOrder = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: publishedEventA.id,
          items: [{ ticketTierId: tinyTier.id, quantity: 1 }],
        },
      });
      assert.equal(seedTinyOrder.status, 201);
      await confirmReservedOrder(seedTinyOrder.body.data.order);

      const beforeReg = await prisma.ticketTier.findUnique({ where: { id: regularTier.id } });
      const beforeOrderCount = await prisma.order.count({ where: { eventId: publishedEventA.id } });

      const rollbackRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer2.token),
        body: {
          eventId: publishedEventA.id,
          items: [
            { ticketTierId: regularTier.id, quantity: 1 },
            { ticketTierId: tinyTier.id, quantity: 2 },
          ],
        },
      });
      assert.equal(rollbackRes.status, 409);

      const afterReg = await prisma.ticketTier.findUnique({ where: { id: regularTier.id } });
      const afterOrderCount = await prisma.order.count({ where: { eventId: publishedEventA.id } });
      assert.equal(afterReg.reservedCount, beforeReg.reservedCount);
      assert.equal(afterReg.soldCount, beforeReg.soldCount);
      assert.equal(
        afterReg.totalCapacity - afterReg.reservedCount - afterReg.soldCount,
        beforeReg.totalCapacity - beforeReg.reservedCount - beforeReg.soldCount
      );
      assert.equal(afterOrderCount, beforeOrderCount);

      // Customer ownership enforcement on orders & tickets
      const myOrders = await request("/api/orders/my-orders", {
        headers: authHeader(customer1.token),
      });
      assert.equal(myOrders.status, 200);
      assert.equal(myOrders.body.data.length, 2);

      const otherUserOrder = await request(`/api/orders/${order.id}`, {
        headers: authHeader(customer2.token),
      });
      assert.equal(otherUserOrder.status, 404);

      const myTickets = await request("/api/tickets/my-tickets", {
        headers: authHeader(customer1.token),
      });
      assert.equal(myTickets.status, 200);
      assert.equal(myTickets.body.data.length, 4);

      const ticketId = order.tickets[0].id;
      const otherUserTicket = await request(`/api/tickets/${ticketId}`, {
        headers: authHeader(customer2.token),
      });
      assert.equal(otherUserTicket.status, 404);

      const ownTicket = await request(`/api/tickets/${ticketId}`, {
        headers: authHeader(customer1.token),
      });
      assert.equal(ownTicket.status, 200);
      assert.equal(ownTicket.body.data.ticket.id, ticketId);

      // PostgreSQL CHECK constraints defense-in-depth reject invalid inventory counts directly
      await assert.rejects(
        prisma.$executeRaw`UPDATE "TicketTier" SET "reservedCount" = -1 WHERE "id" = ${regularTier.id}`
      );
      await assert.rejects(
        prisma.$executeRaw`UPDATE "TicketTier" SET "soldCount" = -1 WHERE "id" = ${regularTier.id}`
      );
      await assert.rejects(
        prisma.$executeRaw`UPDATE "TicketTier" SET "reservedCount" = "totalCapacity" + 1 WHERE "id" = ${regularTier.id}`
      );
    });
  });

  describe("Mandatory Concurrency Test: 50 Simultaneous Purchases for 10 Tickets", () => {
    it("allows exactly 10 purchases, rejects 40, leaves availableCapacity = 0, and creates no partial orders", async () => {
      const hotEventRes = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Hot Sold Out Test ${runId}`,
          category: "CONCERT",
          venueName: "Addis Arena",
          city: "Addis Ababa",
          startDateTime: futureDate(15),
          endDateTime: futureDate(16),
        },
      });
      const hotEvent = hotEventRes.body.data.event;
      testEventIds.push(hotEvent.id);

      await request(`/api/organizations/${orgA.id}/events/${hotEvent.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "PUBLISHED" },
      });

      const hotTierRes = await request(
        `/api/organizations/${orgA.id}/events/${hotEvent.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: {
            name: "Limited Drop",
            price: 1000,
            totalCapacity: 10,
            maxPerOrder: 5,
          },
        }
      );
      const hotTier = hotTierRes.body.data.tier;

      // Fire 50 real HTTP purchase requests simultaneously against PostgreSQL
      const attempts = Array.from({ length: 50 }, (_, index) =>
        request("/api/orders", {
          method: "POST",
          headers: authHeader(index % 2 === 0 ? customer1.token : customer2.token),
          body: {
            eventId: hotEvent.id,
            items: [{ ticketTierId: hotTier.id, quantity: 1 }],
          },
        })
      );

      const results = await Promise.all(attempts);
      const succeeded = results.filter((r) => r.status === 201);
      const failed = results.filter((r) => r.status !== 201);

      assert.equal(succeeded.length, 10, `Expected 10 successes, got ${succeeded.length}`);
      assert.equal(failed.length, 40, `Expected 40 failures, got ${failed.length}`);
      assert.ok(failed.every((r) => r.status === 409));

      const [tierAfter, ordersAfter, ticketsAfter] = await Promise.all([
        prisma.ticketTier.findUnique({ where: { id: hotTier.id } }),
        prisma.order.findMany({ where: { eventId: hotEvent.id } }),
        prisma.ticket.findMany({ where: { eventId: hotEvent.id } }),
      ]);

      assert.equal(tierAfter.reservedCount, 10);
      assert.equal(tierAfter.soldCount, 0);
      assert.equal(
        tierAfter.totalCapacity - tierAfter.reservedCount - tierAfter.soldCount,
        0
      );
      assert.equal(tierAfter.status, "SOLD_OUT");
      assert.equal(ordersAfter.length, 10);
      assert.ok(ordersAfter.every((o) => o.status === "PENDING"));
      assert.equal(ticketsAfter.length, 0);
    });
  });

  describe("Gate Check-In & Simultaneous Scan Validation", () => {
    let ticket1;
    let ticket2;
    let cancelledTicket;

    before(async () => {
      const tierRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Gate Test Tier", price: 250, totalCapacity: 5, maxPerOrder: 5 },
        }
      );
      const tier = tierRes.body.data.tier;

      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: publishedEventA.id,
          items: [{ ticketTierId: tier.id, quantity: 3 }],
        },
      });
      const confirmedOrder = await confirmReservedOrder(orderRes.body.data.order);
      [ticket1, ticket2, cancelledTicket] = confirmedOrder.tickets;

      await prisma.ticket.update({
        where: { id: cancelledTicket.id },
        data: { status: "CANCELLED" },
      });
    });

    it("rejects tampered and malformed QR payloads with 400", async () => {
      const tampered = `${ticket1.qrPayload.slice(0, -1)}${
        ticket1.qrPayload.endsWith("A") ? "B" : "A"
      }`;
      const tamperedRes = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { qrPayload: tampered, eventId: publishedEventA.id },
      });
      assert.equal(tamperedRes.status, 400);

      const malformedRes = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { qrPayload: "not-a-valid-qr-payload" },
      });
      assert.equal(malformedRes.status, 400);
    });

    it("rejects unauthorized customer and cross-tenant staff with 403", async () => {
      const customerRes = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: { qrPayload: ticket1.qrPayload, eventId: publishedEventA.id },
      });
      assert.equal(customerRes.status, 403);

      const crossTenantRes = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(ownerB.token),
        body: { qrPayload: ticket1.qrPayload, eventId: publishedEventA.id },
      });
      assert.equal(crossTenantRes.status, 403);
    });

    it("rejects mismatched eventId with 400 and cancelled ticket with 400", async () => {
      const wrongEvent = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { qrPayload: ticket1.qrPayload, eventId: eventB.id },
      });
      assert.equal(wrongEvent.status, 400);

      const cancelledRes = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { qrPayload: cancelledTicket.qrPayload, eventId: publishedEventA.id },
      });
      assert.equal(cancelledRes.status, 400);
    });

    it("accepts valid ticket once and rejects subsequent duplicate scan with 409", async () => {
      const first = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: {
          qrPayload: ticket1.qrPayload,
          organizationId: orgA.id,
          eventId: publishedEventA.id,
        },
      });
      assert.equal(first.status, 200);
      assert.equal(first.body.data.ticket.status, "USED");
      assert.equal(first.body.data.ticket.checkedInById, staffA.id);
      assert.ok(first.body.data.ticket.checkedInAt);

      const second = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          qrPayload: ticket1.qrPayload,
          eventId: publishedEventA.id,
        },
      });
      assert.equal(second.status, 409);
      assert.match(second.body.message, /already been used/i);
    });

    it("guarantees exactly one success when two staff members scan the same ticket simultaneously", async () => {
      const [scanA, scanB] = await Promise.all([
        request("/api/tickets/validate", {
          method: "POST",
          headers: authHeader(staffA.token),
          body: { qrPayload: ticket2.qrPayload, eventId: publishedEventA.id },
        }),
        request("/api/tickets/validate", {
          method: "POST",
          headers: authHeader(adminA.token),
          body: { qrPayload: ticket2.qrPayload, eventId: publishedEventA.id },
        }),
      ]);

      const statuses = [scanA.status, scanB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);

      const dbTicket = await prisma.ticket.findUnique({ where: { id: ticket2.id } });
      assert.equal(dbTicket.status, "USED");
    });
  });

  describe("Hardening: Event Start Time, Lifecycle Check-In, Price Locking & Collisions", () => {
    it("rejects ticket purchases after event start and after event end", async () => {
      const startedEvtRes = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Already Started ${runId}`,
          category: "TECH",
          venueName: "Hall S",
          city: "Addis Ababa",
          startDateTime: futureDate(1),
          endDateTime: futureDate(2),
        },
      });
      const startedEvt = startedEvtRes.body.data.event;
      testEventIds.push(startedEvt.id);

      await request(`/api/organizations/${orgA.id}/events/${startedEvt.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "PUBLISHED" },
      });

      const startedTierRes = await request(
        `/api/organizations/${orgA.id}/events/${startedEvt.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Pass", price: 400, totalCapacity: 10 },
        }
      );
      const startedTier = startedTierRes.body.data.tier;

      // Move startDateTime into the past while endDateTime remains in the future
      await prisma.event.update({
        where: { id: startedEvt.id },
        data: {
          startDateTime: new Date(Date.now() - 60 * 60 * 1000),
          endDateTime: new Date(Date.now() + 60 * 60 * 1000),
        },
      });

      const buyStarted = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: startedEvt.id,
          items: [{ ticketTierId: startedTier.id, quantity: 1 }],
        },
      });
      assert.equal(buyStarted.status, 400);
      assert.match(buyStarted.body.message, /started/i);

      // Move both startDateTime and endDateTime into the past
      await prisma.event.update({
        where: { id: startedEvt.id },
        data: {
          startDateTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
          endDateTime: new Date(Date.now() - 60 * 60 * 1000),
        },
      });

      const buyEnded = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: startedEvt.id,
          items: [{ ticketTierId: startedTier.id, quantity: 1 }],
        },
      });
      assert.equal(buyEnded.status, 400);
      assert.match(buyEnded.body.message, /ended/i);
    });

    it("rejects gate check-in for DRAFT, CANCELLED, and COMPLETED events without modifying ticket status", async () => {
      const evtRes = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Lifecycle Gate Event ${runId}`,
          category: "TECH",
          venueName: "Gate Hall",
          city: "Addis Ababa",
          startDateTime: futureDate(10),
          endDateTime: futureDate(11),
        },
      });
      const evt = evtRes.body.data.event;
      testEventIds.push(evt.id);

      await request(`/api/organizations/${orgA.id}/events/${evt.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "PUBLISHED" },
      });

      const tierRes = await request(
        `/api/organizations/${orgA.id}/events/${evt.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Lifecycle Pass", price: 300, totalCapacity: 5 },
        }
      );
      const tier = tierRes.body.data.tier;

      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: evt.id,
          items: [{ ticketTierId: tier.id, quantity: 1 }],
        },
      });
      const confirmedOrder = await confirmReservedOrder(orderRes.body.data.order);
      const ticket = confirmedOrder.tickets[0];

      // DRAFT rejection (set directly in DB to simulate ineligible state without bypassing API rules)
      await prisma.event.update({ where: { id: evt.id }, data: { status: "DRAFT" } });
      const draftScan = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { qrPayload: ticket.qrPayload, eventId: evt.id },
      });
      assert.equal(draftScan.status, 400);
      assert.match(draftScan.body.message, /DRAFT/);

      // COMPLETED rejection
      await prisma.event.update({ where: { id: evt.id }, data: { status: "COMPLETED" } });
      const completedScan = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { qrPayload: ticket.qrPayload, eventId: evt.id },
      });
      assert.equal(completedScan.status, 400);
      assert.match(completedScan.body.message, /COMPLETED/);

      // CANCELLED rejection (via API transition from PUBLISHED)
      await prisma.event.update({ where: { id: evt.id }, data: { status: "PUBLISHED" } });
      await request(`/api/organizations/${orgA.id}/events/${evt.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "CANCELLED" },
      });
      const cancelledScan = await request("/api/tickets/validate", {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { qrPayload: ticket.qrPayload, eventId: evt.id },
      });
      assert.equal(cancelledScan.status, 400);
      assert.match(cancelledScan.body.message, /CANCELLED/);

      // Ticket MUST remain VALID after all rejected scans
      const unchanged = await prisma.ticket.findUnique({ where: { id: ticket.id } });
      assert.equal(unchanged.status, "VALID");
      assert.equal(unchanged.checkedInAt, null);
    });

    it("serializes purchases behind FOR UPDATE lock so concurrent price updates never cause stale pricing", async () => {
      const priceEvtRes = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Price Lock Test ${runId}`,
          category: "TECH",
          venueName: "Lock Hall",
          city: "Addis Ababa",
          startDateTime: futureDate(12),
          endDateTime: futureDate(13),
        },
      });
      const priceEvt = priceEvtRes.body.data.event;
      testEventIds.push(priceEvt.id);

      await request(`/api/organizations/${orgA.id}/events/${priceEvt.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "PUBLISHED" },
      });

      const priceTierRes = await request(
        `/api/organizations/${orgA.id}/events/${priceEvt.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Dynamic Tier", price: 500, totalCapacity: 10 },
        }
      );
      const priceTier = priceTierRes.body.data.tier;

      // Hold a row lock while updating price 500 -> 700, start an order concurrently,
      // wait until PostgreSQL reports the order is genuinely blocked by this PID,
      // then commit the price update. The order MUST charge 700.
      const orderRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "TicketTier" WHERE "id" = ${priceTier.id} FOR UPDATE
          `;
          await tx.ticketTier.update({
            where: { id: priceTier.id },
            data: { price: 700 },
          });
        },
        async ({ holderPid, release, txPromise }) => {
          const orderPromise = request("/api/orders", {
            method: "POST",
            headers: authHeader(customer1.token),
            body: {
              eventId: priceEvt.id,
              items: [{ ticketTierId: priceTier.id, quantity: 1 }],
            },
          });

          try {
            await waitForBlockedLock(holderPid);
            release();
            const [, res] = await Promise.all([txPromise, orderPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([orderPromise]);
          }
        }
      );

      assert.equal(orderRes.status, 201);
      assert.equal(Number(orderRes.body.data.order.orderItems[0].unitPrice), 700);
      assert.equal(Number(orderRes.body.data.order.totalAmount), 700);
    });

    it("retries boundedly only on orderNumber/ticketCode P2002 collisions", async () => {
      const makeP2002 = (target) =>
        Object.assign(new Error("Unique constraint failed"), {
          code: "P2002",
          meta: { target },
        });

      // Retries orderNumber collision and succeeds
      let orderAttempts = 0;
      const orderResult = await executeWithCodeCollisionRetry(async () => {
        orderAttempts += 1;
        if (orderAttempts < 2) throw makeP2002(["orderNumber"]);
        return "ok-order";
      });
      assert.equal(orderResult, "ok-order");
      assert.equal(orderAttempts, 2);

      // Retries ticketCode collision and succeeds on final allowed attempt
      let ticketAttempts = 0;
      const ticketResult = await executeWithCodeCollisionRetry(async () => {
        ticketAttempts += 1;
        if (ticketAttempts < 3) throw makeP2002(["ticketCode"]);
        return "ok-ticket";
      });
      assert.equal(ticketResult, "ok-ticket");
      assert.equal(ticketAttempts, 3);

      // Stops after max retries and raises 503
      let exhaustedAttempts = 0;
      await assert.rejects(
        () =>
          executeWithCodeCollisionRetry(async () => {
            exhaustedAttempts += 1;
            throw makeP2002(["ticketCode"]);
          }, 3),
        (err) => err instanceof AppError && err.statusCode === 503
      );
      assert.equal(exhaustedAttempts, 3);

      // Never retries insufficient inventory errors
      let invAttempts = 0;
      await assert.rejects(
        () =>
          executeWithCodeCollisionRetry(async () => {
            invAttempts += 1;
            throw new AppError("Insufficient inventory", 409);
          }),
        (err) => err instanceof AppError && err.statusCode === 409
      );
      assert.equal(invAttempts, 1);

      // Never retries unrelated P2002 errors
      let unrelatedAttempts = 0;
      await assert.rejects(
        () =>
          executeWithCodeCollisionRetry(async () => {
            unrelatedAttempts += 1;
            throw makeP2002(["email"]);
          }),
        (err) => err.code === "P2002"
      );
      assert.equal(unrelatedAttempts, 1);
    });
  });

  describe("Event Lock Coordination (Purchase, Check-In & Cancellation)", () => {
    const createPublishedEventWithTier = async (titleSuffix, capacity = 5) => {
      const evtRes = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `${titleSuffix} ${runId}`,
          category: "TECH",
          venueName: "Lock Test Hall",
          city: "Addis Ababa",
          startDateTime: futureDate(10),
          endDateTime: futureDate(11),
        },
      });
      assert.equal(evtRes.status, 201);
      const evt = evtRes.body.data.event;
      testEventIds.push(evt.id);

      const pubRes = await request(
        `/api/organizations/${orgA.id}/events/${evt.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "PUBLISHED" },
        }
      );
      assert.equal(pubRes.status, 200);

      const tierRes = await request(
        `/api/organizations/${orgA.id}/events/${evt.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Standard", price: 500, totalCapacity: capacity },
        }
      );
      assert.equal(tierRes.status, 201);

      return { event: evt, tier: tierRes.body.data.tier };
    };

    it("blocks event cancellation while a purchase holds Event FOR SHARE lock, then allows cancellation after commit", async () => {
      const { event } = await createPublishedEventWithTier("Purchase-Then-Cancel");

      const cancelRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR SHARE
          `;
        },
        async ({ holderPid, release, txPromise }) => {
          let cancelSettled = false;
          const cancelPromise = request(
            `/api/organizations/${orgA.id}/events/${event.id}/status`,
            {
              method: "PATCH",
              headers: authHeader(ownerA.token),
              body: { status: "CANCELLED" },
            }
          ).then((res) => {
            cancelSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(cancelSettled, false, "Cancellation must wait while Event FOR SHARE lock is held");
            release();
            const [, res] = await Promise.all([txPromise, cancelPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([cancelPromise]);
          }
        }
      );

      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.body.data.event.status, "CANCELLED");
    });

    it("rejects purchase when concurrent cancellation commits Event FOR UPDATE lock first (no order or inventory change)", async () => {
      const { event, tier } = await createPublishedEventWithTier("Cancel-Then-Purchase", 5);

      const orderRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE
          `;
          await tx.event.update({
            where: { id: event.id },
            data: { status: "CANCELLED" },
          });
        },
        async ({ holderPid, release, txPromise }) => {
          let orderSettled = false;
          const orderPromise = request("/api/orders", {
            method: "POST",
            headers: authHeader(customer1.token),
            body: {
              eventId: event.id,
              items: [{ ticketTierId: tier.id, quantity: 1 }],
            },
          }).then((res) => {
            orderSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(orderSettled, false, "Purchase must wait for in-flight Event cancellation");
            release();
            const [, res] = await Promise.all([txPromise, orderPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([orderPromise]);
          }
        }
      );

      assert.equal(orderRes.status, 400);
      assert.match(orderRes.body.message, /PUBLISHED/i);

      const [tierAfter, orderCount, ticketCount] = await Promise.all([
        prisma.ticketTier.findUnique({ where: { id: tier.id } }),
        prisma.order.count({ where: { eventId: event.id } }),
        prisma.ticket.count({ where: { eventId: event.id } }),
      ]);
      assert.equal(tierAfter.reservedCount, 0);
      assert.equal(tierAfter.soldCount, 0);
      assert.equal(
        tierAfter.totalCapacity - tierAfter.reservedCount - tierAfter.soldCount,
        5
      );
      assert.equal(orderCount, 0);
      assert.equal(ticketCount, 0);

      // Already-cancelled event also rejects subsequent purchase immediately.
      const lateBuy = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: event.id,
          items: [{ ticketTierId: tier.id, quantity: 1 }],
        },
      });
      assert.equal(lateBuy.status, 400);
    });

    it("blocks event cancellation while check-in holds Event FOR SHARE lock, then allows cancellation after commit", async () => {
      const { event } = await createPublishedEventWithTier("CheckIn-Then-Cancel");

      const cancelRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR SHARE
          `;
        },
        async ({ holderPid, release, txPromise }) => {
          let cancelSettled = false;
          const cancelPromise = request(
            `/api/organizations/${orgA.id}/events/${event.id}/status`,
            {
              method: "PATCH",
              headers: authHeader(ownerA.token),
              body: { status: "CANCELLED" },
            }
          ).then((res) => {
            cancelSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(cancelSettled, false, "Cancellation must wait while check-in FOR SHARE lock is held");
            release();
            const [, res] = await Promise.all([txPromise, cancelPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([cancelPromise]);
          }
        }
      );

      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.body.data.event.status, "CANCELLED");
    });

    it("rejects check-in when concurrent cancellation commits Event FOR UPDATE lock first (ticket stays VALID)", async () => {
      const { event, tier } = await createPublishedEventWithTier("Cancel-Then-CheckIn");

      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: event.id,
          items: [{ ticketTierId: tier.id, quantity: 1 }],
        },
      });
      assert.equal(orderRes.status, 201);
      const confirmedOrder = await confirmReservedOrder(orderRes.body.data.order);
      const ticket = confirmedOrder.tickets[0];

      const checkInRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE
          `;
          await tx.event.update({
            where: { id: event.id },
            data: { status: "CANCELLED" },
          });
        },
        async ({ holderPid, release, txPromise }) => {
          let checkInSettled = false;
          const checkInPromise = request("/api/tickets/validate", {
            method: "POST",
            headers: authHeader(staffA.token),
            body: { qrPayload: ticket.qrPayload, eventId: event.id },
          }).then((res) => {
            checkInSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(checkInSettled, false, "Check-in must wait for in-flight Event cancellation");
            release();
            const [, res] = await Promise.all([txPromise, checkInPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([checkInPromise]);
          }
        }
      );

      assert.equal(checkInRes.status, 400);
      assert.match(checkInRes.body.message, /CANCELLED/);

      const ticketAfter = await prisma.ticket.findUnique({ where: { id: ticket.id } });
      assert.equal(ticketAfter.status, "VALID");
      assert.equal(ticketAfter.checkedInAt, null);
    });

    it("serializes updateEvent behind Event FOR UPDATE lock and validates dates against locked row", async () => {
      const { event } = await createPublishedEventWithTier("UpdateEvent-Lock");

      const earlierEnd = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
      const conflictingStart = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);

      const secondRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE
          `;
          await tx.event.update({
            where: { id: event.id },
            data: {
              startDateTime: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000),
              endDateTime: earlierEnd,
            },
          });
        },
        async ({ holderPid, release, txPromise }) => {
          const secondUpdatePromise = request(
            `/api/organizations/${orgA.id}/events/${event.id}`,
            {
              method: "PATCH",
              headers: authHeader(ownerA.token),
              body: { startDateTime: conflictingStart.toISOString() },
            }
          );

          try {
            await waitForBlockedLock(holderPid);
            release();
            const [, res] = await Promise.all([txPromise, secondUpdatePromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([secondUpdatePromise]);
          }
        }
      );

      assert.equal(secondRes.status, 422);
      assert.match(secondRes.body.message, /endDateTime must be after startDateTime/i);
    });

    it("blocks deleteEvent while a purchase holds Event FOR SHARE lock, then rejects deletion with 409 after the order commits", async () => {
      const { event, tier } = await createPublishedEventWithTier("Purchase-Then-Delete", 5);

      const deleteRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR SHARE
          `;
          await tx.order.create({
            data: {
              orderNumber: `DEL-RACE-${runId}`,
              userId: customer1.id,
              eventId: event.id,
              totalAmount: tier.price,
              status: "CONFIRMED",
            },
          });
        },
        async ({ holderPid, release, txPromise }) => {
          let deleteSettled = false;
          const deletePromise = request(
            `/api/organizations/${orgA.id}/events/${event.id}`,
            {
              method: "DELETE",
              headers: authHeader(ownerA.token),
            }
          ).then((res) => {
            deleteSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(deleteSettled, false, "Deletion must wait while Event FOR SHARE lock is held");
            release();
            const [, res] = await Promise.all([txPromise, deletePromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([deletePromise]);
          }
        }
      );

      assert.equal(deleteRes.status, 409);
      assert.match(deleteRes.body.message, /existing orders or tickets/i);

      const eventStillExists = await prisma.event.findUnique({ where: { id: event.id } });
      assert.ok(eventStillExists, "Event with committed order must not be deleted");
    });

    it("rejects purchase when concurrent deleteEvent commits Event FOR UPDATE lock first", async () => {
      const { event, tier } = await createPublishedEventWithTier("Delete-Then-Purchase", 5);

      const orderRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE
          `;
          await tx.event.delete({ where: { id: event.id } });
        },
        async ({ holderPid, release, txPromise }) => {
          let orderSettled = false;
          const orderPromise = request("/api/orders", {
            method: "POST",
            headers: authHeader(customer1.token),
            body: {
              eventId: event.id,
              items: [{ ticketTierId: tier.id, quantity: 1 }],
            },
          }).then((res) => {
            orderSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(orderSettled, false, "Purchase must wait for in-flight Event deletion");
            release();
            const [, res] = await Promise.all([txPromise, orderPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([orderPromise]);
          }
        }
      );

      assert.equal(orderRes.status, 404);
      assert.match(orderRes.body.message, /Event not found/i);

      const [eventAfter, orderCount, ticketCount] = await Promise.all([
        prisma.event.findUnique({ where: { id: event.id } }),
        prisma.order.count({ where: { eventId: event.id } }),
        prisma.ticket.count({ where: { eventId: event.id } }),
      ]);
      assert.equal(eventAfter, null);
      assert.equal(orderCount, 0);
      assert.equal(ticketCount, 0);
    });

    it("blocks deleteTier while a purchase holds TicketTier FOR UPDATE lock, then rejects deletion with 409", async () => {
      const { event, tier } = await createPublishedEventWithTier("Purchase-Then-DeleteTier", 5);

      const deleteRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR SHARE
          `;
          await tx.$queryRaw`
            SELECT "id" FROM "TicketTier" WHERE "id" = ${tier.id} FOR UPDATE
          `;
          const order = await tx.order.create({
            data: {
              orderNumber: `TIER-DEL-RACE-${runId}`,
              userId: customer1.id,
              eventId: event.id,
              totalAmount: tier.price,
              status: "CONFIRMED",
              orderItems: {
                create: {
                  ticketTierId: tier.id,
                  quantity: 1,
                  unitPrice: tier.price,
                  subtotal: tier.price,
                },
              },
            },
          });
          assert.ok(order.id);
        },
        async ({ holderPid, release, txPromise }) => {
          let deleteSettled = false;
          const deletePromise = request(
            `/api/organizations/${orgA.id}/events/${event.id}/tiers/${tier.id}`,
            {
              method: "DELETE",
              headers: authHeader(ownerA.token),
            }
          ).then((res) => {
            deleteSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(deleteSettled, false, "Tier deletion must wait while purchase holds TicketTier lock");
            release();
            const [, res] = await Promise.all([txPromise, deletePromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([deletePromise]);
          }
        }
      );

      assert.equal(deleteRes.status, 409);
      assert.match(deleteRes.body.message, /existing orders or tickets/i);
      const tierStillExists = await prisma.ticketTier.findUnique({ where: { id: tier.id } });
      assert.ok(tierStillExists);
    });

    it("rejects purchase when concurrent deleteTier commits TicketTier FOR UPDATE lock first (no partial order)", async () => {
      const { event, tier } = await createPublishedEventWithTier("DeleteTier-Then-Purchase", 5);

      const orderRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR SHARE
          `;
          await tx.$queryRaw`
            SELECT "id" FROM "TicketTier" WHERE "id" = ${tier.id} FOR UPDATE
          `;
          await tx.ticketTier.delete({ where: { id: tier.id } });
        },
        async ({ holderPid, release, txPromise }) => {
          let orderSettled = false;
          const orderPromise = request("/api/orders", {
            method: "POST",
            headers: authHeader(customer1.token),
            body: {
              eventId: event.id,
              items: [{ ticketTierId: tier.id, quantity: 1 }],
            },
          }).then((res) => {
            orderSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(orderSettled, false, "Purchase must wait for in-flight tier deletion");
            release();
            const [, res] = await Promise.all([txPromise, orderPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([orderPromise]);
          }
        }
      );

      assert.equal(orderRes.status, 404);
      const [tierAfter, orderCount, ticketCount] = await Promise.all([
        prisma.ticketTier.findUnique({ where: { id: tier.id } }),
        prisma.order.count({ where: { eventId: event.id } }),
        prisma.ticket.count({ where: { eventId: event.id } }),
      ]);
      assert.equal(tierAfter, null);
      assert.equal(orderCount, 0);
      assert.equal(ticketCount, 0);
    });

    it("rejects check-in when concurrent member removal commits first (ticket stays VALID)", async () => {
      const { event, tier } = await createPublishedEventWithTier("RemoveMember-Then-CheckIn", 5);
      const tempStaff = await registerUser("tempStaff");

      const addRes = await request(`/api/organizations/${orgA.id}/members`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: { email: tempStaff.email, role: "STAFF" },
      });
      assert.equal(addRes.status, 201);
      const tempMemberId = addRes.body.data.member.id;

      const orderRes = await request("/api/orders", {
        method: "POST",
        headers: authHeader(customer1.token),
        body: {
          eventId: event.id,
          items: [{ ticketTierId: tier.id, quantity: 1 }],
        },
      });
      assert.equal(orderRes.status, 201);
      const confirmedOrder = await confirmReservedOrder(orderRes.body.data.order);
      const ticket = confirmedOrder.tickets[0];

      const checkInRes = await runWithHeldLock(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id" FROM "OrganizationMember" WHERE "id" = ${tempMemberId} FOR UPDATE
          `;
          await tx.organizationMember.delete({ where: { id: tempMemberId } });
        },
        async ({ holderPid, release, txPromise }) => {
          let checkInSettled = false;
          const checkInPromise = request("/api/tickets/validate", {
            method: "POST",
            headers: authHeader(tempStaff.token),
            body: { qrPayload: ticket.qrPayload, eventId: event.id },
          }).then((res) => {
            checkInSettled = true;
            return res;
          });

          try {
            await waitForBlockedLock(holderPid);
            assert.equal(checkInSettled, false, "Check-in must wait for in-flight member removal");
            release();
            const [, res] = await Promise.all([txPromise, checkInPromise]);
            return res;
          } finally {
            release();
            await Promise.allSettled([checkInPromise]);
          }
        }
      );

      assert.equal(checkInRes.status, 403);
      const ticketAfter = await prisma.ticket.findUnique({ where: { id: ticket.id } });
      assert.equal(ticketAfter.status, "VALID");
      assert.equal(ticketAfter.checkedInAt, null);
    });
  });

  describe("Final Review Regressions (Error Handler, Tier Lifecycle, Capacity & Empty PATCH)", () => {
    it("maps Prisma P2003/P2014 to 409 and hides P2002 meta.target in production", () => {
      const invokeErrorHandler = (err, nodeEnv) => {
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = nodeEnv;
        try {
          let statusCode;
          let payload;
          const mockRes = {
            status(code) {
              statusCode = code;
              return this;
            },
            json(body) {
              payload = body;
              return this;
            },
          };
          errorHandler(err, {}, mockRes, () => {});
          return { statusCode, payload };
        } finally {
          process.env.NODE_ENV = prev;
        }
      };

      const p2003 = invokeErrorHandler(
        Object.assign(new Error("FK failed"), { code: "P2003", meta: { field_name: "secret_fk" } }),
        "production"
      );
      assert.equal(p2003.statusCode, 409);
      assert.ok(!p2003.payload.message.includes("secret_fk"));
      assert.equal("stack" in p2003.payload, false);

      const p2014 = invokeErrorHandler(
        Object.assign(new Error("Relation violation"), { code: "P2014" }),
        "production"
      );
      assert.equal(p2014.statusCode, 409);
      assert.equal("stack" in p2014.payload, false);

      const p2002Prod = invokeErrorHandler(
        Object.assign(new Error("Unique failed"), {
          code: "P2002",
          meta: { target: ["User_email_key"] },
        }),
        "production"
      );
      assert.equal(p2002Prod.statusCode, 409);
      assert.ok(!p2002Prod.payload.message.includes("User_email_key"));
      assert.equal("stack" in p2002Prod.payload, false);

      const appErr = invokeErrorHandler(new AppError("Custom error", 422), "production");
      assert.equal(appErr.statusCode, 422);
      assert.equal(appErr.payload.message, "Custom error");
    });

    it("enforces event lifecycle rules when creating and updating ticket tiers", async () => {
      const createEvtAndTier = async (title) => {
        const evtRes = await request(`/api/organizations/${orgA.id}/events`, {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: {
            title: `${title} ${runId}`,
            category: "TECH",
            venueName: "Lifecycle Hall",
            city: "Addis Ababa",
            startDateTime: futureDate(15),
            endDateTime: futureDate(16),
          },
        });
        assert.equal(evtRes.status, 201);
        const evt = evtRes.body.data.event;
        testEventIds.push(evt.id);

        const tierRes = await request(
          `/api/organizations/${orgA.id}/events/${evt.id}/tiers`,
          {
            method: "POST",
            headers: authHeader(ownerA.token),
            body: { name: "Initial", price: 200, totalCapacity: 10 },
          }
        );
        assert.equal(tierRes.status, 201);
        return { evt, tier: tierRes.body.data.tier };
      };

      // CANCELLED event rejects create & update
      const cancelled = await createEvtAndTier("Cancelled Tier Test");
      await request(`/api/organizations/${orgA.id}/events/${cancelled.evt.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "CANCELLED" },
      });

      const createOnCancelled = await request(
        `/api/organizations/${orgA.id}/events/${cancelled.evt.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Late Tier", price: 100, totalCapacity: 5 },
        }
      );
      assert.equal(createOnCancelled.status, 409);
      assert.match(createOnCancelled.body.message, /CANCELLED/);

      const updateOnCancelled = await request(
        `/api/organizations/${orgA.id}/events/${cancelled.evt.id}/tiers/${cancelled.tier.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { price: 250 },
        }
      );
      assert.equal(updateOnCancelled.status, 409);
      assert.match(updateOnCancelled.body.message, /CANCELLED/);

      // COMPLETED event rejects create & update
      const completed = await createEvtAndTier("Completed Tier Test");
      await request(`/api/organizations/${orgA.id}/events/${completed.evt.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "PUBLISHED" },
      });
      await request(`/api/organizations/${orgA.id}/events/${completed.evt.id}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "COMPLETED" },
      });

      const createOnCompleted = await request(
        `/api/organizations/${orgA.id}/events/${completed.evt.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Post-Event Tier", price: 100, totalCapacity: 5 },
        }
      );
      assert.equal(createOnCompleted.status, 409);
      assert.match(createOnCompleted.body.message, /COMPLETED/);

      const updateOnCompleted = await request(
        `/api/organizations/${orgA.id}/events/${completed.evt.id}/tiers/${completed.tier.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { price: 300 },
        }
      );
      assert.equal(updateOnCompleted.status, 409);
      assert.match(updateOnCompleted.body.message, /COMPLETED/);
    });

    it("enforces maxPerOrder <= totalCapacity on create, update, and direct service calls", async () => {
      // Explicit maxPerOrder > totalCapacity rejected on create
      const invalidCreate = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Invalid Cap", price: 100, totalCapacity: 3, maxPerOrder: 5 },
        }
      );
      assert.equal(invalidCreate.status, 422);

      // Small tier omitting maxPerOrder defaults safely to totalCapacity
      const smallCreate = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Ultra VIP Table", price: 5000, totalCapacity: 3 },
        }
      );
      assert.equal(smallCreate.status, 201);
      assert.equal(smallCreate.body.data.tier.maxPerOrder, 3);

      // Create valid tier: totalCapacity=10, maxPerOrder=5
      const validRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Boundary Tier", price: 400, totalCapacity: 10, maxPerOrder: 5 },
        }
      );
      assert.equal(validRes.status, 201);
      const boundaryTier = validRes.body.data.tier;

      // Updating totalCapacity below existing maxPerOrder rejected
      const shrinkBelowMax = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${boundaryTier.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { totalCapacity: 4 },
        }
      );
      assert.equal(shrinkBelowMax.status, 422);

      // Updating maxPerOrder above authoritative totalCapacity rejected
      const raiseAboveCap = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${boundaryTier.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { maxPerOrder: 12 },
        }
      );
      assert.equal(raiseAboveCap.status, 422);

      // Updating both with maxPerOrder > totalCapacity rejected
      const bothInvalid = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${boundaryTier.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { totalCapacity: 4, maxPerOrder: 6 },
        }
      );
      assert.equal(bothInvalid.status, 422);

      // Service layer itself enforces the invariant even bypassing Zod
      await assert.rejects(
        () =>
          tierService.createTier(orgA.id, publishedEventA.id, {
            name: "Direct Bypass",
            price: 100,
            totalCapacity: 2,
            maxPerOrder: 5,
            status: "ACTIVE",
          }),
        (err) => err instanceof AppError && err.statusCode === 422
      );
    });

    it("rejects empty PATCH requests on ticket tiers with 400", async () => {
      const tierRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers`,
        {
          method: "POST",
          headers: authHeader(ownerA.token),
          body: { name: "Empty Patch Tier", price: 150, totalCapacity: 5 },
        }
      );
      assert.equal(tierRes.status, 201);
      const tierId = tierRes.body.data.tier.id;

      const emptyPatch = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${tierId}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: {},
        }
      );
      assert.equal(emptyPatch.status, 400);

      const unknownFieldPatch = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/tiers/${tierId}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { unknownField: "value" },
        }
      );
      assert.equal(unknownFieldPatch.status, 400);
    });
  });
});
