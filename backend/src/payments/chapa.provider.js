const crypto = require("node:crypto");
const env = require("../config/env");
const AppError = require("../utils/appError");

const createProviderError = (message, statusCode, { isAmbiguous = false, rawResponse = null } = {}) => {
  const err = new AppError(message, statusCode);
  err.isAmbiguous = isAmbiguous;
  err.rawResponse = rawResponse;
  return err;
};

const fetchWithTimeout = async (url, options = {}) => {
  const timeoutMs = Number.isFinite(env.CHAPA_TIMEOUT_MS) && env.CHAPA_TIMEOUT_MS > 0
    ? env.CHAPA_TIMEOUT_MS
    : 10000;

  try {
    return await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw createProviderError(
      err?.name === "TimeoutError" || err?.name === "AbortError"
        ? `Chapa request timed out after ${timeoutMs}ms`
        : `Chapa network error: ${err?.message || "Connection failed"}`,
      504,
      { isAmbiguous: true }
    );
  }
};

const splitFullName = (fullName = "") => {
  const parts = String(fullName).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { firstName: "Customer", lastName: "AddisVenuX" };
  }
  if (parts.length === 1) {
    return { firstName: parts[0], lastName: parts[0] };
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(" "),
  };
};

const getSecretKey = () => {
  if (!env.CHAPA_SECRET_KEY) {
    throw createProviderError(
      "Chapa payment provider is not configured (missing CHAPA_SECRET_KEY).",
      503,
      { isAmbiguous: false }
    );
  }
  return env.CHAPA_SECRET_KEY;
};

const initializeCheckout = async ({
  txRef,
  amount,
  currency,
  customer,
  event,
  order,
  callbackUrl,
  returnUrl,
}) => {
  const secretKey = getSecretKey();
  const { firstName, lastName } = splitFullName(customer?.fullName);

  const body = {
    amount: String(amount),
    currency,
    email: customer.email,
    first_name: firstName,
    last_name: lastName,
    tx_ref: txRef,
    ...(customer.phoneNumber ? { phone_number: customer.phoneNumber } : {}),
    ...(callbackUrl ? { callback_url: callbackUrl } : {}),
    ...(returnUrl ? { return_url: returnUrl } : {}),
    customization: {
      title: `AddisVenuX - ${(event?.title || "Event Tickets").slice(0, 35)}`,
      description: `Order ${order?.orderNumber || txRef}`,
    },
  };

  const response = await fetchWithTimeout(`${env.CHAPA_BASE_URL}/v1/transaction/initialize`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || data?.status !== "success" || !data?.data?.checkout_url) {
    const isAmbiguous = response.status >= 500 || response.status === 429;
    throw createProviderError(
      data?.message || "Failed to initialize Chapa checkout session.",
      502,
      { isAmbiguous, rawResponse: data }
    );
  }

  return {
    checkoutUrl: data.data.checkout_url,
    providerReference: data.data.reference || null,
    rawResponse: data,
  };
};

const verifyTransaction = async ({ txRef }) => {
  const secretKey = getSecretKey();

  const response = await fetchWithTimeout(
    `${env.CHAPA_BASE_URL}/v1/transaction/verify/${encodeURIComponent(txRef)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`,
      },
    }
  );

  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.status !== "success" || !data.data) {
    const isAmbiguous = response.status >= 500 || response.status === 429;
    throw createProviderError(
      data?.message || "Failed to verify Chapa transaction.",
      502,
      { isAmbiguous, rawResponse: data }
    );
  }

  const txData = data.data;
  const rawStatus = String(txData.status || "").toLowerCase();

  let status = "PENDING";
  if (rawStatus === "success") {
    status = "SUCCESS";
  } else if (rawStatus === "failed" || rawStatus === "cancelled") {
    status = "FAILED";
  }

  return {
    status,
    amount: txData.amount,
    currency: txData.currency,
    // Never substitute the expected txRef when provider omits or alters tx_ref.
    txRef: txData.tx_ref || null,
    providerReference: txData.reference || null,
    method: txData.method || null,
    paidAt: txData.updated_at ? new Date(txData.updated_at) : null,
    failureReason: status === "FAILED" ? data.message || `Chapa status: ${rawStatus}` : null,
    rawResponse: data,
  };
};

const verifyWebhookSignature = ({ rawBody, headers = {} }) => {
  const secret = env.CHAPA_WEBHOOK_SECRET || env.CHAPA_SECRET_KEY;
  if (!secret) {
    return { valid: false, reason: "Chapa webhook secret is not configured." };
  }

  const signature =
    headers["x-chapa-signature"] ||
    headers["chapa-signature"] ||
    headers["X-Chapa-Signature"] ||
    headers["Chapa-Signature"];

  if (!signature || typeof signature !== "string") {
    return { valid: false, reason: "Missing Chapa webhook signature header." };
  }

  const payloadBuffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody || {}), "utf8");

  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(payloadBuffer)
    .digest("hex");

  const providedBuf = Buffer.from(signature.trim().toLowerCase(), "utf8");
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "utf8");

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { valid: false, reason: "Invalid Chapa webhook signature." };
  }

  return { valid: true };
};

