# AddisVenuX — Feature Specification

> **Multi-Tenant Event Management & Digital Ticketing SaaS for Ethiopia**  
> *Powering Ethiopia's events, from discovery to digital entry.*

---

## Core Feature Overview

AddisVenuX provides a complete digital ticketing and event management ecosystem with two dedicated interfaces:
1. **Public Storefront** — Event discovery, filtering, and ticket purchasing for customers.
2. **Organizer Studio** — Protected multi-tenant workspace for event organizers to manage events, tiers, sales, and admissions.

---

## 1. Authentication & Role-Based Access Control (RBAC)

- **Secure User Authentication:**
  - Email and password registration & login.
  - Strong password hashing with bcrypt (no plain text storage).
  - Token-based authentication using JSON Web Tokens (JWT).
  - Secure session handling and route protection middleware.

- **Granular Roles & Permissions:**
  - **Customer:** Browse marketplace, purchase tickets, view order history, and access digital tickets.
  - **Organizer (Staff):** Manage organization events, set ticket tiers, view attendee lists, and scan/validate tickets.
  - **Organization Owner:** Full control over organization settings, staff invitations, role assignments, and revenue reports.
  - **Platform Administrator:** System-wide oversight, organization moderation, and platform analytics.

---

## 2. Multi-Tenant Architecture & Data Isolation

- **Independent Organization Workspaces:**
  - Each organization operates as an isolated tenant with its own staff, events, ticket inventory, orders, and sales metrics.
- **Tenant-Scoped Authorization:**
  - Strict resource ownership verification ensuring Organizers from Organization A can never view, edit, or delete resources belonging to Organization B.
- **Team Management:**
  - Invite team members to an organization with designated permissions (Owner vs. Staff).

---

## 3. Event Management Lifecycle

- **Comprehensive Event Details:**
  - Event title, description, category (Tech, Music, Culture, Business, etc.), venue name, city, address, start/end dates, start/end times, and cover banner image.
- **Lifecycle State Machine:**
  - **`DRAFT`:** Event being configured; invisible to the public.
  - **`PUBLISHED`:** Live on the public marketplace and open for ticket sales.
  - **`CANCELLED`:** Sales stopped, event flagged as cancelled.
  - **`COMPLETED`:** Event concluded, archived with post-event reporting.
- **Organizer Ownership Protection:**
  - All event mutation operations strictly require matching organization ownership.

---

## 4. Multi-Tier Ticketing & Inventory Management

- **Flexible Ticket Tiers:**
  - Multiple ticket tiers per event (e.g., Early Bird, Regular, VIP, VVIP).
  - Independent pricing per tier in Ethiopian Birr (ETB).
  - Total capacity limits defined per tier.
- **Real-Time Inventory Tracking:**
  - Dynamic tracking of total inventory vs. available (remaining) inventory.
  - Automated tier status handling (Available, Sold Out).

---

## 5. Concurrency-Safe Purchasing Engine (Zero Overselling)

- **Atomic Database Transactions:**
  - Prevents race conditions when multiple customers attempt to purchase the last available ticket at the exact same millisecond.
  - Inventory check and decrement execute within an atomic transaction.
- **Strict Availability Guarantees:**
  - Enforces database-level constraints (`available_tickets >= 0`).
  - Guarantees zero negative inventory and eliminates duplicate sales for the same ticket seat/spot.
  - Immediate user feedback: `SUCCESS` for the valid purchaser and graceful `SOLD OUT` for concurrent requests.

---

## 6. Order Management

- **Multi-Item Checkout:**
  - Support for purchasing multiple tickets across different tiers within a single order (e.g., 2 Regular + 1 VIP).
- **Order Calculation & Summary:**
  - Automatic subtotal, fees (if applicable), and total amount calculations in ETB.
- **Order State Tracking:**
  - **`PENDING`:** Order initiated during checkout.
  - **`CONFIRMED`:** Payment/reservation successful; digital tickets generated.
  - **`CANCELLED`:** Order abandoned or revoked.
  - **`EXPIRED`:** Uncompleted reservation window lapsed.
