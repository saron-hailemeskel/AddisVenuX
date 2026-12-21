const { Prisma } = require("@prisma/client");
const prisma = require("../config/prisma");
const AppError = require("../utils/appError");

const TIER_SELECT = {
  id: true,
  eventId: true,
  name: true,
  description: true,
  price: true,
  totalCapacity: true,
  reservedCount: true,
  soldCount: true,
  maxPerOrder: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  _count: {
    select: {
      orderItems: true,
      tickets: true,
    },
  },
};

const serializeTier = (tier) => ({
  ...tier,
  availableCapacity: tier.totalCapacity - tier.reservedCount - tier.soldCount,
});

const MUTABLE_EVENT_STATUSES = new Set(["DRAFT", "PUBLISHED"]);
const DEFAULT_MAX_PER_ORDER = 5;

const verifyEventOwnership = async (tx, organizationId, eventId) => {
  const event = await tx.event.findFirst({
    where: { id: eventId, organizationId },
    select: { id: true, status: true },
  });

  if (!event) {
    throw new AppError("Event not found in this organization.", 404);
  }

  return event;
};

/**
 * Acquires a shared row lock on Event scoped by both eventId and organizationId.
 * Matches the global lock hierarchy (Event -> TicketTier) to prevent deadlocks
 * and serialize tier mutations with concurrent event status transitions.
 */
const lockEventForShare = async (tx, organizationId, eventId) => {
  const rows = await tx.$queryRaw`
    SELECT "id", "status"::text AS "status"
    FROM "Event"
    WHERE "id" = ${eventId} AND "organizationId" = ${organizationId}
    FOR SHARE
  `;

  if (rows.length === 0) {
    throw new AppError("Event not found in this organization.", 404);
  }

  return rows[0];
};

const createTier = async (organizationId, eventId, payload) => {
  const maxPerOrder =
    payload.maxPerOrder !== undefined
      ? payload.maxPerOrder
      : Math.min(DEFAULT_MAX_PER_ORDER, payload.totalCapacity);

  if (maxPerOrder > payload.totalCapacity) {
    throw new AppError("maxPerOrder must not exceed totalCapacity.", 422);
  }

  const priceDecimal = new Prisma.Decimal(payload.price.toFixed(2));

  return prisma.$transaction(
    async (tx) => {
      const event = await lockEventForShare(tx, organizationId, eventId);

      if (!MUTABLE_EVENT_STATUSES.has(event.status)) {
        throw new AppError(
          `Cannot create ticket tiers for an event with status ${event.status}.`,
          409
        );
      }

      const created = await tx.ticketTier.create({
        data: {
          eventId: event.id,
          name: payload.name,
          description: payload.description || null,
          price: priceDecimal,
          totalCapacity: payload.totalCapacity,
          // Always initialize reservedCount and soldCount to 0 on create.
          reservedCount: 0,
          soldCount: 0,
          maxPerOrder,
          status: payload.status,
        },
        select: TIER_SELECT,
      });

      return serializeTier(created);
    },
    {
      maxWait: 10000,
      timeout: 10000,
    }
  );
};

const listTiers = async (organizationId, eventId) => {
  await verifyEventOwnership(prisma, organizationId, eventId);

  const tiers = await prisma.ticketTier.findMany({
    where: { eventId },
    orderBy: [{ price: "asc" }, { createdAt: "asc" }],
    select: TIER_SELECT,
  });

  return tiers.map(serializeTier);
};

