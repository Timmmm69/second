import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomInt } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { migrate } from "../server/migrate.js";
import { pool } from "../server/db.js";
import { importBatch } from "../server/telegram-import.js";
import { readItems } from "../server/catalog.js";

test("channel → durable album → ordinary private draft → checked publication", async t => {
  assert.match(process.env.DATABASE_URL ?? "", /_test$/);
  await migrate();
  // Other suites truncate users CASCADE, which also clears the singleton.
  await pool.query("INSERT INTO telegram_source DEFAULT VALUES ON CONFLICT DO NOTHING");
  const chat = { id: -1000000000000 - randomInt(10000000), type: "channel", username: "shop_test" };
  const previous = { ...config };
  config.mediaDir = await mkdtemp(path.join(tmpdir(), "telegram-photos-"));
  config.botToken = "77777:fake";
  config.webhookSecret = randomUUID();
  const app = await buildApp({ staticFiles: false });
  const source = "/api/owner/telegram-channel";
  const login = async (role: string) => String((await app.inject({
    method: "POST", url: "/api/auth/dev", payload: { role },
  })).headers["set-cookie"]).split(";")[0];
  const owner = await login("OWNER"), staff = await login("STAFF");
  const setting = async () => (await app.inject({ method: "GET", url: source, headers: { cookie: owner } })).json();
  const change = async (channel: string | null, cookie = owner) => app.inject({
    method: "PUT", url: source, headers: { cookie }, payload: { channel, generation: (await setting()).generation },
  });
  assert.equal((await setting()).chatId, null);
  t.after(async () => {
    await change(null);
    const ids = (await pool.query("DELETE FROM telegram_imports WHERE chat_id=$1 RETURNING item_id", [chat.id])).rows.map(r => r.item_id).filter(Boolean);
    for (const table of ["inventory_claim", "media_assets"]) await pool.query("DELETE FROM " + table + " WHERE item_id=ANY($1)", [ids]);
    await pool.query("DELETE FROM items WHERE id=ANY($1)", [ids]);
    await app.close();
    await pool.end();
    await rm(config.mediaDir, { recursive: true, force: true });
    Object.assign(config, previous);
  });
  const downloads: string[] = [];
  let allowed = false, failOnce = true;
  let unblock!: () => void, started!: () => void;
  const downloading = new Promise<void>(resolve => { started = resolve; });
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const api = (result: object) => Response.json({ ok: true, result });
    const body = JSON.parse(String(options.body ?? "{}"));
    if (url.endsWith("/getChat")) return api({ ...chat, title: "Канал" });
    if (url.endsWith("/getChatMember")) return api({ status: body.user_id === 77777 ? "administrator" : allowed ? "creator" : "member" });
    if (url.endsWith("/getFile")) return api({ file_path: "photos/" + body.file_id + ".jpg" });
    const file = url.split("/").at(-1)!.replace(".jpg", "");
    downloads.push(file);
    if (file === "2" && failOnce) { failOnce = false; throw new Error("offline"); }
    if (file === "5") { started(); await blocked; }
    if (file === "6") return new Response("invalid");
    const image = await sharp({ create: { width: 60 + Number(file), height: 80, channels: 3, background: "red" } }).jpeg().toBuffer();
    return new Response(new Uint8Array(image));
  });
  const post = (id: number, caption: string, album?: string, extra = {}) => ({
    chat, date: Math.floor(Date.now()/1000), message_id: id, caption, media_group_id: album,
    photo: [10, 100].map(width => ({ width, height: width, file_unique_id: "photo-" + id, file_id: width === 10 ? "small" : String(id) })),
    ...extra,
  });
  const send = async (channel_post: object, edited = false) => {
    const response = await app.inject({ method: "POST", url: "/api/telegram/webhook",
      headers: { "x-telegram-bot-api-secret-token": config.webhookSecret },
      payload: { update_id: randomInt(1000000000), [edited ? "edited_channel_post" : "channel_post"]: channel_post },
    });
    assert.equal(response.statusCode, 200, response.body);
  };
  const jobs = async () => (await pool.query("SELECT * FROM telegram_imports WHERE chat_id=$1 ORDER BY message_id", [chat.id])).rows;
  const due = async () => {
    await pool.query("UPDATE telegram_imports SET due_at=now() WHERE chat_id=$1 AND state='pending'", [chat.id]);
    await importBatch();
  };
  await send(post(99, "Рубашка"));
  assert.equal((await change("@shop_test", staff)).statusCode, 403);
  assert.equal((await change("@shop_test")).statusCode, 403);
  allowed = true;
  const connected = await change("@shop_test");
  assert.equal(connected.statusCode, 200, connected.body);
  assert.equal(connected.json().chatId, String(chat.id));
  await send(post(91, "Рубашка", undefined, { date: 1 }));
  await send(post(92, "Рубашка", undefined, { chat: { ...chat, id: -100123 } }));
  assert.equal((await jobs()).length, 0);
  const first = post(1, "Рубашка Zara, размер M, цена 85,50 BYN, ПОГ 51,5 см", "album");
  const second = post(2, "", "album");
  await send(second);
  await Promise.all([send(first), send(second), send(first)]);
  await importBatch();
  assert.deepEqual(downloads, []);
  assert.equal((await jobs())[0].parts.length, 2);
  await due();
  assert.deepEqual(downloads, ["1", "2"]);
  assert.equal((await jobs())[0].item_id, null);
  // A failed final INSERT must not lose the first photo or expose a partial draft.
  await pool.query(`CREATE FUNCTION reject_test_import() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test save failure'; END; $$;
    CREATE TRIGGER reject_test_import BEFORE INSERT ON items FOR EACH ROW EXECUTE PROCEDURE reject_test_import()`);
  try { await due(); }
  finally { await pool.query("DROP TRIGGER reject_test_import ON items; DROP FUNCTION reject_test_import()"); }
  assert.equal((await jobs())[0].item_id, null);
  await due();
  assert.deepEqual(downloads, ["1", "2", "2"]);
  const [job] = await jobs();
  assert.equal(job.state, "done");
  assert.deepEqual(job.parts, []);
  const id = job.item_id;
  const read = async () => (await readItems([id], true))[0]!;
  const item = await read();
  assert.equal(item.publication, "DRAFT");
  assert.equal(item.priceMinor, 8550);
  assert.deepEqual(item.measurements, { chest: 515 });
  assert.deepEqual(item.media.map(m => m.width), [61, 62]);
  assert.deepEqual(item.telegramSource, { url: "https://t.me/shop_test/1", incomplete: false });
  const visible = async () => (await app.inject({ method: "POST", url: "/api/catalog/availability", payload: { itemIds: [id] } })).json().availableIds;
  assert.deepEqual(await visible(), []);
  const mutate = (publish: boolean, payload: object) => app.inject({
    method: publish ? "POST" : "PATCH", url: "/api/staff/items/" + id + (publish ? "/publish" : ""),
    headers: { cookie: staff, "idempotency-key": randomUUID() }, payload,
  });
  assert.equal((await mutate(true, { version: item.version, checked: false })).statusCode, 422);
  const edit = await mutate(false, { title: "После проверки", version: item.version });
  assert.equal(edit.statusCode, 200, edit.body);
  await send(first);
  await send(post(3, "Платье", "album"));
  await due();
  assert.equal((await read()).title, "После проверки");
  const published = await mutate(true, { version: edit.json().version, checked: true });
  assert.equal(published.statusCode, 200, published.body);
  assert.deepEqual(await visible(), [id]);
  assert.ok(!("telegramSource" in (await readItems([id]))[0]!));
  await pool.query("INSERT INTO inventory_claim(item_id,owner_type,owner_id) VALUES($1,'RESERVATION',$2)", [id, randomUUID()]);
  await send(first);
  await send(post(1, "Другое название", "album"), true);
  await due();
  assert.equal((await read()).available, false);
  await pool.query("DELETE FROM inventory_claim WHERE item_id=$1", [id]);
  await pool.query("UPDATE items SET physical='SOLD' WHERE id=$1", [id]);
  await send(post(4, "Платье", "album"));
  await due();
  assert.equal((await read()).physical, "SOLD");
  assert.equal((await read()).media.length, 2);
  assert.equal((await jobs()).length, 1);
  await send(post(6, "Рубашка"));
  await send(post(7, "Рубашка"));
  await send(post(7, "Рубашка"));
  await send(post(8, "Дайджест, доставка от 100 BYN"));
  await due();
  assert.deepEqual((await jobs()).map(row => row.state), ["done", "done", "done", "skipped"]);
  assert.equal((await jobs())[1].incomplete, true);
  assert.deepEqual(downloads, ["1", "2", "2", "6", "7"]);
  await send(post(10, "", undefined, { text: "Сумка 30 BYN", photo: undefined, caption: undefined }));
  await due();
  const textDraft = (await jobs()).find(row => row.message_id === "10");
  assert.equal((await readItems([textDraft.item_id], true))[0]?.priceMinor, 3000);
  await send(post(5, "Сумка"));
  const running = importBatch();
  await downloading;
  const off = await change(null);
  assert.equal(off.statusCode, 200, off.body);
  unblock();
  await running;
  await send(post(9, "Рубашка"));
  assert.equal((await jobs()).find(row => row.message_id === "5")?.state, "cancelled");
  assert.equal((await jobs()).length, 6);
  assert.equal((await readdir(config.mediaDir)).length, 3);
  assert.equal((await read()).title, "После проверки");
});
