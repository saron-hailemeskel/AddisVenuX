-- Additive migration for Chapa V1 compliance and operational recovery:
-- 1. Separate merchantReference from Chapa ref_id (providerReference) on Refund,
--    plus explicit manual-reconciliation tracking for ambiguous V1 timeouts.
-- 2. Add processingStartedAt lease timestamp on WebhookEvent for crash recovery.

ALTER TABLE "WebhookEvent"
  ADD COLUMN "processingStartedAt" TIMESTAMP(3);

CREATE INDEX "WebhookEvent_status_processingStartedAt_idx"
  ON "WebhookEvent"("status", "processingStartedAt");

ALTER TABLE "Refund"
  ADD COLUMN "merchantReference" TEXT,
  ADD COLUMN "needsManualReview" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "reconciliationNote" TEXT;

CREATE UNIQUE INDEX "Refund_merchantReference_key"
  ON "Refund"("merchantReference");

CREATE INDEX "Refund_needsManualReview_status_idx"
  ON "Refund"("needsManualReview", "status");
