const express = require("express");
const paymentController = require("../controllers/payment.controller");
const validate = require("../middleware/validate");
const { authenticate } = require("../middleware/auth");
const {
  verifyPaymentParamsSchema,
  createRefundSchema,
} = require("../validators/payment.validator");

const router = express.Router();

router.use(authenticate);

router.get(
  "/:txRef/verify",
  validate(verifyPaymentParamsSchema),
  paymentController.verifyPayment
);

router.post(
  "/:paymentId/refunds",
  validate(createRefundSchema),
  paymentController.requestRefund
);

module.exports = router;
