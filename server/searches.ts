import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  clean,
  defaultFrequency,
  fields,
  matchesSearch,
  norm,
  problem,
  type Criteria,
  type SavedSearch,
} from "../shared/search.js";
import { pool, tx } from "./db.js";
import { assert } from "./errors.js";

export const criteriaSchema = z
  .record(
    z.string().refine((k) => Object.hasOwn(fields, k)),
    z.array(z.string().trim().min(1).max(240)).min(1).max(40),
  )
  .transform(clean);
const input = z
  .object({
    criteria: criteriaSchema.optional(),
    frequency: z.enum(["instant", "daily"]).optional(),
    itemId: z.uuid().optional(),
    active: z.boolean().optional(),
    version: z.int().positive().optional(),
  })
  .strict();
type Change = z.infer<typeof input>;
export const temporary = (item: any) =>
  item.publication === "PUBLISHED" &&
  ["AVAILABLE", "PICKED", "COUNTER_PROCESSING", "HANDOVER_PROCESSING", "PACKED"].includes(item.physical) &&
  !item.available;

export async function listSearches(c: PoolClient, user: string): Promise<SavedSearch[]> {
  return (
    await c.query(
      `SELECT s.id,s.version,s.criteria,s.frequency,s.active,s.item_id,i.title
    FROM saved_searches s LEFT JOIN items i ON i.id=s.item_id WHERE s.user_id=$1 ORDER BY since DESC`,
      [user],
    )
  ).rows;
}
const identity = (q: Criteria) =>
  JSON.stringify(Object.entries(clean(q)).map(([k, v]) => [k, v.map(norm).sort()]));
export async function changeSearch(c: PoolClient, user: string, change: Change, id?: string, remove = false) {
  const channel = (await c.query("SELECT bot_channel FROM users WHERE id=$1 FOR UPDATE", [user])).rows[0];
  const all = await listSearches(c, user);
  const old = all.find((s) => s.id === id);
  if (id)
    assert(old && old.version === change.version, 409, "STALE", "Поиск уже изменился. Откройте «Мои поиски»");
  if (remove && old) {
    await c.query("DELETE FROM saved_searches WHERE user_id=$1 AND id=$2", [user, id]);
    return { search: old, removed: true };
  }
  const q = change.criteria ?? old?.criteria ?? {};
  assert(!old || !change.itemId || old.item_id === change.itemId, 422, "SEARCH", "Создайте отдельный поиск");
  const item = old?.item_id ?? change.itemId ?? null;
  const active = change.active ?? old?.active ?? true;
  if (!item) {
    criteriaSchema.parse(q);
    const error = problem(q);
    assert(!error, 422, "SEARCH", error ?? "Проверьте условия");
  } else assert(!Object.keys(q).length && (!old || old.item_id === item), 422, "SEARCH", "Укажите только вещь");
  const same = all.find((s) => s.id !== id && s.item_id === item && identity(s.criteria) === identity(q));
  if (same) return { search: same, duplicate: true };
  if (active) {
    assert(
      channel.bot_channel === "available",
      409,
      "BOT_ACCESS_PENDING",
      "Откройте чат с ботом и нажмите «Старт», затем повторите",
    );
    if (item) {
      const row = (
        await c.query(
          `SELECT i.publication,i.physical,EXISTS(SELECT FROM searchable_items WHERE id=i.id) available
        FROM items i WHERE i.id=$1 FOR UPDATE`,
          [item],
        )
      ).rows[0];
      assert(row && temporary(row), 409, "UNAVAILABLE", "Эта вещь больше не занята временно. Обновите карточку");
    }
  }
  const frequency = item ? "instant" : (change.frequency ?? old?.frequency ?? defaultFrequency(q));
  const args = [user, q, item, frequency, active];
  const search = (
    await c.query(
      old
        ? `UPDATE saved_searches SET criteria=$2, item_id=$3,frequency=$4,active=$5,version=version+1,since=clock_timestamp()
       WHERE user_id=$1 AND id=$6 RETURNING id,criteria,frequency,active,version,item_id`
        : `INSERT INTO saved_searches(user_id,criteria,item_id,frequency,active) VALUES($1,$2,$3,$4,$5)
       RETURNING id,criteria,frequency,active,version,item_id`,
      old ? [...args, id] : args,
    )
  ).rows[0] as SavedSearch;
  return { search };
}

export const productColumns =
  "i.id,i.sku,i.title,i.category,i.categories,i.quantity,i.remaining,i.price_minor,i.publication,i.physical,i.version,i.has_defect,i.defect_description,i.attributes,i.measurements";
