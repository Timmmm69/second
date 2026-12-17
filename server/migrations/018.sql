-- The primary category continues to drive measurements, imports and reporting.
ALTER TABLE items ADD COLUMN extra_categories text[] NOT NULL DEFAULT '{}',
  ADD COLUMN quantity integer CHECK (quantity BETWEEN 0 AND 1000000);

-- One physical slot per claim. Existing and uncounted items use only slot 1.
ALTER TABLE inventory_claim DROP CONSTRAINT inventory_claim_pkey,
  ADD COLUMN slot integer NOT NULL DEFAULT 1 CHECK (slot > 0),
  ADD PRIMARY KEY (item_id, slot),
  ADD UNIQUE (item_id, owner_type, owner_id);

-- For counted products the status of one order must never hide the other units.
-- operation_id is the order ID (even during handover) or the counter operation.
CREATE TABLE stock_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES items,
  operation_id uuid NOT NULL,
  physical text NOT NULL CHECK (physical IN ('PICKED','PACKED','WITH_CARRIER','RETURN_IN_TRANSIT',
    'HANDOVER_PROCESSING','COUNTER_PROCESSING','SOLD','INSPECTION','AVAILABLE','WRITTEN_OFF')),
  UNIQUE (item_id, operation_id)
);

CREATE VIEW item_stock AS
SELECT i.*,
  CASE WHEN i.category IS NULL THEN '{}'::text[] ELSE array_prepend(i.category,i.extra_categories) END AS categories,
  greatest(0, coalesce(i.quantity,1) - (
    SELECT count(*)::int FROM inventory_claim c WHERE c.item_id=i.id
      AND (c.owner_type<>'CHECKOUT' OR c.expires_at>clock_timestamp())
  )) AS remaining,
  EXISTS (SELECT FROM operation_issues oi WHERE oi.item_id=i.id AND oi.state='OPEN'
    AND oi.kind IN ('NOT_FOUND','QUALITY','QUALITY_CHECK','INSPECTION','RETURN_INSPECTION')
    AND (i.quantity IS NULL OR oi.entity_id=i.id)) AS blocked
FROM items i;

CREATE OR REPLACE VIEW searchable_items AS
SELECT i.* FROM item_stock i WHERE i.publication='PUBLISHED' AND i.physical='AVAILABLE'
  AND i.remaining>0 AND NOT i.blocked;

CREATE OR REPLACE FUNCTION remember_arrival() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO search_arrivals(item_id,snapshot)
    SELECT id,jsonb_build_object('title',title,'sku',sku,'attributes',attributes,'category',category,
      'categories',categories,'measurements',measurements,'priceMinor',price_minor)
    FROM searchable_items WHERE id=NEW.id
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
