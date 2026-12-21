const { z } = require("zod");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ORDER_STATUS_VALUES = ["PENDING", "CONFIRMED", "CANCELLED", "EXPIRED"];

const orderIdParamSchema = z.object({
  params: z.object({
    orderId: z.string().regex(UUID_REGEX, "Invalid orderId format"),
  }),
});

const createOrderSchema = z.object({
  body: z.object({
    eventId: z
      .string({ error: "eventId is required" })
      .regex(UUID_REGEX, "Invalid eventId format"),
    idempotencyKey: z
      .string()
      .trim()
      .min(1, "idempotencyKey must not be empty")
      .max(128, "idempotencyKey must not exceed 128 characters")
      .optional(),
    items: z
      .array(
        z.object({
          ticketTierId: z
            .string({ error: "ticketTierId is required" })
            .regex(UUID_REGEX, "Invalid ticketTierId format"),
          quantity: z
            .number({ error: "quantity must be a number" })
            .int("quantity must be an integer")
            .min(1, "quantity must be at least 1")
            .max(100, "quantity must not exceed 100"),
        }),
        { error: "items must be a non-empty array" }
      )
      .min(1, "At least one ticket item is required")
      .max(20, "An order cannot contain more than 20 item lines"),
  }),
});

const listMyOrdersSchema = z.object({
  query: z.object({
    status: z.enum(ORDER_STATUS_VALUES).optional(),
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

module.exports = {
  orderIdParamSchema,
  createOrderSchema,
  listMyOrdersSchema,
};
