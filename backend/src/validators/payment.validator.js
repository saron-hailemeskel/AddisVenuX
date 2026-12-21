const { z } = require("zod");

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const initiatePaymentSchema = z.object({
  params: z.object({
    orderId: z.string().regex(UUID_REGEX, "Invalid orderId format"),
  }),
  body: z
    .object({
      provider: z.enum(["CHAPA"]).default("CHAPA"),
      returnUrl: z.string().url("returnUrl must be a valid URL").optional(),
    })
    .default({ provider: "CHAPA" }),
});

const verifyPaymentParamsSchema = z.object({
  params: z.object({
    txRef: z
      .string()
      .trim()
      .min(4, "Invalid txRef")
      .max(128, "Invalid txRef"),
  }),
});

const createRefundSchema = z.object({
  params: z.object({
    paymentId: z.string().regex(UUID_REGEX, "Invalid paymentId format"),
  }),
  body: z
    .object({
      amount: z
        .number({ error: "amount must be a number" })
        .positive("Refund amount must be greater than zero")
        .optional(),
      reason: z
        .string()
        .trim()
        .max(400, "reason must not exceed 400 characters")
        .optional(),
    })
    .default({}),
});

module.exports = {
  initiatePaymentSchema,
  verifyPaymentParamsSchema,
  createRefundSchema,
};