- **Customer Order History:**
  - Personal dashboard for customers to review past and upcoming event orders.

---

## 7. Digital Tickets

- **Automated Ticket Issuance:**
  - Instant ticket generation upon confirmed order.
  - Unique cryptographic ticket identifier generated for every single ticket.
- **Validation Codes & QR Codes:**
  - Scannable QR code and human-readable alphanumeric verification code per ticket.
- **Individual Ticket States:**
  - **`VALID`:** Unused and eligible for event entry.
  - **`USED`:** Already checked in at the event venue.
  - **`CANCELLED`:** Voided or refunded.
- **Digital Pass View:**
  - Clean, mobile-friendly digital ticket view displaying event details, venue, tier, attendee name, and verification QR code.

---

## 8. On-Site Ticket Validation & Door Check-In

- **Single-Use Check-In:**
  - Door staff can scan the QR code or enter the verification code.
  - The system instantly verifies ticket validity, event match, and admission status.
  - Upon successful verification, the ticket status changes immediately from `VALID` to `USED`.
- **Anti-Fraud & Duplicate Prevention:**
  - Any subsequent attempt to scan or enter an already `USED` ticket is immediately rejected with a duplicate entry warning and timestamp.

---

## 9. Event Discovery & Public Marketplace

- **Full-Text Keyword Search:**
  - Search events by title, description, or tags.
- **Multi-Parameter Filtering:**
  - **Category:** Filter by event type (Technology, Music, Cultural, Arts, Networking, Sports, etc.).
  - **Location:** Filter by city (Addis Ababa, Hawassa, etc.) or specific venue.
  - **Date Range:** Filter by Today, This Weekend, This Month, or custom date ranges.
  - **Price Range:** Free vs. Paid, or custom min/max ETB price.
- **Sorting & Pagination:**
  - Sort by upcoming date, price (low-to-high, high-to-low), and recently published.
  - Server-side pagination for optimal performance.

---

## 10. Organizer Studio & Analytics Dashboard

- **Centralized Management Hub:**
  - High-level overview of active events, total revenue, tickets sold, and check-in rates.
- **Live Sales & Inventory Monitoring:**
  - Tier-by-tier sales breakdown and real-time inventory remaining.
- **Attendee Roster:**
  - Searchable list of registered attendees, ticket tier, order ID, and real-time check-in status.

---

## 11. Platform Administration

- **System Oversight:**
  - Moderate public event listings and flagged content.
  - Platform-wide statistics (total organizations, total events, GMV, total tickets sold).
  - Manage and inspect registered organizations and users.

---

## Backend Setup & Developer Guide (Phase 1)

### Prerequisites
- Node.js v20+ LTS (tested on v24.12.0)
- PostgreSQL 14+ (tested on v18.1)

### Environment Variables
Copy `.env.example` to `.env` and configure your local values:

```env
PORT=5000
NODE_ENV=development
DATABASE_URL="postgresql://USER:PASSWORD@localhost:5432/addisvenux?schema=public"
JWT_SECRET="replace-with-a-strong-random-secret"
JWT_EXPIRES_IN="7d"
# Optional (defaults to 10; minimum recommended is 10)
BCRYPT_SALT_ROUNDS=10
```

> Never commit `.env` or real credentials to version control. In `production` mode (`NODE_ENV=production`), the server fails fast at startup if `DATABASE_URL` or `JWT_SECRET` is missing.

### Database Configuration, Migrations & Seed

1. **Install dependencies**
   ```bash
   npm install
   ```
2. **Check migration status**
   ```bash
   npx prisma migrate status
   ```
3. **Apply migrations**
   - On a fresh database:
     ```bash
     npx prisma migrate deploy
     ```
   - When creating new schema migrations during development:
     ```bash
     npx prisma migrate dev --name <migration_name>
     ```
