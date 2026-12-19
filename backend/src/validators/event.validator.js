const { z } = require("zod");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const EVENT_STATUS_VALUES = ["DRAFT", "PUBLISHED", "COMPLETED", "CANCELLED"];

const SORT_BY_VALUES = ["startDateTime", "startDate", "createdAt", "title"];

const SORT_ORDER_VALUES = ["asc", "desc"];

const httpUrlSchema = z
  .string()
  .trim()
  .max(500, "URL must not exceed 500 characters")
  .refine(
    (val) => {
      try {
        const parsed = new URL(val);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "Must be a valid http or https URL" }
  );

const dateStringSchema = z
  .string()
  .trim()
  .refine((val) => !Number.isNaN(Date.parse(val)), {
    message: "Must be a valid ISO date or datetime string",
  });

const optionalNonNegativeNumber = z.preprocess(
  (val) => (val === "" || val === undefined ? undefined : val),
  z.coerce
    .number({ error: "Must be a valid number" })
    .finite("Must be a finite number")
    .min(0, "Must be greater than or equal to 0")
    .optional()
);

const eventIdParamSchema = z.object({
  params: z.object({
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
  }),
});

const orgEventIdParamSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
  }),
});

const createEventSchema = z.object({
  body: z
    .object({
      title: z
        .string({ error: "Event title is required" })
        .trim()
        .min(3, "Title must be at least 3 characters")
        .max(160, "Title must not exceed 160 characters"),
      slug: z
        .string()
        .trim()
        .toLowerCase()
        .min(3, "Slug must be at least 3 characters")
        .max(120, "Slug must not exceed 120 characters")
        .regex(
          SLUG_REGEX,
          "Slug must contain only lowercase letters, numbers, and single hyphens"
        )
        .optional(),
      description: z
        .string()
        .trim()
        .max(5000, "Description must not exceed 5000 characters")
        .optional(),
      category: z
        .string({ error: "Category is required" })
        .trim()
        .min(2, "Category must be at least 2 characters")
        .max(50, "Category must not exceed 50 characters")
        .transform((val) => val.toUpperCase()),
      venueName: z
        .string({ error: "Venue name is required" })
        .trim()
        .min(2, "Venue name must be at least 2 characters")
        .max(160, "Venue name must not exceed 160 characters"),
      address: z
        .string()
        .trim()
        .max(300, "Address must not exceed 300 characters")
        .optional(),
      city: z
        .string()
        .trim()
        .min(2, "City must be at least 2 characters")
        .max(80, "City must not exceed 80 characters")
        .default("Addis Ababa"),
      bannerUrl: httpUrlSchema.optional(),
      startDateTime: dateStringSchema.transform((val) => new Date(val)),
      endDateTime: dateStringSchema.transform((val) => new Date(val)),
    })
    .refine((data) => data.endDateTime > data.startDateTime, {
      message: "endDateTime must be after startDateTime",
      path: ["endDateTime"],
    }),
});

const updateEventSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
  }),
  body: z
    .object({
      title: z
        .string()
        .trim()
        .min(3, "Title must be at least 3 characters")
        .max(160, "Title must not exceed 160 characters")
        .optional(),
      slug: z
        .string()
        .trim()
        .toLowerCase()
        .min(3, "Slug must be at least 3 characters")
        .max(120, "Slug must not exceed 120 characters")
        .regex(
          SLUG_REGEX,
          "Slug must contain only lowercase letters, numbers, and single hyphens"
        )
        .optional(),
      description: z
        .string()
        .trim()
        .max(5000, "Description must not exceed 5000 characters")
        .nullable()
        .optional(),
      category: z
        .string()
        .trim()
        .min(2, "Category must be at least 2 characters")
        .max(50, "Category must not exceed 50 characters")
        .transform((val) => val.toUpperCase())
        .optional(),
      venueName: z
        .string()
        .trim()
        .min(2, "Venue name must be at least 2 characters")
        .max(160, "Venue name must not exceed 160 characters")
        .optional(),
      address: z
        .string()
        .trim()
        .max(300, "Address must not exceed 300 characters")
        .nullable()
        .optional(),
      city: z
        .string()
        .trim()
        .min(2, "City must be at least 2 characters")
        .max(80, "City must not exceed 80 characters")
        .optional(),
      bannerUrl: httpUrlSchema.nullable().optional(),
      startDateTime: dateStringSchema.transform((val) => new Date(val)).optional(),
      endDateTime: dateStringSchema.transform((val) => new Date(val)).optional(),
      status: z.any().optional(),
    })
    .superRefine((data, ctx) => {
      if (data.status !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["status"],
          message:
            "Event status cannot be modified through this endpoint. Use PATCH /status instead.",
        });
      }

      if (
        data.startDateTime &&
        data.endDateTime &&
        data.endDateTime <= data.startDateTime
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["endDateTime"],
          message: "endDateTime must be after startDateTime",
        });
      }
    }),
});

const updateEventStatusSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    eventId: z.string().regex(UUID_REGEX, "Invalid eventId format"),
  }),
  body: z.object({
    status: z.enum(EVENT_STATUS_VALUES, {
      error: "Status must be one of DRAFT, PUBLISHED, COMPLETED, or CANCELLED",
    }),
  }),
});

const listOrgEventsSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
  }),
  query: z.object({
    status: z.enum(EVENT_STATUS_VALUES).optional(),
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

const publicEventsQuerySchema = z.object({
  query: z
    .object({
      search: z.string().trim().max(120).optional(),
      category: z.string().trim().max(50).optional(),
      city: z.string().trim().max(80).optional(),
      startDate: dateStringSchema.optional(),
      endDate: dateStringSchema.optional(),
      minPrice: optionalNonNegativeNumber,
      maxPrice: optionalNonNegativeNumber,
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
      sortBy: z
        .enum(SORT_BY_VALUES, {
          error:
            "sortBy must be one of startDateTime, startDate, createdAt, or title",
        })
        .default("startDateTime"),
      sortOrder: z
        .enum(SORT_ORDER_VALUES, {
          error: "sortOrder must be asc or desc",
        })
        .default("asc"),
    })
    .superRefine((query, ctx) => {
      if (
        query.minPrice !== undefined &&
        query.maxPrice !== undefined &&
        query.maxPrice < query.minPrice
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["maxPrice"],
          message: "maxPrice must be greater than or equal to minPrice",
        });
      }

      if (query.startDate && query.endDate) {
        const start = new Date(query.startDate);
        const end = /^\d{4}-\d{2}-\d{2}$/.test(query.endDate)
          ? new Date(`${query.endDate}T23:59:59.999Z`)
          : new Date(query.endDate);
        if (end < start) {
          ctx.addIssue({
            code: "custom",
            path: ["endDate"],
            message: "endDate must be on or after startDate",
          });
        }
      }
    }),
});

module.exports = {
  eventIdParamSchema,
  orgEventIdParamSchema,
  createEventSchema,
  updateEventSchema,
  updateEventStatusSchema,
  listOrgEventsSchema,
  publicEventsQuerySchema,
};
