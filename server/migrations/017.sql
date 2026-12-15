-- Visit IDs never go into a transaction, user profile, order or Telegram payload.
CREATE TABLE shop_item_events (
  item_id uuid REFERENCES items ON DELETE CASCADE,
  visit_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('product_viewed','selection_added')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id,visit_id,event)
);
CREATE INDEX shop_item_period ON shop_item_events(occurred_at);
CREATE TABLE shop_campaigns (
  code text PRIMARY KEY DEFAULT ('ad_' || left(replace(gen_random_uuid()::text,'-',''),16)),
  name text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE orders ADD COLUMN shop_source text;
ALTER TABLE availability_operations ADD COLUMN sold_prices jsonb;
CREATE TABLE shop_digest (owner_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE);
CREATE TABLE shop_costs (
  item_id uuid PRIMARY KEY REFERENCES items ON DELETE CASCADE,
  cost_minor integer CHECK (cost_minor >= 0),
  batch text
);
CREATE TABLE shop_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), spent_on date NOT NULL,
  label text NOT NULL, amount integer NOT NULL CHECK (amount > 0)
);
-- Corrections are private to the owner. Original ticket and reservation prices are immutable.
CREATE TABLE shop_receipts (
  operation_id uuid NOT NULL, item_id uuid NOT NULL REFERENCES items,
  actual integer CHECK (actual >= 0),
  PRIMARY KEY (operation_id,item_id)
);
CREATE INDEX shop_order_by_date ON orders(created_at);
CREATE INDEX shop_audit_handover ON audit_events(entity_id,created_at) WHERE command='handover.complete';
CREATE INDEX shop_lines_by_item ON order_lines(item_id);
CREATE INDEX shop_claims_closed ON claim_history(owner_id,item_id)
  WHERE owner_type='HANDOVER' AND action='RELEASED';
CREATE INDEX shop_first_listing ON audit_events(entity_id,created_at)
  WHERE command='ITEM_PUBLISH' AND entity_type='ITEM';
CREATE VIEW shop_sales AS
WITH picked AS (
 SELECT o.id AS operation_id,l.item_id,l.id AS line_id,o.method,o.user_id,o.shop_source,
        a.created_at AS sold_at,l.price_minor AS price
 FROM audit_events a JOIN orders o ON o.id::text=a.entity_id
 JOIN order_lines l ON l.order_id=o.id JOIN users u ON u.id=o.user_id
 WHERE o.method='PICKUP' AND u.role='BUYER' AND a.command='handover.complete' AND a.entity_type='order'
 AND (a.details->'acceptedLineIds') ? l.id::text
), delivered AS (
 SELECT o.id,l.item_id,l.id,o.method,o.user_id,o.shop_source,e.sold_at,l.price_minor
 FROM shipments s JOIN orders o ON s.order_id=o.id JOIN users u ON u.id=o.user_id
 JOIN shipment_lines sl ON sl.shipment_id=s.id AND sl.outcome='DELIVERED'
 JOIN order_lines l ON l.id=sl.order_line_id
 JOIN (SELECT shipment_id,min(created_at) sold_at FROM shipment_events WHERE status='DELIVERED'
       GROUP BY shipment_id) e ON e.shipment_id=s.id
 WHERE u.role='BUYER'
), counter AS (
 SELECT op.id,i.id,NULL::uuid,'COUNTER',NULL::uuid,NULL::text,op.completed_at,
        (op.sold_prices->>i.id::text)::int
 FROM availability_operations op CROSS JOIN LATERAL unnest(op.item_ids) i(id)
 WHERE op.state='SOLD' AND op.completed_at IS NOT NULL
), received AS (
 SELECT l.order_line_id,min(r.received_at) returned_at FROM return_cases r JOIN return_lines l ON l.return_id=r.id
 WHERE r.received_at IS NOT NULL GROUP BY l.order_line_id
)
SELECT s.*,r.returned_at,a.actual,coalesce(a.actual,s.price) AS amount
FROM (SELECT * FROM picked UNION ALL SELECT * FROM delivered UNION ALL SELECT * FROM counter) s
LEFT JOIN received r ON r.order_line_id=s.line_id
LEFT JOIN shop_receipts a USING(operation_id,item_id);
