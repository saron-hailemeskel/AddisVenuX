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
  BCRYPT_SALT_ROUNDS: parseInt(process.env.BCRYPT_SALT_ROUNDS || "10", 10),
};

if (NODE_ENV === "production") {
  if (!env.DATABASE_URL) {
    throw new Error("Missing required environment variable: DATABASE_URL");
  }
  if (!env.JWT_SECRET) {
    throw new Error("Missing required environment variable: JWT_SECRET");
  }
}

module.exports = env;