4. **Generate Prisma Client**
   ```bash
   npm run prisma:generate
   ```
5. **Seed sample data (fresh database only)**
   ```bash
   npm run db:seed
   ```
   > **Warning:** `prisma/seed.js` clears existing rows in all tables before inserting sample records. Do not run it against a database with data you want to keep.
6. **Inspect data with Prisma Studio**
   ```bash
   npm run prisma:studio
   ```

### Running the Backend & Tests

```bash
# Development server (auto-reload with nodemon)
npm run dev

# Production server
npm start

# Run automated integration & unit tests (Node built-in test runner)
npm test
```

---

## Phase 1 API Reference

Base URL (local): `http://localhost:5000/api`

### Health Check

#### `GET /api/health`
Verifies that the API server is running.

**Response (`200 OK`):**
```json
{
  "success": true,
  "message": "AddisVenuX API is healthy and operational",
  "data": {
    "status": "ok",
    "timestamp": "2026-12-19T03:30:00.000Z",
    "uptime": 12.345
  }
}
```

### Authentication

> **Role Note:** Phase 1 authentication uses `PlatformRole` (`USER`, `PLATFORM_ADMIN`). Self-registration always assigns `role: "USER"` and ignores any client-supplied role fields. Tenant-scoped `OrgRole` (`OWNER`, `ADMIN`, `STAFF`) authorization is reserved for a later phase.

#### `POST /api/auth/register`
Creates a new user account, hashes the password with `bcryptjs`, and returns a safe user object with a signed JWT.

- Accepts `fullName` (per `schema.prisma` and `docs/SRS.md`) or `name` (alias), plus optional `phoneNumber`.
- Password must be 8–72 characters and include at least one uppercase letter, one lowercase letter, and one number.

**Request Body:**
```json
{
  "name": "Saron Hailemeskel",
  "email": "saron@example.com",
  "password": "StrongPassword123"
}
```

**Response (`201 Created`):**
```json
{
  "success": true,
  "message": "User registered successfully",
  "data": {
    "user": {
      "id": "uuid",
      "fullName": "Saron Hailemeskel",
      "email": "saron@example.com",
      "phoneNumber": null,
      "role": "USER",
      "createdAt": "2026-12-19T03:30:00.000Z",
      "updatedAt": "2026-12-19T03:30:00.000Z"
    },
    "token": "<jwt-token>"
  }
}
```

**Error Responses:**
- `409 Conflict` — Email is already registered.
- `422 Unprocessable Entity` — Validation failed (`errors` array lists invalid fields).

#### `POST /api/auth/login`
Authenticates an existing user and returns a signed JWT (`HS256`) containing `sub` (user ID) and `role` (`PlatformRole`).

**Request Body:**
```json
{
  "email": "saron@example.com",
  "password": "StrongPassword123"
}
```

**Response (`200 OK`):**
```json
{
  "success": true,
  "message": "Login successful",
  "data": {
    "user": {
      "id": "uuid",
      "fullName": "Saron Hailemeskel",
      "email": "saron@example.com",
      "phoneNumber": null,
      "role": "USER",
      "createdAt": "2026-12-19T03:30:00.000Z",
      "updatedAt": "2026-12-19T03:30:00.000Z"
    },
    "token": "<jwt-token>"
  }
}
```

**Error Responses:**
- `401 Unauthorized` — Invalid email or password.
- `422 Unprocessable Entity` — Validation failed.

#### `GET /api/auth/me`
Returns the currently authenticated user fetched from PostgreSQL.

**Headers:**
```
Authorization: Bearer <jwt-token>
```

**Response (`200 OK`):**
```json
{
  "success": true,
  "message": "Current user retrieved successfully",
  "data": {
    "user": {
      "id": "uuid",
      "fullName": "Saron Hailemeskel",
      "email": "saron@example.com",
      "phoneNumber": null,
      "role": "USER",
      "createdAt": "2026-12-19T03:30:00.000Z",
      "updatedAt": "2026-12-19T03:30:00.000Z"
    }
  }
}
```

