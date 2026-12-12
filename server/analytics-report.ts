import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { addDays, atLocal, localDate } from "./calendar.js";
import { currentMatches, matchesRow } from "./searches.js";
import { kinds, type Criteria } from "../shared/search.js";
import { pool } from "./db.js";

const period = z.object({ days: z.enum(["7", "30"]).default("7") });

export async function readOwnerAnalytics(
  db: Pool | PoolClient,
  days: 7 | 30,
  asOf = new Date(),
) {
  const lastDay = localDate(asOf);
  const firstDay = addDays(lastDay, 1 - days);
  const start = atLocal(firstDay, "00:00");
  const { rows } = await db.query(
    `WITH customer_orders AS (
       SELECT o.id, o.user_id, o.method, o.created_at, o.verified_at
       FROM orders o JOIN users u ON u.id = o.user_id
       WHERE u.role = 'BUYER'
     ), new_orders AS (
       SELECT * FROM customer_orders WHERE created_at BETWEEN $1 AND $2
     ), picked_up AS (
       SELECT ol.id, ol.price_minor
       FROM audit_events a
       JOIN customer_orders o ON o.id::text = a.entity_id AND o.method = 'PICKUP'
       JOIN order_lines ol ON ol.order_id = o.id
       WHERE a.command = 'handover.complete' AND a.entity_type = 'order'
         AND a.created_at BETWEEN $1 AND $2
         AND (a.details->'acceptedLineIds') ? ol.id::text
     ), delivered AS (
       SELECT ol.id, ol.price_minor
       FROM shipments s
       JOIN customer_orders o ON o.id = s.order_id
       JOIN shipment_lines sl ON sl.shipment_id = s.id AND sl.outcome = 'DELIVERED'
       JOIN order_lines ol ON ol.id = sl.order_line_id
       WHERE EXISTS (SELECT 1 FROM shipment_events e WHERE e.shipment_id = s.id
                     AND e.status = 'DELIVERED' AND e.created_at BETWEEN $1 AND $2)
     ), visits AS (
       SELECT event, source, count(*)::int AS visits FROM shop_funnel_events
       WHERE occurred_at BETWEEN $1 AND $2 GROUP BY event, source
     )
     SELECT
       (SELECT coalesce(jsonb_object_agg(event, total), '{}'::jsonb)
        FROM (SELECT event, sum(visits) AS total FROM visits GROUP BY event) event_counts) AS "steps",
       (SELECT coalesce(jsonb_object_agg(source, visits), '{}'::jsonb) FROM visits
        WHERE event = 'shop_opened') AS "sources",
       (SELECT count(*)::int FROM new_orders) AS "orders",
       (SELECT count(DISTINCT user_id)::int FROM new_orders) AS "buyers",
       (SELECT count(*)::int FROM new_orders WHERE method = 'PICKUP') AS "pickupOrders",
       (SELECT count(*)::int FROM new_orders WHERE method = 'BELPOST') AS "belpostOrders",
       (SELECT count(*)::int FROM new_orders WHERE method = 'EUROPOST') AS "europostOrders",
       (SELECT count(*)::int FROM customer_orders WHERE verified_at BETWEEN $1 AND $2) AS "verifiedOrders",
       (SELECT count(*)::int FROM picked_up) AS "pickupItems",
       (SELECT count(*)::int FROM delivered) AS "deliveredItems",
       (SELECT coalesce(sum(price_minor), 0) FROM picked_up) +
         (SELECT coalesce(sum(price_minor), 0) FROM delivered) AS "handedOverMinor",
       (SELECT count(*)::int FROM return_cases r
        JOIN customer_orders o ON o.id = r.order_id JOIN return_lines l ON l.return_id = r.id
        WHERE r.received_at BETWEEN $1 AND $2) AS "receivedReturnItems"`,
    [start, asOf],
  );
  return { days, firstDay, lastDay, ...rows[0], handedOverMinor: Number(rows[0].handedOverMinor) };
}

export function registerOwnerAnalytics(app: FastifyInstance) {
  app.get("/owner/analytics", async (req) => {
    const { days } = period.parse(req.query);
    const report=await readOwnerAnalytics(pool,days==="7"?7:30);
    const searches=await pool.query<{criteria:Criteria;item_id:string|null}>(
      "SELECT criteria,item_id FROM saved_searches s JOIN users u ON u.id=s.user_id WHERE active AND role='BUYER'");
    const stock=searches.rows.length?await currentMatches(pool,{}):[];
    const demand=new Map<string,number>();
    for(const {criteria:q,item_id} of searches.rows) {
      if(item_id || stock.some(i=>matchesRow(i,q))) continue;
      for(const value of [...(q.kind??[]).filter(k=>kinds.includes(k)),
          ...(q.sizeLabel??[]).filter(s=>/^(?:(?:EU|RU|US|W|до|от) )?[0-9XMLS–/]{1,10}$/.test(s)).map(s=>"Размер "+s)]) {
        demand.set(value,(demand.get(value)??0)+1);
      }
    }
    const popular=[...demand].sort((a,b)=>b[1]-a[1]).slice(0,8).map(([key,n])=>key+" × "+n);
    const totals=(await pool.query(`SELECT count(DISTINCT e.id)::int sent,
      count(DISTINCT e.id) FILTER(WHERE search_opened_at IS NOT NULL)::int opened,
      count(DISTINCT o.id) FILTER(WHERE l.id IS NOT NULL)::int requests
      FROM outbox_events e JOIN users u ON u.id=e.recipient_id AND u.role='BUYER'
      LEFT JOIN orders o ON o.user_id=e.recipient_id AND o.created_at BETWEEN e.search_opened_at AND e.search_opened_at+interval '24 hours'
      LEFT JOIN order_lines l ON l.order_id=o.id AND (e.payload->'items') ? l.item_id::text
      WHERE e.event_type='SEARCH_ALERT' AND e.state='SENT' AND e.sent_at BETWEEN $1 AND now()`,[atLocal(report.firstDay,"00:00")])).rows[0];
    return {...report,searches:{active:searches.rows.length,popular,...totals}};
  });
}
