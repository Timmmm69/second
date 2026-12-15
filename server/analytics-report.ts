import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { addDays, atLocal, localDate } from "./calendar.js";
import { currentMatches, matchesRow } from "./searches.js";
import { kinds, type Criteria } from "../shared/search.js";
import { tx } from "./db.js";
import { assert } from "./errors.js";
import { audit, idem } from "./inventory.js";
import { dashboard } from "./analytics-data.js";

const period = z.union([
  z.object({ details: z.literal("1").optional(), days: z.enum(["1", "7", "30"]).default("7") }).strict(),
  z.object({ details: z.literal("1").optional(), from: z.iso.date(), to: z.iso.date() }).strict(),
]);
const money = z.int().min(0).max(100000000);
const label = z.string().trim().min(1).max(60);
const edit = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("campaign"), name: label }),
  z.object({ kind: z.literal("digest"), enabled: z.boolean() }),
  z.object({ kind: z.literal("expense"), day: z.iso.date(), label, amount: money.positive() }),
  z.object({ kind: z.literal("removeExpense"), id: z.uuid() }),
  z.object({ kind: z.literal("product"), item: z.uuid(), cost: money.nullable(), batch: label.nullable() }),
  z.object({ kind: z.literal("receipt"), item: z.uuid(), operation: z.uuid(), actual: money.nullable() }),
]);

export async function readOwnerAnalytics(db: Pool | PoolClient, days: number, asOf = new Date()) {
  const lastDay = localDate(asOf);
  const firstDay = addDays(lastDay, 1 - days);
  const start = atLocal(firstDay, "00:00");
  const { rows } = await db.query(
    `WITH customer_orders AS (
       SELECT o.id, o.user_id, o.method, o.created_at, o.verified_at
       FROM orders o JOIN users u ON u.id = o.user_id
       WHERE u.role = 'BUYER'
     ), new_orders AS (
       SELECT * FROM customer_orders WHERE created_at >= $1 AND created_at < $2
     ), issued AS (
       SELECT method,price FROM shop_sales WHERE line_id IS NOT NULL AND sold_at >= $1 AND sold_at < $2
     ), visits AS (
       SELECT event, source, count(*)::int AS visits FROM shop_funnel_events
       WHERE occurred_at >= $1 AND occurred_at < $2 GROUP BY event, source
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
       (SELECT count(*)::int FROM customer_orders WHERE verified_at >= $1 AND verified_at < $2) AS "verifiedOrders",
       (SELECT count(*)::int FROM issued WHERE method='PICKUP') AS "pickupItems",
       (SELECT count(*)::int FROM issued WHERE method<>'PICKUP') AS "deliveredItems",
       (SELECT coalesce(sum(price),0) FROM issued) AS "handedOverMinor",
       (SELECT count(*)::int FROM return_cases r
        JOIN customer_orders o ON o.id = r.order_id JOIN return_lines l ON l.return_id = r.id
        WHERE r.received_at >= $1 AND r.received_at < $2) AS "receivedReturnItems"`,
    [start, new Date(+asOf + 1)],
  );
  return { days, firstDay, lastDay, ...rows[0], handedOverMinor: Number(rows[0].handedOverMinor) };
}

