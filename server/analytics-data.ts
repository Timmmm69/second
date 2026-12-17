import type { PoolClient } from "pg";
import { addDays, atLocal, localDate } from "./calendar.js";
import { productSize } from "../shared/catalog-attributes.js";
import {
  financials,
  type Sale,
  type Expense,
  type Product,
  type Ticket,
  type Report,
} from "../shared/owner-report.js";

export function bounds(first: string, last: string, now: Date) {
  const start = atLocal(first, "00:00");
  const until = new Date(Math.min(now.getTime() + 1, atLocal(addDays(last, 1), "00:00").getTime()));
  const days = 1 + (Date.parse(last) - Date.parse(first)) / 86400000;
  const previous = atLocal(addDays(first, -days), "00:00");
  // Compare a partial day against the same local time on the earlier day.
  const previousEnd = new Date(Math.min(+start, +previous + (+until - +start)));
  return { start, until, days, previous, previousEnd };
}

export async function salesFor(c: PoolClient, start: Date, end: Date) {
  const rows = (
    await c.query<Sale & { sold: boolean; refunded: boolean }>(
      `
    SELECT s.operation_id AS operation,s.item_id AS item,s.method,s.price,s.actual,s.amount,
      x.cost_minor AS cost,s.shop_source AS source,extract(hour FROM s.sold_at AT TIME ZONE 'Europe/Minsk')::int AS hour,
      (s.sold_at AT TIME ZONE 'Europe/Minsk')::date::text AS day,
      (s.returned_at AT TIME ZONE 'Europe/Minsk')::date::text AS returned,
      s.sold_at >= $1 AND s.sold_at < $2 AS sold,
      s.returned_at >= $1 AND s.returned_at < $2 AS refunded
    FROM shop_sales s LEFT JOIN shop_costs x ON x.item_id=s.item_id
    WHERE (s.sold_at >= $1 AND s.sold_at < $2) OR (s.returned_at >= $1 AND s.returned_at < $2)
    ORDER BY s.sold_at DESC,s.operation_id,s.item_id`,
      [start, end],
    )
  ).rows;
  const sales = rows.filter((s) => s.sold),
    refunds = rows.filter((s) => s.refunded);
  const expenses = (
    await c.query<Expense>(
      "SELECT id,spent_on::text AS day,label,amount FROM shop_expenses WHERE spent_on BETWEEN $1 AND $2 ORDER BY spent_on DESC",
      [localDate(start), localDate(new Date(+end - 1))],
    )
  ).rows;
  return { sales, refunds, expenses, totals: financials(sales, refunds, expenses) };
}

