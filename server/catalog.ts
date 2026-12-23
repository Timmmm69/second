import type { PoolClient } from "pg";
import { productColor, productSize } from "../shared/catalog-attributes.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { rm } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { encrypt } from "./crypto.js";
import { catalogCriteria } from "../shared/search.js";
import { countMatches, criteriaSchema, currentMatches, registerSearches, temporary } from "./searches.js";
import { pool } from "./db.js";
import { coalescePublicReads } from "./public-read.js";
import { AppError, assert } from "./errors.js";
import { lockItems, setPhysical, audit, idem } from "./inventory.js";
import { assertActiveCategory } from "./categories.js";
import { cloneMediaFiles, widths } from "./media.js";
const ids = z.array(z.uuid()).max(10000);
const itemInput = z
  .object({
    sku: z.string().trim().min(1).max(80).optional(),
    title: z.string().trim().min(1).max(180),
    description: z.string().trim().max(4000).optional(),
    category: z.string().min(1).max(100),
    categories: z.array(z.string().trim().min(1).max(100)).max(40).optional(),
    quantity: z.number().int().min(0).max(1000000).nullable().optional(),
    priceMinor: z.number().int().min(0).max(100000000),
    attributes: z
      .record(
        z.string(),
        z.union([
          z.string().max(4000),
          z.number().finite(),
          z.boolean(),
          z.array(z.string().max(500)),
        ]),
      )
      .optional(),
    measurements: z
      .record(z.string(), z.number().int().min(0).max(20000))
      .optional(),
    hasDefect: z.boolean().optional(),
    defectDescription: z.string().trim().max(4000).optional(),
    storageLocation: z.string().max(200).optional(),
    version: z.number().int().optional(),
  })
  .strict();
