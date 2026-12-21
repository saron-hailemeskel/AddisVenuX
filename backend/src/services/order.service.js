const crypto = require("node:crypto");
const { Prisma } = require("@prisma/client");
const prisma = require("../config/prisma");
const env = require("../config/env");
const AppError = require("../utils/appError");
const { generateOrderNumber } = require("../utils/qr");

const ORDER_DETAIL_SELECT = {
  id: true,
  orderNumber: true,
  userId: true,
  eventId: true,
  totalAmount: true,
  currency: true,
  status: true,
  expiresAt: true,
  paymentAcceptUntil: true,
  createdAt: true,
  updatedAt: true,
  event: {
    select: {
      id: true,
      title: true,
      slug: true,
      venueName: true,
      city: true,
      startDateTime: true,
      endDateTime: true,
      status: true,
    },
  },
  orderItems: {
    select: {
      id: true,
      ticketTierId: true,
      quantity: true,
      unitPrice: true,
      subtotal: true,
      ticketTier: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  },
  tickets: {
    orderBy: { ticketCode: "asc" },
    select: {
      id: true,
      ticketCode: true,
      qrPayload: true,
      ticketTierId: true,
      status: true,
      checkedInAt: true,
    },
  },
};

const ORDER_LIST_SELECT = {
  id: true,
  orderNumber: true,
  eventId: true,
  totalAmount: true,
  currency: true,
  status: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
  event: {
    select: {
      id: true,
      title: true,
      slug: true,
      venueName: true,
      city: true,
      startDateTime: true,
      endDateTime: true,
    },
  },
  _count: {
    select: {
      orderItems: true,
      tickets: true,
    },
  },
};

/**
 * Merges duplicate ticketTierId entries so callers cannot bypass maxPerOrder
 * by splitting the same tier across multiple array elements.
 * Sorts deterministically by ticketTierId to prevent row-lock deadlocks
 * between concurrent multi-tier orders.
 */
const normalizeOrderItems = (rawItems) => {
  const quantitiesByTier = new Map();
  for (const item of rawItems) {
    const prev = quantitiesByTier.get(item.ticketTierId) || 0;
    quantitiesByTier.set(item.ticketTierId, prev + item.quantity);
  }

  return Array.from(quantitiesByTier.entries())
    .map(([ticketTierId, quantity]) => ({ ticketTierId, quantity }))
    .sort((a, b) => a.ticketTierId.localeCompare(b.ticketTierId));
};

const MAX_CODE_COLLISION_RETRIES = 3;
const RETRYABLE_UNIQUE_FIELDS = new Set(["orderNumber", "ticketCode", "qrPayload"]);

/**
 * Returns true only for Prisma P2002 unique-constraint collisions on generated
 * order/ticket identifiers (never for inventory, business, or unrelated errors).
 */
const isCodeCollisionError = (err) => {
  if (!err || err.code !== "P2002") {
    return false;
  }

  const rawTarget = err.meta?.target;
  const targets = Array.isArray(rawTarget)
    ? rawTarget
    : typeof rawTarget === "string"
      ? [rawTarget]
      : [];

  return targets.some((target) =>
    RETRYABLE_UNIQUE_FIELDS.has(target) ||
    Array.from(RETRYABLE_UNIQUE_FIELDS).some((field) => target.includes(field))
  );
};

/**
 * Retries a transactional operation a bounded number of times strictly when
 * a generated orderNumber, ticketCode, or qrPayload collides on its UNIQUE index.
 * Each failed attempt rolls back completely before retrying.
 */
const executeWithCodeCollisionRetry = async (
  operation,
  maxRetries = MAX_CODE_COLLISION_RETRIES
) => {
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (err) {
      if (isCodeCollisionError(err) && attempt < maxRetries) {
        continue;
      }
      if (isCodeCollisionError(err)) {
        throw new AppError(
          "Could not generate unique order or ticket identifiers. Please try again.",
          503
        );
      }
      throw err;
    }
  }
};

const DEFAULT_CURRENCY = "ETB";

