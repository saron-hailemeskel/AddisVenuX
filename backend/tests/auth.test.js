const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const app = require("../src/app");
const prisma = require("../src/config/prisma");
const env = require("../src/config/env");
const { authorize } = require("../src/middleware/auth");
const errorHandler = require("../src/middleware/errorHandler");

const runId = Date.now();
const testEmails = [];
const trackEmail = (localPart) => {
  const email = `phase1-${runId}-${localPart}@example.com`;
  testEmails.push(email);
  return email;
};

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

  const data = await response.json();
  return { status: response.status, body: data };
};

describe("Phase 1: Health & Authentication", () => {
  const primaryEmail = trackEmail("primary");
  const fullNameEmail = trackEmail("fullname");
  const privEscEmail = trackEmail("privesc");
  const primaryPassword = "StrongPassword123";
  let primaryToken;
  let primaryUserId;

  before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    // Clean up only the users created by this test run; never touch seeded data.
    if (testEmails.length > 0) {
      await prisma.user.deleteMany({
        where: { email: { in: testEmails } },
      });
    }
    await prisma.$disconnect();
    await new Promise((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  });

  it("GET /api/health returns 200 and operational status", async () => {
    const res = await request("/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.status, "ok");
  });

  describe("POST /api/auth/register", () => {
    it("registers a new user using `name` and returns 201 without passwordHash", async () => {
      const res = await request("/api/auth/register", {
        method: "POST",
        body: {
          name: "Saron Test",
          email: primaryEmail,
          password: primaryPassword,
        },
      });

      assert.equal(res.status, 201);
      assert.equal(res.body.success, true);
      assert.ok(res.body.data.token);
      assert.equal(res.body.data.user.fullName, "Saron Test");
      assert.equal(res.body.data.user.email, primaryEmail.toLowerCase());
      assert.equal(res.body.data.user.role, "USER");
      assert.equal("passwordHash" in res.body.data.user, false);
      assert.equal("password" in res.body.data.user, false);

      primaryToken = res.body.data.token;
      primaryUserId = res.body.data.user.id;
    });

    it("stores password hashed with bcrypt in PostgreSQL", async () => {
      const dbUser = await prisma.user.findUnique({
        where: { email: primaryEmail },
      });
      assert.ok(dbUser);
      assert.notEqual(dbUser.passwordHash, primaryPassword);
      assert.match(dbUser.passwordHash, /^\$2[aby]\$\d{2}\$/);
      const matches = await bcrypt.compare(primaryPassword, dbUser.passwordHash);
      assert.equal(matches, true);
    });

    it("registers a new user using `fullName` and optional `phoneNumber`", async () => {
      const res = await request("/api/auth/register", {
        method: "POST",
        body: {
          fullName: "Abebe Bikila",
          email: fullNameEmail,
          password: primaryPassword,
          phoneNumber: "+251911223344",
        },
      });

      assert.equal(res.status, 201);
      assert.equal(res.body.data.user.fullName, "Abebe Bikila");
      assert.equal(res.body.data.user.phoneNumber, "+251911223344");
      assert.equal("passwordHash" in res.body.data.user, false);
    });

    it("rejects duplicate email registration (case-insensitive) with 409", async () => {
      const res = await request("/api/auth/register", {
        method: "POST",
        body: {
          name: "Duplicate User",
          email: `  ${primaryEmail.toUpperCase()}  `,
          password: primaryPassword,
        },
      });

      assert.equal(res.status, 409);
      assert.equal(res.body.success, false);
    });

    it("rejects invalid email with 422", async () => {
      const res = await request("/api/auth/register", {
        method: "POST",
        body: {
          name: "Bad Email",
          email: "not-an-email",
          password: primaryPassword,
        },
      });

      assert.equal(res.status, 422);
      assert.equal(res.body.success, false);
      assert.ok(Array.isArray(res.body.errors));
      assert.ok(res.body.errors.some((e) => e.field === "email"));
    });

    it("rejects weak passwords with 422", async () => {
      for (const weakPassword of ["short", "alllowercase1", "ALLUPPERCASE1", "NoNumbersHere"]) {
        const res = await request("/api/auth/register", {
          method: "POST",
          body: {
            name: "Weak Pass",
            email: trackEmail("weak"),
            password: weakPassword,
          },
        });
        assert.equal(res.status, 422, `Expected 422 for weak password "${weakPassword}"`);
        assert.equal(res.body.success, false);
      }
    });

    it("rejects missing required fields with 422", async () => {
      const cases = [
        {},
        { email: trackEmail("noname"), password: primaryPassword },
        { name: "No Email", password: primaryPassword },
        { name: "No Pass", email: trackEmail("nopass") },
      ];
      for (const payload of cases) {
        const res = await request("/api/auth/register", {
          method: "POST",
          body: payload,
        });
        assert.equal(res.status, 422, `Expected 422 for payload ${JSON.stringify(payload)}`);
        assert.equal(res.body.success, false);
      }
    });

    it("prevents users from assigning themselves privileged roles", async () => {
      const res = await request("/api/auth/register", {
        method: "POST",
        body: {
          name: "Attempted Admin",
          email: privEscEmail,
          password: primaryPassword,
          role: "PLATFORM_ADMIN",
          orgRole: "OWNER",
        },
      });

      assert.equal(res.status, 201);
      assert.equal(res.body.data.user.role, "USER");

      const dbUser = await prisma.user.findUnique({ where: { email: privEscEmail } });
      assert.equal(dbUser.role, "USER");
    });
  });

  describe("POST /api/auth/login", () => {
    it("logs in successfully with valid credentials and returns JWT + safe user", async () => {
      const res = await request("/api/auth/login", {
        method: "POST",
        body: {
          email: `  ${primaryEmail.toUpperCase()}  `,
          password: primaryPassword,
        },
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.ok(res.body.data.token);
      assert.equal(res.body.data.user.id, primaryUserId);
      assert.equal("passwordHash" in res.body.data.user, false);

      const decoded = jwt.verify(res.body.data.token, env.JWT_SECRET, {
        algorithms: ["HS256"],
      });
      assert.equal(decoded.sub, primaryUserId);
      assert.equal(decoded.role, "USER");
    });

    it("rejects incorrect password with 401 and generic message", async () => {
      const res = await request("/api/auth/login", {
        method: "POST",
        body: {
          email: primaryEmail,
          password: "WrongPassword123",
        },
      });

      assert.equal(res.status, 401);
      assert.equal(res.body.success, false);
      assert.equal(res.body.message, "Invalid email or password");
    });

    it("rejects nonexistent email with 401 and same generic message", async () => {
      const res = await request("/api/auth/login", {
        method: "POST",
        body: {
          email: `nonexistent-${runId}@example.com`,
          password: primaryPassword,
        },
      });

      assert.equal(res.status, 401);
      assert.equal(res.body.success, false);
      assert.equal(res.body.message, "Invalid email or password");
    });

    it("rejects missing credentials with 422", async () => {
      const res = await request("/api/auth/login", {
        method: "POST",
        body: {},
      });

      assert.equal(res.status, 422);
      assert.equal(res.body.success, false);
    });
  });

  describe("GET /api/auth/me", () => {
    it("rejects request without token with 401", async () => {
      const res = await request("/api/auth/me");
      assert.equal(res.status, 401);
      assert.equal(res.body.success, false);
    });

    it("rejects malformed Authorization header with 401", async () => {
      for (const auth of ["Basic abc123", "Bearer ", "Token xyz"]) {
        const res = await request("/api/auth/me", {
          headers: { Authorization: auth },
        });
        assert.equal(res.status, 401);
      }
    });

    it("rejects invalid token with 401", async () => {
      const res = await request("/api/auth/me", {
        headers: { Authorization: "Bearer not.a.valid.jwt" },
      });
      assert.equal(res.status, 401);
      assert.equal(res.body.success, false);
    });

    it("rejects expired token with 401", async () => {
      const expiredToken = jwt.sign(
        { sub: primaryUserId, role: "USER" },
        env.JWT_SECRET,
        { algorithm: "HS256", expiresIn: -10 }
      );

      const res = await request("/api/auth/me", {
        headers: { Authorization: `Bearer ${expiredToken}` },
      });
      assert.equal(res.status, 401);
      assert.equal(res.body.success, false);
      assert.match(res.body.message, /expired/i);
    });

    it("rejects token signed with wrong secret with 401", async () => {
      const forgedToken = jwt.sign(
        { sub: primaryUserId, role: "PLATFORM_ADMIN" },
        "wrong-secret-key",
        { algorithm: "HS256", expiresIn: "1h" }
      );

      const res = await request("/api/auth/me", {
        headers: { Authorization: `Bearer ${forgedToken}` },
      });
      assert.equal(res.status, 401);
      assert.equal(res.body.success, false);
    });

    it("returns current user from PostgreSQL with valid token and excludes passwordHash", async () => {
      const res = await request("/api/auth/me", {
        headers: { Authorization: `Bearer ${primaryToken}` },
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.data.user.id, primaryUserId);
      assert.equal(res.body.data.user.email, primaryEmail.toLowerCase());
      assert.equal(res.body.data.user.role, "USER");
      assert.equal("passwordHash" in res.body.data.user, false);
    });
  });

  describe("authorize middleware (PlatformRole)", () => {
    it("allows requests matching an allowed PlatformRole", () => {
      const mw = authorize("PLATFORM_ADMIN");
      let capturedError;
      mw({ user: { id: "u1", role: "PLATFORM_ADMIN" } }, {}, (err) => {
        capturedError = err;
      });
      assert.equal(capturedError, undefined);
    });

    it("rejects unauthenticated requests with 401", () => {
      const mw = authorize("USER");
      let capturedError;
      mw({}, {}, (err) => {
        capturedError = err;
      });
      assert.equal(capturedError.statusCode, 401);
    });

    it("rejects unauthorized PlatformRole with 403", () => {
      const mw = authorize("PLATFORM_ADMIN");
      let capturedError;
      mw({ user: { id: "u2", role: "USER" } }, {}, (err) => {
        capturedError = err;
      });
      assert.equal(capturedError.statusCode, 403);
    });
  });

  describe("errorHandler production safety", () => {
    it("masks non-operational 500 errors and omits stack trace in production", () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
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
        errorHandler(new Error("Internal PG detail: password failed"), {}, mockRes, () => {});
        assert.equal(statusCode, 500);
        assert.equal(payload.message, "Internal server error");
        assert.equal("stack" in payload, false);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });
  });
});