// Only draft writes accept null / empty merchandising fields; published items remain strict.
export const draftInput = itemInput.extend({
  title: z.string().trim().max(180).nullable().optional(),
  category: z.string().trim().max(100).nullable().optional(),
  priceMinor: z.number().int().min(0).max(100000000).nullable().optional(),
});
const nullableText = (value: string | null | undefined) => value?.trim() || null;
async function itemCategories(c: PoolClient, input: z.infer<typeof draftInput>, old?: { category: string; extra_categories: string[] }) {
  const primary = input.category === undefined ? old?.category : nullableText(input.category);
  const selected = input.categories ?? (primary
    ? [primary, ...(primary === old?.category ? old.extra_categories : [])] : []);
  assert((selected[0] ?? null) === (primary ?? null) && new Set(selected).size === selected.length,
    422, "CATEGORIES", "Проверьте порядок категорий и уберите повторы");
  for (const category of selected) await assertActiveCategory(c, category);
  return selected.slice(1);
}
function defectDescription(hasDefect: boolean, description: string) {
  if (hasDefect && !description.trim())
    throw new AppError(422, "DEFECT_DESCRIPTION", "Укажите описание дефекта", { defectDescription: "Опишите конкретный дефект" });
  return hasDefect ? description : "";
}
function normalizeColor(attributes: NonNullable<z.infer<typeof itemInput>["attributes"]>, previousColor?: unknown) {
  const value = attributes.color;
  const color = productColor(value);
  if (!color && previousColor && !productColor(previousColor) &&
      (value === previousColor || value === undefined || (typeof value === "string" && !value.trim()))) {
    return { ...attributes, color: previousColor };
  }
  if (value === undefined) return attributes;
  assert(color || (typeof value === "string" && !value.trim()), 422, "COLOR", "Укажите название цвета словами");
  return { ...attributes, color };
}
export async function mapItem(row: any, staff = false) {
  return (await mapItems([row], staff))[0];
}
async function mapItems(rows: any[], staff = false, coversOnly = false) {
  if (!rows.length) return [];
  const drafts = staff ? rows.filter(row => row.publication === "DRAFT").map(row => row.id) : [];
  const sources = new Map<string, { url?: string; incomplete: boolean }>();
  if (drafts.length) {
    const imports = await pool.query(
      "SELECT item_id,chat_id,username,message_id,incomplete FROM telegram_imports WHERE item_id=ANY($1::uuid[])",
      [drafts],
    );
    for (const row of imports.rows) {
      const channel = row.username && /^\w+$/.test(row.username) ? row.username
        : /^-100\d+$/.test(row.chat_id) ? "c/" + row.chat_id.slice(4) : null;
      sources.set(row.item_id, {
        url: channel ? `https://t.me/${channel}/${row.message_id}` : undefined, incomplete: row.incomplete,
      });
    }
  }
  const assets = (
    await pool.query(
      `SELECT ${coversOnly ? "DISTINCT ON (item_id)" : ""} item_id,id,width,height,variants,role,position,frame
       FROM media_assets WHERE item_id=ANY($1::uuid[]) AND state='READY' ORDER BY item_id,position,created_at,id`,
      [rows.map((row) => row.id)],
    )
  ).rows;
  const byItem = new Map<string, any[]>();
  for (const { item_id, ...asset } of assets) {
    const media = byItem.get(item_id) ?? [];
    media.push(asset);
    byItem.set(item_id, media);
  }
  return rows.map((row) => ({
    ...itemWithMedia(row, byItem.get(row.id) ?? [], staff),
    ...(sources.has(row.id) ? { telegramSource: sources.get(row.id) } : {}),
  }));
}
function itemWithMedia(row: any, assets: any[], staff: boolean) {
  const categories: string[] = row.categories ?? (row.category ? [row.category, ...(row.extra_categories ?? [])] : []);
  const remaining = row.remaining ?? row.quantity ?? 1;
  const available = row.physical === "AVAILABLE" && !row.blocked && remaining > 0;
  return {
    id: row.id,
    sku: row.sku,
    title: row.title ?? "",
    ...(row.description !== undefined ? { description: row.description } : {}),
    category: row.category ?? "",
    categories: staff ? categories : categories.slice(0, 2),
    ...(row.quantity != null ? { quantity: remaining } : {}),
    ...(staff && row.inspection_id ? { inspectionId: row.inspection_id } : {}),
    priceMinor: row.price_minor ?? 0,
    ...(row.price_minor === null ? { priceMissing: true } : {}),
    publication: row.publication,
    physical: staff ? row.physical : undefined,
    version: row.version,
    hasDefect: row.has_defect ?? false,
    defectDescription: row.has_defect ? row.defect_description : "",
    attributes: row.attributes,
    measurements: row.measurements,
    media: assets.map((m) => ({
      ...m,
      frame: m.frame ?? undefined,
      url: m.variants["480"] ?? m.variants["240"],
    })),
    temporarilyBusy: temporary({ ...row, available }) || undefined,
    available: row.publication === "PUBLISHED" && available,
    ...(staff ? { storageLocation: row.storage_location } : {}),
  };
}
const staffStock = `SELECT i.*, (
  SELECT u.id FROM stock_units u WHERE u.item_id=i.id AND u.physical='INSPECTION'
    AND NOT EXISTS (SELECT FROM inventory_claim c WHERE c.item_id=i.id AND c.owner_id=u.operation_id)
    AND NOT EXISTS (SELECT FROM return_cases rc JOIN return_lines rl ON rl.return_id=rc.id
      JOIN order_lines ol ON ol.id=rl.order_line_id WHERE rc.order_id=u.operation_id AND ol.item_id=i.id
      AND rc.status NOT IN ('CLOSED','REJECTED'))
    ORDER BY u.id LIMIT 1
  ) AS inspection_id FROM item_stock i`;
export async function readItems(itemIds: string[], staff = false) {
  if (!itemIds.length) return [];
  const { rows } = await pool.query(
    (staff ? staffStock : "SELECT i.* FROM item_stock i") + " WHERE i.id=ANY($1::uuid[])",
    [itemIds],
  );
  const items = await mapItems(rows, staff);
  return itemIds.map((id) => items.find((i) => i.id === id)).filter(Boolean);
}

