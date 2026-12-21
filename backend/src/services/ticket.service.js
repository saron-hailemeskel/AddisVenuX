const prisma = require("../config/prisma");
const AppError = require("../utils/appError");
const { verifyQrPayload } = require("../utils/qr");

const TICKET_SELECT = {
  id: true,
  ticketCode: true,
  qrPayload: true,
  orderId: true,
  ticketTierId: true,
  eventId: true,
  attendeeName: true,
  attendeeEmail: true,
  status: true,
  checkedInAt: true,
  order: {
    select: {
      id: true,
      orderNumber: true,
      status: true,
    },
  },
  event: {
    select: {
      id: true,
      title: true,
      slug: true,
      venueName: true,
      address: true,
      city: true,
      startDateTime: true,
      endDateTime: true,
      status: true,
    },
  },
  ticketTier: {
    select: {
      id: true,
      name: true,
      price: true,
    },
  },
};

const VALIDATION_TICKET_SELECT = {
  id: true,
  ticketCode: true,
  eventId: true,
  ticketTierId: true,
  attendeeName: true,
  status: true,
  checkedInAt: true,
  checkedInById: true,
  event: {
    select: {
      id: true,
      title: true,
      organizationId: true,
      venueName: true,
    },
  },
  ticketTier: {
    select: {
      id: true,
      name: true,
    },
  },
};

const ALLOWED_SCANNER_ROLES = ["OWNER", "ADMIN", "STAFF"];

const listMyTickets = async (userId, { status, page, limit }) => {
  // Ticket ownership is strictly scoped through the parent Order's userId.
  const where = {
    order: { userId },
    ...(status && { status }),
  };

  const skip = (page - 1) * limit;

  const [tickets, total] = await Promise.all([
    prisma.ticket.findMany({
      where,
      orderBy: [{ event: { startDateTime: "asc" } }, { ticketCode: "asc" }],
      skip,
      take: limit,
      select: TICKET_SELECT,
    }),
    prisma.ticket.count({ where }),
  ]);

  return { tickets, total, page, limit };
};

const getTicketById = async (userId, ticketId) => {
  const ticket = await prisma.ticket.findFirst({
    where: {
      id: ticketId,
      order: { userId },
    },
    select: TICKET_SELECT,
  });

  if (!ticket) {
    throw new AppError("Ticket not found.", 404);
  }

  return ticket;
};

/**
 * Validates and atomically checks in a digital ticket using its signed QR payload.
 *
 * Concurrency guarantee:
 * Uses a single conditional UPDATE (`WHERE status = 'VALID'`) executed by PostgreSQL.
 * If two staff scanners scan the same ticket simultaneously, PostgreSQL's row lock
 * guarantees exactly one request updates the row and returns 200; the second sees
 * zero updated rows and receives 409 Conflict ("already used").
 */