const parseWebhookEvent = ({ rawBody, payload = {} }) => {
  const txRef = payload.tx_ref || null;
  const providerReference = payload.reference || null;
  const eventType = payload.event || null;
  const status = payload.status || null;

  const payloadBuffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(typeof rawBody === "string" ? rawBody : JSON.stringify(payload), "utf8");

  const eventKey =
    txRef || providerReference
      ? `${eventType || "unknown"}:${txRef || ""}:${providerReference || ""}:${status || ""}`
      : `sha256:${crypto.createHash("sha256").update(payloadBuffer).digest("hex")}`;

  return {
    eventKey,
    eventType,
    txRef,
    providerReference,
    status,
  };
};

const SETTLED_REFUND_STATUSES = new Set([
  "success",
  "succeeded",
  "completed",
  "refunded",
]);
const FAILED_REFUND_STATUSES = new Set([
  "failed",
  "rejected",
  "cancelled",
  "canceled",
  "reversed",
  "declined",
]);

const mapChapaRefundStatus = (rawStatus) => {
  const normalized = String(rawStatus || "").trim().toLowerCase();
  if (SETTLED_REFUND_STATUSES.has(normalized)) {
    return "SUCCEEDED";
  }
  if (FAILED_REFUND_STATUSES.has(normalized)) {
    return "FAILED";
  }
  return "PROCESSING";
};

const refundTransaction = async ({
  txRef,
  amount,
  reason,
  merchantReference,
  refundReference,
}) => {
  const secretKey = getSecretKey();
  const outboundReference = merchantReference || refundReference || null;

  const response = await fetchWithTimeout(
    `${env.CHAPA_BASE_URL}/v1/refund/${encodeURIComponent(txRef)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(amount !== undefined ? { amount: String(amount) } : {}),
        ...(reason ? { reason } : {}),
        ...(outboundReference ? { reference: outboundReference } : {}),
      }),
    }
  );

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    // 5xx / 429 are ambiguous; 4xx (except 429) is a definitive rejection.
    if (response.status >= 500 || response.status === 429) {
      throw createProviderError(
        data?.message || `Chapa refund returned ambiguous HTTP ${response.status}`,
        502,
        { isAmbiguous: true, rawResponse: data }
      );
    }
    return {
      status: "FAILED",
      providerReference: data?.data?.ref_id || data?.data?.reference || null,
      failureReason: data?.message || `Chapa refund rejected with HTTP ${response.status}`,
      rawResponse: data,
    };
  }

  // Never substitute merchantReference/refundReference for a missing provider reference.
  const providerRef = data?.data?.ref_id || data?.data?.reference || null;
  const rawStatus = data?.data?.status ?? "";
  const status = mapChapaRefundStatus(rawStatus);

  return {
    status,
    providerReference: providerRef,
    failureReason: status === "FAILED" ? data?.message || `Chapa refund status: ${rawStatus}` : null,
    rawResponse: data,
  };
};

const verifyRefund = async ({ providerReference, merchantReference }) => {
  const secretKey = getSecretKey();
  const refToVerify = providerReference || merchantReference;
  if (!refToVerify) {
    throw createProviderError(
      "Cannot verify Chapa refund without providerReference or merchantReference.",
      400,
      { isAmbiguous: false }
    );
  }

  const response = await fetchWithTimeout(
    `${env.CHAPA_BASE_URL}/v1/refund/${encodeURIComponent(refToVerify)}/verify`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`,
      },
    }
  );

  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const isAmbiguous = response.status >= 500 || response.status === 429;
    throw createProviderError(
      data?.message || "Failed to verify Chapa refund.",
      502,
      { isAmbiguous, rawResponse: data }
    );
  }

  // Read only inner refund data.status so outer envelope status ("success") is never treated as settled.
  const rawStatus = data?.data?.status ?? "";
  const status = mapChapaRefundStatus(rawStatus);

  return {
    status,
    providerReference: data?.data?.ref_id || data?.data?.reference || providerReference || null,
    failureReason: status === "FAILED" ? data?.message || `Chapa refund status: ${rawStatus}` : null,
    rawResponse: data,
  };
};

module.exports = {
  name: "CHAPA",
  initializeCheckout,
  verifyTransaction,
  verifyWebhookSignature,
  parseWebhookEvent,
  refundTransaction,
  verifyRefund,
};