const uuidParam = z.object({ id: z.uuid() });
const optionValues = z.union([z.string(), z.array(z.string())]).optional();
const catalogQuery = z.object({
  limit: z.coerce.number().int().min(1).max(40).default(40),
  seed: z.string().regex(/^\d{1,10}$/).optional(),
  category: optionValues,
  audience: optionValues,
  brand: optionValues,
  color: optionValues,
  material: optionValues,
  season: optionValues,
  sizeLabel: optionValues,
}).catchall(z.string());
function catalogFilters(query: unknown) {
  const q = catalogQuery.parse(query);
  let criteria = catalogCriteria(q, true);
  if (q.criteria) {
    try { criteria = criteriaSchema.parse(JSON.parse(q.criteria)); }
    catch { throw new AppError(422, "SEARCH", "Проверьте условия поиска"); }
  }
  const idsFilter = q.ids ? z.array(z.uuid()).max(500).parse(q.ids.split(",")) : undefined;
  for (const value of [q.minPrice, q.maxPrice]) if (value)
    assert(Number.isFinite(+value) && +value >= 0, 422, "FILTER", "Укажите корректный диапазон");
  if (q.minPrice && q.maxPrice)
    assert(+q.minPrice <= +q.maxPrice, 422, "FILTER", "Минимальная цена больше максимальной");
  return { q, criteria, idsFilter };
}
export async function createDraft(c: PoolClient, actorId: string, b: z.infer<typeof draftInput>) {
  const extra = await itemCategories(c, b);
  const row = (await c.query(
    "INSERT INTO items(sku,title,description,category,price_minor,attributes,measurements,storage_location,has_defect,defect_description,extra_categories,quantity) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *",
    [
      b.sku ?? "V-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
      nullableText(b.title), b.description ?? "", nullableText(b.category),
      b.priceMinor ?? null, normalizeColor(b.attributes ?? {}), b.measurements ?? {},
      b.storageLocation ?? "", b.hasDefect ?? false,
      b.hasDefect ? (b.defectDescription ?? "").trim() : "",
      extra, b.quantity ?? null,
    ],
  )).rows[0];
  await audit(c, actorId, "ITEM_DRAFT_CREATE", "ITEM", row.id, {});
  return row;
}