const validateAndCheckInTicket = async (
  scannerUserId,
  { qrPayload, organizationId, eventId }
) => {
  const trimmedPayload = qrPayload.trim();

  // 1. Verify cryptographic HMAC-SHA256 signature and payload format first
  //    (before acquiring any database connection or lock).
  const signed = verifyQrPayload(trimmedPayload);

  // 2. If scanner specified an eventId, ensure the QR belongs to that exact event.
  if (eventId && eventId !== signed.eventId) {
    throw new AppError("Ticket does not belong to the specified event.", 400);
  }

  return prisma.$transaction(
    async (tx) => {
      // 3. Acquire a shared row-level lock on the Event so concurrent event status
      //    transitions (FOR UPDATE in event.service.js) wait until check-in commits,
      //    while concurrent check-ins proceed in parallel.
      const eventRows = await tx.$queryRaw`
        SELECT "id", "organizationId", "status"::text AS "status"
        FROM "Event"
        WHERE "id" = ${signed.eventId}
        FOR SHARE
      `;

      if (eventRows.length === 0) {
        throw new AppError("Ticket event not found.", 404);
      }

      const event = eventRows[0];

      // 4. Verify scanner belongs to the event's owning organization with an authorized role.
      //    Checked before event status to avoid leaking lifecycle state to non-members.
      //    FOR SHARE prevents a concurrent member removal from committing mid-check-in
      //    while staying non-blocking across concurrent scans by the same staff member.
      //    Lock hierarchy: Event (FOR SHARE) -> OrganizationMember (FOR SHARE) -> Ticket (UPDATE).
      const membershipRows = await tx.$queryRaw`
        SELECT "id", "role"::text AS "role"
        FROM "OrganizationMember"
        WHERE "organizationId" = ${event.organizationId}
          AND "userId" = ${scannerUserId}
        FOR SHARE
      `;
      const membership = membershipRows[0];

      if (!membership || !ALLOWED_SCANNER_ROLES.includes(membership.role)) {
        throw new AppError(
          "You are not authorized to validate tickets for this organization.",
          403
        );
      }

      // 5. If client supplied organizationId, confirm it matches the event's organization.
      if (organizationId && organizationId !== event.organizationId) {
        throw new AppError(
          "Ticket does not belong to the specified organization.",
          403
        );
      }

      // 6. Enforce event lifecycle eligibility (only PUBLISHED events allow check-in)
      //    using the authoritative row locked with FOR SHARE.
      if (event.status !== "PUBLISHED") {
        throw new AppError(
          `Cannot check in tickets for an event with status ${event.status}.`,
          400
        );
      }

      // 7. Atomically transition ticket VALID -> USED inside the same transaction
      //    while the Event FOR SHARE lock remains held until commit.
      //    Requires BOTH Event.status = PUBLISHED and parent Order.status = CONFIRMED.
      const updatedRows = await tx.$executeRaw`
        UPDATE "Ticket" AS t
        SET "status" = 'USED'::"TicketStatus",
            "checkedInAt" = clock_timestamp(),
            "checkedInById" = ${scannerUserId}
        WHERE t."ticketCode" = ${signed.ticketCode}
          AND t."qrPayload" = ${trimmedPayload}
          AND t."eventId" = ${signed.eventId}
          AND t."status" = 'VALID'::"TicketStatus"
          AND EXISTS (
            SELECT 1
            FROM "Event" AS e
            WHERE e."id" = t."eventId"
              AND e."status" = 'PUBLISHED'::"EventStatus"
          )
          AND EXISTS (
            SELECT 1
            FROM "Order" AS o
            WHERE o."id" = t."orderId"
              AND o."status" = 'CONFIRMED'::"OrderStatus"
          )
      `;

      if (updatedRows !== 1) {
        const existingTicket = await tx.ticket.findFirst({
          where: {
            ticketCode: signed.ticketCode,
            eventId: signed.eventId,
          },
          select: {
            id: true,
            status: true,
            checkedInAt: true,
            order: {
              select: {
                status: true,
              },
            },
          },
        });

        if (!existingTicket) {
          throw new AppError("Ticket not found.", 404);
        }

        if (existingTicket.order?.status !== "CONFIRMED") {
          throw new AppError(
            `Ticket belongs to an unconfirmed order (${existingTicket.order?.status || "UNKNOWN"}) and is not valid for entry.`,
            400
          );
        }

        if (existingTicket.status === "USED") {
          const checkedInTime = existingTicket.checkedInAt
            ? existingTicket.checkedInAt.toISOString()
            : "an earlier time";
          throw new AppError(`Ticket has already been used at ${checkedInTime}.`, 409);
        }

        if (existingTicket.status === "CANCELLED") {
          throw new AppError("Ticket has been cancelled and is invalid for entry.", 400);
        }

        throw new AppError("Ticket is not valid for entry.", 400);
      }

      const checkedInTicket = await tx.ticket.findUnique({
        where: { ticketCode: signed.ticketCode },
        select: VALIDATION_TICKET_SELECT,
      });

      return checkedInTicket;
    },
    {
      maxWait: 10000,
      timeout: 10000,
    }
  );
};

module.exports = {
  listMyTickets,
  getTicketById,
  validateAndCheckInTicket,
};
