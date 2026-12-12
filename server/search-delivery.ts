import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { describe, matchesSearch, measurementNames } from "../shared/search.js";
import { productSize } from "../shared/catalog-attributes.js";
import { launchUrl } from "../shared/telegram-launch.js";
import { config } from "./config.js";
import { matchesRow } from "./searches.js";
import type { OutgoingEvent } from "./telegram-outbox.js";
import type { TelegramMessage } from "./telegram-messages.js";

const local = (date: Date) => new Date(date.getTime() + 3 * 3600000);
export function quiet(at: Date) {
  const hour = local(at).getUTCHours();
  return hour < 9 || hour >= 21;
}
export function dueAt(at: Date, daily: boolean) {
  const next = local(at);
  if (daily) {
    if (next.getUTCHours() >= 18) next.setUTCDate(next.getUTCDate() + 1);
    next.setUTCHours(18, 0, 0, 0);
  } else {
    next.setUTCSeconds(next.getUTCSeconds() + 60);
    if (next.getUTCHours() >= 21) next.setUTCHours(33, 0, 0, 0);
    if (next.getUTCHours() < 9) next.setUTCHours(9, 0, 0, 0);
  }
  return new Date(next.getTime() - 3 * 3600000);
}

export async function scheduleSearches(c: PoolClient, now = new Date()) {
  if (!(await c.query("SELECT pg_try_advisory_xact_lock(15015) ok")).rows[0].ok) return;
  await c.query("DELETE FROM search_dialogs WHERE expires_at<now()");
  // The message text is no longer needed after delivery. Keep only the private link's criteria.
  await c.query(`UPDATE outbox_events SET payload=payload-'reply' WHERE event_type='SEARCH_REPLY'
    AND state IN ('SENT','SKIPPED','FAILED') AND payload ? 'reply'`);
  const arrivals = (
    await c.query(
      `SELECT * FROM search_arrivals WHERE snapshot IS NOT NULL ORDER BY appeared_at LIMIT 50 FOR UPDATE`,
    )
  ).rows;
  if (arrivals.length) {
    const searches = (
      await c.query(`SELECT s.id,s.criteria,s.version FROM saved_searches s
      JOIN users u ON u.id=s.user_id WHERE active AND item_id IS NULL AND s.since<=(SELECT max(appeared_at) FROM search_arrivals WHERE snapshot IS NOT NULL) AND u.bot_channel='available'`)
    ).rows;
    for (const arrival of arrivals) {
      const hits = searches.filter((s) => matchesSearch(arrival.snapshot, s.criteria));
      if (hits.length)
        await c.query(
          `INSERT INTO search_hits(search_id,version,item_id,due)
        SELECT s.id,s.version,a.item_id,CASE WHEN s.frequency='daily' THEN $3::timestamptz ELSE $4::timestamptz END
        FROM search_arrivals a JOIN saved_searches s ON s.since<a.appeared_at
        WHERE a.item_id=$1 AND (s.id,s.version) IN (SELECT * FROM unnest($2::uuid[],$5::int[])) AND s.active ON CONFLICT DO NOTHING`,
          [
            arrival.item_id,
            hits.map((s) => s.id),
            dueAt(arrival.appeared_at, true),
            dueAt(arrival.appeared_at, false),
            hits.map((s) => s.version),
          ],
        );
      await c.query("UPDATE search_arrivals SET snapshot=NULL WHERE item_id=$1", [arrival.item_id]);
    }
  }
  await c.query(`UPDATE saved_searches s SET active=false,version=s.version+1 FROM items i
    WHERE s.item_id=i.id AND active AND (i.physical IN ('SOLD','WRITTEN_OFF') OR i.publication='ARCHIVED')`);
  if (quiet(now)) return;
  await c.query(
    `INSERT INTO search_hits(search_id,version,item_id,due)
    SELECT s.id,s.version,s.item_id,$1 FROM saved_searches s JOIN searchable_items i ON i.id=s.item_id
    JOIN users u ON s.user_id=u.id WHERE s.active AND u.bot_channel='available' ON CONFLICT DO NOTHING`,
    [now],
  );
  // Claim overlapping hits together at the earliest due time, once per buyer and item.
  const groups = await c.query(
    `SELECT s.user_id,array_agg(DISTINCT h.item_id) items
    FROM search_hits h JOIN saved_searches s ON s.id=h.search_id
    WHERE h.event_id IS NULL AND h.version=s.version AND s.active AND h.due<=$1
    GROUP BY s.user_id ORDER BY min(h.due) LIMIT 100`,
    [now],
  );
  for (const group of groups.rows) {
    const id = randomUUID();
    await c.query(
      `INSERT INTO outbox_events(id,entity_id,entity_version,event_type,recipient_id,message,payload,business_key)
      VALUES($1,$1,1,'SEARCH_ALERT',$2,'','{}','search:'||$1::uuid::text)`,
      [id, group.user_id],
    );
    await c.query(
      `UPDATE search_hits h SET event_id=$1 FROM saved_searches s
      WHERE h.search_id=s.id AND s.user_id=$2 AND h.event_id IS NULL AND h.item_id=ANY($3::uuid[]) AND h.version=s.version`,
      [id, group.user_id, group.items.slice(0, 500)],
    );
  }
  await c.query(
    "DELETE FROM search_hits h USING saved_searches s WHERE h.search_id=s.id AND h.version<>s.version AND h.event_id IS NULL",
  );
}

