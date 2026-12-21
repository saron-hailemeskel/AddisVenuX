const AppError = require("./appError");
const { generateTicketCode, signQrPayload, verifyQrPayload } = require("./qr");

const VALID_ISSUED_TICKET_STATUSES = new Set(["VALID"]);

/**
 * Generates unsigned/pending ticket descriptors for a list of order items.
 * Assigns deterministic 1..quantity sequences per tier.
 */
const buildPendingTickets = ({ items, eventId, attendeeName, attendeeEmail }) => {
  const pendingTickets = [];
  const generatedCodes = new Set();

  for (const item of items) {
    for (let seq = 1; seq <= item.quantity; seq += 1) {
      let ticketCode = generateTicketCode();
      while (generatedCodes.has(ticketCode)) {
        ticketCode = generateTicketCode();
      }
      generatedCodes.add(ticketCode);

      pendingTickets.push({
        ticketCode,
        qrPayload: signQrPayload({ ticketCode, eventId }),
        ticketTierId: item.ticketTierId,
        sequence: seq,
        eventId,
        attendeeName,
        attendeeEmail,
        status: "VALID",
      });
    }
  }

  return pendingTickets;
};

/**
 * Validates every invariant between Order, OrderItem[], TicketTier[], Event,
 * and pending tickets before inserting Ticket rows into PostgreSQL.
 */
const validateAndPrepareTicketsForOrder = ({
  order,
  eventId,
  lockedTierMap,
  pendingTicketsData,
}) => {
  if (!order || !order.id || order.eventId !== eventId || order.status !== "CONFIRMED") {
    throw new AppError("Ticket issuance reference integrity check failed.", 500);
  }

  const orderItems = Array.isArray(order.orderItems) ? order.orderItems : [];
  if (orderItems.length === 0) {
    throw new AppError("Ticket issuance reference integrity check failed.", 500);
  }

  const orderItemByTier = new Map();
  for (const oi of orderItems) {
    if (
      !oi.id ||
      oi.orderId !== order.id ||
      !oi.ticketTierId ||
      !Number.isInteger(oi.quantity) ||
      oi.quantity < 1
    ) {
      throw new AppError("Ticket issuance reference integrity check failed.", 500);
    }

    const lockedTier = lockedTierMap.get(oi.ticketTierId);
    if (!lockedTier || lockedTier.eventId !== eventId) {
      throw new AppError("Ticket issuance reference integrity check failed.", 500);
    }

    if (orderItemByTier.has(oi.ticketTierId)) {
      throw new AppError("Ticket issuance reference integrity check failed.", 500);
    }
    orderItemByTier.set(oi.ticketTierId, oi);
  }

  const ticketsByTier = new Map();
  for (const ticket of pendingTicketsData) {
    if (!ticket.ticketTierId || !orderItemByTier.has(ticket.ticketTierId)) {
      throw new AppError("Ticket issuance reference integrity check failed.", 500);
    }
    if (!ticketsByTier.has(ticket.ticketTierId)) {
      ticketsByTier.set(ticket.ticketTierId, []);
    }
    ticketsByTier.get(ticket.ticketTierId).push(ticket);
  }

  if (ticketsByTier.size !== orderItemByTier.size) {
    throw new AppError("Ticket issuance reference integrity check failed.", 500);
  }

  const validatedRecords = [];
  const seenTicketCodes = new Set();

  for (const [tierId, orderItem] of orderItemByTier.entries()) {
    const tierTickets = ticketsByTier.get(tierId);
    if (!tierTickets || tierTickets.length !== orderItem.quantity) {
      throw new AppError("Ticket issuance reference integrity check failed.", 500);
    }

    const seenSequences = new Set();
    for (const ticket of tierTickets) {
      if (
        ticket.ticketTierId !== orderItem.ticketTierId ||
        ticket.eventId !== order.eventId ||
        !Number.isInteger(ticket.sequence) ||
        ticket.sequence < 1 ||
        ticket.sequence > orderItem.quantity ||
        seenSequences.has(ticket.sequence) ||
        typeof ticket.ticketCode !== "string" ||
        !ticket.ticketCode.trim() ||
        seenTicketCodes.has(ticket.ticketCode) ||
        typeof ticket.qrPayload !== "string" ||
        !ticket.qrPayload.trim()
      ) {
        throw new AppError("Ticket issuance reference integrity check failed.", 500);
      }

      const verifiedQr = verifyQrPayload(ticket.qrPayload);
      if (
        verifiedQr.ticketCode !== ticket.ticketCode ||
        verifiedQr.eventId !== order.eventId
      ) {
        throw new AppError("Ticket issuance reference integrity check failed.", 500);
      }

      const ticketStatus = ticket.status || "VALID";
      if (!VALID_ISSUED_TICKET_STATUSES.has(ticketStatus)) {
        throw new AppError("Ticket issuance reference integrity check failed.", 500);
      }

      seenSequences.add(ticket.sequence);
      seenTicketCodes.add(ticket.ticketCode);
      validatedRecords.push({
        ticketCode: ticket.ticketCode,
        qrPayload: ticket.qrPayload,
        orderId: order.id,
        orderItemId: orderItem.id,
        sequence: ticket.sequence,
        ticketTierId: orderItem.ticketTierId,
        eventId: order.eventId,
        attendeeName: ticket.attendeeName ?? null,
        attendeeEmail: ticket.attendeeEmail ?? null,
        status: ticketStatus,
      });
    }

    for (let seq = 1; seq <= orderItem.quantity; seq += 1) {
      if (!seenSequences.has(seq)) {
        throw new AppError("Ticket issuance reference integrity check failed.", 500);
      }
    }
  }

  return validatedRecords;
};

module.exports = {
  buildPendingTickets,
  validateAndPrepareTicketsForOrder,
};
