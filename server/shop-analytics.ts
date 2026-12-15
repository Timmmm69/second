import type { FastifyRequest, FastifyInstance } from "fastify";
import { z } from "zod";
import { campaignCode, shopEvents, shopSources } from "../shared/shop-analytics.js";
import { config } from "./config.js";
import { pool } from "./db.js";

const eventSchema = z.object({
  visit: z.uuid(), event: z.enum(shopEvents), channel: z.enum(["browser", "telegram"]),
  source: z.union([z.enum(shopSources),z.string().regex(campaignCode)]), itemId: z.uuid().optional(), consent: z.literal(true),
}).strict();

async function knownSource(source: string) {
  if (!campaignCode.test(source)) return (shopSources as readonly string[]).includes(source);
  return Boolean((await pool.query("SELECT 1 FROM shop_campaigns WHERE code=$1", [source])).rowCount);
}

// Only a validated campaign label, never a visit ID. Optional and outside the idempotency hash.
export async function orderSource(req: FastifyRequest) {
  if (!config.production || req.actor?.role !== "BUYER" || req.headers.dnt === "1" || req.headers["sec-gpc"] === "1") return;
  const raw = (req.body as { consentedSource?: unknown } | null)?.consentedSource;
  if (typeof raw === "string" && raw.length <= 40 && await knownSource(raw).catch(() => false)) return raw;
}

export function registerShopAnalytics(app: FastifyInstance) {
  app.post("/shop-analytics", { bodyLimit: 512, config: { rateLimit: { max: 180, timeWindow: "1 minute" } } }, async (req, reply) => {
    if (config.production && !(req.actor && req.actor.role !== "BUYER") &&
        req.headers.dnt !== "1" && req.headers["sec-gpc"] !== "1") {
      const data = eventSchema.parse(req.body);
      if (!await knownSource(data.source)) return reply.code(204).send();
      if (data.itemId && (data.event === "product_viewed" || data.event === "selection_added")) {
        await pool.query(
          `INSERT INTO shop_item_events(item_id,visit_id,event)
           SELECT id,$2,$3 FROM items WHERE id=$1 AND publication='PUBLISHED' ON CONFLICT DO NOTHING`,
          [data.itemId, data.visit, data.event],
        );
      }
      await pool.query(
        `INSERT INTO shop_funnel_events (visit_id,event,channel,source,export_after)
         VALUES ($1,$2,$3,$4,CASE WHEN $5::boolean THEN now() END)
         ON CONFLICT (visit_id,event) DO NOTHING`,
        [data.visit, data.event, data.channel, data.source, Boolean(config.shopPostHog)],
      );
    }
    return reply.code(204).send();
  });
}

// Claim with a lease. A timed-out delivery retries with the identical event UUID.
export async function exportShopEvents() {
  if (!config.shopPostHog) return;
  const { rows } = await pool.query(
    `WITH ready AS (
       SELECT visit_id,event FROM shop_funnel_events WHERE export_after <= now()
       ORDER BY export_after LIMIT 50 FOR UPDATE SKIP LOCKED
     ) UPDATE shop_funnel_events e SET export_after=now()+interval '10 minutes' FROM ready
       WHERE e.visit_id=ready.visit_id AND e.event=ready.event RETURNING e.*`,
  );
  if (!rows.length) return;
  const batch = rows.map(row => ({
    uuid: row.export_id, event: row.event, timestamp: row.occurred_at.toISOString(),
    properties: {
      distinct_id: row.visit_id, channel: row.channel, source: row.source,
      app: "luchok_shop", environment: "production", $process_person_profile: false, $geoip_disable: true,
    },
  }));
  const response = await fetch(config.shopPostHog.origin + "/batch/", {
    method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
    signal: AbortSignal.timeout(3000), body: JSON.stringify({ api_key: config.shopPostHog.token, batch }),
  });
  if (!response.ok) throw new Error("PostHog ingestion HTTP " + response.status);
  await pool.query("UPDATE shop_funnel_events SET export_after=NULL WHERE export_id=ANY($1::uuid[]) AND visit_id=ANY($2::uuid[])", [
    rows.map(row => row.export_id), rows.map(row => row.visit_id),
  ]);
}