export function registerOwnerAnalytics(app: FastifyInstance) {
  app.post("/owner/analytics", async (req) => {
    const action = edit.parse(req.body);
    const owner = req.actor!;
    return idem(owner, req.headers["idempotency-key"], "owner.analytics", action, async (c) => {
      switch (action.kind) {
        case "digest":
          if (action.enabled)
            await c.query("INSERT INTO shop_digest(owner_id) VALUES($1) ON CONFLICT DO NOTHING", [owner.id]);
          else await c.query("DELETE FROM shop_digest WHERE owner_id=$1", [owner.id]);
          break;
        case "campaign":
          await c.query("INSERT INTO shop_campaigns(name) VALUES($1) ON CONFLICT DO NOTHING", [action.name]);
          break;
        case "expense":
          assert(
            action.day <= localDate(new Date()) && action.day >= "2000-01-01",
            422,
            "DATE",
            "Проверьте дату расхода",
          );
          await c.query("INSERT INTO shop_expenses(spent_on,label,amount) VALUES($1,$2,$3)", [
            action.day,
            action.label,
            action.amount,
          ]);
          break;
        case "removeExpense":
          await c.query("DELETE FROM shop_expenses WHERE id=$1", [action.id]);
          break;
        case "receipt":
          assert(
            (
              await c.query("SELECT 1 FROM shop_sales WHERE operation_id=$1 AND item_id=$2", [
                action.operation,
                action.item,
              ])
            ).rowCount,
            404,
            "SALE",
            "Продажа не найдена",
          );
          await c.query(
            `INSERT INTO shop_receipts(operation_id,item_id,actual) VALUES($1,$2,$3)
            ON CONFLICT (operation_id,item_id) DO UPDATE SET actual=excluded.actual`,
            [action.operation, action.item, action.actual],
          );
          break;
        case "product":
          assert(
            (
              await c.query("SELECT 1 FROM items WHERE id=$1 AND publication<>'DRAFT' FOR KEY SHARE", [
                action.item,
              ])
            ).rowCount,
            404,
            "ITEM",
            "Вещь не найдена",
          );
          await c.query(
            `INSERT INTO shop_costs(item_id,cost_minor,batch) VALUES($1,$2,$3)
            ON CONFLICT (item_id) DO UPDATE SET cost_minor=excluded.cost_minor,batch=excluded.batch`,
            [action.item, action.cost, action.batch],
          );
      }
      await audit(c, owner.id, "analytics." + action.kind, "analytics", owner.id);
      return { ok: true };
    });
  });
  app.get("/owner/analytics", async (req) =>
    tx(async (pool) => {
      await pool.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      const query = period.parse(req.query);
      const now = new Date(),
        today = localDate(now);
      const last = "to" in query ? query.to : today;
      const days =
        "days" in query ? Number(query.days) : 1 + (Date.parse(last) - Date.parse(query.from)) / 86400000;
      assert(
        last <= today && last >= "2000-01-01" && days > 0 && days <= 366,
        422,
        "PERIOD",
        "Выберите от 1 до 366 дней до сегодняшней даты",
      );
      const end = last === today ? now : new Date(+atLocal(addDays(last, 1), "00:00") - 1);
      const report = await readOwnerAnalytics(pool, days, end);
      const extra = query.details ? await dashboard(pool, report.firstDay, last, now, req.actor!.id) : {};
      const searches = await pool.query<{ criteria: Criteria; item_id: string | null; user_id: string }>(
        "SELECT criteria,item_id,user_id FROM saved_searches s JOIN users u ON u.id=s.user_id WHERE active AND role='BUYER'",
      );
      const stock = searches.rows.length ? await currentMatches(pool, {}) : [];
      const categoryNames = new Map<string, string>(
        searches.rows.length
          ? (await pool.query("SELECT id,name FROM categories")).rows.map((r) => [r.id, r.name])
          : [],
      );
      const demand = new Map<string, Set<string>>();
      for (const { criteria: q, item_id, user_id } of searches.rows) {
        if (item_id || stock.some((i) => matchesRow(i, q))) continue;
        const types = (q.kind ?? []).filter((k) => kinds.includes(k));
        const sizes = (q.sizeLabel ?? []).filter((s) =>
          /^(?:(?:EU|RU|US|W|до|от) )?[0-9XMLS–/]{1,10}$/.test(s),
        );
        const labels = types.length ? types : (q.category ?? []).flatMap((k) => categoryNames.get(k) ?? []);
        const keys = labels.length
          ? labels.flatMap((k) => (sizes.length ? sizes.map((s) => k + " · " + s) : [k]))
          : sizes.map((s) => "Размер " + s);
        for (const key of keys) {
          if (!demand.has(key)) demand.set(key, new Set());
          demand.get(key)!.add(user_id);
        }
      }
      const gaps = [...demand]
        .map(([label, users]) => ({ label, people: users.size }))
        .sort((a, b) => b.people - a.people);
      const popular = gaps.slice(0, 8).map((g) => g.label + " × " + g.people);
      const totals = (
        await pool.query(
          `SELECT count(DISTINCT e.id)::int sent,
      count(DISTINCT e.id) FILTER(WHERE search_opened_at IS NOT NULL)::int opened,
      count(DISTINCT o.id) FILTER(WHERE l.id IS NOT NULL)::int requests
      FROM outbox_events e JOIN users u ON u.id=e.recipient_id AND u.role='BUYER'
      LEFT JOIN orders o ON o.user_id=e.recipient_id AND o.created_at BETWEEN e.search_opened_at AND e.search_opened_at+interval '24 hours'
      LEFT JOIN order_lines l ON l.order_id=o.id AND (e.payload->'items') ? l.item_id::text
      WHERE e.event_type='SEARCH_ALERT' AND e.state='SENT' AND e.sent_at >= $1 AND e.sent_at < $2`,
          [atLocal(report.firstDay, "00:00"), new Date(+end + 1)],
        )
      ).rows[0];
      return {
        ...report,
        ...extra,
        searches: { active: searches.rows.length, popular, demand: gaps, ...totals },
      };
    }),
  );
}
