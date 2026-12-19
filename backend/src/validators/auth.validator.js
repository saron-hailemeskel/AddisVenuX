const { z } = require("zod");

const emailSchema = z
  .string({ error: "Email is required" })
  .trim()
  .toLowerCase()
  .pipe(z.email("Please provide a valid email address"));

const nameFieldSchema = z
  .string()
  .trim()
  .min(2, "Name must be at least 2 characters")
  .max(100, "Name must not exceed 100 characters");

const registerSchema = z.object({
  body: z
    .object({
      name: nameFieldSchema.optional(),
      fullName: nameFieldSchema.optional(),
      email: emailSchema,
      password: z
        .string({ error: "Password is required" })
        .min(8, "Password must be at least 8 characters")
        .max(72, "Password must not exceed 72 characters")
        .regex(/[a-z]/, "Password must contain at least one lowercase letter")
        .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
        .regex(/[0-9]/, "Password must contain at least one number"),
      phoneNumber: z
        .string()
        .trim()
        .min(7, "Phone number must be at least 7 characters")
        .max(20, "Phone number must not exceed 20 characters")
        .optional(),
    })
    .refine((data) => Boolean(data.fullName || data.name), {
      message: "Full name is required",
      path: ["fullName"],
    }),
});

const loginSchema = z.object({
  body: z.object({
    email: emailSchema,
    password: z
      .string({ error: "Password is required" })
      .min(1, "Password is required"),
  }),
});

module.exports = {
  registerSchema,
  loginSchema,
};