export async function alertMessage(c: PoolClient, row: OutgoingEvent): Promise<TelegramMessage | null> {
  const hits = (
    await c.query(
      `SELECT s.id search,s.version search_version,s.criteria,s.frequency,s.item_id watch,i.*,
    (SELECT id FROM media_assets WHERE item_id=i.id AND state='READY'
      ORDER BY position,created_at,id LIMIT 1) photo
    FROM search_hits h JOIN saved_searches s ON s.id=h.search_id AND s.version=h.version
    JOIN searchable_items i ON i.id=h.item_id
    WHERE h.event_id=$1 AND s.user_id=$2 AND s.active ORDER BY h.due,i.id`,
      [row.id, row.recipient_id],
    )
  ).rows.filter((h) => h.watch === h.id || matchesRow(h, h.criteria));
  const items = [...new Set<string>(hits.map((h) => h.id))];
  const searches = [...new Set<string>(hits.map((h) => h.search))];
  const first = hits[0];
  if (!first) return null;
  await c.query("UPDATE outbox_events SET payload=$2 WHERE id=$1", [row.id, { items, searches }]);
  const single = items.length === 1;
  const intro = first.watch
    ? "Вещь снова доступна!"
    : "Вы искали «" +
      describe(first.criteria).slice(0, 230) +
      "». " +
      (single ? "Есть совпадение!" : "Подходящих вещей — " + items.length + ".");
  const measurements = Object.keys(first.measurements);
  const key = measurements.find((k) => first.criteria[k]) ?? measurements.find((k) => measurementNames[k]);
  const details = [
    first.title,
    first.price_minor / 100 + " руб.",
    productSize(first.attributes),
    key && measurementNames[key] + " " + first.measurements[key] / 10 + " см",
  ]
    .filter(Boolean)
    .join(" · ");
  const keyboard: TelegramMessage["reply_markup"]["inline_keyboard"] = [
    [
      {
        text: single ? "Посмотреть вещь" : "Посмотреть подборку",
        web_app: { url: launchUrl(config.origin, "notice_" + row.id) },
      },
    ],
  ];
  if (!first.watch || searches.length > 1)
    keyboard.push([{ text: "Больше не ищу", callback_data: "end:" + row.id }]);
  return {
    text: [
      intro,
      details,
      first.has_defect ? "Дефект — " + first.defect_description.slice(0, 320) : "",
      single ? "Добавление в корзину не бронирует вещь." : "На фото первая вещь подборки.",
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1000),
    ...(first.photo ? { photo_file_id: new URL("/media/" + first.photo + "/480.jpg", config.origin).href } : {}),
    reply_markup: { inline_keyboard: keyboard },
  };
}

export async function finishWatches(c: PoolClient, event: string, sent: boolean) {
  // If the item was claimed again while queued, keep the watch for the next genuine release.
  if (sent)
    await c.query(
      `DELETE FROM saved_searches s USING search_hits h,outbox_events e
    WHERE s.id=h.search_id AND s.version=h.version AND s.item_id=h.item_id AND e.id=h.event_id AND e.id=$1
    AND (e.payload->'items') ? s.item_id::text`,
      [event],
    );
  await c.query(
    `DELETE FROM search_hits h USING saved_searches s WHERE h.event_id=$1 AND h.search_id=s.id AND s.item_id IS NOT NULL`,
    [event],
  );
}
