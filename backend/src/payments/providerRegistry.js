const AppError = require("../utils/appError");
const chapaProvider = require("./chapa.provider");

const REQUIRED_ADAPTER_METHODS = [
  "initializeCheckout",
  "verifyTransaction",
  "verifyWebhookSignature",
  "parseWebhookEvent",
  "refundTransaction",
  "verifyRefund",
];

const validateProviderAdapter = (providerName, adapter) => {
  if (!adapter || typeof adapter !== "object") {
    throw new AppError(`Invalid payment provider adapter for ${providerName}.`, 500);
  }
  if (typeof adapter.name !== "string" || !adapter.name.trim()) {
    throw new AppError(`Payment provider adapter for ${providerName} must define a name.`, 500);
  }
  for (const method of REQUIRED_ADAPTER_METHODS) {
    if (typeof adapter[method] !== "function") {
      throw new AppError(
        `Payment provider adapter ${providerName} is missing required method: ${method}.`,
        500
      );
    }
  }
};

const providers = new Map();

const registerProvider = (providerName, adapter) => {
  const key = String(providerName || "").toUpperCase();
  validateProviderAdapter(key, adapter);
  providers.set(key, adapter);
};

registerProvider("CHAPA", chapaProvider);

const getProvider = (providerName) => {
  const key = String(providerName || "").toUpperCase();
  const provider = providers.get(key);
  if (!provider) {
    throw new AppError(`Unsupported payment provider: ${providerName}`, 400);
  }
  return provider;
};

module.exports = {
  getProvider,
  registerProvider,
  validateProviderAdapter,
};
