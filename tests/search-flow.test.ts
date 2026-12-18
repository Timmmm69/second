import sharp from "sharp";
import path from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { buildApp } from "../server/app.js";
import { pool, tx } from "../server/db.js";
import { config } from "../server/config.js";
import { migrate } from "../server/migrate.js";
import { scheduleSearches } from "../server/search-delivery.js";
import { processOutbox, type Delivery } from "../server/jobs.js";
import type { TelegramMessage } from "../server/telegram-messages.js";
import { parseSearch } from "../shared/search.js";

test("one buyer across bot, catalog, publication, outbox retries and release", async (t) => {
  assert.match(process.env.DATABASE_URL ?? "", /_test$/);
  assert.equal(config.botDeliveryMode, "dry-run");
  await migrate();
  config.webhookSecret = randomUUID();
  const app = await buildApp({ staticFiles: false });
  const login = async (role: string) => {
    const res = await app.inject({ method: "POST", url: "/api/auth/dev", payload: { role } });
    return { cookie: String(res.headers["set-cookie"]).split(";")[0], ...res.json().user };
  };
  const buyer = await login("BUYER"),
    other = await login("STAFF");
  const ids: string[] = [];
  const photo = randomUUID();
  const directory = path.join(config.mediaDir, photo);
  const user = buyer.id;
  // Keep a numeric suffix separate from the size so it cannot look like a phone number.
  const nonce = "test" + randomUUID().slice(0, 8);
  const previous = (await pool.query("SELECT bot_channel,bot_channel_update_id FROM users WHERE id=$1", [user]))
    .rows[0];
  await pool.query("UPDATE users SET bot_channel_update_id=NULL WHERE id=$1", [user]);
  t.after(async () => {
    await app.close();
    await pool.query("DELETE FROM saved_searches WHERE user_id=$1", [user]);
    await pool.query("DELETE FROM search_dialogs WHERE user_id=$1", [user]);
    await pool.query(
      "DELETE FROM delivery_attempts WHERE event_id IN (SELECT id FROM outbox_events WHERE recipient_id=$1 AND event_type LIKE 'SEARCH_%')",
      [user],
    );
    await pool.query("DELETE FROM outbox_events WHERE recipient_id=$1 AND event_type LIKE 'SEARCH_%'", [user]);
    await pool.query("DELETE FROM inventory_claim WHERE item_id=ANY($1)", [ids]);
    await pool.query("DELETE FROM media_assets WHERE id=$1", [photo]);
    await rm(directory, { recursive: true, force: true });
    await pool.query("DELETE FROM items WHERE id=ANY($1)", [ids]);
    await pool.query("UPDATE users SET bot_channel=$2,bot_channel_update_id=$3 WHERE id=$1", [
      user,
      previous.bot_channel,
      previous.bot_channel_update_id,
    ]);
    await pool.end();
  });
  const call = (method: "GET" | "POST" | "DELETE" | "PATCH", path = "", payload?: object, cookie = buyer.cookie) =>
    app.inject({ method, url: "/api/me/searches" + path, headers: { cookie }, payload });
  let update = randomInt(1000000000, 2000000000);
  const chat = { id: Number(buyer.telegramId), type: "private" },
    from = { id: chat.id };
  async function bot(text: string, callback = false) {
    const result = await app.inject({
      method: "POST",
      url: "/api/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": config.webhookSecret },
      payload: {
        update_id: ++update,
        ...(callback
          ? { callback_query: { id: "click", from, data: text, message: { chat } } }
          : { message: { chat, from, text } }),
      },
    });
    assert.equal(result.statusCode, 200, result.body);
    if (callback) assert.equal(result.json().method, "answerCallbackQuery");
    return (
      await pool.query("SELECT payload FROM outbox_events WHERE business_key=$1", ["telegram-update:" + update])
    ).rows[0]?.payload.reply;
  }
  const future = new Date(Date.now() + 2 * 86400000);
  future.setUTCHours(15, 1, 0, 0);
  const plan = () => tx((c) => scheduleSearches(c, future));
  const messages: TelegramMessage[] = [];
  async function flush(delivery?: Delivery) {
    const queued = await pool.query(
      "SELECT id FROM outbox_events WHERE recipient_id=$1 AND event_type='SEARCH_ALERT' AND state='PENDING'",
      [user],
    );
    for (const r of queued.rows)
      await processOutbox(
        delivery ??
          (async (_to, m) => {
            messages.push(m);
            return { ok: true };
          }),
        r.id,
        future,
      );
  }
  async function publish(size = "52") {
    const id = randomUUID();
    ids.push(id);
    await pool.query(
      "INSERT INTO items(id,title,sku,category,price_minor,attributes) VALUES($1,$2,$3,'outerwear',5500,$4)",
      [id, "Тренч " + nonce, id, { sizeSystem: "RU", sizeLabel: size }],
    );
    const result = await app.inject({
      method: "POST",
      url: "/api/staff/items/" + id + "/publish",
      headers: { cookie: other.cookie, "idempotency-key": randomUUID() },
      payload: { version: 1, checked: true },
    });
    assert.equal(result.statusCode, 200, result.body);
    return id;
  }
  const older = await publish();
  assert.equal((await call("POST", "", { criteria: {} })).statusCode, 422);
  assert.equal(await bot("Где мой заказ на тренч 52?"), undefined);
  assert.match((await bot("find", true)).text, /Какую вещь будем отслеживать/);
  const draft = await bot("тренч 52");
  const edit = draft.reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data?.startsWith("edit:"));
  const choices = await bot(edit.callback_data, true);
  const width = choices.reply_markup.inline_keyboard
    .flat()
    .find((b: any) => b.callback_data?.startsWith("waist:"));
  assert.match((await bot(width.callback_data, true)).text, /полуобхват 52 см/);
  const preview = await bot("тренч 52 " + nonce);
  assert.match(preview.text, /Размер 52/);
  assert.equal((await call("GET")).json().length, 0);
  const confirm = preview.reply_markup.inline_keyboard
    .flat()
    .find((b: any) => b.callback_data?.startsWith("save:")).callback_data;
  assert.match((await bot(confirm, true)).text, /Готово/);
  assert.match((await bot(confirm, true)).text, /устарела/);
  const s = (await call("GET")).json()[0];
  assert.equal(
    (await call("PATCH", "/" + s.id, { active: false, version: s.version }, other.cookie)).statusCode,
    409,
  );
  assert.ok((await call("POST", "", { criteria: s.criteria })).json().duplicate);
  const second = (await call("POST", "", { criteria: parseSearch("тренч " + nonce), frequency: "daily" })).json()
    .search;
  await pool.query("UPDATE items SET publication='HIDDEN' WHERE id=$1", [older]);
  await pool.query("UPDATE items SET publication='PUBLISHED',price_minor=6000 WHERE id=$1", [older]);
  await plan();
  await flush();
  assert.equal(messages.length, 0);
  const fresh = await publish();
  await mkdir(directory, { recursive: true });
  await sharp({ create: { width: 480, height: 640, channels: 3, background: "blue" } })
    .webp()
    .toFile(path.join(directory, "480.webp"));
  await pool.query(
    "INSERT INTO media_assets(id,item_id,original_key,checksum,mime,width,height,variants,role,position,state) VALUES($1,$2,'test','test','image/webp',480,640,'{}','FRONT',1,'READY')",
    [photo, fresh],
  );
  const catalog = await app.inject("/api/catalog?q=" + encodeURIComponent("тренч 52 " + nonce));
  assert.ok(catalog.json().items.some((i: any) => i.id === fresh));
  await plan();
  await app.inject({
    method: "PATCH",
    url: "/api/me/contact-preference",
    headers: { cookie: buyer.cookie },
    payload: { allowBot: false },
  });
  await flush();
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /55 руб/);
  const picture = await app.inject(new URL(messages[0].photo_file_id!).pathname);
  assert.equal(picture.statusCode, 200);
  assert.equal((await sharp(picture.rawPayload).metadata()).format, "jpeg");
  const button = messages[0].reply_markup.inline_keyboard[0][0];
  assert.ok("web_app" in button);
  const link = new URL(button.web_app.url).searchParams.get("launch")!;
  assert.match(link, /^notice_/);
  const open = (cookie: string) =>
    app.inject({
      method: "POST",
      url: "/api/me/search-links/" + link.slice(7),
      headers: { cookie },
      payload: { consent: false },
    });
  assert.deepEqual((await open(buyer.cookie)).json().ids, [fresh]);
  assert.equal((await open(other.cookie)).statusCode, 404);
  await plan();
  await flush();
  assert.equal(messages.length, 1);
  const sold = await publish();
  await plan();
  await flush(async () => ({ ok: false, status: 429, retryAfter: 120 }));
  const pending = (
    await pool.query(
      "SELECT * FROM outbox_events WHERE recipient_id=$1 AND event_type='SEARCH_ALERT' AND state='PENDING'",
      [user],
    )
  ).rows[0];
  assert.equal(pending.attempts, 1);
  await pool.query("UPDATE items SET physical='SOLD' WHERE id=$1", [sold]);
  await pool.query("UPDATE outbox_events SET available_at=now() WHERE id=$1", [pending.id]);
  await flush();
  assert.equal(messages.length, 1);
  await publish("48");
  await publish("48");
  await plan();
  await flush();
  assert.equal(messages.length, 2);
  assert.match(messages[1].text, /Подходящих вещей — 2/);
  await t.test("3.15/3.17/3.23 bot changes survive a second login, stale edits and duplicate saves", async () => {
    const device = await login("BUYER");
    assert.equal(device.id, user);
    const read = async () => (await call("GET", "", undefined, device.cookie)).json()
      .filter((entry: { id: string }) => entry.id === second.id);
    const [original] = await read();
    assert.deepEqual(original.criteria, second.criteria);
    assert.equal(original.frequency, "daily");
    await bot(`pause:${second.id}:${second.version}`, true);
    const [paused] = await read();
    assert.equal(paused.active, false);
    assert.equal(paused.version, second.version + 1);
    const stale = await call("PATCH", "/" + second.id, { version: second.version, frequency: "instant" });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, "STALE");
    const again = await call("POST", "", { criteria: second.criteria, frequency: "instant" }, device.cookie);
    assert.equal(again.json().duplicate, true);
    assert.equal(again.json().search.id, second.id);
    assert.equal(again.json().search.active, false);
    assert.equal(again.json().search.frequency, "daily");
    assert.deepEqual(await read(), [paused]);
    assert.equal((await call("GET")).json().length, 2);
    assert.equal((await call("DELETE", "/" + second.id, { version: paused.version })).statusCode, 200);
    assert.deepEqual(await read(), []);
  });
  await publish();
  await plan();
  const paused = (await call("PATCH", "/" + s.id, { version: s.version, active: false })).json().search;
  assert.equal(paused.active, false);
  await flush();
  await call("PATCH", "/" + s.id, {
    version: paused.version,
    active: true,
    criteria: parseSearch("тренч 48 " + nonce),
  });
  await plan();
  await flush();
  assert.equal(messages.length, 2);
  await pool.query("INSERT INTO inventory_claim(item_id,owner_type,owner_id) VALUES($1,'RESERVATION',$2)", [
    fresh,
    randomUUID(),
  ]);
  assert.equal((await call("POST", "", { itemId: fresh })).statusCode, 200);
  assert.equal((await call("POST", "", { itemId: sold })).statusCode, 409);
  await plan();
  await flush();
  assert.equal(messages.length, 2);
  await pool.query("DELETE FROM inventory_claim WHERE item_id=$1", [fresh]);
  await plan();
  await flush();
  await plan();
  await flush();
  assert.equal(messages.length, 3);
  assert.match(messages[2].text, /снова доступна/);
  assert.equal((await call("GET")).json().length, 1);
  const owner = await login("OWNER");
  const report = await app.inject({ url: "/api/owner/analytics", headers: { cookie: owner.cookie } });
  assert.equal(report.statusCode, 200, report.body);
  assert.ok(report.json().searches.sent >= 3);
  assert.equal(report.body.includes(nonce), false);
  await publish("48");
  await plan();
  await flush(async () => ({ ok: false, status: 403, error: "BOT_BLOCKED" }));
  assert.equal(
    (await pool.query("SELECT bot_channel FROM users WHERE id=$1", [user])).rows[0].bot_channel,
    "blocked",
  );
  assert.equal((await call("POST", "", { criteria: parseSearch("Nike") })).statusCode, 409);
});
