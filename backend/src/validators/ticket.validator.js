const { z } = require("zod");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TICKET_STATUS_VALUES = ["VALID", "USED", "CANCELLED"];

const ticketIdParamSchema = z.object({
  params: z.object({
    ticketId: z.string().regex(UUID_REGEX, "Invalid ticketId format"),
  }),
});

const listMyTicketsSchema = z.object({
  query: z.object({
    status: z.enum(TICKET_STATUS_VALUES).optional(),
    page: z.coerce
      .number({ error: "page must be a number" })
      .int("page must be an integer")
      .min(1, "page must be at least 1")
      .default(1),
    limit: z.coerce
      .number({ error: "limit must be a number" })
      .int("limit must be an integer")
      .min(1, "limit must be at least 1")
      .max(50, "limit must not exceed 50")
      .default(10),
  }),
});

const validateTicketSchema = z.object({
  body: z.object({
    qrPayload: z
      .string({ error: "qrPayload is required" })
      .trim()
      .min(10, "qrPayload is invalid")
      .max(500, "qrPayload is invalid"),
    organizationId: z
      .string()
      .regex(UUID_REGEX, "Invalid organizationId format")
      .optional(),
    eventId: z
      .string()
      .regex(UUID_REGEX, "Invalid eventId format")
      .optional(),
  }),
});

module.exports = {
  ticketIdParamSchema,
  listMyTicketsSchema,
  validateTicketSchema,
};