export async function registerCatalog(app: FastifyInstance) {
  registerSearches(app);
  const optionOrder = new Intl.Collator("ru", { numeric: true });
  app.get("/catalog/options", { config: { publicRead: true } }, coalescePublicReads(async () => {
    const { rows: [options] } = await pool.query<{
      brand: string[] | null; color: string[] | null; material: string[] | null; season: string[] | null;
      sizes: { sizeLabel: string; sizeSystem?: string }[] | null;
    }>(
      `SELECT array_agg(DISTINCT i.attributes->>'brand') AS brand,
              array_agg(DISTINCT i.attributes->>'color') AS color,
              array_agg(DISTINCT i.attributes->>'material') AS material,
              array_agg(DISTINCT i.attributes->>'season') AS season,
              jsonb_agg(DISTINCT jsonb_build_object(
                'sizeSystem', i.attributes->>'sizeSystem', 'sizeLabel', i.attributes->>'sizeLabel'
              )) FILTER (WHERE btrim(i.attributes->>'sizeLabel') <> '') AS sizes
         FROM searchable_items i`,
    );
    const { sizes, ...attributes } = options;
    const sizeLabel = sizes?.map(productSize);
    return Object.fromEntries(Object.entries({ ...attributes, sizeLabel }).map(([key, raw]) => {
      const values = new Map<string, string>();
      for (const value of raw ?? []) {
        const label = key === "color" ? productColor(value) : value?.trim();
        if (label && !values.has(label.toLowerCase())) values.set(label.toLowerCase(), label);
      }
      return [key, [...values.values()].sort(optionOrder.compare)];
    }));
  }));

  app.post("/catalog/availability", { config: { publicRead: true } }, async (req) => {
    const { itemIds } = z.object({ itemIds: z.array(z.uuid()).max(100) }).strict().parse(req.body);
    if (!itemIds.length) return { availableIds: [] };
    const { rows } = await pool.query<{ id: string }>(
      `SELECT i.id FROM searchable_items i WHERE i.id=ANY($1::uuid[])`,
      [itemIds],
    );
    return { availableIds: rows.map(({ id }) => id) };
  });

  app.get("/catalog/count", { config: { publicRead: true } }, async (req) => {
    const { criteria, idsFilter } = catalogFilters(req.query);
    return { count: await countMatches(pool, criteria, idsFilter) };
  });
  app.get("/catalog", { config: { publicRead: true } }, async (req) => {
    const { q, criteria, idsFilter } = catalogFilters(req.query);
    // Cursor is an opaque offset scoped to currently applied query; stock always comes from PostgreSQL.
    const offset = q.cursor
      ? Number(Buffer.from(q.cursor, "base64url").toString())
      : 0;
    assert(
      Number.isInteger(offset) && offset >= 0 && offset < 1000000,
      422,
      "CURSOR",
      "Обновите список",
    );
    const limit = q.limit;
    const rows = await currentMatches(pool, criteria, { sort: q.sort, seed: q.seed }, offset, limit + 1, idsFilter);
    return {
      items: await mapItems(rows.slice(0, limit)),
      nextCursor:
        rows.length > limit
          ? Buffer.from(String(offset + limit)).toString("base64url")
          : null,
      serverNow: new Date().toISOString(),
    };
  });
  app.get("/items/:id", { config: { publicRead: true } }, async (req) => {
    const { id } = uuidParam.parse(req.params);
    const row = (await readItems([id]))[0];
    assert(row && row.publication !== "DRAFT", 404, "NOT_FOUND", "Вещь не найдена");
    return row;
  });
  app.get("/me/selection", async (req) => {
    const s = (
      await pool.query("SELECT item_ids FROM selections WHERE user_id=$1", [
        req.actor.id,
      ])
    ).rows[0];
    const itemIds = s?.item_ids ?? [];
    return { itemIds, items: (await readItems(itemIds)).filter((item) => item?.publication !== "DRAFT") };
  });
  app.put("/me/selection", async (req) => {
    const { itemIds, expected } = z.object({ itemIds: ids, expected: ids.optional() }).parse(req.body);
    const distinct = [...new Set(itemIds)];
    // A stale tab must not replace a newer basket when undoing a removal.
    const result = await pool.query(
      `INSERT INTO selections(user_id,item_ids) VALUES($1,$2)
       ON CONFLICT(user_id) DO UPDATE SET item_ids=excluded.item_ids,updated_at=now()
       WHERE $3::uuid[] IS NULL OR selections.item_ids=$3`,
      [req.actor.id, distinct, expected ?? null],
    );
    assert(result.rowCount === 1, 409, "SELECTION_CHANGED", "Корзина изменилась. Проверьте обновлённый состав.");
    return { itemIds: distinct, items: (await readItems(distinct)).filter((item) => item?.publication !== "DRAFT") };
  });
  app.get("/me/events", async (req) => {
    if ((req.query as { summary?: string }).summary === "1") {
      // Restrict the badge to the same events the buyer can open and mark as read.
      const { rows } = await pool.query(
        `SELECT EXISTS (
          SELECT 1 FROM (
            SELECT read_at FROM user_events WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200
          ) recent WHERE read_at IS NULL
        ) AS unread`,
        [req.actor.id],
      );
      return rows[0];
    }
    const { rows } = await pool.query(
      'SELECT id,type,message,created_at AS "createdAt",order_id AS "orderId",read_at AS "readAt" FROM user_events WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200',
      [req.actor.id],
    );
    return { events: rows };
  });
  app.post("/me/events/:id/read", async (req) => {
    const { id } = uuidParam.parse(req.params);
    await pool.query(
      "UPDATE user_events SET read_at=now() WHERE id=$1 AND user_id=$2",
      [id, req.actor.id],
    );
    return { ok: true };
  });
  // Delete only never-published, unlinked drafts. Commit the entire batch
  // before removing files, so a rejected operation cannot lose any photos.
  app.post("/staff/items/bulk-delete-drafts", async (req) => {
    const b = z.object({
      items: z.array(z.object({ id: z.uuid(), version: z.number().int() }).strict()).min(1).max(10000),
      confirmed: z.literal(true),
    }).strict().parse(req.body);
    const versions = new Map(b.items.map((item) => [item.id, item.version]));
    assert(versions.size === b.items.length, 422, "DUPLICATE_ITEMS", "Вещи не должны повторяться");
    const ids = [...versions.keys()];
    const result = await idem(
      req.actor, req.headers["idempotency-key"], "items.bulk-delete-drafts", b,
      async (c) => {
        const items = await lockItems(c, ids);
        for (const item of items) {
          assert(item.publication === "DRAFT" && ["INTAKE", "AVAILABLE"].includes(item.physical),
            409, "NOT_DELETABLE_DRAFT", "Удалить можно только неопубликованные черновики");
          assert(item.version === versions.get(item.id), 409, "VERSION",
            "Список изменился. Обновите выбранные вещи");
        }
        const { rows: [history] } = await c.query(
          "SELECT EXISTS(" +
          "SELECT 1 FROM items WHERE id=ANY($1::uuid[]) AND published_snapshot IS NOT NULL " +
          "UNION ALL SELECT 1 FROM inventory_claim WHERE item_id=ANY($1::uuid[]) " +
          "UNION ALL SELECT 1 FROM claim_history WHERE item_id=ANY($1::uuid[]) " +
          "UNION ALL SELECT 1 FROM order_lines WHERE item_id=ANY($1::uuid[]) " +
          "UNION ALL SELECT 1 FROM lease_lines WHERE item_id=ANY($1::uuid[]) " +
          "UNION ALL SELECT 1 FROM operation_issues WHERE item_id=ANY($1::uuid[]) " +
          "UNION ALL SELECT 1 FROM product_documents WHERE item_id=ANY($1::uuid[])" +
          ") AS linked", [ids],
        );
        assert(!history.linked, 409, "DRAFT_LINKED", "В наборе есть вещь, связанная с учётом или обращением");
        const media = (await c.query<{ id: string }>(
          "DELETE FROM media_assets WHERE item_id=ANY($1::uuid[]) RETURNING id", [ids],
        )).rows;
        await c.query(
          "UPDATE selections SET item_ids=ARRAY(SELECT x.id FROM unnest(item_ids) WITH ORDINALITY AS x(id,n) WHERE NOT (x.id=ANY($1::uuid[])) ORDER BY x.n),updated_at=now() WHERE item_ids && $1::uuid[]",
          [ids],
        );
        // Keep only the retry keys, not their encrypted copies of deleted cards.
        await c.query(
          "UPDATE idempotency_records SET response=$2 WHERE entity_id=ANY($1::uuid[]) AND scope LIKE 'items.%'",
          [ids, { deletedDraft: true, encrypted: encrypt({ deleted: true }) }],
        );
        await c.query("DELETE FROM items WHERE id=ANY($1::uuid[])", [ids]);
        await c.query(
          "INSERT INTO audit_events(actor_id,command,entity_type,entity_id) SELECT $1,'ITEM_DRAFT_DELETE','ITEM',id::text FROM unnest($2::uuid[]) AS deleted(id)",
          [req.actor.id, ids],
        );
        return { deletedIds: ids, mediaIds: media.map((asset) => asset.id) };
      },
    );
    // Bounded I/O; replay retries cleanup. Existing orphan sweep covers crashes.
    let cleanupPending = 0;
    for (let offset = 0; offset < result.mediaIds.length; offset += 8) {
      const batch = await Promise.allSettled(result.mediaIds.slice(offset, offset + 8).map((id) =>
        rm(path.join(config.mediaDir, id), { recursive: true, force: true })));
      cleanupPending += batch.filter((entry) => entry.status === "rejected").length;
    }
    if (cleanupPending) req.log.warn({ cleanupPending }, "Draft photo cleanup will be retried by the existing orphan sweep");
    return { deletedIds: result.deletedIds, cleanupPending };
  });
  app.post("/staff/items/bulk-hide", async (req) => {
    const b = z
      .object({
        items: z
          .array(z.object({ id: z.uuid(), version: z.number().int() }))
          .min(1)
          .max(10000),
        confirmed: z.literal(true),
      })
      .parse(req.body);
    return idem(
      req.actor,
      req.headers["idempotency-key"],
      "items.bulk-hide",
      b,
      async (c) => {
        const items = await lockItems(
          c,
          b.items.map((i) => i.id),
        );
        for (const item of items) {
          assert(item.publication !== "DRAFT", 409, "ITEM_DRAFT", "Черновик ещё не размещён на витрине");
          assert(
            item.version === b.items.find((i) => i.id === item.id)?.version,
            409,
            "VERSION",
            "Список изменился. Обновите выбранные вещи",
          );
          assert(
            item.physical === "AVAILABLE" &&
              !(
                await c.query(
                  "SELECT 1 FROM inventory_claim WHERE item_id=$1",
                  [item.id],
                )
              ).rowCount,
            409,
            "CLAIMED",
            "В наборе есть закреплённая вещь. Обработайте обращение",
          );
        }
        await c.query(
          "UPDATE items SET publication='HIDDEN',version=version+1 WHERE id=ANY($1::uuid[])",
          [items.map((i) => i.id)],
        );
        for (const item of items)
          await audit(c, req.actor.id, "ITEM_BULK_HIDE", "ITEM", item.id, {});
        return {
          items: items.map((i) => ({
            ...i,
            publication: "HIDDEN",
            version: i.version + 1,
          })),
        };
      },
    );
  });
  app.get("/staff/items", async (req) => {
    const q = z
      .object({ q: z.string().optional(), state: z.string().optional(), covers: z.literal("1").optional(),
        offset: z.coerce.number().int().min(0).max(1000000).default(0) })
      .parse(req.query);
    const { rows } = await pool.query(
      `SELECT * FROM (${staffStock}) i WHERE ($1='' OR i.title ILIKE $1 OR i.sku ILIKE $1)
        AND ($2='' OR i.publication=$2 OR (i.physical=$2 AND ($2<>'AVAILABLE' OR i.remaining>0))
          OR ($2='INSPECTION' AND i.inspection_id IS NOT NULL)
          OR ($2='SOLD' AND i.quantity=0 AND EXISTS (SELECT FROM stock_units u WHERE u.item_id=i.id AND u.physical='SOLD')))
        ORDER BY i.created_at DESC,i.id LIMIT 301 OFFSET $3`,
      [q.q ? "%" + q.q + "%" : "", q.state ?? "", q.offset],
    );
    return { items: await mapItems(rows.slice(0, 300), true, !!q.covers),
      nextOffset: rows.length > 300 ? q.offset + 300 : undefined };
  });
  app.get("/staff/items/:id", async (req) => {
    const { id } = uuidParam.parse(req.params),
      i = (await readItems([id], true))[0];
    assert(i, 404, "NOT_FOUND", "Вещь не найдена");
    return i;
  });

  // A duplicate is a separate physical item, never a second listing of the
  // original. Only descriptive fields and READY photos are copied. Inventory
  // state, reservations, published snapshot and history are intentionally reset.
  app.post(
    "/staff/items/:id/duplicate",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      const { id } = uuidParam.parse(req.params);
      z.object({}).strict().parse(req.body ?? {});
      const copiedDirectories: string[] = [];
      try {
        return await idem(req.actor, req.headers["idempotency-key"], "items.duplicate:" + id, {}, async (c) => {
          // The row lock serializes source edits, uploads and rotations while
          // cloning, so metadata and image files represent one coherent state.
          await lockItems(c, [id]);
          const sku = "V-" + crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase();
          const copy = (await c.query(
            `INSERT INTO items(
                sku,title,description,category,extra_categories,price_minor,attributes,measurements,
                storage_location,has_defect,defect_description
              )
              SELECT $2,title,description,category,extra_categories,price_minor,attributes,measurements,
                     storage_location,has_defect,defect_description
                FROM items WHERE id=$1 RETURNING *`,
            [id, sku],
          )).rows[0];
          assert(copy, 404, "ITEM_NOT_FOUND", "Исходная карточка не найдена");
          const sourceMedia = (await c.query(
            "SELECT * FROM media_assets WHERE item_id=$1 AND state='READY' ORDER BY position,created_at,id",
            [id],
          )).rows;
          const copiedMedia = [];
          for (const [position, media] of sourceMedia.entries()) {
            const newId = crypto.randomUUID();
            try {
              copiedDirectories.push(await cloneMediaFiles(media.id, newId));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT")
                throw new AppError(409, "SOURCE_MEDIA_MISSING",
                  "Одно из фото исходной карточки недоступно. Повторите позже");
              throw error;
            }
            const variants = Object.fromEntries(widths.map((width) => [
              String(width), `/media/${newId}/${width}`,
            ]));
            const photo = (await c.query(
              `INSERT INTO media_assets(
                  id,item_id,original_key,checksum,mime,width,height,variants,position,role,frame
                ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
              [
                newId, copy.id, newId + "/original.webp", media.checksum,
                media.mime, media.width, media.height, variants, position, media.role, media.frame,
              ],
            )).rows[0];
            copiedMedia.push(photo);
          }
          await audit(c, req.actor.id, "ITEM_DUPLICATE", "ITEM", copy.id, {
            sourceItemId: id, photoCount: copiedMedia.length,
          });
          // Avoid fetching uncommitted photo rows on a different pool connection.
          return itemWithMedia(copy, copiedMedia, true);
        });
      } catch (error) {
        // DB transaction was rolled back: no newly linked files may remain.
        await Promise.allSettled(copiedDirectories.map((dir) =>
          rm(dir, { recursive: true, force: true })));
        throw error;
      }
    },
  );

  // Explicit draft creation: opening the editor never creates a database row.
  app.post("/staff/items/draft", async (req) => {
    const b = draftInput.parse(req.body ?? {});
    return idem(req.actor, req.headers["idempotency-key"], "items.draft.create", b, async (c) => {
      const row = await createDraft(c, req.actor.id, b);
      return mapItem(row, true);
    });
  });
  app.post("/staff/items", async (req) => {
    const b = itemInput.parse(req.body);
    return idem(
      req.actor,
      req.headers["idempotency-key"],
      "items.create",
      b,
      async (c) => {
        const extra = await itemCategories(c, b);
        const { rows } = await c.query(
          "INSERT INTO items(sku,title,description,category,price_minor,attributes,measurements,storage_location,has_defect,defect_description,extra_categories,quantity) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *",
          [
            b.sku ?? "V-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
            b.title,
            b.description ?? "",
            b.category,
            b.priceMinor,
            normalizeColor(b.attributes ?? {}),
            b.measurements ?? {},
            b.storageLocation ?? "",
            b.hasDefect ?? false,
            defectDescription(b.hasDefect ?? false, b.defectDescription ?? ""),
            extra, b.quantity ?? null,
          ],
        );
        await audit(c, req.actor.id, "ITEM_CREATE", "ITEM", rows[0].id, {});
        return mapItem(rows[0], true);
      },
    );
  });
  app.patch("/staff/items/:id", async (req) => {
    const { id } = uuidParam.parse(req.params),
      b = draftInput.parse(req.body);
    return idem(
      req.actor,
      req.headers["idempotency-key"],
      "items.edit:" + id,
      b,
      async (c) => {
        const [old] = await lockItems(c, [id]);
        if (old.publication !== "DRAFT") itemInput.parse(req.body);
        const extra = await itemCategories(c, b, old);
        assert(
          old && old.version === b.version,
          409,
          "VERSION",
          "Карточку изменили. Обновите её перед сохранением",
        );
        assert(
          !(
            await c.query("SELECT 1 FROM inventory_claim WHERE item_id=$1", [
              id,
            ])
          ).rowCount,
          409,
          "CLAIMED",
          "Сначала согласуйте изменения действующего обращения",
        );
        const quantity = b.quantity === undefined ? old.quantity : b.quantity;
        if (quantity !== old.quantity) {
          assert(["AVAILABLE", "INTAKE"].includes(old.physical), 409, "STOCK", "Сначала завершите осмотр вещи");
          if (quantity === null) assert(!(await c.query(
            "SELECT FROM stock_units WHERE item_id=$1 AND physical IN ('INSPECTION','SOLD') LIMIT 1", [id],
          )).rowCount, 409, "STOCK", "Для товара с продажами или возвратами укажите остаток числом");
        }
        const hasDefect = b.hasDefect ?? old.has_defect;
        const nextDescription = hasDefect ? (b.defectDescription ?? old.defect_description).trim() : "";
        const row = (
          await c.query(
            "UPDATE items SET sku=$2,title=$3,description=$4,category=$5,price_minor=$6,attributes=$7,measurements=$8,storage_location=$9,has_defect=$10,defect_description=$11,extra_categories=$12,quantity=$13,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
            [
              id,
              b.sku ?? old.sku,
              b.title === undefined ? old.title : nullableText(b.title),
              b.description ?? old.description,
              b.category === undefined ? old.category : nullableText(b.category),
              b.priceMinor === undefined ? old.price_minor : b.priceMinor,
              b.attributes === undefined ? old.attributes : normalizeColor(b.attributes, old.attributes.color),
              b.measurements ?? old.measurements,
              b.storageLocation ?? old.storage_location,
              hasDefect,
              old.publication === "DRAFT" ? nextDescription : defectDescription(hasDefect, nextDescription),
              extra, quantity,
            ],
          )
        ).rows[0];
        await audit(c, req.actor.id, "ITEM_EDIT", "ITEM", id, {
          previousVersion: old.version,
          version: row.version,
          ...(old.quantity !== quantity ? { oldQuantity: old.quantity, quantity } : {}),
        });
        return mapItem(quantity === null ? row : (await c.query(staffStock + " WHERE i.id=$1", [id])).rows[0], true);
      },
    );
  });
  for (const command of ["publish", "hide", "inspect", "write-off"] as const)
    app.post("/staff/items/:id/" + command, async (req) => {
      const { id } = uuidParam.parse(req.params),
        b = z
          .object({
            version: z.number().int(),
            checked: z.boolean().optional(),
            suitable: z.boolean().optional(),
            inspectionId: z.uuid().optional(),
            reason: z.string().max(1000).optional(),
          })
          .parse(req.body);
      return idem(
        req.actor,
        req.headers["idempotency-key"],
        "items." + command + ":" + id,
        b,
        async (c) => {
          const [item] = await lockItems(c, [id]);
          assert(
            item && item.version === b.version,
            409,
            "VERSION",
            "Обновите карточку",
          );
          if (item.quantity !== null && (command === "inspect" || command === "write-off") && item.physical !== "INTAKE") {
            const current = (await c.query(staffStock + " WHERE i.id=$1", [id])).rows[0];
            assert(b.inspectionId && current.inspection_id === b.inspectionId, 409, "INSPECTION", "Обновите список проверок");
            if (command === "inspect") assert(b.suitable, 422, "INSPECTION", "Подтвердите осмотр");
            else {
              assert(req.actor.role === "OWNER", 403, "OWNER", "Списание выполняет владелец");
              assert(b.reason, 422, "WRITE_OFF", "Укажите причину списания");
            }
            const unit = (await c.query("SELECT operation_id FROM stock_units WHERE id=$1", [b.inspectionId])).rows[0];
            await setPhysical(c, [id], command === "inspect" ? "AVAILABLE" : "WRITTEN_OFF",
              req.actor.id, b.reason, unit.operation_id);
            await c.query("UPDATE operation_issues SET state='RESOLVED',resolved_at=now(),resolution=$2 WHERE entity_id=$1 AND state='OPEN'",
              [b.inspectionId, b.reason ?? "Физически проверена"]);
            return mapItem((await c.query(staffStock + " WHERE i.id=$1", [id])).rows[0], true);
          }
          assert(
            !(
              await c.query("SELECT 1 FROM inventory_claim WHERE item_id=$1", [
                id,
              ])
            ).rowCount,
            409,
            "CLAIMED",
            "Вещь закреплена. Сначала обработайте связанное обращение",
          );
          if (command === "publish") {
            const fields: Record<string, string> = {};
            if (!item.title?.trim()) fields.title = "Укажите название вещи";
            if (!item.category) fields.category = "Выберите категорию";
            if (item.price_minor === null) fields.price = "Укажите цену";
            if (item.has_defect && !item.defect_description?.trim())
              fields.defectDescription = "Опишите конкретный дефект";
            if (!b.checked) fields.checked = "Подтвердите физическую проверку";
            if (Object.keys(fields).length)
              throw new AppError(422, "PUBLICATION_FIELDS", "Проверьте карточку перед публикацией", fields);
            assert(
              ["INTAKE", "AVAILABLE"].includes(item.physical),
              409,
              "PHYSICAL",
              "Сначала выполните допустимую приёмку вещи",
            );
            await itemCategories(c, {}, item);
            await setPhysical(
              c,
              [id],
              "AVAILABLE",
              req.actor.id,
              "PUBLISH_CHECK",
            );
            await c.query(
              "UPDATE items SET publication='PUBLISHED',published_snapshot=$2,version=version+1 WHERE id=$1",
              [
                id,
                JSON.stringify({
                  hasDefect: item.has_defect,
                  defectDescription: item.has_defect ? item.defect_description : "",
                  title: item.title,
                  description: item.description,
                  priceMinor: item.price_minor,
                  attributes: item.attributes,
                  measurements: item.measurements,
                }),
              ],
            );
          } else if (command === "hide") {
            assert(item.publication !== "DRAFT", 409, "ITEM_DRAFT", "Черновик ещё не размещён на витрине");
            await c.query(
              "UPDATE items SET publication='HIDDEN',version=version+1 WHERE id=$1",
              [id],
            );
          } else if (command === "inspect") {
            assert(
              item.physical === "INSPECTION" || item.physical === "INTAKE",
              409,
              "PHYSICAL",
              "Осмотр доступен для принятой или освобождённой вещи",
            );
            assert(
              !(
                await c.query(
                  "SELECT 1 FROM return_lines rl JOIN order_lines ol ON ol.id=rl.order_line_id JOIN return_cases rc ON rc.id=rl.return_id WHERE ol.item_id=$1 AND rc.status NOT IN ('CLOSED','REJECTED')",
                  [id],
                )
              ).rowCount,
              409,
              "RETURN_OPEN",
              "Сначала дождитесь решения владельца по возврату",
            );
            assert(
              b.suitable === true,
              422,
              "INSPECTION",
              "Подтвердите пригодность и физическое наличие в зале",
            );
            await setPhysical(c, [id], "AVAILABLE", req.actor.id, "INSPECTED");
            await c.query(
              "UPDATE operation_issues SET state='RESOLVED',resolved_at=now(),resolution='Физически проверена' WHERE item_id=$1 AND state='OPEN'",
              [id],
            );
          } else {
            assert(
              req.actor.role === "OWNER",
              403,
              "OWNER",
              "Списание выполняет владелец",
            );
            assert(
              item.physical === "INSPECTION" && b.reason,
              422,
              "WRITE_OFF",
              "Нужны осмотр и причина списания",
            );
            await setPhysical(c, [id], "WRITTEN_OFF", req.actor.id, b.reason);
            await c.query(
              "UPDATE items SET publication='ARCHIVED' WHERE id=$1",
              [id],
            );
          }
          await audit(
            c,
            req.actor.id,
            "ITEM_" + command.toUpperCase(),
            "ITEM",
            id,
            { reason: b.reason ?? "" },
          );
          return mapItem(
            (await c.query(staffStock + " WHERE i.id=$1", [id])).rows[0],
            true,
          );
        },
      );
    });
}
