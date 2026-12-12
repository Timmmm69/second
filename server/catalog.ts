import type { PoolClient } from "pg";
import { parseSizeInput, productColor, productSize } from "../shared/catalog-attributes.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { rm } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { encrypt } from "./crypto.js";
import { pool } from "./db.js";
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
async function mapItems(rows: any[], staff = false) {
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
      "SELECT item_id,id,width,height,variants,role,position FROM media_assets WHERE item_id=ANY($1::uuid[]) AND state='READY' ORDER BY item_id,position,created_at,id",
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
  return {
    id: row.id,
    sku: row.sku,
    title: row.title ?? "",
    ...(row.description !== undefined ? { description: row.description } : {}),
    category: row.category ?? "",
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
      url: m.variants["480"] ?? m.variants["240"],
    })),
    available:
      row.publication === "PUBLISHED" &&
      row.physical === "AVAILABLE" &&
      !row.claimed,
    ...(staff ? { storageLocation: row.storage_location } : {}),
  };
}
export async function readItems(itemIds: string[], staff = false) {
  if (!itemIds.length) return [];
  const { rows } = await pool.query(
    `SELECT i.*, (EXISTS(SELECT 1 FROM inventory_claim c WHERE c.item_id=i.id AND (c.owner_type<>'CHECKOUT' OR c.expires_at>clock_timestamp())) OR EXISTS(SELECT 1 FROM operation_issues oi WHERE oi.item_id=i.id AND oi.state='OPEN' AND oi.kind IN ('NOT_FOUND','QUALITY','QUALITY_CHECK','INSPECTION','RETURN_INSPECTION'))) AS claimed FROM items i WHERE i.id=ANY($1::uuid[])`,
    [itemIds],
  );
  const items = await mapItems(rows, staff);
  return itemIds.map((id) => items.find((i) => i.id === id)).filter(Boolean);
}

const uuidParam = z.object({ id: z.uuid() });
const optionValues = z.union([z.string(), z.array(z.string())]).optional();
const catalogQuery = z.object({
  limit: z.coerce.number().int().min(1).max(40).default(40),
  category: optionValues,
  audience: optionValues,
  brand: optionValues,
  color: optionValues,
  material: optionValues,
  season: optionValues,
  sizeLabel: optionValues,
}).catchall(z.string());
const availableCatalog = [
  "i.publication='PUBLISHED'",
  "i.physical='AVAILABLE'",
  "NOT EXISTS(SELECT 1 FROM inventory_claim c WHERE c.item_id=i.id AND (c.owner_type<>'CHECKOUT' OR c.expires_at>clock_timestamp()))",
  "NOT EXISTS(SELECT 1 FROM operation_issues oi WHERE oi.item_id=i.id AND oi.state='OPEN' AND oi.kind IN ('NOT_FOUND','QUALITY','QUALITY_CHECK','INSPECTION','RETURN_INSPECTION'))",
];
const catalogSize = `CASE
  WHEN i.attributes->>'sizeSystem' = 'CM' AND btrim(i.attributes->>'sizeLabel') <> ''
    THEN 'на ' || btrim(i.attributes->>'sizeLabel') || ' см'
  WHEN i.attributes->>'sizeSystem' IN ('INT','RU')
    THEN regexp_replace(btrim(i.attributes->>'sizeLabel'), '[[:space:]]*/[[:space:]]*', '/', 'g')
  END`;

export async function createDraft(c: PoolClient, actorId: string, b: z.infer<typeof draftInput>) {
  if (b.category) await assertActiveCategory(c, b.category);
  const row = (await c.query(
    "INSERT INTO items(sku,title,description,category,price_minor,attributes,measurements,storage_location,has_defect,defect_description) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
    [
      b.sku ?? "V-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
      nullableText(b.title), b.description ?? "", nullableText(b.category),
      b.priceMinor ?? null, normalizeColor(b.attributes ?? {}), b.measurements ?? {},
      b.storageLocation ?? "", b.hasDefect ?? false,
      b.hasDefect ? (b.defectDescription ?? "").trim() : "",
    ],
  )).rows[0];
  await audit(c, actorId, "ITEM_DRAFT_CREATE", "ITEM", row.id, {});
  return row;
}

