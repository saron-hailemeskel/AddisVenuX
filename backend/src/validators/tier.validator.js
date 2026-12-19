const { z } = require("zod");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MANAGED_TIER_STATUS_VALUES = ["ACTIVE", "PAUSED"];

const eventTierParamsSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
  }),
});

const tierIdParamsSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
    tierId: z.string().regex(UUID_REGEX, "Invalid tierId format"),
  }),
});

const createTierSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
  }),
  body: z
    .object({
      name: z
        .string({ error: "Tier name is required" })
        .trim()
        .min(2, "Tier name must be at least 2 characters")
        .max(80, "Tier name must not exceed 80 characters"),
      description: z
        .string()
        .trim()
        .max(500, "Description must not exceed 500 characters")
        .optional(),
      price: z
        .number({ error: "Price must be a number" })
        .finite("Price must be finite")
        .min(0, "Price must be greater than or equal to 0")
        .max(10000000, "Price exceeds maximum allowed value"),
      totalCapacity: z
        .number({ error: "totalCapacity must be a number" })
        .int("totalCapacity must be an integer")
        .min(1, "totalCapacity must be at least 1")
        .max(1000000, "totalCapacity exceeds maximum allowed value"),
      maxPerOrder: z
        .number({ error: "maxPerOrder must be a number" })
        .int("maxPerOrder must be an integer")
        .min(1, "maxPerOrder must be at least 1")
        .max(100, "maxPerOrder must not exceed 100")
        .optional(),
      status: z
        .enum(MANAGED_TIER_STATUS_VALUES, {
          error: "Status must be ACTIVE or PAUSED",
        })
        .default("ACTIVE"),
    })
    .superRefine((data, ctx) => {
      if (data.maxPerOrder !== undefined && data.maxPerOrder > data.totalCapacity) {
        ctx.addIssue({
          code: "custom",
          path: ["maxPerOrder"],
          message: "maxPerOrder must not exceed totalCapacity",
        });
      }
    }),
});

const updateTierSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
    tierId: z.string().regex(UUID_REGEX, "Invalid tierId format"),
  }),
  body: z
    .object({
      name: z
        .string()
        .trim()
        .min(2, "Tier name must be at least 2 characters")
        .max(80, "Tier name must not exceed 80 characters")
        .optional(),
      description: z
        .string()
        .trim()
        .max(500, "Description must not exceed 500 characters")
        .nullable()
        .optional(),
      price: z
        .number({ error: "Price must be a number" })
        .finite("Price must be finite")
        .min(0, "Price must be greater than or equal to 0")
        .max(10000000, "Price exceeds maximum allowed value")
        .optional(),
      totalCapacity: z
        .number({ error: "totalCapacity must be a number" })
        .int("totalCapacity must be an integer")
        .min(1, "totalCapacity must be at least 1")
        .max(1000000, "totalCapacity exceeds maximum allowed value")
        .optional(),
      maxPerOrder: z
        .number({ error: "maxPerOrder must be a number" })
        .int("maxPerOrder must be an integer")
        .min(1, "maxPerOrder must be at least 1")
        .max(100, "maxPerOrder must not exceed 100")
        .optional(),
      status: z
        .enum(MANAGED_TIER_STATUS_VALUES, {
          error: "Status must be ACTIVE or PAUSED",
        })
        .optional(),
    })
    .superRefine((data, ctx) => {
      if (
        data.maxPerOrder !== undefined &&
        data.totalCapacity !== undefined &&
        data.maxPerOrder > data.totalCapacity
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["maxPerOrder"],
          message: "maxPerOrder must not exceed totalCapacity",
        });
      }
    }),
});

module.exports = {
  eventTierParamsSchema,
  tierIdParamsSchema,
  createTierSchema,
  updateTierSchema,
};
