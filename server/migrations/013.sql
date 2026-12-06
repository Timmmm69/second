CREATE TABLE shop_funnel_events (
  visit_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('shop_opened','product_viewed','selection_added','checkout_started','order_submitted','search_no_results')),
  channel text NOT NULL CHECK (channel IN ('browser','telegram')),
  source text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  export_id uuid NOT NULL DEFAULT gen_random_uuid(),
  export_after timestamptz,
  PRIMARY KEY (visit_id, event)
);
CREATE INDEX shop_funnel_period ON shop_funnel_events(occurred_at);
CREATE INDEX shop_funnel_export ON shop_funnel_events(export_after) WHERE export_after IS NOT NULL;