export async function registerCatalog(app: FastifyInstance) {
  app.get("/catalog/options", async () => {
    const { rows: [options] } = await pool.query<Record<string, (string | null)[] | null>>(
      `SELECT array_agg(DISTINCT i.attributes->>'brand') AS brand,
              array_agg(DISTINCT i.attributes->>'color') AS color,
              array_agg(DISTINCT i.attributes->>'material') AS material,
              array_agg(DISTINCT i.attributes->>'season') AS season,
              array_agg(DISTINCT ${catalogSize}) AS "sizeLabel"
         FROM items i WHERE ${availableCatalog.join(" AND ")}`,
    );
    return Object.fromEntries(Object.entries(options).map(([key, raw]) => {
      const values = new Map<string, string>();
      for (const value of raw ?? []) {
        const label = key === "color" ? productColor(value) : value?.trim();
        if (label && !values.has(label.toLowerCase())) values.set(label.toLowerCase(), label);
      }
      return [key, [...values.values()].sort((a, b) => a.localeCompare(b, "ru", { numeric: true }))];
    }));
  });

  app.post("/catalog/availability", async (req) => {
    const { itemIds } = z.object({ itemIds: z.array(z.uuid()).max(100) }).strict().parse(req.body);
    if (!itemIds.length) return { availableIds: [] };
    const { rows } = await pool.query<{ id: string }>(
      `SELECT i.id FROM items i WHERE i.id=ANY($1::uuid[]) AND ${availableCatalog.join(" AND ")}`,
      [itemIds],
    );
    return { availableIds: rows.map(({ id }) => id) };
  });

  app.get("/catalog", async (req) => {
    const namedColor = "CASE WHEN btrim(i.attributes->>'color') !~* '(#|^[0-9a-f]{6}$|^[0-9a-f]{8}$)' THEN btrim(i.attributes->>'color') END";
    const q = catalogQuery.parse(req.query),
      where = [...availableCatalog],
      params: any[] = [];
    const add = (sql: string, value: any) => {
      params.push(value);
      where.push(sql.replace("?", `$${params.length}`));
    };
    if (q.q)
      add(
        `lower(regexp_replace(concat_ws(' ',i.title,i.sku,i.attributes->>'brand',${namedColor}),'\\s+',' ','g')) LIKE ?`,
        "%" + q.q.toLowerCase().trim().replace(/\s+/g, " ") + "%",
      );
    const categories = (Array.isArray(q.category) ? q.category : [q.category ?? ""])
      .map((value) => value.trim()).filter(Boolean);
    if (categories.length) add("i.category=ANY(?::text[])", [...new Set(categories)]);
    const audiences = (Array.isArray(q.audience) ? q.audience : [q.audience ?? ""])
      .map((value) => value.trim().toLowerCase()).filter(Boolean);
    // A unisex item is included when either adult audience is selected.
    if (audiences.includes("женское") || audiences.includes("мужское")) audiences.push("унисекс");
    if (audiences.length) add("lower(i.attributes->>'audience')=ANY(?::text[])", [...new Set(audiences)]);
    for (const key of ["brand", "material", "season", "color", "sizeLabel"] as const) {
      const raw = q[key];
      const values = (Array.isArray(raw) ? raw : [raw ?? ""])
        .map((value) => {
          const size = key === "sizeLabel" ? parseSizeInput(value) : null;
          return (size ? productSize(size) : value.trim()).toLowerCase();
        }).filter(Boolean);
      if (!values.length) continue;
      const field = key === "color" ? namedColor : key === "sizeLabel" ? catalogSize : `btrim(i.attributes->>'${key}')`;
      add(`lower(${field})=ANY(?::text[])`, values);
    }
    for (const [key, op] of [
      ["minPrice", ">="],
      ["maxPrice", "<="],
    ] as const) {
      if (q[key]) {
        const val = Number(q[key]);
        assert(
          Number.isFinite(val) && val >= 0,
          422,
          "FILTER",
          "Укажите корректный диапазон",
        );
        add(`i.price_minor${op}?`, val);
      }
    }
    if (q.minPrice && q.maxPrice)
      assert(
        +q.minPrice <= +q.maxPrice,
        422,
        "FILTER",
        "Минимальная цена больше максимальной",
      );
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
    const sort =
      q.sort === "price_asc"
        ? "i.price_minor ASC,i.id"
        : q.sort === "price_desc"
          ? "i.price_minor DESC,i.id"
          : "i.created_at DESC,i.id";
    const limit = q.limit;
    const { rows } = await pool.query(
      `SELECT i.id,i.sku,i.title,i.category,i.price_minor,i.publication,i.physical,i.version,i.has_defect,i.defect_description,i.attributes,i.measurements
         FROM items i WHERE ${where.join(" AND ")} ORDER BY ${sort} LIMIT $${params.length + 1} OFFSET ${offset}`,
      [...params, limit + 1],
    );
    return {
      items: await mapItems(rows.slice(0, limit)),
      nextCursor:
        rows.length > limit
          ? Buffer.from(String(offset + limit)).toString("base64url")
          : null,
      serverNow: new Date().toISOString(),
    };
  });
  app.get("/items/:id", async (req) => {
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
    const { itemIds } = z.object({ itemIds: ids }).parse(req.body),
      distinct = [...new Set(itemIds)];
    await pool.query(
      "INSERT INTO selections(user_id,item_ids) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET item_ids=excluded.item_ids,updated_at=now()",
      [req.actor.id, distinct],
    );
    return { itemIds: distinct, items: (await readItems(distinct)).filter((item) => item?.publication !== "DRAFT") };
  });
  app.get("/me/events", async (req) => {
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
      .object({ q: z.string().optional(), state: z.string().optional() })
      .parse(req.query);
    const { rows } = await pool.query(
      "SELECT i.*,EXISTS(SELECT 1 FROM inventory_claim c WHERE c.item_id=i.id) claimed FROM items i WHERE ($1='' OR i.title ILIKE $1 OR i.sku ILIKE $1) AND ($2='' OR i.publication=$2 OR i.physical=$2) ORDER BY i.created_at DESC LIMIT 300",
      [q.q ? "%" + q.q + "%" : "", q.state ?? ""],
    );
    return { items: await mapItems(rows, true) };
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
                sku,title,description,category,price_minor,attributes,measurements,
                storage_location,has_defect,defect_description
              )
              SELECT $2,title,description,category,price_minor,attributes,measurements,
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
                  id,item_id,original_key,checksum,mime,width,height,variants,position,role
                ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
              [
                newId, copy.id, newId + "/original.webp", media.checksum,
                media.mime, media.width, media.height, variants, position, media.role,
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
        await assertActiveCategory(c, b.category);
        const { rows } = await c.query(
          "INSERT INTO items(sku,title,description,category,price_minor,attributes,measurements,storage_location,has_defect,defect_description) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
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
        if (b.category) await assertActiveCategory(c, b.category);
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
        const hasDefect = b.hasDefect ?? old.has_defect;
        const nextDescription = hasDefect ? (b.defectDescription ?? old.defect_description).trim() : "";
        const row = (
          await c.query(
            "UPDATE items SET sku=$2,title=$3,description=$4,category=$5,price_minor=$6,attributes=$7,measurements=$8,storage_location=$9,has_defect=$10,defect_description=$11,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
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
            ],
          )
        ).rows[0];
        await audit(c, req.actor.id, "ITEM_EDIT", "ITEM", id, {
          previousVersion: old.version,
          version: row.version,
        });
        return mapItem(row, true);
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
            await assertActiveCategory(c, item.category);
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
            (await c.query("SELECT * FROM items WHERE id=$1", [id])).rows[0],
            true,
          );
        },
      );
    });
}
