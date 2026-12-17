import { invalidateCheckout } from "./checkout-data.js";
import { sweepOrphanMedia } from "./media-maintenance.js";
import type { PoolClient } from "pg";
import { tx } from "./db.js";
import { config } from "./config.js";
import { expireOrder, getSettings } from "./orders.js";
import { lockItems, releaseClaims, issue, event } from "./inventory.js";
import { localDate, atLocal } from "./calendar.js";
import { decrypt } from "./crypto.js";
import { quiet, scheduleSearches, finishWatches } from "./search-delivery.js";
import { outboxMessage, pickupReminderDue, type OutgoingEvent } from "./telegram-outbox.js";
import type { TelegramMessage } from "./telegram-messages.js";

export type DeliveryResult = {
  ok: boolean;
  status?: number;
  retryAfter?: number;
  error?: string;
  messageId?: number;
};
export type Delivery = (chatId: string, message: TelegramMessage) => Promise<DeliveryResult>;

export async function telegramDelivery(chatId: string, message: TelegramMessage): Promise<DeliveryResult> {
  if (config.botDeliveryMode === "dry-run") return { ok: true };
  if (!config.botToken) return { ok: false, status: 400, error: "BOT_NOT_CONFIGURED" };
  const { photo_file_id: photo, text, ...options } = message;
  const send = async (image?: string): Promise<DeliveryResult> => {
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${config.botToken}/${image ? "sendPhoto" : "sendMessage"}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, ...(image ? { photo: image, caption: text } : { text }), ...options }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      const body = await response.json().catch(() => null);
      if (response.ok && body?.ok) return { ok: true, messageId: body.result?.message_id };
      const status = body?.error_code ?? response.status;
      return {
        ok: false, status, retryAfter: body?.parameters?.retry_after,
        error: status === 403 ? "BOT_BLOCKED" : "TELEGRAM_" + status,
      };
    } catch {
      return { ok: false, error: "TELEGRAM_NETWORK" };
    }
  };
  const result = await send(photo);
  return photo && result.status === 400 ? send() : result;
}
async function expireLeases(c: PoolClient) {
  const leases = (
    await c.query(
      "SELECT * FROM leases WHERE state='ACTIVE' AND expires_at<=clock_timestamp() ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED",
    )
  ).rows;
  for (const lease of leases) {
    const ls = (
      await c.query(
        "SELECT item_id FROM lease_lines WHERE lease_id=$1 ORDER BY item_id",
        [lease.id],
      )
    ).rows;
    if (ls.length)
      await lockItems(
        c,
        ls.map((l) => l.item_id),
      );
    const claims = (
      await c.query(
        "SELECT item_id FROM inventory_claim WHERE owner_type='CHECKOUT' AND owner_id=$1 AND expires_at<=clock_timestamp()",
        [lease.id],
      )
    ).rows;
    await releaseClaims(
      c,
      claims.map((cl) => cl.item_id),
      "Короткое удержание истекло",
      lease.id,
    );
    await c.query("UPDATE leases SET state='EXPIRED' WHERE id=$1", [lease.id]);
  }
}
async function processOrders(c: PoolClient) {
  const rows = (
    await c.query(
      "SELECT * FROM orders WHERE status IN ('CHECKING','AWAITING_CUSTOMER','READY_FOR_PICKUP','PREPARING','DISPATCH_READY','HANDOVER','IN_FULFILLMENT') ORDER BY id FOR UPDATE SKIP LOCKED",
    )
  ).rows;
  const at = (await c.query("SELECT clock_timestamp() AS at")).rows[0]
      .at as Date,
    settings = await getSettings(c);
  for (const o of rows) {
    if (await expireOrder(c, o, at)) continue;
    if (o.status === "CHECKING" && o.verify_by <= at) {
      const exists = (
        await c.query(
          "SELECT 1 FROM operation_issues WHERE entity_id=$1 AND kind='VERIFY_OVERDUE'",
          [o.id],
        )
      ).rowCount;
      if (!exists) {
        await issue(
          c,
          o.id,
          "VERIFY_OVERDUE",
          "Проверка просрочена: обработайте до автоматической отмены",
          o.id,
        );
        await c.query(
          "UPDATE orders SET exception=true,version=version+1 WHERE id=$1",
          [o.id],
        );
        o.version++;
        await event(
          c,
          o,
          "VERIFY_OVERDUE",
          "Проверка задерживается. Магазин получил напоминание",
          { deadline: o.verify_by, businessKey: `verify-overdue:${o.id}:${o.verify_by.toISOString()}` },
        );
      }
    }
    if (
      ["PREPARING", "DISPATCH_READY"].includes(o.status) &&
      o.dispatch_deadline &&
      o.dispatch_deadline <= at
    )
      await issue(
        c,
        o.id,
        "DISPATCH_OVERDUE",
        "Срок сдачи посылки нарушен. Свяжитесь с покупателем; закрепление сохранено",
        o.id,
      );
    if (o.status === "HANDOVER") {
      const h = (
        await c.query(
          "SELECT id FROM handovers WHERE order_id=$1 AND state='STARTED' AND created_at<clock_timestamp()-interval '15 minutes'",
          [o.id],
        )
      ).rows[0];
      if (h)
        await issue(
          c,
          h.id,
          "HANDOVER_STALE",
          "Установите фактический результат выдачи. Автоосвобождение запрещено",
          o.id,
        );
    }
    if (o.status === "READY_FOR_PICKUP" && o.ready_at && o.pickup_deadline) {
      const key = `pickup-reminder:${o.id}:${o.ready_at.toISOString()}`;
      await c.query(
        `UPDATE outbox_events SET state='SKIPPED',last_error='DEADLINE_CHANGED'
         WHERE recipient_id=$1 AND business_key=$2 AND state='PENDING' AND payload->>'deadline'<>$3`,
        [o.user_id, key, o.pickup_deadline.toISOString()],
      );
      if (pickupReminderDue(o.pickup_deadline, at, settings.calendar)) {
        const exists = await c.query(
          `SELECT 1 FROM outbox_events WHERE entity_id=$1 AND recipient_id=$2
           AND event_type LIKE 'PICKUP\\_REMINDER\\_%' AND created_at >= $3
           AND (state IN ('SENT','PROCESSING') OR state='PENDING' AND created_at >= $4) LIMIT 1`,
          [o.id, o.user_id, o.ready_at, atLocal(localDate(at), "00:00")],
        );
        if (!exists.rowCount) await event(
          c, o, "PICKUP_REMINDER_" + localDate(at),
          "Сегодня последний день хранения. Срок указан в заявке.",
          { deadline: o.pickup_deadline, businessKey: key },
        );
      }
    }
    if (o.status === "IN_FULFILLMENT") {
      const shipments = (
        await c.query(
          "SELECT id FROM shipments WHERE order_id=$1 AND status NOT IN ('DELIVERED','CANCELLED','RETURN_RECEIVED') AND updated_at<clock_timestamp()-interval '48 hours'",
          [o.id],
        )
      ).rows;
      for (const sh of shipments)
        await issue(
          c,
          sh.id,
          "TRACKING_STALE",
          "Подтвердите актуальный статус по официальным данным перевозчика",
          o.id,
        );
    }
  }
  const counter = (
    await c.query(
      "SELECT * FROM availability_operations WHERE state='STARTED' AND created_at<clock_timestamp()-interval '15 minutes' FOR UPDATE SKIP LOCKED",
    )
  ).rows;
  for (const op of counter)
    await issue(
      c,
      op.id,
      "COUNTER_STALE",
      "Уточните фактическую выдачу у кассы. Вещи не освобождаются автоматически",
    );
}
async function retention(c: PoolClient) {
  await c.query("DELETE FROM shop_item_events WHERE occurred_at < now() - interval '45 days'");
  await c.query("DELETE FROM shop_funnel_events WHERE occurred_at < now() - interval '45 days'");
  const expiredDrafts = (await c.query("SELECT user_id FROM checkout_drafts WHERE updated_at<clock_timestamp()-interval '7 days' ORDER BY user_id")).rows;
  for (const draft of expiredDrafts) {
    await c.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [draft.user_id]);
    const stillExpired = (await c.query("SELECT 1 FROM checkout_drafts WHERE user_id=$1 AND updated_at<clock_timestamp()-interval '7 days'", [draft.user_id])).rowCount;
    if (stillExpired) await invalidateCheckout(c, draft.user_id);
  }
  await c.query("UPDATE users SET contact_phone_enc=NULL,contact_phone_at=NULL WHERE contact_phone_at<clock_timestamp()-interval '10 minutes'");
  await c.query(
    "DELETE FROM selections WHERE updated_at<clock_timestamp()-interval '30 days'",
  );
  const rows = (
    await c.query(
      "SELECT o.* FROM orders o WHERE o.recipient_enc IS NOT NULL AND o.completed_at<clock_timestamp()-interval '90 days' AND NOT EXISTS(SELECT 1 FROM return_cases r WHERE r.order_id=o.id AND r.status NOT IN ('CLOSED','REJECTED')) ORDER BY o.id LIMIT 100 FOR UPDATE SKIP LOCKED",
    )
  ).rows;
  for (const o of rows) {
    await c.query("UPDATE orders SET recipient_enc=NULL,buyer_snapshot_enc=NULL WHERE id=$1", [o.id]);
    await c.query("DELETE FROM recipient_history WHERE order_id=$1", [o.id]);
    await c.query("DELETE FROM contact_notes WHERE order_id=$1", [o.id]);
    await scrubOperationContacts(c, [o.id]);
    await c.query(
      "INSERT INTO deletion_ledger(user_id,scope,reason) VALUES($1,$2,'Завершено исполнение + 90 дней; нет открытого возврата')",
      [o.user_id, "order:" + o.id],
    );
  }
  const requests = (
    await c.query(
      "SELECT * FROM deletion_requests WHERE status IN ('PENDING','RESTRICTED') ORDER BY created_at LIMIT 30 FOR UPDATE SKIP LOCKED",
    )
  ).rows;
  for (const request of requests) {
    await c.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [request.user_id]);
    const hasOpen = (
      await c.query(
        "SELECT 1 FROM orders o WHERE user_id=$1 AND (o.status NOT IN ('CLOSED','FULFILLED','CANCELLED','EXPIRED','RETURNED') OR EXISTS(SELECT 1 FROM return_cases r WHERE r.order_id=o.id AND r.status NOT IN ('CLOSED','REJECTED'))) LIMIT 1",
        [request.user_id],
      )
    ).rowCount;
    await invalidateCheckout(c, request.user_id);
    // Retain a versioned empty marker: delayed profile/order saves cannot undo erasure.
    await c.query("INSERT INTO recipient_profiles(user_id,value_enc,enabled) VALUES($1,NULL,false) ON CONFLICT(user_id) DO UPDATE SET value_enc=NULL,enabled=false,version=recipient_profiles.version+1,updated_at=now()", [request.user_id]);
    await c.query("UPDATE users SET contact_phone_enc=NULL,contact_phone_at=NULL WHERE id=$1", [request.user_id]);
    await c.query("DELETE FROM selections WHERE user_id=$1", [request.user_id]);
    await c.query("DELETE FROM saved_searches WHERE user_id=$1",[request.user_id]);
    await c.query("DELETE FROM search_dialogs WHERE user_id=$1",[request.user_id]);
    await c.query("DELETE FROM delivery_attempts WHERE event_id IN (SELECT id FROM outbox_events WHERE recipient_id=$1 AND event_type IN ('SEARCH_ALERT','SEARCH_REPLY'))",[request.user_id]);
    await c.query("UPDATE orders SET shop_source=NULL WHERE user_id=$1 AND shop_source IS NOT NULL",[request.user_id]);
    await c.query("DELETE FROM outbox_events WHERE recipient_id=$1 AND event_type IN ('SEARCH_ALERT','SEARCH_REPLY')",[request.user_id]);
    if (hasOpen) {
      await c.query(
        "UPDATE deletion_requests SET status='RESTRICTED',reason='Сохраняются данные, необходимые для открытого исполнения/возврата; черновики удалены' WHERE id=$1",
        [request.id],
      );
      continue;
    }
    const orders = (
      await c.query("SELECT id FROM orders WHERE user_id=$1 FOR UPDATE", [
        request.user_id,
      ])
    ).rows;
    await c.query("UPDATE orders SET recipient_enc=NULL,buyer_snapshot_enc=NULL WHERE user_id=$1", [
      request.user_id,
    ]);
    await c.query(
      "DELETE FROM recipient_history WHERE order_id=ANY($1::uuid[])",
      [orders.map((o) => o.id)],
    );
    await c.query("DELETE FROM contact_notes WHERE order_id=ANY($1::uuid[])", [
      orders.map((o) => o.id),
    ]);
    await scrubOperationContacts(
      c,
      orders.map((o) => o.id),
      request.user_id,
    );
    await c.query(
      "UPDATE users SET display_name='',username=NULL,allow_bot=false,updated_at=now() WHERE id=$1",
      [request.user_id],
    );
    await c.query(
      "UPDATE deletion_requests SET status='COMPLETED',reason='Оперативные контакты удалены. История исполнения без контактов сохранена',completed_at=now() WHERE id=$1",
      [request.id],
    );
    await c.query(
      "INSERT INTO deletion_ledger(user_id,scope,reason) VALUES($1,'operational_contacts','Запрос пользователя; нет открытого исполнения/претензии')",
      [request.user_id],
    );
  }
  await c.query(
    "DELETE FROM access_events WHERE created_at<clock_timestamp()-interval '12 months'",
  );
}
function redactContacts(value: any): any {
  if (Array.isArray(value)) return value.map(redactContacts);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      [
        "recipient",
        "recipientEnc",
        "buyer",
        "buyerSnapshot",
        "officeAddress",
        "pickupCode",
        "phone",
        "fullName",
        "postalCode",
        "office",
        "city",
        "comment",
        "phoneSource",
        "note",
      ].includes(key)
    )
      continue;
    result[key] = redactContacts(entry);
  }
  return result;
}
async function scrubOperationContacts(
  c: PoolClient,
  orderIds: string[],
  userId: string | null = null,
) {
  const results = (
    await c.query(
      "SELECT actor_id,key,response FROM idempotency_records WHERE entity_id=ANY($1::uuid[]) OR ($2::uuid IS NOT NULL AND actor_id=$2)",
      [orderIds, userId],
    )
  ).rows;
  for (const result of results) {
    const value = decrypt<any>(result.response.encrypted);
    await c.query(
      "UPDATE idempotency_records SET response=$3 WHERE actor_id=$1 AND key=$2",
      [
        result.actor_id,
        result.key,
        JSON.stringify({
          redacted: true,
          encrypted: encryptResult(redactContacts(value)),
        }),
      ],
    );
  }
}
import { encrypt as encryptResult } from "./crypto.js";
export async function processOutbox(deliver: Delivery = telegramDelivery, replyId?: string, now?:Date, lane: 'all'|'alerts'|'regular'='all') {
  let alerts=0;
  for (let i = 0; i < (replyId ? 1 : 40); i++) {
    const row = await tx(async c => {
      const value = (await c.query<OutgoingEvent>(
        `SELECT e.*,u.telegram_id,u.role AS recipient_role,u.allow_bot,u.bot_channel,u.bot_channel_update_id
         FROM outbox_events e JOIN users u ON u.id=e.recipient_id
         WHERE ($1::uuid IS NULL OR e.id=$1) AND ($2 OR e.event_type<>'SEARCH_ALERT') AND ($3 OR e.event_type='SEARCH_ALERT') AND
           ((e.state='PENDING' AND e.available_at<=clock_timestamp()) OR
            (e.state='PROCESSING' AND e.locked_until<=clock_timestamp()))
         ORDER BY (e.event_type='SEARCH_ALERT'),e.available_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
        [replyId ?? null,lane!=="regular" && !quiet(now??new Date()) && (lane==="alerts"||alerts<6),lane!=="alerts"],
      )).rows[0];
      if (!value) return null;
      const outgoing = await outboxMessage(c, value);
      if(value.event_type==='SEARCH_ALERT') alerts++;
      if (!outgoing.message) {
        if(value.event_type==='SEARCH_ALERT') await finishWatches(c,value.id,false);
        await c.query(
          "UPDATE outbox_events SET state='SKIPPED',last_error=$2,locked_until=NULL WHERE id=$1",
          [value.id, outgoing.reason],
        );
        return { skip: true } as const;
      }
      const locked = (await c.query<{ locked_until: string }>(
        "UPDATE outbox_events SET state='PROCESSING',locked_until=clock_timestamp()+interval '2 minutes' WHERE id=$1 RETURNING locked_until::text",
        [value.id],
      )).rows[0];
      return { ...value, ...outgoing, message: outgoing.message, lockedUntil: locked.locked_until, skip: false } as const;
    });
    if (!row) break;
    if (row.skip) continue;
    const result = await deliver(String(row.telegram_id), row.message).catch((): DeliveryResult =>
      ({ ok: false, error: "TELEGRAM_NETWORK" }));
    await tx(async c => {
      const attempts = row.attempts + 1;
      const permanent = result.status === 403 || result.status === 400 || attempts >= 20;
      const minutes = [1, 5, 15, 60][Math.min(attempts - 1, 3)];
      const delay = Math.max(result.retryAfter ?? 0, minutes * 60);
      const update = await c.query(
        `UPDATE outbox_events SET state=$3,attempts=$4,available_at=clock_timestamp()+$5*interval '1 second',
           locked_until=NULL,last_error=$6,sent_at=CASE WHEN $3='SENT' THEN now() ELSE sent_at END,
           telegram_message_id=$7 WHERE id=$1 AND state='PROCESSING' AND locked_until=$2::timestamptz`,
        [row.id, row.lockedUntil, result.ok ? "SENT" : permanent ? "FAILED" : "PENDING", attempts, delay,
          result.ok ? null : result.error ?? "TELEGRAM_ERROR", result.messageId ?? null],
      );
      if (!update.rowCount) return;
      if(row.event_type==='SEARCH_ALERT' && result.ok) await finishWatches(c,row.id,true);
      await c.query("INSERT INTO delivery_attempts(event_id,result) VALUES($1,$2)",
        [row.id, result.ok ? "OK" : String(result.error ?? result.status ?? "NETWORK_ERROR")]);
      if (!result.ok && result.status === 403) await c.query(
        "UPDATE users SET bot_channel='blocked' WHERE id=$1 AND bot_channel_update_id IS NOT DISTINCT FROM $2::bigint",
        [row.recipient_id, row.bot_channel_update_id],
      );
      if (!result.ok && permanent && !row.event_type.startsWith("SEARCH_") && (result.status !== 403 || row.recipient_role === "OWNER"))
        await issue(c, row.id, "NOTIFICATION_FAILED", "Служебное сообщение не доставлено. Проверьте канал связи", row.orderId);
    });
  }
}
export async function tick(
  options: { deliver?: Delivery; skipOutbox?: boolean; separateSearches?:boolean } = {},
) {
  const importsEnabled = await tx(async (c) => {
    const lock = (
      await c.query("SELECT pg_try_advisory_xact_lock(15012) AS acquired")
    ).rows[0].acquired;
    if (!lock) return;
    const previous = (
      await c.query(
        "SELECT last_run_at FROM jobs WHERE name='maintenance' FOR UPDATE",
      )
    ).rows[0];
    if (previous && Date.now() - previous.last_run_at.getTime() > 120000) {
      const owners = (await c.query("SELECT id FROM users WHERE role='OWNER'"))
        .rows;
      for (const owner of owners)
        await issue(
          c,
          owner.id,
          "WORKER_LAG",
          "Планировщик простаивал более 2 минут. Просроченные сроки обработаны по исходным обещаниям",
        );
    }
    await expireLeases(c);
    await processOrders(c);
    await retention(c);
    return (await c.query(
      `INSERT INTO jobs(name,last_run_at) VALUES('maintenance',clock_timestamp())
       ON CONFLICT(name) DO UPDATE SET last_run_at=clock_timestamp()
       RETURNING (SELECT chat_id IS NOT NULL FROM telegram_source) AS enabled`,
    )).rows[0].enabled as boolean;
  });
  await sweepOrphanMedia();
  if(!options.separateSearches) await tx(c=>scheduleSearches(c));
  if (!options.skipOutbox) await processOutbox(options.deliver,undefined,undefined,options.separateSearches?"regular":"all");
  return importsEnabled;
}
