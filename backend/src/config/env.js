require("dotenv").config();

const NODE_ENV = process.env.NODE_ENV || "development";

const env = {
  NODE_ENV,
  PORT: parseInt(process.env.PORT || "5000", 10),
  DATABASE_URL: process.env.DATABASE_URL || "",
  JWT_SECRET:
    process.env.JWT_SECRET ||
    (NODE_ENV === "production" ? "" : "addisvenux-super-secret-development-key"),
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || "7d",
  QR_SIGNING_SECRET:
    process.env.QR_SIGNING_SECRET ||
    (NODE_ENV === "production" ? "" : "addisvenux-dev-qr-signing-secret"),
  BCRYPT_SALT_ROUNDS: parseInt(process.env.BCRYPT_SALT_ROUNDS || "10", 10),
  CHAPA_SECRET_KEY: process.env.CHAPA_SECRET_KEY || "",
  CHAPA_WEBHOOK_SECRET: process.env.CHAPA_WEBHOOK_SECRET || "",
  CHAPA_BASE_URL: process.env.CHAPA_BASE_URL || "https://api.chapa.co",
  CHAPA_TIMEOUT_MS: parseInt(process.env.CHAPA_TIMEOUT_MS || "10000", 10),
  APP_BASE_URL: process.env.APP_BASE_URL || "http://localhost:5000",
  ORDER_RESERVATION_MINUTES: parseInt(process.env.ORDER_RESERVATION_MINUTES || "15", 10),
  PAYMENT_ACCEPT_GRACE_MINUTES: parseInt(process.env.PAYMENT_ACCEPT_GRACE_MINUTES || "2", 10),
  MAINTENANCE_INTERVAL_MS: parseInt(process.env.MAINTENANCE_INTERVAL_MS || "60000", 10),
  REFUND_STALE_SECONDS: parseInt(process.env.REFUND_STALE_SECONDS || "120", 10),
  WEBHOOK_STALE_SECONDS: parseInt(process.env.WEBHOOK_STALE_SECONDS || "120", 10),
};

if (NODE_ENV === "production") {
  if (!env.DATABASE_URL) {
    throw new Error("Missing required environment variable: DATABASE_URL");
  }
  if (!env.JWT_SECRET) {
    throw new Error("Missing required environment variable: JWT_SECRET");
  }
  if (!env.QR_SIGNING_SECRET) {
    throw new Error("Missing required environment variable: QR_SIGNING_SECRET");
  }
  if (env.QR_SIGNING_SECRET === env.JWT_SECRET) {
    throw new Error("QR_SIGNING_SECRET must be different from JWT_SECRET in production");
  }
  const qrSecretBytes = Buffer.byteLength(env.QR_SIGNING_SECRET, "utf8");
  const isShortHexSecret =
    /^[0-9a-f]+$/i.test(env.QR_SIGNING_SECRET) && env.QR_SIGNING_SECRET.length < 64;
  if (qrSecretBytes < 32 || isShortHexSecret) {
    throw new Error(
      "QR_SIGNING_SECRET must provide at least 32 bytes (256 bits) of entropy in production (e.g., 64 hex characters)"
    );
  }
}

module.exports = env;
