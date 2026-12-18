-- The buyer order page reads only the latest change request decision.
CREATE INDEX order_change_decision ON audit_events(entity_id, id DESC)
  WHERE entity_type='order' AND command='orders.change-request.resolve';
