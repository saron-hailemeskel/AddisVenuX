const { z } = require("zod");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const ORG_ROLE_VALUES = ["OWNER", "ADMIN", "STAFF"];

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

const emailSchema = z
  .string({ error: "Email is required" })
  .trim()
  .toLowerCase()
  .pipe(z.email("Please provide a valid email address"));

const organizationIdParamSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
  }),
});

const memberIdParamSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    memberId: z.string().regex(UUID_REGEX, "Invalid memberId format"),
  }),
});

const createOrganizationSchema = z.object({
  body: z.object({
    name: z
      .string({ error: "Organization name is required" })
      .trim()
      .min(2, "Organization name must be at least 2 characters")
      .max(120, "Organization name must not exceed 120 characters"),
    slug: z
      .string({ error: "Organization slug is required" })
      .trim()
      .toLowerCase()
      .min(2, "Slug must be at least 2 characters")
      .max(80, "Slug must not exceed 80 characters")
      .regex(
        SLUG_REGEX,
        "Slug must contain only lowercase letters, numbers, and single hyphens"
      ),
    description: z
      .string()
      .trim()
      .max(1000, "Description must not exceed 1000 characters")
      .optional(),
    logoUrl: httpUrlSchema.optional(),
    phoneNumber: z
      .string()
      .trim()
      .min(7, "Phone number must be at least 7 characters")
      .max(20, "Phone number must not exceed 20 characters")
      .optional(),
    email: emailSchema.optional(),
  }),
});

const addMemberSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
  }),
  body: z.object({
    email: emailSchema,
    role: z.enum(ORG_ROLE_VALUES, {
      error: "Role must be one of OWNER, ADMIN, or STAFF",
    }).default("STAFF"),
  }),
});

const updateMemberRoleSchema = z.object({
  params: z.object({
    organizationId: z.string().regex(UUID_REGEX, "Invalid organizationId format"),
    memberId: z.string().regex(UUID_REGEX, "Invalid memberId format"),
  }),
  body: z.object({
    role: z.enum(ORG_ROLE_VALUES, {
      error: "Role must be one of OWNER, ADMIN, or STAFF",
    }),
  }),
});

module.exports = {
  organizationIdParamSchema,
  memberIdParamSchema,
  createOrganizationSchema,
  addMemberSchema,
  updateMemberRoleSchema,
};
