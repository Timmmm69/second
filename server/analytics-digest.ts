import type { PoolClient } from "pg";
import { localDate, addDays, atLocal } from "./calendar.js";
import { salesFor } from "./analytics-data.js";

// One opt-in per owner. The date in the unique outbox key makes worker retries safe.
export async function queueDigest(c: PoolClient, now = new Date()) {
  const day = localDate(now);
  if (new Date(day).getUTCDay() !== 1 || now < atLocal(day, "09:00") || now >= atLocal(day, "21:00")) return;
  const week = Number(day.replaceAll("-", ""));
  const owners = (
    await c.query(
      `SELECT u.id FROM users u JOIN shop_digest d ON u.id=d.owner_id
    WHERE u.role='OWNER' AND u.allow_bot AND u.bot_channel='available'
    AND NOT EXISTS(SELECT FROM outbox_events e WHERE e.event_type='SHOP_WEEK' AND e.entity_version=$1 AND e.recipient_id=u.id)`,
      [week],
    )
  ).rows;
  if (!owners.length) return;
  const first = addDays(day, -7),
    last = addDays(day, -1);
  const start = atLocal(first, "00:00"),
    end = atLocal(day, "00:00");
  const { totals, refunds } = await salesFor(c, start, end);
  const { n } = (
    await c.query(
      `SELECT count(*)::int AS n FROM orders o JOIN users u ON u.id=o.user_id
    WHERE u.role='BUYER' AND o.created_at >= $1 AND o.created_at < $2`,
      [start, end],
    )
  ).rows[0];
  const text = [
    "Лучок · " + first + " — " + last,
    "Заявок за неделю: " + n,
    "Продано вещей: " + totals.count + " · чеков: " + totals.checks,
    "По известным ценам: " + (totals.value / 100).toFixed(2) + " BYN",
    "Возвращено после продажи: " + refunds.length,
    totals.missing
      ? "Есть пропуски цен. Проверьте чеки в аналитике."
      : "Сумма до возвратов, без автоматической сверки с кассой.",
  ].join("\n");
  for (const owner of owners)
    await c.query(
      `INSERT INTO outbox_events(entity_id,entity_version,event_type,recipient_id,message,payload)
    VALUES($1,$2,'SHOP_WEEK',$1,$3,$4) ON CONFLICT DO NOTHING`,
      [owner.id, week, text, { text }],
    );
}
