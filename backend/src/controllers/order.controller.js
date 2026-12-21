const AppError = require("../utils/appError");
const orderService = require("../services/order.service");
const {
  sendCreated,
  sendSuccess,
  sendPaginated,
} = require("../utils/response");

const createOrder = async (req, res) => {
  const headerKeyRaw = req.get("Idempotency-Key");
  const headerKey = headerKeyRaw ? headerKeyRaw.trim() : undefined;
  const bodyKey = req.body.idempotencyKey;

  if (headerKeyRaw !== undefined && !headerKey) {
    throw new AppError("Idempotency-Key header must not be empty.", 400);
  }
  if (headerKey && headerKey.length > 128) {
    throw new AppError("Idempotency-Key header must not exceed 128 characters.", 400);
  }
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new AppError(
      "Conflicting idempotency keys provided in header and request body.",
      400
    );
  }

  const idempotencyKey = headerKey || bodyKey;
  const { order, isReplay } = await orderService.createOrder(req.user.id, {
    ...req.body,
    idempotencyKey,
  });

  if (isReplay) {
    return sendSuccess(res, { order, idempotentReplay: true }, "Order retrieved (idempotent replay)");
  }
  return sendCreated(res, { order }, "Order reserved successfully. Complete payment before expiry.");
};

const listMyOrders = async (req, res) => {
  const { orders, total, page, limit } = await orderService.listMyOrders(
    req.user.id,
    req.query
  );
  return sendPaginated(
    res,
    orders,
    { page, limit, total },
    "Orders retrieved successfully"
  );
};

const getOrderById = async (req, res) => {
  const order = await orderService.getOrderById(req.user.id, req.params.orderId);
  return sendSuccess(res, { order }, "Order retrieved successfully");
};

module.exports = {
  createOrder,
  listMyOrders,
  getOrderById,
};
