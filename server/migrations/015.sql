-- Share exactly the same availability test with previews, release watches and retries.
CREATE VIEW searchable_items AS
SELECT i.* FROM items i WHERE i.publication='PUBLISHED' AND i.physical='AVAILABLE'
  AND NOT EXISTS (SELECT FROM inventory_claim c WHERE c.item_id=i.id
    AND (c.owner_type<>'CHECKOUT' OR c.expires_at>clock_timestamp()))
  AND NOT EXISTS (SELECT FROM operation_issues oi WHERE oi.item_id=i.id AND oi.state='OPEN'
    AND oi.kind IN ('NOT_FOUND','QUALITY','QUALITY_CHECK','INSPECTION','RETURN_INSPECTION'));

CREATE TABLE saved_searches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  criteria jsonb NOT NULL,
  item_id uuid REFERENCES items ON DELETE CASCADE,
  frequency text NOT NULL CHECK (frequency IN ('instant','daily')),
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  since timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE NULLS NOT DISTINCT (user_id,item_id,criteria)
);
CREATE TABLE search_dialogs (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  nonce uuid NOT NULL DEFAULT gen_random_uuid(),
  draft jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 day'
);
-- Keep a tombstone after processing. An edit or a return can never recreate the arrival.
CREATE TABLE search_arrivals (
  item_id uuid PRIMARY KEY REFERENCES items ON DELETE CASCADE,
  appeared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  snapshot jsonb
);
CREATE INDEX search_new ON search_arrivals(appeared_at) WHERE snapshot IS NOT NULL;
INSERT INTO search_arrivals(item_id) SELECT id FROM items WHERE publication <> 'DRAFT' OR published_snapshot IS NOT NULL;

CREATE FUNCTION remember_arrival() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO search_arrivals(item_id,snapshot)
    SELECT id,jsonb_build_object('title',title,'sku',sku,'attributes',attributes,'category',category,
      'measurements',measurements,'priceMinor',price_minor) FROM searchable_items WHERE id=NEW.id
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER first_publication AFTER INSERT OR UPDATE OF publication,physical ON items
  FOR EACH ROW WHEN (NEW.publication='PUBLISHED' AND NEW.physical='AVAILABLE') EXECUTE FUNCTION remember_arrival();

CREATE TABLE search_hits (
  search_id uuid REFERENCES saved_searches ON DELETE CASCADE,
  version integer NOT NULL,
  item_id uuid REFERENCES items ON DELETE CASCADE,
  due timestamptz NOT NULL,
  event_id uuid REFERENCES outbox_events ON DELETE CASCADE,
  PRIMARY KEY (search_id,version,item_id)
);
CREATE INDEX search_due ON search_hits(due) WHERE event_id IS NULL;
CREATE INDEX search_event ON search_hits(event_id) WHERE event_id IS NOT NULL;
ALTER TABLE outbox_events ADD COLUMN search_opened_at timestamptz;
