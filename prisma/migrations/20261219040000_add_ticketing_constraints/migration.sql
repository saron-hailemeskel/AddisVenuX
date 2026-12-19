-- Additive database-level integrity constraints for ticketing and orders.
-- Preserves all existing data and provides defense-in-depth alongside
-- atomic conditional updates in application transactions.

ALTER TABLE "TicketTier"
  ADD CONSTRAINT "TicketTier_price_non_negative"
    CHECK ("price" >= 0),
  ADD CONSTRAINT "TicketTier_total_capacity_positive"
    CHECK ("totalCapacity" > 0),
  ADD CONSTRAINT "TicketTier_available_capacity_bounds"
    CHECK ("availableCapacity" >= 0 AND "availableCapacity" <= "totalCapacity"),
  ADD CONSTRAINT "TicketTier_max_per_order_positive"
    CHECK ("maxPerOrder" > 0);

ALTER TABLE "Order"
  ADD CONSTRAINT "Order_total_amount_non_negative"
    CHECK ("totalAmount" >= 0);

ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_quantity_positive"
    CHECK ("quantity" > 0),
  ADD CONSTRAINT "OrderItem_unit_price_non_negative"
    CHECK ("unitPrice" >= 0),
  ADD CONSTRAINT "OrderItem_subtotal_non_negative"
    CHECK ("subtotal" >= 0);