**Error Responses:**
- `401 Unauthorized` — Missing, malformed, invalid, or expired token (or deleted user).

### Standard Error Format
```json
{
  "success": false,
  "message": "Human readable error description",
  "errors": [
    {
      "field": "email",
      "message": "Please provide a valid email address"
    }
  ]
}
```
Stack traces are only included when `NODE_ENV=development`. Internal non-operational `500` error details are masked in production.

---

## Phase 2 API Reference — Multi-Tenancy & Event Management

### Tenant Isolation Architecture

AddisVenuX enforces strict separation between two authorization layers:

- **`PlatformRole` (`authorize` in `backend/src/middleware/auth.js`)**: Global SaaS roles (`USER`, `PLATFORM_ADMIN`).
- **`OrgRole` (`requireOrganizationMember` & `requireOrganizationRole` in `backend/src/middleware/orgAuth.js`)**: Per-organization roles (`OWNER`, `ADMIN`, `STAFF`).

Key tenant-isolation guarantees:
- `organizationId` is read strictly from route parameters (`:organizationId`), never from `req.body`.
- Non-members always receive `403 Forbidden` on organization-scoped routes (preventing tenant enumeration).
- All member and event mutations filter database queries by both resource ID **and** verified `organizationId` (`req.organization.id`).
- Public discovery routes only expose events with `status: "PUBLISHED"`.

### Organization Role Permission Matrix

| Action | Non-Member | `STAFF` | `ADMIN` | `OWNER` |
| :--- | :---: | :---: | :---: | :---: |
| Create organization | Allowed (becomes `OWNER`) | Allowed | Allowed | Allowed |
| List my organizations | Own only | Own only | Own only | Own only |
| View org details / members | `403` | Allowed | Allowed | Allowed |
| Add `STAFF` member | `403` | `403` | Allowed | Allowed |
| Add `ADMIN` or `OWNER` member | `403` | `403` | `403` | Allowed |
| Update/remove `STAFF` member | `403` | `403` | Allowed (cannot promote) | Allowed |
| Update/remove `ADMIN` or `OWNER` | `403` | `403` | `403` | Allowed (cannot remove/demote last `OWNER`) |
| List organization events | `403` | Allowed | Allowed | Allowed |
| View private/draft event (`GET /api/events/:eventId`) | `404` | Allowed (own org) | Allowed (own org) | Allowed (own org) |
| Create / update / transition / delete event | `403` | `403` | Allowed | Allowed |

### Organizations (`/api/organizations`)

All endpoints under `/api/organizations` require `Authorization: Bearer <jwt-token>`.

#### `POST /api/organizations`
Creates a new organization and atomically assigns the creator as `OWNER` inside a single Prisma transaction.

```json
{
  "name": "Addis Tech Events",
  "slug": "addis-tech-events",
  "description": "Technology conferences and events in Ethiopia"
}
```
Returns `201 Created` with `{ organization, membership }`. Duplicate slugs return `409 Conflict`.

#### `GET /api/organizations`
Returns only organizations the authenticated user belongs to, including `myRole`, `membershipId`, `joinedAt`, and `_count` (`members`, `events`).

#### `GET /api/organizations/:organizationId`
Returns organization details and `myRole` for members only (`403` for non-members).

#### `GET /api/organizations/:organizationId/members`
Lists members and safe user fields (`id`, `fullName`, `email`, `phoneNumber`).

#### `POST /api/organizations/:organizationId/members`
Adds an existing registered user by email (`OWNER` or `ADMIN`; `ADMIN` may only add `STAFF`).

```json
{
  "email": "staff@example.com",
  "role": "STAFF"
}
```

#### `PATCH /api/organizations/:organizationId/members/:memberId`
Updates a member's role (`OWNER` or `ADMIN`). `ADMIN` cannot modify `ADMIN`/`OWNER` or promote members. The last `OWNER` cannot be demoted (`409`).