const computeOrderRequestHash = ({ userId, eventId, currency, normalizedItems }) => {
  const canonical = JSON.stringify({
    userId,
    eventId,
    currency,
    items: normalizedItems.map((item) => ({
      ticketTierId: item.ticketTierId,
      quantity: item.quantity,
    })),
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
};

const isIdempotencyUniqueError = (err) => {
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
      target.includes("idempotencyKey") || target === "Order_userId_idempotencyKey_key"
  );
};

const createOrder = async (userId, { eventId, items, idempotencyKey }) => {
  const normalizedItems = normalizeOrderItems(items);
  const currency = DEFAULT_CURRENCY;
  const requestHash = idempotencyKey
    ? computeOrderRequestHash({ userId, eventId, currency, normalizedItems })
    : null;

  try {
    return await executeWithCodeCollisionRetry(() =>
      prisma.$transaction(
        async (tx) => {
          if (idempotencyKey) {
            const existingOrder = await tx.order.findUnique({
              where: {
                userId_idempotencyKey: {
                  userId,
                  idempotencyKey,
                },
              },
              select: {
                id: true,
                requestHash: true,
              },
            });

            if (existingOrder) {
              if (existingOrder.requestHash !== requestHash) {
                throw new AppError(
                  "Idempotency key has already been used for a different order request.",
                  409
                );
              }
              const replayOrder = await tx.order.findUnique({
                where: { id: existingOrder.id },
                select: ORDER_DETAIL_SELECT,
              });
              return { order: replayOrder, isReplay: true };
            }
          }

          // 1. Acquire a shared row-level lock on the Event first so concurrent
          //    event status/date updates (FOR UPDATE in event.service.js) wait until
          //    this reservation commits, while concurrent reservations/check-ins proceed
          //    in parallel without blocking each other.
          const eventRows = await tx.$queryRaw`
            SELECT "id", "status"::text AS "status", "startDateTime", "endDateTime"
            FROM "Event"
            WHERE "id" = ${eventId}
            FOR SHARE
          `;

          const buyer = await tx.user.findUnique({
            where: { id: userId },
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          });

          if (!buyer) {
            throw new AppError("Authenticated user account not found.", 401);
          }

          if (eventRows.length === 0) {
            throw new AppError("Event not found.", 404);
          }

          const event = eventRows[0];

          if (event.status !== "PUBLISHED") {
            throw new AppError("Tickets can only be purchased for PUBLISHED events.", 400);
          }

          // 2. Acquire PostgreSQL row-level locks on requested TicketTier rows
          //    one-by-one in deterministic sorted ID order. This prevents deadlocks
          //    across concurrent multi-tier orders AND blocks concurrent price,
          //    status, or capacity updates in tier.service.js until commit.
          const lockedTierMap = new Map();
          for (const item of normalizedItems) {
            const rows = await tx.$queryRaw`
              SELECT "id", "eventId", "name", "price", "maxPerOrder",
                     "totalCapacity", "reservedCount", "soldCount",
                     "status"::text AS "status"
              FROM "TicketTier"
              WHERE "id" = ${item.ticketTierId}
              FOR UPDATE
            `;

            if (rows.length > 0) {
              lockedTierMap.set(rows[0].id, rows[0]);
            }
          }

          // 3. Read PostgreSQL's real wall-clock time AFTER all locks are held.
          //    Do not use NOW(), which reflects transaction start time and could be
          //    stale if this transaction waited on Event or TicketTier locks.
          const timeRows = await tx.$queryRaw`SELECT clock_timestamp() AS "dbNow"`;
          const dbNow = new Date(timeRows[0].dbNow);
          const eventStart = new Date(event.startDateTime);
          const eventEnd = new Date(event.endDateTime);

          if (eventEnd <= dbNow) {
            throw new AppError("Tickets cannot be purchased for an event that has ended.", 400);
          }

          if (eventStart <= dbNow) {
            throw new AppError(
              "Tickets cannot be purchased after the event has started.",
              400
            );
          }

          // Validate ownership, status, and maxPerOrder from the LOCKED authoritative rows.
          for (const item of normalizedItems) {
            const tier = lockedTierMap.get(item.ticketTierId);
            if (!tier || tier.eventId !== eventId) {
              throw new AppError(
                "One or more ticket tiers do not belong to the selected event.",
                404
              );
            }

            if (tier.status === "PAUSED") {
              throw new AppError(`Ticket tier "${tier.name}" is currently inactive.`, 400);
            }

            if (item.quantity > tier.maxPerOrder) {
              throw new AppError(
                `Requested quantity (${item.quantity}) exceeds maxPerOrder (${tier.maxPerOrder}) for tier "${tier.name}".`,
                422
              );
            }

            const availableCapacity =
              tier.totalCapacity - tier.reservedCount - tier.soldCount;
            if (tier.status !== "ACTIVE" || availableCapacity < item.quantity) {
              throw new AppError(
                `Insufficient inventory or tier unavailable for "${tier.name}".`,
                409
              );
            }
          }

          // 4. Atomically increment reservedCount in PostgreSQL (defense-in-depth alongside FOR UPDATE).
          //    Compute all prices exclusively from the locked authoritative Decimal values.
          let totalAmount = new Prisma.Decimal("0.00");
          const orderItemsData = [];

          for (const item of normalizedItems) {
            const tier = lockedTierMap.get(item.ticketTierId);

            const updatedRows = await tx.$executeRaw`
              UPDATE "TicketTier"
              SET "reservedCount" = "reservedCount" + ${item.quantity},
                  "status" = CASE
                    WHEN "totalCapacity" - ("reservedCount" + ${item.quantity}) - "soldCount" = 0 THEN 'SOLD_OUT'::"TicketTierStatus"
                    ELSE "status"
                  END,
                  "updatedAt" = clock_timestamp()
              WHERE "id" = ${item.ticketTierId}
                AND "eventId" = ${eventId}
                AND "status" = 'ACTIVE'::"TicketTierStatus"
                AND ("totalCapacity" - "reservedCount" - "soldCount") >= ${item.quantity}
            `;

            if (updatedRows !== 1) {
              // Throw inside the transaction to roll back all earlier tier reservations.
              throw new AppError(
                `Insufficient inventory or tier unavailable for "${tier.name}".`,
                409
              );
            }

            const unitPrice = new Prisma.Decimal(tier.price);
            const subtotal = unitPrice.mul(item.quantity);
            totalAmount = totalAmount.add(subtotal);

            orderItemsData.push({
              ticketTierId: tier.id,
              quantity: item.quantity,
              unitPrice,
              subtotal,
            });
          }

          const expiresAt = new Date(
            dbNow.getTime() + env.ORDER_RESERVATION_MINUTES * 60 * 1000
          );
          const paymentAcceptUntil = new Date(
            expiresAt.getTime() + env.PAYMENT_ACCEPT_GRACE_MINUTES * 60 * 1000
          );

          // 5. Create PENDING reservation order. Tickets are issued only upon
          //    verified successful payment confirmation.
          const createdOrder = await tx.order.create({
            data: {
              orderNumber: generateOrderNumber(),
              userId,
              eventId,
              totalAmount,
              currency,
              status: "PENDING",
              expiresAt,
              paymentAcceptUntil,
              ...(idempotencyKey ? { idempotencyKey, requestHash } : {}),
              orderItems: {
                create: orderItemsData,
              },
            },
            select: ORDER_DETAIL_SELECT,
          });

          return { order: createdOrder, isReplay: false };
        },
        {
          // Allow high-concurrency bursts (e.g. 50 simultaneous requests on one hot tier)
          // to wait for the PostgreSQL row lock instead of failing prematurely in Prisma's pool.
          maxWait: 10000,
          timeout: 15000,
        }
      )
    );
  } catch (err) {
    if (idempotencyKey && isIdempotencyUniqueError(err)) {
      const existingOrder = await prisma.order.findUnique({
        where: {
          userId_idempotencyKey: {
            userId,
            idempotencyKey,
          },
        },
        select: {
          ...ORDER_DETAIL_SELECT,
          requestHash: true,
        },
      });

      if (existingOrder) {
        if (existingOrder.requestHash !== requestHash) {
          throw new AppError(
            "Idempotency key has already been used for a different order request.",
            409
          );
        }
        const { requestHash: _ignored, ...order } = existingOrder;
        return { order, isReplay: true };
      }
    }
    throw err;
  }
};

const listMyOrders = async (userId, { status, page, limit }) => {
  const where = {
    userId,
    ...(status && { status }),
  };

  const skip = (page - 1) * limit;

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      select: ORDER_LIST_SELECT,
    }),
    prisma.order.count({ where }),
  ]);

  return { orders, total, page, limit };
};

const getOrderById = async (userId, orderId) => {
  // Scope strictly to the authenticated buyer to prevent leaking other users' orders.
  const order = await prisma.order.findFirst({
    where: {
      id: orderId,
      userId,
    },
    select: ORDER_DETAIL_SELECT,
  });

  if (!order) {
    throw new AppError("Order not found.", 404);
  }

  return order;
};

module.exports = {
  createOrder,
  listMyOrders,
  getOrderById,
  executeWithCodeCollisionRetry,
};
