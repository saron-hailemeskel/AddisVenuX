const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const app = require("../src/app");
const prisma = require("../src/config/prisma");

const runId = Date.now();
const testUserIds = [];
const testOrgIds = [];
const testEventIds = [];
const testOrderIds = [];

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

const registerUser = async (label) => {
  const email = `phase2-${runId}-${label}@example.com`;
  const res = await request("/api/auth/register", {
    method: "POST",
    body: {
      fullName: `Phase2 ${label}`,
      email,
      password: "StrongPassword123",
    },
  });
  assert.equal(res.status, 201, `Failed to register ${label}: ${JSON.stringify(res.body)}`);
  testUserIds.push(res.body.data.user.id);
  return {
    id: res.body.data.user.id,
    email: res.body.data.user.email,
    token: res.body.data.token,
  };
};

describe("Phase 2: Multi-Tenancy, Organizations & Event Management", () => {
  let ownerA;
  let adminA;
  let staffA;
  let ownerB;
  let outsider;
  let orgA;
  let orgB;
  let ownerAMembershipId;
  let adminAMembershipId;
  let staffAMembershipId;
  let ownerBMembershipId;

  const futureStart = (daysAhead) =>
    new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000).toISOString();

  before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;

    ownerA = await registerUser("ownerA");
    adminA = await registerUser("adminA");
    staffA = await registerUser("staffA");
    ownerB = await registerUser("ownerB");
    outsider = await registerUser("outsider");
  });

  after(async () => {
    // Clean up only records created by this test run in reverse dependency order.
    if (testOrderIds.length > 0) {
      await prisma.order.deleteMany({ where: { id: { in: testOrderIds } } });
    }
    if (testEventIds.length > 0) {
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

  describe("Organizations", () => {
    it("creates Organization A and automatically assigns creator as OWNER", async () => {
      const res = await request("/api/organizations", {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          name: "Alpha Events",
          slug: `alpha-events-${runId}`,
          description: "Alpha organizer in Addis Ababa",
          role: "STAFF", // must be ignored
        },
      });

      assert.equal(res.status, 201);
      assert.equal(res.body.success, true);
      assert.equal(res.body.data.membership.role, "OWNER");
      orgA = res.body.data.organization;
      ownerAMembershipId = res.body.data.membership.id;
      testOrgIds.push(orgA.id);
    });

    it("creates Organization B owned by ownerB", async () => {
      const res = await request("/api/organizations", {
        method: "POST",
        headers: authHeader(ownerB.token),
        body: {
          name: "Beta Events",
          slug: `beta-events-${runId}`,
          description: "Beta organizer",
        },
      });

      assert.equal(res.status, 201);
      orgB = res.body.data.organization;
      ownerBMembershipId = res.body.data.membership.id;
      testOrgIds.push(orgB.id);
    });

    it("rejects duplicate organization slug with 409", async () => {
      const res = await request("/api/organizations", {
        method: "POST",
        headers: authHeader(outsider.token),
        body: {
          name: "Duplicate Slug Org",
          slug: orgA.slug,
        },
      });

      assert.equal(res.status, 409);
      assert.equal(res.body.success, false);
    });

    it("lists only organizations belonging to the authenticated user", async () => {
      const resA = await request("/api/organizations", {
        headers: authHeader(ownerA.token),
      });
      assert.equal(resA.status, 200);
      assert.equal(resA.body.data.organizations.length, 1);
      assert.equal(resA.body.data.organizations[0].id, orgA.id);
      assert.equal(resA.body.data.organizations[0].myRole, "OWNER");

      const resOutsider = await request("/api/organizations", {
        headers: authHeader(outsider.token),
      });
      assert.equal(resOutsider.status, 200);
      assert.equal(resOutsider.body.data.organizations.length, 0);
    });

    it("blocks unauthorized users and cross-tenant owners from Organization A details", async () => {
      const resOutsider = await request(`/api/organizations/${orgA.id}`, {
        headers: authHeader(outsider.token),
      });
      assert.equal(resOutsider.status, 403);

      const resOwnerB = await request(`/api/organizations/${orgA.id}`, {
        headers: authHeader(ownerB.token),
      });
      assert.equal(resOwnerB.status, 403);

      const resOwnerA = await request(`/api/organizations/${orgA.id}`, {
        headers: authHeader(ownerA.token),
      });
      assert.equal(resOwnerA.status, 200);
      assert.equal(resOwnerA.body.data.organization.id, orgA.id);
      assert.equal(resOwnerA.body.data.organization.myRole, "OWNER");
    });

    it("requires authentication on organization endpoints", async () => {
      const res = await request("/api/organizations");
      assert.equal(res.status, 401);
    });
  });

  describe("Organization Membership & Permission Matrix", () => {
    it("OWNER can add ADMIN and STAFF members", async () => {
      const addAdmin = await request(`/api/organizations/${orgA.id}/members`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: { email: adminA.email, role: "ADMIN" },
      });
      assert.equal(addAdmin.status, 201);
      assert.equal(addAdmin.body.data.member.role, "ADMIN");
      assert.equal("passwordHash" in addAdmin.body.data.member.user, false);
      adminAMembershipId = addAdmin.body.data.member.id;

      const addStaff = await request(`/api/organizations/${orgA.id}/members`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: { email: staffA.email, role: "STAFF" },
      });
      assert.equal(addStaff.status, 201);
      assert.equal(addStaff.body.data.member.role, "STAFF");
      staffAMembershipId = addStaff.body.data.member.id;
    });

    it("rejects duplicate membership with 409", async () => {
      const res = await request(`/api/organizations/${orgA.id}/members`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: { email: staffA.email, role: "STAFF" },
      });
      assert.equal(res.status, 409);
    });

    it("ADMIN cannot add ADMIN/OWNER, promote STAFF, or modify/remove OWNER", async () => {
      const addAdminAttempt = await request(`/api/organizations/${orgA.id}/members`, {
        method: "POST",
        headers: authHeader(adminA.token),
        body: { email: outsider.email, role: "ADMIN" },
      });
      assert.equal(addAdminAttempt.status, 403);

      const promoteAttempt = await request(
        `/api/organizations/${orgA.id}/members/${staffAMembershipId}`,
        {
          method: "PATCH",
          headers: authHeader(adminA.token),
          body: { role: "ADMIN" },
        }
      );
      assert.equal(promoteAttempt.status, 403);

      const demoteOwnerAttempt = await request(
        `/api/organizations/${orgA.id}/members/${ownerAMembershipId}`,
        {
          method: "PATCH",
          headers: authHeader(adminA.token),
          body: { role: "STAFF" },
        }
      );
      assert.equal(demoteOwnerAttempt.status, 403);

      const removeOwnerAttempt = await request(
        `/api/organizations/${orgA.id}/members/${ownerAMembershipId}`,
        {
          method: "DELETE",
          headers: authHeader(adminA.token),
        }
      );
      assert.equal(removeOwnerAttempt.status, 403);
    });

    it("ADMIN can add and remove STAFF members", async () => {
      const added = await request(`/api/organizations/${orgA.id}/members`, {
        method: "POST",
        headers: authHeader(adminA.token),
        body: { email: outsider.email, role: "STAFF" },
      });
      assert.equal(added.status, 201);
      const tempMemberId = added.body.data.member.id;

      const removed = await request(
        `/api/organizations/${orgA.id}/members/${tempMemberId}`,
        {
          method: "DELETE",
          headers: authHeader(adminA.token),
        }
      );
      assert.equal(removed.status, 200);
    });

    it("STAFF cannot add, update, or remove members", async () => {
      const addRes = await request(`/api/organizations/${orgA.id}/members`, {
        method: "POST",
        headers: authHeader(staffA.token),
        body: { email: outsider.email, role: "STAFF" },
      });
      assert.equal(addRes.status, 403);

      const patchRes = await request(
        `/api/organizations/${orgA.id}/members/${adminAMembershipId}`,
        {
          method: "PATCH",
          headers: authHeader(staffA.token),
          body: { role: "STAFF" },
        }
      );
      assert.equal(patchRes.status, 403);

      const delRes = await request(
        `/api/organizations/${orgA.id}/members/${adminAMembershipId}`,
        {
          method: "DELETE",
          headers: authHeader(staffA.token),
        }
      );
      assert.equal(delRes.status, 403);
    });

    it("prevents demoting or removing the last OWNER", async () => {
      const demoteRes = await request(
        `/api/organizations/${orgA.id}/members/${ownerAMembershipId}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { role: "ADMIN" },
        }
      );
      assert.equal(demoteRes.status, 409);

      const removeRes = await request(
        `/api/organizations/${orgA.id}/members/${ownerAMembershipId}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(removeRes.status, 409);
    });

    it("blocks cross-organization member manipulation", async () => {
      // ownerA tries to delete ownerB's membership via Org A's URL
      const wrongOrgRes = await request(
        `/api/organizations/${orgA.id}/members/${ownerBMembershipId}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(wrongOrgRes.status, 404);

      // ownerA tries to list/delete members using Org B's URL
      const listOrgB = await request(`/api/organizations/${orgB.id}/members`, {
        headers: authHeader(ownerA.token),
      });
      assert.equal(listOrgB.status, 403);
    });
  });

  describe("Event Management, Tenant Isolation & Lifecycle", () => {
    let draftEventA;
    let publishedEventA;
    let cancelledEventA;
    let completedEventA;
    let eventB;

    it("OWNER and ADMIN can create events as DRAFT, ignoring body organizationId", async () => {
      const resOwner = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Addis Cloud Expo ${runId}`,
          description: "Unique technology conference for cloud builders",
          category: "tech",
          venueName: "Skylight Hotel",
          city: "Hawassa",
          startDateTime: futureStart(30),
          endDateTime: futureStart(31),
          organizationId: orgB.id, // MUST be ignored
          status: "PUBLISHED", // MUST be ignored on create
        },
      });
      assert.equal(resOwner.status, 201);
      assert.equal(resOwner.body.data.event.organizationId, orgA.id);
      assert.equal(resOwner.body.data.event.status, "DRAFT");
      assert.equal(resOwner.body.data.event.category, "TECH");
      publishedEventA = resOwner.body.data.event;
      testEventIds.push(publishedEventA.id);

      const resAdmin = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(adminA.token),
        body: {
          title: `Hidden Draft Event ${runId}`,
          description: "Should never appear in public discovery",
          category: "MUSIC",
          venueName: "Friendship Park",
          city: "Addis Ababa",
          startDateTime: futureStart(40),
          endDateTime: futureStart(41),
        },
      });
      assert.equal(resAdmin.status, 201);
      assert.equal(resAdmin.body.data.event.status, "DRAFT");
      draftEventA = resAdmin.body.data.event;
      testEventIds.push(draftEventA.id);

      const resB = await request(`/api/organizations/${orgB.id}/events`, {
        method: "POST",
        headers: authHeader(ownerB.token),
        body: {
          title: `Org B Private Event ${runId}`,
          description: "Belongs strictly to Organization B",
          category: "CULTURE",
          venueName: "Bole Venue",
          city: "Addis Ababa",
          startDateTime: futureStart(50),
          endDateTime: futureStart(51),
        },
      });
      assert.equal(resB.status, 201);
      eventB = resB.body.data.event;
      testEventIds.push(eventB.id);
    });

    it("STAFF and non-members cannot create events", async () => {
      const staffRes = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(staffA.token),
        body: {
          title: "Unauthorized Staff Event",
          category: "TECH",
          venueName: "Hall",
          startDateTime: futureStart(10),
          endDateTime: futureStart(11),
        },
      });
      assert.equal(staffRes.status, 403);

      const outsiderRes = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(outsider.token),
        body: {
          title: "Unauthorized Outsider Event",
          category: "TECH",
          venueName: "Hall",
          startDateTime: futureStart(10),
          endDateTime: futureStart(11),
        },
      });
      assert.equal(outsiderRes.status, 403);
    });

    it("updates event details and rejects status changes via general update endpoint", async () => {
      const updateRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}`,
        {
          method: "PATCH",
          headers: authHeader(adminA.token),
          body: {
            venueName: "Millennium Hall Annex",
          },
        }
      );
      assert.equal(updateRes.status, 200);
      assert.equal(updateRes.body.data.event.venueName, "Millennium Hall Annex");

      const statusViaPatch = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: {
            status: "PUBLISHED",
          },
        }
      );
      assert.equal(statusViaPatch.status, 422);
    });

    it("prevents cross-tenant event access, update, status change, and deletion", async () => {
      // ownerA accesses orgB event using orgB URL -> 403
      const listB = await request(`/api/organizations/${orgB.id}/events`, {
        headers: authHeader(ownerA.token),
      });
      assert.equal(listB.status, 403);

      // ownerA passes orgB's eventId inside orgA's URL -> 404
      const updateCross = await request(
        `/api/organizations/${orgA.id}/events/${eventB.id}`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { title: "Hijacked" },
        }
      );
      assert.equal(updateCross.status, 404);

      const statusCross = await request(
        `/api/organizations/${orgA.id}/events/${eventB.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "CANCELLED" },
        }
      );
      assert.equal(statusCross.status, 404);

      const deleteCross = await request(
        `/api/organizations/${orgA.id}/events/${eventB.id}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(deleteCross.status, 404);

      // Public / cross-tenant GET /api/events/:eventId hides orgB DRAFT
      const viewPublic = await request(`/api/events/${eventB.id}`);
      assert.equal(viewPublic.status, 404);

      const viewAsOwnerA = await request(`/api/events/${eventB.id}`, {
        headers: authHeader(ownerA.token),
      });
      assert.equal(viewAsOwnerA.status, 404);

      // Owning organization member CAN view their DRAFT
      const viewAsOwnerB = await request(`/api/events/${eventB.id}`, {
        headers: authHeader(ownerB.token),
      });
      assert.equal(viewAsOwnerB.status, 200);
      assert.equal(viewAsOwnerB.body.data.event.status, "DRAFT");
    });

    it("enforces valid and invalid event lifecycle transitions", async () => {
      // DRAFT -> PUBLISHED (valid)
      const pubRes = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "PUBLISHED" },
        }
      );
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.body.data.event.status, "PUBLISHED");

      // PUBLISHED -> DRAFT (invalid)
      const backToDraft = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "DRAFT" },
        }
      );
      assert.equal(backToDraft.status, 409);

      // PUBLISHED -> PUBLISHED (already in status)
      const sameStatus = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "PUBLISHED" },
        }
      );
      assert.equal(sameStatus.status, 409);

      // Create & transition DRAFT -> CANCELLED (valid), then CANCELLED -> PUBLISHED (invalid)
      const cancelCreate = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Cancelled Event ${runId}`,
          category: "TECH",
          venueName: "Hall C",
          city: "Hawassa",
          startDateTime: futureStart(32),
          endDateTime: futureStart(33),
        },
      });
      cancelledEventA = cancelCreate.body.data.event;
      testEventIds.push(cancelledEventA.id);

      const cancelRes = await request(
        `/api/organizations/${orgA.id}/events/${cancelledEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "CANCELLED" },
        }
      );
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.body.data.event.status, "CANCELLED");

      const reopenCancelled = await request(
        `/api/organizations/${orgA.id}/events/${cancelledEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "PUBLISHED" },
        }
      );
      assert.equal(reopenCancelled.status, 409);

      // Create & transition DRAFT -> PUBLISHED -> COMPLETED (valid), then COMPLETED -> DRAFT (invalid)
      const compCreate = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Completed Event ${runId}`,
          category: "TECH",
          venueName: "Hall D",
          city: "Hawassa",
          startDateTime: futureStart(34),
          endDateTime: futureStart(35),
        },
      });
      completedEventA = compCreate.body.data.event;
      testEventIds.push(completedEventA.id);

      await request(
        `/api/organizations/${orgA.id}/events/${completedEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "PUBLISHED" },
        }
      );
      const completeRes = await request(
        `/api/organizations/${orgA.id}/events/${completedEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "COMPLETED" },
        }
      );
      assert.equal(completeRes.status, 200);
      assert.equal(completeRes.body.data.event.status, "COMPLETED");

      const completedToDraft = await request(
        `/api/organizations/${orgA.id}/events/${completedEventA.id}/status`,
        {
          method: "PATCH",
          headers: authHeader(ownerA.token),
          body: { status: "DRAFT" },
        }
      );
      assert.equal(completedToDraft.status, 409);
    });

    it("protects historical records on delete and allows deleting unused DRAFT events", async () => {
      // Completed event cannot be deleted
      const delCompleted = await request(
        `/api/organizations/${orgA.id}/events/${completedEventA.id}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(delCompleted.status, 409);

      // Event with an existing order cannot be deleted
      const tempOrder = await prisma.order.create({
        data: {
          orderNumber: `TEST-${runId}`,
          userId: outsider.id,
          eventId: publishedEventA.id,
          totalAmount: 500.0,
          status: "CONFIRMED",
        },
      });
      testOrderIds.push(tempOrder.id);

      const delWithOrder = await request(
        `/api/organizations/${orgA.id}/events/${publishedEventA.id}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(delWithOrder.status, 409);

      // Unused DRAFT event can be deleted cleanly
      const tempDraft = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Deletable Draft ${runId}`,
          category: "TECH",
          venueName: "Temp Hall",
          startDateTime: futureStart(60),
          endDateTime: futureStart(61),
        },
      });
      const tempId = tempDraft.body.data.event.id;
      const delDraft = await request(
        `/api/organizations/${orgA.id}/events/${tempId}`,
        {
          method: "DELETE",
          headers: authHeader(ownerA.token),
        }
      );
      assert.equal(delDraft.status, 200);
    });

    it("lists paginated organization events scoped strictly to the tenant", async () => {
      const res = await request(
        `/api/organizations/${orgA.id}/events?page=1&limit=2`,
        {
          headers: authHeader(staffA.token), // STAFF may view org events
        }
      );
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 2);
      assert.ok(res.body.pagination.totalItems >= 4);
      assert.ok(res.body.data.every((e) => e.organizationId === orgA.id));
    });
  });

  describe("Public Event Discovery (GET /api/events)", () => {
    let tierEventId;

    before(async () => {
      // Attach an ACTIVE ticket tier to test price filtering.
      const res = await request(`/api/organizations/${orgA.id}/events`, {
        method: "POST",
        headers: authHeader(ownerA.token),
        body: {
          title: `Priced Summit ${runId}`,
          description: "Premium summit for price filter testing",
          category: "BUSINESS",
          venueName: "Sheraton Addis",
          city: "Hawassa",
          startDateTime: futureStart(25),
          endDateTime: futureStart(26),
        },
      });
      tierEventId = res.body.data.event.id;
      testEventIds.push(tierEventId);

      await prisma.ticketTier.create({
        data: {
          eventId: tierEventId,
          name: "Standard Pass",
          price: 2500.0,
          totalCapacity: 50,
          reservedCount: 0,
          soldCount: 0,
        },
      });

      await request(`/api/organizations/${orgA.id}/events/${tierEventId}/status`, {
        method: "PATCH",
        headers: authHeader(ownerA.token),
        body: { status: "PUBLISHED" },
      });
    });

    it("returns only PUBLISHED events (hides DRAFT, CANCELLED, and COMPLETED)", async () => {
      const res = await request(`/api/events?search=${runId}&limit=50`);
      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.ok(res.body.data.length >= 2);
      assert.ok(res.body.data.every((e) => e.status === "PUBLISHED"));
      assert.ok(!res.body.data.some((e) => e.title.includes("Hidden Draft Event")));
      assert.ok(!res.body.data.some((e) => e.title.includes("Cancelled Event")));
      assert.ok(!res.body.data.some((e) => e.title.includes("Completed Event")));
    });

    it("filters by search, category, city, and price range", async () => {
      const byCityCat = await request(
        `/api/events?search=${runId}&city=hawassa&category=tech&sortBy=startDate&sortOrder=asc`
      );
      assert.equal(byCityCat.status, 200);
      assert.equal(byCityCat.body.data.length, 1);
      assert.ok(byCityCat.body.data[0].title.includes("Addis Cloud Expo"));

      const byPrice = await request(
        `/api/events?search=${runId}&minPrice=2000&maxPrice=3000`
      );
      assert.equal(byPrice.status, 200);
      assert.equal(byPrice.body.data.length, 1);
      assert.equal(byPrice.body.data[0].id, tierEventId);
    });

    it("supports pagination metadata", async () => {
      const res = await request(
        `/api/events?search=${runId}&page=1&limit=1&sortBy=startDateTime&sortOrder=asc`
      );
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 1);
      assert.equal(res.body.pagination.currentPage, 1);
      assert.equal(res.body.pagination.pageSize, 1);
      assert.ok(res.body.pagination.totalItems >= 2);
      assert.ok(res.body.pagination.totalPages >= 2);
    });

    it("rejects invalid query parameters with 422", async () => {
      const badSort = await request("/api/events?sortBy=organizationId");
      assert.equal(badSort.status, 422);

      const badLimit = await request("/api/events?limit=500");
      assert.equal(badLimit.status, 422);

      const badPage = await request("/api/events?page=0");
      assert.equal(badPage.status, 422);

      const badPriceRange = await request("/api/events?minPrice=500&maxPrice=100");
      assert.equal(badPriceRange.status, 422);
    });
  });
});
