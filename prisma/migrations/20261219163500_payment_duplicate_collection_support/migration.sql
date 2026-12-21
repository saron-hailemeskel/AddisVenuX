-- Additive migration to support accurate recording and refunding of
-- duplicate verified provider payments on an already-CONFIRMED order,
-- while preserving the one primary SUCCESS payment per order invariant.

ALTER TABLE "Payment"
  ADD COLUMN "isDuplicate" BOOLEAN NOT NULL DEFAULT false;

DROP INDEX IF EXISTS "one_success_per_order";

CREATE UNIQUE INDEX "one_success_per_order"
ON "Payment" ("orderId")
WHERE "status" = 'SUCCESS' AND "isDuplicate" = false;