export function matchesRow(row: any, q: Criteria) {
  return matchesSearch({ ...row, priceMinor: row.price_minor }, q);
}
// Count and paginate in SQL only if every criterion is expressed exactly.
// In particular, multiple bounds in one price field are alternatives (OR).
function matchFilter(q: Criteria, ids?: string[]) {
  const args: unknown[] = [];
  const where: string[] = [];
  let exact = true;
  const add = (expr: string, value: unknown, suffix = "") => {
    args.push(value);
    where.push(expr + "$" + args.length + suffix);
  };
  if (ids) add("i.id=ANY(", ids, "::uuid[])");
  for (const [key, values] of Object.entries(q)) {
    if (key === "category") add("i.categories && ", values, "::text[]");
    else if ((key === "minPrice" || key === "maxPrice") && values.length === 1 && Number.isFinite(Number(values[0])))
      add(key === "minPrice" ? "i.price_minor>=" : "i.price_minor<=", Math.round(Number(values[0]) * 100));
    else exact = false;
  }
  const from = " FROM searchable_items i" + (where.length ? " WHERE " + where.join(" AND ") : "");
  return { from, args, exact };
}

export async function countMatches(db: PoolClient | typeof pool, q: Criteria, ids?: string[]) {
  const { from, args, exact } = matchFilter(q, ids);
  if (!exact) return (await currentMatches(db, q, {}, 0, undefined, ids)).length;
  const { rows } = await db.query<{ count: number }>("SELECT count(*)::int AS count" + from, args);
  return rows[0].count;
}

export async function currentMatches(
  db: PoolClient | typeof pool,
  q: Criteria,
  { sort, seed }: { sort?: string; seed?: string } = {},
  offset = 0,
  limit?: number,
  ids?: string[],
) {
  if (ids?.length === 0) return [];
  const { from, args, exact } = matchFilter(q, ids);
  // Rank the entire result set before pagination. The same seed also keeps
  // successive batches of the shared search matcher in the same order.
  let order = "i.created_at DESC,i.id";
  if (sort === "random") {
    args.push(seed ?? "0");
    order = `md5(i.id::text || $${args.length}::text),i.id`;
  } else if (sort === "price_asc") order = "i.price_minor ASC,i.id";
  else if (sort === "price_desc") order = "i.price_minor DESC,i.id";
  const base = "SELECT " + productColumns + from + " ORDER BY " + order;
  if (exact)
    return (
      await db.query(base + " OFFSET $" + (args.length + 1) + " LIMIT $" + (args.length + 2), [
        ...args,
        offset,
        limit ?? null,
      ])
    ).rows;
  const results: any[] = [];
  for (let start = 0; ; start += 256) {
    const rows = (await db.query(base + " LIMIT 256 OFFSET " + start, args)).rows;
    for (const row of rows)
      if (matchesRow(row, q)) {
        if (offset > 0) offset--;
        else results.push(row);
        if (limit && results.length === limit) return results;
      }
    if (rows.length < 256) return results;
  }
}

export function registerSearches(app: FastifyInstance) {
  const param = z.object({ id: z.uuid() });
  app.get("/me/searches", (req) => tx((c) => listSearches(c, req.actor.id)));
  app.post("/me/searches", (req) => tx((c) => changeSearch(c, req.actor.id, input.parse(req.body))));
  app.patch("/me/searches/:id", (req) =>
    tx((c) => changeSearch(c, req.actor.id, input.parse(req.body), param.parse(req.params).id)),
  );
  app.delete("/me/searches/:id", (req) =>
    tx((c) => changeSearch(c, req.actor.id, input.parse(req.body), param.parse(req.params).id, true)),
  );
  app.post("/me/search-links/:id", async (req) => {
    const { id } = param.parse(req.params);
    const { consent } = z.object({ consent: z.boolean() }).parse(req.body);
    const row = (
      await pool.query(
        `UPDATE outbox_events SET search_opened_at=CASE WHEN $3 AND (SELECT value->>'usageAnalytics' FROM store_settings WHERE id=true)='true' AND event_type='SEARCH_ALERT'
      THEN coalesce(search_opened_at,clock_timestamp()) ELSE search_opened_at END
      WHERE recipient_id=$1 AND id=$2 AND event_type IN ('SEARCH_ALERT','SEARCH_REPLY')
      RETURNING payload,event_type`,
        [req.actor.id, id, consent],
      )
    ).rows[0];
    assert(row, 404, "SEARCH_LINK", "Эта ссылка устарела");
    const ids = row.event_type === "SEARCH_ALERT" ? row.payload.items : undefined;
    return { criteria: row.payload.criteria, ids };
  });
}
