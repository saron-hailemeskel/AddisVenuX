-- Additive PostgreSQL CHECK constraints for Phase 4 payment, refund,
-- webhook, and order idempotency integrity.
-- Preserves all existing data and the one_success_per_order partial unique index.

ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_amount_positive"
    CHECK ("amount" > 0);

ALTER TABLE "Refund"
  ADD CONSTRAINT "Refund_amount_positive"
    CHECK ("amount" > 0);

ALTER TABLE "WebhookEvent"
  ADD CONSTRAINT "WebhookEvent_attempt_count_non_negative"
    CHECK ("attemptCount" >= 0);

ALTER TABLE "Order"
  ADD CONSTRAINT "Order_idempotency_pair_consistency"
    CHECK (
      ("idempotencyKey" IS NULL AND "requestHash" IS NULL)
      OR ("idempotencyKey" IS NOT NULL AND "requestHash" IS NOT NULL)
    );