const updateTier = async (organizationId, eventId, tierId, payload) => {
  if (Object.keys(payload).length === 0) {
    throw new AppError("No valid fields provided for update.", 400);
  }

  return prisma.$transaction(
    async (tx) => {
      // Lock hierarchy: Event (FOR SHARE) -> TicketTier (FOR UPDATE).
      const event = await lockEventForShare(tx, organizationId, eventId);

      if (!MUTABLE_EVENT_STATUSES.has(event.status)) {
        throw new AppError(
          `Cannot update ticket tiers for an event with status ${event.status}.`,
          409
        );
      }

      // Row-level lock prevents a concurrent purchase from racing with capacity/price updates.
      const lockedRows = await tx.$queryRaw`
        SELECT "id", "totalCapacity", "reservedCount", "soldCount", "maxPerOrder", "status"::text AS "status"
        FROM "TicketTier"
        WHERE "id" = ${tierId} AND "eventId" = ${event.id}
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new AppError("Ticket tier not found for this event.", 404);
      }

      const current = lockedRows[0];
      const soldOrReserved = current.reservedCount + current.soldCount;

      let nextTotalCapacity = current.totalCapacity;

      if (payload.totalCapacity !== undefined) {
        if (payload.totalCapacity < soldOrReserved) {
          throw new AppError(
            `Cannot reduce totalCapacity (${payload.totalCapacity}) below sold or reserved quantity (${soldOrReserved}).`,
            409
          );
        }
        nextTotalCapacity = payload.totalCapacity;
      }

      const nextAvailableCapacity = nextTotalCapacity - soldOrReserved;

      const nextMaxPerOrder =
        payload.maxPerOrder !== undefined ? payload.maxPerOrder : current.maxPerOrder;

      if (nextMaxPerOrder > nextTotalCapacity) {
        throw new AppError(
          `maxPerOrder (${nextMaxPerOrder}) cannot exceed totalCapacity (${nextTotalCapacity}).`,
          422
        );
      }

      let nextStatus = current.status;
      if (payload.status === "PAUSED") {
        nextStatus = "PAUSED";
      } else if (payload.status === "ACTIVE") {
        if (nextAvailableCapacity === 0) {
          throw new AppError(
            "Cannot activate a tier with zero available capacity. Increase totalCapacity first.",
            409
          );
        }
        nextStatus = "ACTIVE";
      } else if (current.status !== "PAUSED") {
        // Automatically sync ACTIVE <-> SOLD_OUT when capacity changes without pausing.
        nextStatus = nextAvailableCapacity === 0 ? "SOLD_OUT" : "ACTIVE";
      }

      const updated = await tx.ticketTier.update({
        where: { id: current.id },
        data: {
          ...(payload.name !== undefined && { name: payload.name }),
          ...(payload.description !== undefined && { description: payload.description }),
          ...(payload.price !== undefined && {
            price: new Prisma.Decimal(payload.price.toFixed(2)),
          }),
          ...(payload.maxPerOrder !== undefined && { maxPerOrder: payload.maxPerOrder }),
          totalCapacity: nextTotalCapacity,
          status: nextStatus,
        },
        select: TIER_SELECT,
      });

      return serializeTier(updated);
    },
    {
      maxWait: 10000,
      timeout: 10000,
    }
  );
};

const deleteTier = async (organizationId, eventId, tierId) => {
  return prisma.$transaction(
    async (tx) => {
      // Lock hierarchy: Event (FOR SHARE) -> TicketTier (FOR UPDATE).
      // Acquiring the same TicketTier FOR UPDATE lock used by order.service.js
      // serializes deletion against concurrent purchases and prevents FK races.
      const event = await lockEventForShare(tx, organizationId, eventId);

      const lockedRows = await tx.$queryRaw`
        SELECT "id"
        FROM "TicketTier"
        WHERE "id" = ${tierId} AND "eventId" = ${event.id}
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new AppError("Ticket tier not found for this event.", 404);
      }

      const [orderItemCount, ticketCount] = await Promise.all([
        tx.orderItem.count({ where: { ticketTierId: tierId } }),
        tx.ticket.count({ where: { ticketTierId: tierId } }),
      ]);

      if (orderItemCount > 0 || ticketCount > 0) {
        throw new AppError(
          "Cannot delete a ticket tier with existing orders or tickets. Pause the tier instead.",
          409
        );
      }

      await tx.ticketTier.delete({
        where: { id: tierId },
      });

      return { deletedTierId: tierId };
    },
    {
      maxWait: 10000,
      timeout: 10000,
    }
  );
};

module.exports = {
  createTier,
  listTiers,
  updateTier,
  deleteTier,
};
