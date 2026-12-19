const orderService = require("../services/order.service");
const {
  sendCreated,
  sendSuccess,
  sendPaginated,
} = require("../utils/response");

const createOrder = async (req, res) => {
  const order = await orderService.createOrder(req.user.id, req.body);
  return sendCreated(res, { order }, "Order created and tickets issued successfully");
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
