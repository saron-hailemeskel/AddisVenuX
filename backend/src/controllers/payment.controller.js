const prisma = require("../config/prisma");
const AppError = require("../utils/appError");
const paymentService = require("../services/payment.service");
const refundService = require("../services/refund.service");
const { sendCreated, sendSuccess } = require("../utils/response");

const initiateOrderPayment = async (req, res) => {
  const payment = await paymentService.initiatePayment(
    req.user.id,
    req.params.orderId,
    req.body
  );
  return sendCreated(
    res,
    { payment, checkoutUrl: payment.checkoutUrl },
    "Payment checkout initialized successfully"
  );
};

const verifyPayment = async (req, res) => {
  const result = await paymentService.verifyPaymentByTxRef(req.params.txRef, {
    userId: req.user.id,
  });
  return sendSuccess(res, result, "Payment verification completed");
};

const requestRefund = async (req, res) => {
  const payment = await prisma.payment.findUnique({
    where: { id: req.params.paymentId },
    select: {
      id: true,
      order: {
        select: {
          event: {
            select: { organizationId: true },
          },
        },
      },
    },
  });

  if (!payment) {
    throw new AppError("Payment not found.", 404);
  }

  if (req.user.role !== "PLATFORM_ADMIN") {
    const membership = await prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: {
          organizationId: payment.order.event.organizationId,
          userId: req.user.id,
        },
      },
      select: { role: true },
    });

    if (!membership || !["OWNER", "ADMIN"].includes(membership.role)) {
      throw new AppError("You are not authorized to refund this payment.", 403);
    }
  }

  const refund = await refundService.createAndProcessRefund(
    req.params.paymentId,
    req.body
  );

  if (refund.status === "PENDING") {
    return res.status(202).json({
      success: true,
      message: "Refund request queued",
      data: { refund },
    });
  }

  if (refund.status === "PROCESSING") {
    return res.status(202).json({
      success: true,
      message: "Refund is processing with provider",
      data: { refund },
    });
  }

  if (refund.status === "FAILED") {
    return sendCreated(res, { refund }, "Refund failed");
  }

  return sendCreated(res, { refund }, "Refund succeeded");
};

module.exports = {
  initiateOrderPayment,
  verifyPayment,
  requestRefund,
};
