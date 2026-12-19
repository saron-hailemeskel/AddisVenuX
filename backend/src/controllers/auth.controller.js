const authService = require("../services/auth.service");
const { sendCreated, sendSuccess } = require("../utils/response");

const register = async (req, res) => {
  const result = await authService.registerUser(req.body);
  return sendCreated(res, result, "User registered successfully");
};

const login = async (req, res) => {
  const result = await authService.loginUser(req.body);
  return sendSuccess(res, result, "Login successful");
};

const getMe = async (req, res) => {
  const user = await authService.getCurrentUser(req.user.id);
  return sendSuccess(res, { user }, "Current user retrieved successfully");
};

module.exports = {
  register,
  login,
  getMe,
};
