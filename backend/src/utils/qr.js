const crypto = require("node:crypto");
const env = require("../config/env");
const AppError = require("./appError");

// Unambiguous Crockford-like alphabet (excludes 0, O, 1, I) for human-readable ticket codes.
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const QR_VERSION = "v1";
const TICKET_CODE_REGEX = /^AVX-[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const randomCodeChunk = (length) => {
  let result = "";
  for (let i = 0; i < length; i += 1) {
    result += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return result;
};

/**
 * Generates a cryptographically random, non-sequential human-readable ticket code.
 * Example: AVX-7K9P-2M4X (~1 trillion combinations).
 */
const generateTicketCode = () => {
  return `AVX-${randomCodeChunk(4)}-${randomCodeChunk(4)}`;
};

/**
 * Generates a cryptographically random, non-sequential order number.
 * Uses 8 random bytes (64 bits of entropy) -> 16 uppercase hex characters.
 * Example: AVX-2026-9F3A1C7E4B8D2051
 */
const generateOrderNumber = () => {
  const year = new Date().getUTCFullYear();
  const entropy = crypto.randomBytes(8).toString("hex").toUpperCase();
  return `AVX-${year}-${entropy}`;
};

const computeSignature = (unsignedPayload) => {
  return crypto
    .createHmac("sha256", env.QR_SIGNING_SECRET)
    .update(unsignedPayload, "utf8")
    .digest("base64url");
};

/**
 * Signs a compact QR payload containing no sensitive customer PII.
 * Format: v1.<ticketCode>.<eventId>.<hmacSha256Base64Url>
 */
const signQrPayload = ({ ticketCode, eventId }) => {
  const unsigned = `${QR_VERSION}.${ticketCode}.${eventId}`;
  const signature = computeSignature(unsigned);
  return `${unsigned}.${signature}`;
};

/**
 * Verifies the structure and HMAC-SHA256 signature of a QR payload using
 * constant-time comparison to prevent timing side-channel attacks.
 */
const verifyQrPayload = (qrPayload) => {
  if (typeof qrPayload !== "string") {
    throw new AppError("Invalid or malformed QR payload.", 400);
  }

  const parts = qrPayload.trim().split(".");
  if (parts.length !== 4) {
    throw new AppError("Invalid or malformed QR payload.", 400);
  }

  const [version, ticketCode, eventId, providedSig] = parts;
  if (
    version !== QR_VERSION ||
    !TICKET_CODE_REGEX.test(ticketCode) ||
    !UUID_REGEX.test(eventId) ||
    !providedSig
  ) {
    throw new AppError("Invalid or malformed QR payload.", 400);
  }

  const expectedSig = computeSignature(`${version}.${ticketCode}.${eventId}`);
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new AppError("Invalid or tampered QR code signature.", 400);
  }

  return {
    ticketCode,
    eventId,
  };
};

module.exports = {
  generateTicketCode,
  generateOrderNumber,
  signQrPayload,
  verifyQrPayload,
};
