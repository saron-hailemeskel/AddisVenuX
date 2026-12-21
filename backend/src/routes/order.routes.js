const express = require("express");
const orderController = require("../controllers/order.controller");
const paymentController = require("../controllers/payment.controller");
const validate = require("../middleware/validate");
const { authenticate } = require("../middleware/auth");
const {
  orderIdParamSchema,
  createOrderSchema,
  listMyOrdersSchema,
} = require("../validators/order.validator");
const { initiatePaymentSchema } = require("../validators/payment.validator");

const router = express.Router();

// All order routes require authentication.
router.use(authenticate);

// Create a new order (concurrency-safe atomic inventory reservation -> PENDING)
router.post("/", validate(createOrderSchema), orderController.createOrder);

// Initiate payment checkout for a PENDING order
router.post(
  "/:orderId/pay",
  validate(initiatePaymentSchema),
  paymentController.initiateOrderPayment
);

// List authenticated user's own orders (declared before /:orderId)
router.get(
  "/my-orders",
  validate(listMyOrdersSchema),
  orderController.listMyOrders
);

// Get a specific order owned by the authenticated user
router.get(
  "/:orderId",
  validate(orderIdParamSchema),
  orderController.getOrderById
);

module.exports = router;