```json
{
  "role": "ADMIN"
}
```

#### `DELETE /api/organizations/:organizationId/members/:memberId`
Removes a member (`OWNER` or `ADMIN`). `ADMIN` can only remove `STAFF`. The last `OWNER` cannot be removed (`409`).

### Organization Events (`/api/organizations/:organizationId/events`)

- **`POST /api/organizations/:organizationId/events`** (`OWNER`, `ADMIN`) — Creates an event scoped to `:organizationId` starting in `DRAFT`. Any `organizationId` or `status` in the body is ignored.
  ```json
  {
    "title": "Addis Tech Summit 2027",
    "description": "Annual conference for developers and founders",
    "category": "TECH",
    "venueName": "Millennium Hall",
    "city": "Addis Ababa",
    "startDateTime": "2027-05-10T09:00:00.000Z",
    "endDateTime": "2027-05-10T17:00:00.000Z"
  }
  ```
- **`GET /api/organizations/:organizationId/events?status=DRAFT&page=1&limit=10`** (`OWNER`, `ADMIN`, `STAFF`) — Paginated list of events owned by this organization.
- **`PATCH /api/organizations/:organizationId/events/:eventId`** (`OWNER`, `ADMIN`) — Updates event metadata. Sending `status` here is rejected (`422`); use `/status` instead.
- **`PATCH /api/organizations/:organizationId/events/:eventId/status`** (`OWNER`, `ADMIN`) — Controlled lifecycle transition:
  ```json
  {
    "status": "PUBLISHED"
  }
  ```
- **`DELETE /api/organizations/:organizationId/events/:eventId`** (`OWNER`, `ADMIN`) — Rejects with `409 Conflict` if the event has existing orders/tickets or is `COMPLETED` (cancel instead to preserve history).

### Event Lifecycle Transitions

| Current Status | Allowed Next Statuses |
| :--- | :--- |
| `DRAFT` | `PUBLISHED`, `CANCELLED` |
| `PUBLISHED` | `COMPLETED`, `CANCELLED` |
| `COMPLETED` | *(none — terminal)* |
| `CANCELLED` | *(none — terminal)* |

Transitioning to `PUBLISHED` also requires valid required fields and `endDateTime` in the future.

### Public Event Discovery (`/api/events`)

#### `GET /api/events`
No authentication required. Always returns only `PUBLISHED` events.

Supported query parameters:
| Parameter | Description | Example |
| :--- | :--- | :--- |
| `search` | Case-insensitive match on `title` or `description` | `search=technology` |
| `category` | Case-insensitive exact match on `category` | `category=TECH` |
| `city` | Case-insensitive exact match on `city` | `city=Addis%20Ababa` |
| `startDate` | Events with `startDateTime >= startDate` | `startDate=2027-01-01` |
| `endDate` | Events with `startDateTime <= endDate` (date-only expands to end of day) | `endDate=2027-12-31` |
| `minPrice` | Events with an `ACTIVE` ticket tier priced `>= minPrice` (ETB) | `minPrice=300` |
| `maxPrice` | Events with an `ACTIVE` ticket tier priced `<= maxPrice` (ETB) | `maxPrice=1500` |
| `page` | Page number (`>= 1`, default `1`) | `page=1` |
| `limit` | Page size (`1..50`, default `10`) | `limit=10` |
| `sortBy` | Allowed: `startDateTime`, `startDate`, `createdAt`, `title` | `sortBy=startDate` |
| `sortOrder` | Allowed: `asc`, `desc` (default `asc`) | `sortOrder=asc` |

#### `GET /api/events/:eventId`
Returns public details for `PUBLISHED` events. For non-`PUBLISHED` events, returns `200` only if the authenticated caller belongs to the owning organization; otherwise returns `404`.

> **Express 5 Validation Note:** `validate.js` defines coerced/defaulted `query` results via `Object.defineProperty(req, "query", ...)` because Express 5 exposes `req.query` as a getter-only prototype property.
