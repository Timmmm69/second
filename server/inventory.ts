import type { PoolClient } from "pg";
import { createHash } from "node:crypto";
import { tx } from "./db.js";
import { AppError } from "./errors.js";
import { encrypt, decrypt } from "./crypto.js";
import type { Actor } from "./types.js";
import type { EventContext } from "./telegram-messages.js";
export type ItemRow = {
  id: string;
  sku: string;
  title: string;
  description: string;
  category: string;
  extra_categories: string[];
  quantity: number | null;
  price_minor: number;
  publication: string;
  physical: string;
  version: number;
  attributes: Record<string, unknown>;
  measurements: Record<string, number>;
  storage_location: string;
  has_defect: boolean;
  defect_description: string;
};
export async function audit(
  c: PoolClient,
  actorId: string | null,
  command: string,
  entityType: string,
  entityId: string,
  details: Record<string, unknown> = {},
) {
  await c.query(
    "INSERT INTO audit_events(actor_id,command,entity_type,entity_id,details) VALUES($1,$2,$3,$4,$5)",
    [actorId, command, entityType, entityId, JSON.stringify(details)],
  );
}
export async function lockItems(
  c: PoolClient,
  ids: string[],
): Promise<ItemRow[]> {
  const unique = [...new Set(ids)].sort();
  if (!unique.length)
    throw new AppError(422, "EMPTY_SELECTION", "Выберите хотя бы одну вещь");
  const { rows } = await c.query<ItemRow>(
    "SELECT * FROM items WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
    [unique],
  );
  if (rows.length !== unique.length)
    throw new AppError(
      409,
      "ITEM_NOT_FOUND",
      "Некоторые вещи больше недоступны",
    );
  return rows;
}
export async function releaseClaims(
  c: PoolClient,
  ids: string[],
  reason: string,
  ownerId: string | null,
) {
  if (!ids.length) return;
  // Null is used only for expired checkout holds. Never release a neighbour's
  // reservation, even when two orders contain the same product.
  await c.query(
    `WITH released AS (
       DELETE FROM inventory_claim WHERE item_id=ANY($1::uuid[]) AND
         (owner_id=$3 OR ($3 IS NULL AND owner_type='CHECKOUT' AND expires_at<=clock_timestamp()))
       RETURNING *
     ), history AS (
       INSERT INTO claim_history(item_id,owner_type,owner_id,user_id,action,reason)
       SELECT item_id,owner_type,owner_id,user_id,'RELEASED',$2 FROM released
     )
     UPDATE items i SET quantity=quantity-1,version=i.version+1,updated_at=clock_timestamp()
       FROM released r WHERE i.id=r.item_id AND i.quantity IS NOT NULL AND r.owner_type<>'CHECKOUT'`,
    [ids, reason, ownerId],
  );
}
export async function expireCheckoutClaims(c: PoolClient, ids: string[]) {
  await releaseClaims(c, ids, "checkout ttl", null);
}
export async function claimItems(
  c: PoolClient,
  ids: string[],
  type: string,
  ownerId: string,
  userId: string | null,
  expiresAt: Date | null,
) {
  for (const itemId of [...ids].sort()) {
    const claimed = await c.query(
      `INSERT INTO inventory_claim(item_id,owner_type,owner_id,user_id,expires_at,slot)
       SELECT i.id,$2,$3,$4,$5,s FROM items i
       CROSS JOIN LATERAL generate_series(1,least(coalesce(i.quantity,1),
         1+(SELECT count(*)::int FROM inventory_claim WHERE item_id=i.id))) s
       WHERE i.id=$1 AND NOT EXISTS (SELECT FROM inventory_claim WHERE item_id=i.id AND slot=s)
       LIMIT 1`,
      [itemId, type, ownerId, userId, expiresAt],
    );
    if (!claimed.rowCount) throw new AppError(409, "AVAILABILITY_CONFLICT", "Нет свободных экземпляров");
    await c.query(
      `INSERT INTO claim_history(item_id,owner_type,owner_id,user_id,action) VALUES($1,$2,$3,$4,'CLAIMED')`,
      [itemId, type, ownerId, userId],
    );
  }
}
export async function convertClaims(
  c: PoolClient,
  ids: string[],
  fromType: string,
  fromId: string,
  type: string,
  ownerId: string,
  expiresAt: Date | null,
) {
  const result = await c.query(
    "UPDATE inventory_claim SET owner_type=$4,owner_id=$5,expires_at=$6,version=version+1 WHERE item_id=ANY($1::uuid[]) AND owner_type=$2 AND owner_id=$3",
    [ids, fromType, fromId, type, ownerId, expiresAt],
  );
  if (result.rowCount !== ids.length)
    throw new AppError(
      409,
      "CLAIM_LOST",
      "Закрепление вещей изменилось. Обновите обращение",
    );
  await c.query(
    `INSERT INTO claim_history(item_id,owner_type,owner_id,user_id,action) SELECT item_id,owner_type,owner_id,user_id,'CONVERTED' FROM inventory_claim WHERE item_id=ANY($1::uuid[]) AND owner_type=$2 AND owner_id=$3`,
    [ids, type, ownerId],
  );
}
export async function setPhysical(
  c: PoolClient,
  ids: string[],
  physical: string,
  actorId: string | null = null,
  reason = "",
  operationId?: string,
) {
  if (!ids.length) return;
  await c.query(
    "UPDATE items SET physical=$2,version=version+1,updated_at=clock_timestamp() WHERE id=ANY($1::uuid[]) AND ($3::uuid IS NULL OR quantity IS NULL)",
    [ids, physical, operationId ?? null],
  );
  if (operationId) {
    if (physical === "AVAILABLE" || physical === "WRITTEN_OFF") {
      // Only an inspected unit can be returned to stock, at most once.
      await c.query(
        `WITH inspected AS (
           UPDATE stock_units SET physical=$3 WHERE item_id=ANY($1::uuid[]) AND operation_id=$2
             AND physical='INSPECTION' RETURNING item_id
         ) UPDATE items SET quantity=quantity+CASE WHEN $3='AVAILABLE' THEN 1 ELSE 0 END,
           version=version+1,updated_at=clock_timestamp() WHERE id IN (SELECT item_id FROM inspected)`,
        [ids, operationId, physical],
      );
    } else {
      await c.query(
        `INSERT INTO stock_units(item_id,operation_id,physical)
         SELECT id,$2,$3 FROM items WHERE id=ANY($1::uuid[]) AND quantity IS NOT NULL
         ON CONFLICT (item_id,operation_id) DO UPDATE SET physical=excluded.physical`,
        [ids, operationId, physical],
      );
    }
  }
  for (const id of ids)
    await audit(c, actorId, "inventory." + physical, "item", id, { reason, operationId });
}
export async function assertAvailable(c: PoolClient, items: ItemRow[]) {
  await expireCheckoutClaims(
    c,
    items.map((i) => i.id),
  );
  const { rows } = await c.query(
    "SELECT id FROM searchable_items WHERE id=ANY($1::uuid[])",
    [items.map((i) => i.id)],
  );
  const available = new Set(rows.map((r) => r.id));
  const conflicts = items
    .filter((i) => !available.has(i.id))
    .map((i) => ({
      itemId: i.id,
      reason: "Вещь уже закреплена или снята с продажи",
    }));
  if (conflicts.length) {
    const e = new AppError(
      409,
      "AVAILABILITY_CONFLICT",
      "Не удалось закрепить весь набор. Выберите новый состав",
    );
    Object.assign(e, { conflicts });
    throw e;
  }
}
export async function itemSnapshot(c: PoolClient, i: ItemRow) {
  const { rows } = await c.query(
    "SELECT id,variants,width,height,role FROM media_assets WHERE item_id=$1 AND state='READY' ORDER BY position,id",
    [i.id],
  );
  const media = rows.map((r) => ({
    id: r.id,
    url: r.variants["480"] ?? r.variants["960"] ?? "",
    variants: r.variants,
    width: r.width,
    height: r.height,
    role: r.role,
  }));
  return {
    id: i.id,
    sku: i.sku,
    title: i.title,
    description: i.description,
    category: i.category,
    categories: [i.category, ...i.extra_categories].slice(0, 2),
    priceMinor: i.price_minor,
    version: i.version,
    hasDefect: i.has_defect ?? false,
    defectDescription: i.has_defect ? i.defect_description : "",
    attributes: i.attributes,
    measurements: i.measurements,
    media,
  };
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stable(v)]),
    );
  return value;
}
export async function idem<T>(
  actor: Actor,
  key: unknown,
  scope: string,
  body: unknown,
  fn: (c: PoolClient) => Promise<T>,
): Promise<T> {
  if (typeof key !== "string" || !/^[-a-zA-Z0-9_:]{8,120}$/.test(key))
    throw new AppError(
      422,
      "IDEMPOTENCY_KEY",
      "Нужен ключ операции Idempotency-Key",
    );
  const hash = createHash("sha256")
    .update(JSON.stringify(stable({ scope, body })))
    .digest("hex");
  return tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      actor.id + ":" + key,
    ]);
    const old = (
      await c.query(
        "SELECT * FROM idempotency_records WHERE actor_id=$1 AND key=$2",
        [actor.id, key],
      )
    ).rows[0];
    if (old) {
      if (old.request_hash !== hash || old.scope !== scope)
        throw new AppError(
          409,
          "IDEMPOTENCY_MISMATCH",
          "Этот ключ уже использован для другого действия",
        );
      await authorizeReplay(c, actor, old);
      if (old.response.deletedDraft)
        throw new AppError(410, "DRAFT_DELETED", "Черновик уже удалён");
      return decrypt(old.response.encrypted) as T;
    }
    const result = await fn(c);
    const object = result as Record<string, unknown> | null;
    const reference = object && (object.orderId ?? object.id);
    const entityId =
      typeof reference === "string" && /^[0-9a-f-]{36}$/i.test(reference)
        ? reference
        : null;
    await c.query(
      "INSERT INTO idempotency_records(actor_id,key,scope,request_hash,response,entity_id) VALUES($1,$2,$3,$4,$5,$6)",
      [
        actor.id,
        key,
        scope,
        hash,
        JSON.stringify({ encrypted: encrypt(result) }),
        entityId,
      ],
    );
    return result;
  });
}
export async function issue(
  c: PoolClient,
  entityId: string,
  kind: string,
  message: string,
  orderId: string | null = null,
  itemId: string | null = null,
  operationId = orderId,
) {
  if (itemId && operationId && entityId === itemId) {
    const unit = await c.query("SELECT id FROM stock_units WHERE item_id=$1 AND operation_id=$2", [itemId, operationId]);
    entityId = unit.rows[0]?.id ?? entityId;
  }
  const inserted = await c.query(
    `INSERT INTO operation_issues(entity_id,kind,message,order_id,item_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(kind,entity_id) WHERE state='OPEN' DO NOTHING RETURNING id`,
    [entityId, kind, message, orderId, itemId],
  );
  if (inserted.rowCount && kind !== "NOTIFICATION_FAILED")
    await c.query("INSERT INTO outbox_events(entity_id,entity_version,event_type,recipient_id,message,payload) SELECT $1,1,'OWNER_ISSUE',id,$2,$3 FROM users WHERE role='OWNER' ON CONFLICT DO NOTHING", [inserted.rows[0].id, "Требует внимания: " + message, { templateVersion: 1, orderId, kind }]);
}
export async function event(
  c: PoolClient,
  o: { id: string; user_id: string; version: number; number: string | number },
  type: string,
  message: string,
  context: EventContext = {},
) {
  const text = `№${o.number}: ${message}`;
  const { businessKey, ...payload } = context;
  const inserted = await c.query(
    `INSERT INTO outbox_events(entity_id,entity_version,event_type,recipient_id,message,payload,business_key,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()) ON CONFLICT DO NOTHING RETURNING id`,
    [o.id, o.version, type, o.user_id, text, { templateVersion: 1, orderId: o.id, orderNumber: o.number, ...payload }, businessKey ?? null],
  );
  if (inserted.rowCount)
    await c.query(
      "INSERT INTO user_events(user_id,order_id,type,message) VALUES($1,$2,$3,$4)",
      [o.user_id, o.id, type, text],
    );
}

export async function authorizeReplay(
  c: PoolClient,
  actor: Actor,
  record: { scope: string; entity_id?: string | null },
) {
  if (actor.role !== "BUYER") return;
  if (
    !/^(checkout\.lease|lease\.release(?:$|:)|orders\.create$|orders\.cancel:|orders\.recipient:|orders\.proposal-response:)/.test(
      record.scope,
    )
  )
    throw new AppError(
      403,
      "FORBIDDEN",
      "Служебный результат больше недоступен после отзыва роли",
    );
  if (record.entity_id) {
    const row = (
      await c.query("SELECT user_id FROM orders WHERE id=$1", [
        record.entity_id,
      ])
    ).rows[0];
    if (row && row.user_id !== actor.id)
      throw new AppError(403, "FORBIDDEN", "Нет доступа к этому обращению");
  }
}