export async function dashboard(c: PoolClient, first: string, last: string, now: Date, owner: string) {
  const { start, until, previous, previousEnd } = bounds(first, last, now);
  const current = await salesFor(c, start, until);
  const prior = await salesFor(c, previous, previousEnd);
  const args = [start, until];
  const products = (
    await c.query(
      `
    WITH impressions AS (
      SELECT item_id,count(*) FILTER(WHERE event='product_viewed')::int AS views,
        count(*) FILTER(WHERE event='selection_added')::int AS adds
      FROM shop_item_events WHERE occurred_at >= $1 AND occurred_at < $2 GROUP BY item_id
    ), requests AS (
      SELECT l.item_id,count(*)::int AS n FROM order_lines l JOIN orders o ON o.id=l.order_id
      JOIN users u ON u.id=o.user_id WHERE u.role='BUYER' AND o.created_at >= $1 AND o.created_at < $2 GROUP BY l.item_id
    ), first_listing AS (
      SELECT entity_id,min(created_at) AS published FROM audit_events
      WHERE command='ITEM_PUBLISH' AND entity_type='ITEM' GROUP BY entity_id
    )
    SELECT i.id,i.title,i.sku,coalesce(cat.name,i.category,'') AS category,i.attributes,
      coalesce(x.batch,b.name) AS batch,x.cost_minor AS cost,i.price_minor AS price,
      (SELECT coalesce(m.variants->>'240',m.variants->>'480') FROM media_assets m
       WHERE m.item_id=i.id AND m.state='READY' ORDER BY m.position,m.id LIMIT 1) AS photo,
      a.id IS NOT NULL AS available, a.remaining AS quantity,
      (f.published AT TIME ZONE 'Europe/Minsk')::date::text AS published,
      coalesce(r.n,0) AS requests,coalesce(v.views,0) AS views,coalesce(v.adds,0) AS adds
    FROM items i LEFT JOIN searchable_items a ON a.id=i.id LEFT JOIN categories cat ON cat.id=i.category
    LEFT JOIN impressions v ON v.item_id=i.id LEFT JOIN requests r ON r.item_id=i.id
    LEFT JOIN first_listing f ON f.entity_id=i.id::text
    LEFT JOIN shop_costs x ON x.item_id=i.id LEFT JOIN supply_batches b ON b.id=i.batch_id
    WHERE a.id IS NOT NULL OR r.n IS NOT NULL OR v.views IS NOT NULL OR i.id=ANY($3::uuid[])
    ORDER BY i.created_at DESC,i.id`,
      [...args, [...current.sales, ...current.refunds].map((s) => s.item)],
    )
  ).rows.map(
    ({ attributes, ...p }) =>
      ({ ...p, size: productSize(attributes), brand: String(attributes?.brand ?? "") }) as Product,
  );

  const batches = (
    await c.query<Report["batches"][number]>(`
    WITH units AS (
      SELECT u.item_id, count(*) FILTER (WHERE u.physical='SOLD') AS sold, count(*) AS removed
      FROM stock_units u WHERE u.physical IN ('SOLD','INSPECTION','WRITTEN_OFF')
        AND NOT EXISTS (SELECT FROM inventory_claim c WHERE c.item_id=u.item_id AND c.owner_id=u.operation_id)
      GROUP BY u.item_id
    )
    SELECT coalesce(x.batch,b.name) AS label,
      sum(coalesce(i.quantity + coalesce(u.removed,0),1))::int AS total,
      sum(CASE WHEN i.physical='SOLD' THEN 1 ELSE coalesce(u.sold,0) END)::int AS sold,
      sum(coalesce(a.remaining,0))::int AS available FROM items i
    LEFT JOIN units u ON u.item_id=i.id
    LEFT JOIN searchable_items a ON a.id=i.id
    LEFT JOIN shop_costs x ON x.item_id=i.id LEFT JOIN supply_batches b ON b.id=i.batch_id
    WHERE i.publication<>'DRAFT' AND coalesce(x.batch,b.name) IS NOT NULL
    GROUP BY 1 ORDER BY max(i.created_at) DESC`)
  ).rows;
  const tickets = (
    await c.query<Ticket>(
      `
    WITH accepted AS (
      SELECT operation_id,count(*)::int AS n FROM shop_sales WHERE line_id IS NOT NULL GROUP BY operation_id
    )
    SELECT o.id,o.number::text,o.method,o.status,o.shop_source AS source,
      (o.created_at AT TIME ZONE 'Europe/Minsk')::date::text AS day,
      extract(hour FROM o.created_at AT TIME ZONE 'Europe/Minsk')::int AS hour,
      round(extract(epoch FROM o.verified_at-o.created_at)/60)::int AS processing,
      (o.status='EXPIRED' AND o.ready_at IS NOT NULL AND o.method='PICKUP') AS expired,
      CASE WHEN h.state='COMPLETED' AND s.n IS NULL THEN 'Отказ на примерке'
           WHEN o.status='EXPIRED' THEN CASE WHEN o.ready_at IS NOT NULL THEN 'Не забрали бронь' ELSE 'Истёк срок обработки' END
           WHEN o.status='CANCELLED' THEN CASE WHEN EXISTS(SELECT FROM audit_events a WHERE a.entity_id=o.id::text
              AND a.command='orders.cancel' AND a.actor_id=o.user_id) THEN 'Отменил покупатель' ELSE 'Другая отмена' END
           WHEN o.status='RETURNED' THEN 'Возврат отправления' END AS outcome,
      coalesce(s.n,0) AS picked,
      CASE WHEN h.state='COMPLETED' THEN (SELECT count(*)::int FROM order_lines l
        WHERE l.order_id=o.id AND (l.outcome IN ('HANDED_OVER','RETURNED') OR EXISTS (
          SELECT FROM claim_history ch WHERE ch.item_id=l.item_id AND ch.owner_id IN (h.id,o.id)
          AND ch.owner_type='HANDOVER' AND ch.action='RELEASED'))) ELSE 0 END AS fitting
    FROM orders o JOIN users u ON u.id=o.user_id LEFT JOIN handovers h ON h.order_id=o.id LEFT JOIN accepted s ON s.operation_id=o.id
    WHERE u.role='BUYER' AND o.created_at >= $1 AND o.created_at < $2 ORDER BY o.created_at DESC`,
      args,
    )
  ).rows;
  const overdue = (
    await c.query<Report["overdue"][number]>(`
    SELECT o.id,o.number::text FROM orders o JOIN users u ON u.id=o.user_id
    WHERE u.role='BUYER' AND ((status='CHECKING' AND verify_by<now()) OR
      (status='READY_FOR_PICKUP' AND pickup_deadline<now()) OR
      (status IN ('PREPARING','DISPATCH_READY') AND dispatch_deadline<now())) ORDER BY o.created_at`)
  ).rows;
  const customers = (
    await c.query<Report["customers"]>(
      `
    WITH per_person AS (
      SELECT user_id,min(sold_at) AS first_at,count(DISTINCT operation_id) FILTER(WHERE sold_at >= $1) AS purchases
      FROM shop_sales WHERE user_id IS NOT NULL AND sold_at<$2 GROUP BY user_id
    ) SELECT count(*) FILTER(WHERE first_at >= $1)::int AS first,
      count(*) FILTER(WHERE first_at < $1)::int AS returning,count(*) FILTER(WHERE purchases>1)::int AS repeat,
      coalesce(sum(purchases),0)::int AS purchases,count(*)::int AS people FROM per_person WHERE purchases>0`,
      args,
    )
  ).rows[0];
  const staff = (
    await c.query<Report["staff"][number]>(
      `
    SELECT coalesce(nullif(u.display_name,''),'Сотрудник') AS name,
      count(*) FILTER(WHERE command='orders.ready')::int AS checks,
      count(*) FILTER(WHERE command='handover.complete')::int AS pickups,
      count(*) FILTER(WHERE command='counter.complete' AND details->>'sold'='true')::int AS counter,
      count(*) FILTER(WHERE command='shipment.acceptance')::int AS shipped
    FROM audit_events a JOIN users u ON u.id=a.actor_id WHERE a.created_at >= $1 AND a.created_at < $2
      AND command IN ('orders.ready','handover.complete','counter.complete','shipment.acceptance')
      AND u.role IN ('STAFF','OWNER') GROUP BY u.id ORDER BY count(*) DESC`,
      args,
    )
  ).rows;
  const traffic = (
    await c.query<Report["traffic"][number]>(
      `
    SELECT v.source,count(*)::int AS visits,count(s.visit_id)::int AS sent
    FROM shop_funnel_events v LEFT JOIN shop_funnel_events s ON v.visit_id=s.visit_id AND s.event='order_submitted'
      AND s.occurred_at >= v.occurred_at AND s.occurred_at<$2
    WHERE v.event='shop_opened' AND v.occurred_at >= $1 AND v.occurred_at < $2
    GROUP BY v.source ORDER BY visits DESC`,
      args,
    )
  ).rows;
  const { finished } = (
    await c.query(
      `SELECT count(*)::int AS finished FROM shop_funnel_events a
    JOIN shop_funnel_events b USING(visit_id) WHERE a.event='checkout_started' AND b.event='order_submitted'
    AND a.occurred_at >= $1 AND b.occurred_at >= a.occurred_at AND b.occurred_at < $2`,
      args,
    )
  ).rows[0];
  const { digest, notify } = (
    await c.query(
      `SELECT EXISTS(SELECT FROM shop_digest WHERE owner_id=u.id) AS digest,
    allow_bot AND bot_channel='available' AS notify FROM users u WHERE u.id=$1`,
      [owner],
    )
  ).rows[0];
  const campaigns = (await c.query("SELECT code,name FROM shop_campaigns ORDER BY created_at DESC")).rows;
  const previousOrders = (
    await c.query(
      `SELECT count(*)::int AS count FROM orders o JOIN users u ON u.id=o.user_id
    WHERE u.role='BUYER' AND o.created_at >= $1 AND o.created_at<$2`,
      [previous, previousEnd],
    )
  ).rows[0].count;
  return {
    ...current,
    previous: prior.totals,
    previousOrders,
    tickets,
    products,
    batches,
    overdue,
    customers,
    staff,
    traffic,
    finished,
    digest,
    canNotify: notify,
    campaigns,
    today: localDate(now),
  };
}
