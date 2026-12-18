import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, mkdir, utimes } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { buildApp } from "../server/app.js";
import { pool } from "../server/db.js";
import { migrate } from "../server/migrate.js";
import { config } from "../server/config.js";
import { digest } from "../server/crypto.js";
import { sweepOrphanMedia } from "../server/media-maintenance.js";
import { processPhoto } from "../server/media.js";
import { processOutbox } from "../server/jobs.js";
let app: Awaited<ReturnType<typeof buildApp>>,
  owner: string,
  buyer: string,
  staff: string,
  buyerId: string,
  staffId: string;
const key = () => randomUUID();
const headers = (cookie: string) => ({ cookie, "idempotency-key": key() });
async function login(role: string) {
  const r = await app.inject({
    method: "POST",
    url: "/api/auth/dev",
    payload: { role },
  });
  assert.equal(r.statusCode, 200, r.body);
  return String(r.headers["set-cookie"]).split(";")[0];
}
before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /_test$/);
  await migrate();
  app = await buildApp({ staticFiles: false });
  app.addHook("onSend", async (req, _reply, payload) => {
    if (req.headers["x-test-drop-response"] === "1") req.raw.socket.destroy();
    return payload;
  });
  owner = await login("OWNER");
  buyer = await login("BUYER");
  staff = await login("STAFF");
  buyerId = (
    await app.inject({ url: "/api/auth/me", headers: { cookie: buyer } })
  ).json().user.id;
  staffId = (
    await app.inject({ url: "/api/auth/me", headers: { cookie: staff } })
  ).json().user.id;
});
after(async () => {
  await app.close();
  await pool.end();
});
test("B00 anonymous browse; protected routes deny anonymous and buyer admin", async () => {
  assert.equal((await app.inject("/api/catalog")).statusCode, 200);
  assert.equal((await app.inject("/api/auth/me")).json().user, null);
  assert.equal((await app.inject("/api/me/orders")).statusCode, 401);
  assert.equal(
    (
      await app.inject({
        url: "/api/owner/settings",
        headers: { cookie: buyer },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ url: "/api/staff/items", headers: { cookie: buyer } }))
      .statusCode,
    403,
  );
});
test("T19 signed replay stays tied to same session, other session rejected", async () => {
  config.botToken = "123:unit-only";
  const p = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id: 988877766, first_name: "Тест" }),
    query_id: key(),
  });
  const check = [...p]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  p.set(
    "hash",
    createHmac(
      "sha256",
      createHmac("sha256", "WebAppData").update(config.botToken).digest(),
    )
      .update(check)
      .digest("hex"),
  );
  const r = await app.inject({
    method: "POST",
    url: "/api/auth/telegram",
    payload: { initData: p.toString() },
  });
  assert.equal(r.statusCode, 200, r.body);
  const cookie = String(r.headers["set-cookie"]).split(";")[0];
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/telegram",
        headers: { cookie },
        payload: { initData: p.toString() },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/auth/telegram",
        payload: { initData: p.toString() },
      })
    ).statusCode,
    401,
  );
  const reordered = new URLSearchParams([...p.entries()].reverse()).toString();
  const duplicate = await app.inject({
    method: "POST",
    url: "/api/auth/telegram",
    payload: { initData: reordered },
  });
  assert.equal(
    duplicate.statusCode,
    401,
    "Equivalent parameter order must not create an independent session",
  );
});
test("CSRF wrong origin rejected, security headers allow Telegram embedding only", async () => {
  const r = await app.inject({
    method: "POST",
    url: "/api/auth/logout",
    headers: { cookie: buyer, origin: "https://other.invalid" },
  });
  assert.equal(r.statusCode, 403);
  const publicR = await app.inject("/api/settings");
  assert.match(
    String(publicR.headers["content-security-policy"]),
    /frame-ancestors.*web.telegram.org/,
  );
  assert.equal(publicR.headers["x-frame-options"], undefined);
  assert.equal(publicR.headers["cache-control"], "no-store");
});
test("D05 category validation, publish checklist and version conflicts", async () => {
  const data = {
    title: "Тестовая сумка <script>alert(1)</script>",
    category: "bags",
    priceMinor: 4567,
    storageLocation: "ТЕСТ",
    attributes: {
      color: "Тёмно-зелёный",
      material: "Ткань",
      care: "По ярлыку",
      manufacturer: "Тест",
      importer: "Тест",
      origin: "BY",
      documents: "Тестовый документ",
    },
  };
  const bad = await app.inject({
    method: "POST",
    url: "/api/staff/items",
    headers: headers(staff),
    payload: { ...data, category: "shoes" },
  });
  assert.equal(bad.statusCode, 422);
  const r = await app.inject({
    method: "POST",
    url: "/api/staff/items",
    headers: headers(staff),
    payload: data,
  });
  assert.equal(r.statusCode, 200, r.body);
  const i = r.json();
  const incomplete = await app.inject({
    method: "POST",
    url: `/api/staff/items/${i.id}/publish`,
    headers: headers(staff),
    payload: { version: i.version, checked: false },
  });
  assert.equal(incomplete.statusCode, 422, incomplete.body);
  const stale = await app.inject({
    method: "PATCH",
    url: `/api/staff/items/${i.id}`,
    headers: headers(staff),
    payload: { ...data, version: i.version + 1 },
  });
  assert.equal(stale.statusCode, 409);
});
test("a product can be created, edited and published with only title, category and price", async () => {
  const command = (method: "POST" | "PATCH", url: string, payload: object) =>
    app.inject({ method, url: "/api" + url, headers: headers(staff), payload });
  const data = { title: "Тестовая карточка без характеристик", category: "outerwear", priceMinor: 0 };
  for (const invalid of [{ ...data, title: " " }, { ...data, category: "" }, { ...data, priceMinor: undefined }]) {
    assert.equal((await command("POST", "/staff/items", invalid)).statusCode, 422);
  }
  const created = await command("POST", "/staff/items", data);
  assert.equal(created.statusCode, 200, created.body);
  const item = created.json();
  assert.ok(item.sku);
  assert.deepEqual(item.attributes, {});
  const patched = await command("PATCH", `/staff/items/${item.id}`, {
    ...data, version: item.version, attributes: { origin: "BY", material: "Хлопок" },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  const renamed = await command("PATCH", `/staff/items/${item.id}`, {
    ...data, title: "Исправленное название", version: patched.json().version,
  });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.deepEqual(renamed.json().attributes, { origin: "BY", material: "Хлопок" });
  const cleared = await command("PATCH", `/staff/items/${item.id}`, {
    ...data, version: renamed.json().version, attributes: {},
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  const published = await command("POST", `/staff/items/${item.id}/publish`, {
    version: cleared.json().version, checked: true,
  });
  assert.equal(published.statusCode, 200, published.body);
  const publicItem = (await app.inject(`/api/items/${item.id}`)).json();
  assert.equal(publicItem.available, true);
  assert.equal(publicItem.priceMinor, 0);
  assert.deepEqual(publicItem.attributes, {});
  assert.deepEqual(publicItem.media, []);
});
test("T25/T35 upload signature decode, EXIF stripped variants, retry dedup and private originals", async (t) => {
  const i = (
    await pool.query(
      "SELECT id FROM items WHERE category='bags' ORDER BY created_at DESC LIMIT 1",
    )
  ).rows[0];
  const image = await sharp({
    create: { width: 700, height: 900, channels: 3, background: "#c4b29b" },
  })
    .jpeg()
    .withMetadata({ exif: { IFD0: { Artist: "Private metadata" } } })
    .toBuffer();
  const boundary = "b" + key();
  const body = (bytes: Buffer) =>
    Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="itemId"\r\n\r\n${i.id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
  const send = (b: Buffer) =>
    app.inject({
      method: "POST",
      url: "/api/staff/media/uploads",
      headers: {
        ...headers(staff),
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: body(b),
    });
  const bad = await send(Buffer.from("<script>fake</script>"));
  assert.equal(bad.statusCode, 422, bad.body);
  const before = (await readdir(config.mediaDir)).sort();
  const oversized = await send(Buffer.alloc(15 * 1024 * 1024 + 1));
  assert.equal(oversized.statusCode, 413, oversized.body);
  assert.deepEqual((await readdir(config.mediaDir)).sort(), before);
  const itemId = i.id;
  i.id = key();
  const missingItem = await send(image);
  i.id = itemId;
  assert.equal(missingItem.statusCode, 404, missingItem.body);
  assert.deepEqual((await readdir(config.mediaDir)).sort(), before);
  const r = await send(image);
  assert.equal(r.statusCode, 200, r.body);
  const asset = r.json();
  assert.equal((await send(image)).json().id, asset.id);
  const clean = await sharp(
    await readFile(path.join(config.mediaDir, asset.original_key)),
  ).metadata();
  assert.equal(clean.exif, undefined);
  assert.equal(clean.format, "webp");
  for (const w of [240, 480, 960, 1600]) assert.ok(asset.variants[w]);
  assert.equal(
    (
      await app.inject({
        url: `/api/staff/media/${asset.id}/original`,
        headers: { cookie: buyer },
      })
    ).statusCode,
    403,
  );
  assert.equal((await app.inject(`/media/${asset.id}/480`)).statusCode, 403);
  const rotate = () => app.inject({
    method: "PATCH", url: `/api/staff/media/${asset.id}`,
    headers: headers(staff), payload: { rotation: 90 },
  });
  const rotated = await rotate();
  assert.equal(rotated.statusCode, 200, rotated.body);
  assert.equal(rotated.json().width, 900);
  assert.equal(rotated.json().height, 700);
  await pool.query(
    "INSERT INTO inventory_claim(item_id,owner_type,owner_id) VALUES($1,'CHECKOUT',$2)",
    [i.id, key()],
  );
  try {
    assert.equal((await rotate()).statusCode, 409);
  } finally {
    await pool.query("DELETE FROM inventory_claim WHERE item_id=$1", [i.id]);
  }
  const original = await app.inject({
    url: `/api/staff/media/${asset.id}/original`, headers: { cookie: staff },
  });
  assert.equal(original.statusCode, 200, original.body);
  assert.equal(original.headers["content-type"], "image/webp");
  assert.equal(original.headers["cache-control"], "no-store");
  assert.deepEqual(original.rawPayload, await readFile(path.join(config.mediaDir, asset.original_key)));
  const row = (
    await pool.query("SELECT version FROM items WHERE id=$1", [i.id])
  ).rows[0];
  const pub = await app.inject({
    method: "POST",
    url: `/api/staff/items/${i.id}/publish`,
    headers: headers(staff),
    payload: { version: row.version, checked: true },
  });
  assert.equal(pub.statusCode, 200, pub.body);
  const markDefect = (cookie: string) => app.inject({
    method: "PATCH", url: `/api/staff/media/${asset.id}`,
    headers: headers(cookie), payload: { role: "DEFECT" },
  });
  assert.equal((await markDefect(buyer)).statusCode, 403);
  assert.equal((await markDefect(staff)).statusCode, 200);
  const detail = await app.inject(`/api/items/${i.id}`);
  assert.equal(detail.json().media.find((m: { id: string }) => m.id === asset.id).role, "DEFECT");
  const publicPhoto = await app.inject(`/media/${asset.id}/480`);
  assert.equal(publicPhoto.statusCode, 200);
  assert.equal(publicPhoto.headers["cache-control"], "public, max-age=15");
  assert.equal(publicPhoto.headers["content-type"], "image/webp");
  assert.deepEqual(publicPhoto.rawPayload, await readFile(path.join(config.mediaDir, asset.id, "480.webp")));
  const photoPath = (width: number) => "/media/" + asset.id + "/" + width;
  const oldEtags = new Map<number, string>();
  const querySpy = t.mock.method(pool, "query");
  const revalidated = await app.inject({
    url: photoPath(480),
    headers: { cookie: buyer, "if-none-match": "W/" + String(publicPhoto.headers.etag) },
  });
  const queries = querySpy.mock.calls.map(call => String(call.arguments[0]));
  querySpy.mock.restore();
  assert.equal(queries.length, 1, "public photo must not validate the session");
  assert.match(queries[0], /FROM media_assets/);
  assert.equal(revalidated.statusCode, 304, revalidated.body);
  assert.equal(revalidated.rawPayload.length, 0);
  assert.equal(revalidated.headers.etag, publicPhoto.headers.etag);
  assert.equal(revalidated.headers["cache-control"], "public, max-age=15");
  assert.equal((await app.inject({
    url: photoPath(480),
    headers: { cookie: "session=invalid", "if-none-match": '"stale"' },
  })).statusCode, 200);
  for (const width of [240, 480, 960, 1600]) {
    const current = await app.inject(photoPath(width));
    assert.equal(current.statusCode, 200, current.body);
    assert.match(String(current.headers.etag), /^"[A-Za-z0-9_-]{43}"$/);
    oldEtags.set(width, String(current.headers.etag));
    const hit = await app.inject({
      url: photoPath(width),
      headers: { "if-none-match": '"unrelated", W/' + current.headers.etag },
    });
    assert.equal(hit.statusCode, 304, hit.body);
    assert.equal(hit.rawPayload.length, 0);
  }
  // Browsing many public photos must leave the same client's API access intact.
  const remoteAddress = "198.51.100.42";
  for (let i = 0; i < 250; i++) {
    const photo = await app.inject({
      url: photoPath(480), remoteAddress,
      headers: { "if-none-match": oldEtags.get(480)! },
    });
    assert.equal(photo.statusCode, 304, `public photo request ${i + 1}: ${photo.body}`);
  }
  for (const url of ["/api/auth/me", "/api/catalog"]) {
    const response = await app.inject({ url, remoteAddress });
    assert.equal(response.statusCode, 200, `${url} after photo requests: ${response.body}`);
  }
  assert.equal((await rotate()).statusCode, 200, "second rotation after publication");
  for (const width of [240, 480, 960, 1600]) {
    const updated = await app.inject({
      url: photoPath(width),
      headers: { "if-none-match": oldEtags.get(width)! },
    });
    assert.equal(updated.statusCode, 200, "rotation must invalidate all variants");
    assert.notEqual(updated.headers.etag, oldEtags.get(width));
  }
  for (const [column, value] of [["publication", "HIDDEN"], ["physical", "SOLD"]]) {
    await pool.query(`UPDATE items SET ${column}=$2 WHERE id=$1`, [i.id, value]);
    assert.equal((await app.inject(`/media/${asset.id}/480`)).statusCode, 403);
    assert.equal((await app.inject({ url: `/media/${asset.id}/480`, headers: { cookie: buyer } })).statusCode, 403);
    const privatePhoto = await app.inject({ url: `/media/${asset.id}/480`, headers: { cookie: staff } });
    assert.equal(privatePhoto.statusCode, 200);
    assert.equal(privatePhoto.headers["cache-control"], "private, no-store");
    assert.equal((await app.inject({
      url: photoPath(480),
      headers: { "if-none-match": "*" },
    })).statusCode, 403, "a private image must never respond 304 to an anonymous caller");
    const privateConditional = await app.inject({
      url: photoPath(480),
      headers: { cookie: staff, "if-none-match": "*" },
    });
    assert.equal(privateConditional.statusCode, 200);
    assert.equal(privateConditional.headers["cache-control"], "private, no-store");
    assert.equal(privateConditional.headers.etag, undefined);
    await pool.query("UPDATE items SET publication='PUBLISHED',physical='AVAILABLE' WHERE id=$1", [i.id]);
  }
  // An order owner retains private photo access without enabling conditional caching.
  const orderId = key();
  await pool.query(
    "INSERT INTO orders(id,user_id,method,total_minor,rule_snapshot,verify_by,cancel_by) VALUES($1,$2,'PICKUP',0,'{}',now(),now())",
    [orderId, buyerId],
  );
  await pool.query(
    "INSERT INTO order_lines(order_id,item_id,snapshot,price_minor) VALUES($1,$2,'{}',0)",
    [orderId, i.id],
  );
  try {
    await pool.query("UPDATE items SET publication='HIDDEN' WHERE id=$1", [i.id]);
    const orderedPhoto = await app.inject({
      url: photoPath(480),
      headers: { cookie: buyer, "if-none-match": "*" },
    });
    assert.equal(orderedPhoto.statusCode, 200);
    assert.equal(orderedPhoto.headers["cache-control"], "private, no-store");
    assert.equal(orderedPhoto.headers.etag, undefined);
    assert.equal((await app.inject({
      url: photoPath(480),
      headers: { "if-none-match": "*" },
    })).statusCode, 403);
  } finally {
    await pool.query("UPDATE items SET publication='PUBLISHED' WHERE id=$1", [i.id]);
    await pool.query("DELETE FROM order_lines WHERE order_id=$1", [orderId]);
    await pool.query("DELETE FROM orders WHERE id=$1", [orderId]);
  }
  for (const [filename, url, cookie] of [
    [path.join(asset.id, "480.webp"), `/media/${asset.id}/480`, ""],
    [asset.original_key, `/api/staff/media/${asset.id}/original`, staff],
  ]) {
    const file = path.join(config.mediaDir, filename);
    await rename(file, file + ".missing");
    try {
      const missing = await app.inject({ url, headers: { cookie } });
      assert.equal(missing.statusCode, 404, missing.body);
      assert.equal(missing.json().code, "MEDIA_MISSING");
      assert.equal(missing.headers["cache-control"], cookie ? "no-store" : "public, max-age=15");
    } finally {
      await rename(file + ".missing", file);
    }
  }
  assert.ok(!(await readdir(config.mediaDir)).some(name => name.includes("-stage-")));
});
test("upload and rotation share admission; overload is rejected before buffering or taking item locks", { timeout: 10000 }, async () => {
  const asset = (await pool.query("SELECT * FROM media_assets WHERE state='READY' LIMIT 1")).rows[0];
  const blocker = await pool.connect();
  const rotate = () => app.inject({
    method: "PATCH", url: `/api/staff/media/${asset.id}`,
    headers: headers(staff), payload: { rotation: 90 },
  });
  let pending: ReturnType<typeof rotate> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM items WHERE id=$1 FOR UPDATE", [asset.item_id]);
    pending = rotate();
    // Start injection and wait until this rotation has acquired admission, then waits on our row lock.
    const finished = Promise.resolve(pending);
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      waiting = !!(await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query='SELECT id FROM items WHERE id=$1 FOR UPDATE'")).rowCount;
      if (waiting) break;
      await setTimeout(10);
    }
    assert.ok(waiting, "rotation must be waiting for the fixture lock");
    const rejected = await Promise.all([
      rotate(), rotate(),
      app.inject({ method: "POST", url: "/api/staff/media/uploads", headers: headers(staff) }),
    ]);
    for (const r of rejected) {
      assert.equal(r.statusCode, 503, r.body);
      assert.equal(r.json().code, "IMAGE_BUSY");
    }
    await blocker.query("ROLLBACK");
    assert.equal((await finished).statusCode, 200);
    assert.equal((await rotate()).statusCode, 200, "admission is released after commit");
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    if (pending) await pending;
  }
});
test("B03 price, color and category filters return real items, invalid range 422", async () => {
  const catalog = "/api/catalog?category=bags&minPrice=4500&maxPrice=4600";
  const r = await app.inject(catalog + "&color=" + encodeURIComponent("ТЁМНО-ЗЕЛЁНЫЙ"));
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().items.some((item: { attributes: { color: string } }) => item.attributes.color === "Тёмно-зелёный"));
  assert.equal(
    (await app.inject("/api/catalog?minPrice=500&maxPrice=100")).statusCode,
    422,
  );
  const legacy = await app.inject(catalog + "&measurement=width&minMeasure=250&minHeight=100");
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.deepEqual(legacy.json().items, (await app.inject(catalog)).json().items);
});
test("B07/B10 server draft encryption, selection persistence, phone request webhook verified identity", async () => {
  const i = (await pool.query("SELECT id FROM items LIMIT 1")).rows[0];
  const r = await app.inject({
    method: "PUT",
    url: "/api/me/selection",
    headers: headers(buyer),
    payload: { itemIds: [i.id] },
  });
  assert.equal(r.statusCode, 200, r.body);
  const stale = await app.inject({
    method: "PUT", url: "/api/me/selection", headers: headers(buyer),
    payload: { itemIds: [], expected: [] },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, "SELECTION_CHANGED");
  assert.equal(
    (
      await app.inject({ url: "/api/me/selection", headers: { cookie: buyer } })
    ).json().itemIds[0],
    i.id,
  );
  const meta = (await app.inject({ url: "/api/me/checkout-draft", headers: { cookie: buyer } })).json();
  const draft = {
    draftToken: meta.draftToken, draftRevision: meta.draftRevision + 1,
    phone: "+375291234567",
    fullName: "Тестовые Данные",
    method: "PICKUP",
  };
  assert.equal(
    (
      await app.inject({
        method: "PATCH",
        url: "/api/me/checkout-draft",
        headers: headers(buyer),
        payload: draft,
      })
    ).statusCode,
    200,
  );
  const db = (
    await pool.query("SELECT value_enc FROM checkout_drafts WHERE user_id=$1", [
      buyerId,
    ])
  ).rows[0];
  assert.ok(!db.value_enc.includes(draft.phone));
  assert.equal(
    (
      await app.inject({
        url: "/api/me/checkout-draft",
        headers: { cookie: buyer },
      })
    ).json().phone,
    draft.phone,
  );
  config.webhookSecret = "local-test-secret";
  const update = {
    update_id: 12333,
    message: {
      chat: { type: "private", id: 990000001 },
      from: { id: 990000001 },
      contact: { user_id: 990000001, phone_number: "+375291111111" },
    },
  };
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/telegram/webhook",
        payload: update,
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/telegram/webhook",
        headers: { "x-telegram-bot-api-secret-token": config.webhookSecret },
        payload: update,
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({ url: "/api/me/contact", headers: { cookie: buyer } })
    ).json().phone,
    "+375291111111",
  );
});
test("Telegram replies are transactional, private and independent of opt-in", async () => {
  const telegramId = 9_900_000_000 + randomBytes(4).readUInt32BE();
  const start = telegramId * 10;
  config.webhookSecret = "local-test-secret";
  config.botUsername = "luchok_test_bot";
  const push = (update_id: number, text: string, type = "private") => app.inject({
    method: "POST", url: "/api/telegram/webhook",
    remoteAddress: "192.0.2.10",
    headers: { "x-telegram-bot-api-secret-token": config.webhookSecret },
    payload: { update_id, message: { chat: { type, id: telegramId }, from: { id: telegramId }, text } },
  });
  const initial = await Promise.all([push(start, "/start@luchok_test_bot"), push(start, "/start@luchok_test_bot")]);
  for (const response of initial) assert.equal(response.statusCode, 200, response.body);
  for (const [offset, text, type] of [
    [1, "/start", "private"], [2, "Личное сообщение", "private"],
    [3, "Другой текст", "private"], [4, "/help", "group"],
    [5, "/orders", "private"], [6, "/help@foreign_bot", "private"],
  ] as const) assert.equal((await push(start + offset, text, type)).statusCode, 200);
  const user = (await pool.query("SELECT * FROM users WHERE telegram_id=$1", [telegramId])).rows[0];
  assert.equal(user.allow_bot, false);
  assert.equal(user.role, "BUYER");
  assert.equal(user.telegram_verified_at, null);
  assert.equal(user.bot_channel, "available");
  const replies = (await pool.query(
    "SELECT id,event_type,message FROM outbox_events WHERE recipient_id=$1 ORDER BY event_type", [user.id],
  )).rows;
  assert.deepEqual(replies.map(r => r.event_type), ["BOT_REPLY_AUTO", "BOT_REPLY_ORDERS", "BOT_REPLY_WELCOME_FIRST"]);
  assert(replies.every(r => r.message === ""));
  let sends = 0;
  const deliver = async (chatId: string, message: { text: string }) => {
    sends++;
    assert.equal(chatId, String(telegramId));
    assert.match(message.text, /Привет из «Лучка»/);
    return { ok: true, messageId: 723 };
  };
  const welcome = replies[2].id;
  await Promise.all([processOutbox(deliver, welcome), processOutbox(deliver, welcome)]);
  assert.equal(sends, 1);
  const sent = (await pool.query("SELECT state,telegram_message_id FROM outbox_events WHERE id=$1", [welcome])).rows[0];
  assert.deepEqual(sent, { state: "SENT", telegram_message_id: "723" });
  const orders = replies[1].id;
  await pool.query(
    "UPDATE outbox_events SET state='PROCESSING',locked_until=now()-interval '1 second' WHERE id=$1", [orders],
  );
  await processOutbox(async (_chat, message) => {
    assert.match(message.text, /Все ваши заявки/);
    return { ok: true, messageId: 724 };
  }, orders);
  assert.deepEqual(
    (await pool.query("SELECT state,telegram_message_id FROM outbox_events WHERE id=$1", [orders])).rows[0],
    { state: "SENT", telegram_message_id: "724" },
  );
  await pool.query("UPDATE users SET bot_last_start_at=now()-interval '31 seconds' WHERE id=$1", [user.id]);
  assert.equal((await push(start + 7, "/start")).statusCode, 200);
  assert.equal((await pool.query(
    "SELECT count(*)::int AS count FROM outbox_events WHERE recipient_id=$1 AND event_type='BOT_REPLY_WELCOME_RETURN'", [user.id],
  )).rows[0].count, 1);
});
test("Telegram command cooldown coalesces concurrent repeats without renewing the window", async () => {
  const telegramId = 19_900_000_000 + randomBytes(4).readUInt32BE() * 2;
  const start = telegramId * 10;
  config.webhookSecret = "local-test-secret";
  config.botUsername = "luchok_test_bot";
  const push = async (offset: number, text: string, senderId = telegramId) => {
    const response = await app.inject({
      method: "POST", url: "/api/telegram/webhook", remoteAddress: "192.0.2.12",
      headers: { "x-telegram-bot-api-secret-token": config.webhookSecret },
      payload: {
        update_id: start + offset,
        message: { chat: { type: "private", id: senderId }, from: { id: senderId }, text },
      },
    });
    assert.equal(response.statusCode, 200, response.body);
  };
  await Promise.all([push(0, "/orders"), push(1, "/ORDERS@luchok_test_bot")]);
  const user = (await pool.query("SELECT id FROM users WHERE telegram_id=$1", [telegramId])).rows[0];
  const queued = async (event: string, userId = user.id) => (await pool.query(
    "SELECT id,business_key FROM outbox_events WHERE recipient_id=$1 AND event_type=$2 ORDER BY business_key",
    [userId, `BOT_REPLY_${event}`],
  )).rows;
  assert.equal((await queued("ORDERS")).length, 1);

  await push(2, "/help");
  await push(3, "/orders", telegramId + 1);
  const other = (await pool.query("SELECT id FROM users WHERE telegram_id=$1", [telegramId + 1])).rows[0];
  assert.equal((await queued("HELP")).length, 1);
  assert.equal((await queued("ORDERS", other.id)).length, 1);

  const ageOrders = async (seconds: number) => (await pool.query(
    `UPDATE telegram_command_cooldowns SET accepted_at=clock_timestamp()-make_interval(secs => $2)
     WHERE user_id=$1 AND command='orders' RETURNING accepted_at::text AS at`, [user.id, seconds],
  )).rows[0].at;
  const at = await ageOrders(20);
  await push(4, "/orders");
  assert.equal((await queued("ORDERS")).length, 1);
  assert.equal((await pool.query(
    "SELECT accepted_at::text AS at FROM telegram_command_cooldowns WHERE user_id=$1 AND command='orders'", [user.id],
  )).rows[0].at, at);
  await ageOrders(31);
  // Even the repeat that was suppressed must not turn into a fresh command on redelivery.
  await Promise.all([push(0, "/orders"), push(1, "/ORDERS@luchok_test_bot"), push(4, "/orders")]);
  assert.equal((await queued("ORDERS")).length, 1);
  await push(5, "/orders");
  const orders = await queued("ORDERS");
  assert.equal(orders.length, 2);
  assert.equal(orders[1].business_key, `telegram-update:${start + 5}`);
  const delivered: string[] = [];
  for (const order of orders) await processOutbox(async (chatId, message) => {
    assert.equal(chatId, String(telegramId));
    assert.match(message.text, /Все ваши заявки/);
    delivered.push(order.id);
    return { ok: true, messageId: 730 + delivered.length };
  }, order.id);
  assert.deepEqual(delivered, orders.map(order => order.id));

  await push(6, "/start");
  await pool.query("UPDATE users SET bot_last_start_at=now()-interval '20 seconds' WHERE id=$1", [user.id]);
  await push(7, "/start");
  assert.equal((await queued("WELCOME_RETURN")).length, 0);
  for (const offset of [8, 9]) {
    await pool.query("UPDATE users SET bot_last_start_at=now()-interval '31 seconds' WHERE id=$1", [user.id]);
    await push(offset, "/start");
  }
  assert.equal((await queued("WELCOME_FIRST")).length, 1);
  assert.equal((await queued("WELCOME_RETURN")).length, 2);

  await push(10, "Вопрос");
  await push(11, "Ещё вопрос");
  assert.equal((await queued("AUTO")).length, 1);
  await pool.query("UPDATE users SET bot_last_auto_reply_at=now()-interval '11 minutes' WHERE id=$1", [user.id]);
  await push(12, "Новый вопрос");
  assert.equal((await queued("AUTO")).length, 2);

  const commercialEvent = `INSERT INTO outbox_events(entity_id,entity_version,event_type,recipient_id,message)
                           VALUES($1,1,'ORDER_CREATED',$2,'test') ON CONFLICT DO NOTHING RETURNING id`;
  const entityId = key();
  assert.equal((await pool.query(commercialEvent, [entityId, user.id])).rowCount, 1);
  assert.equal((await pool.query(commercialEvent, [entityId, user.id])).rowCount, 0);
});
test("Telegram confirms channel availability before opt-in and blocking preserves preference", async t => {
  const oldToken = config.botToken;
  config.botToken = "99008888:synthetic-test";
  t.after(() => { config.botToken = oldToken; });
  const telegramId = 990000001;
  const start = 9_000_000_000 + randomBytes(4).readUInt32BE();
  await pool.query(
    "UPDATE users SET allow_bot=false,bot_channel='unknown',bot_channel_update_id=NULL,bot_preference_at=NULL WHERE id=$1",
    [buyerId],
  );
  const remoteAddress = "192.0.2.11";
  const preference = () => app.inject({ url: "/api/me/contact-preference", remoteAddress, headers: { cookie: buyer } });
  const choose = (allowBot: boolean) => app.inject({
    method: "PATCH", url: "/api/me/contact-preference", remoteAddress, headers: headers(buyer), payload: { allowBot },
  });
  const push = (payload: unknown) => app.inject({
    method: "POST", url: "/api/telegram/webhook", remoteAddress,
    headers: { "x-telegram-bot-api-secret-token": config.webhookSecret }, payload: payload as object,
  });
  assert.equal((await choose(true)).json().code, "BOT_ACCESS_PENDING");
  const chat = { id: telegramId, type: "private" };
  const from = { id: telegramId };
  assert.equal((await push({
    update_id: start, message: { chat, from, write_access_allowed: {} },
  })).statusCode, 200);
  assert.equal((await preference()).json().allowBot, false);
  assert.equal((await choose(true)).statusCode, 200);
  assert.equal((await preference()).json().allowBot, true);
  assert.equal((await push({
    update_id: start + 1,
    my_chat_member: { chat, from, new_chat_member: { user: { id: 99008888 }, status: "kicked" } },
  })).statusCode, 200);
  assert.equal((await preference()).json().channel, "blocked");
  assert.equal((await preference()).json().allowBot, true);
  assert.equal((await choose(true)).json().code, "BOT_BLOCKED");
  assert.equal((await choose(false)).statusCode, 200);
  assert.equal((await preference()).json().allowBot, false);
});
test("O08 owner can enable both manual carriers without contract or payment details", async () => {
  const s = (
    await app.inject({ url: "/api/owner/settings", headers: { cookie: owner } })
  ).json();
  s.carriers = { BELPOST: { enabled: true }, EUROPOST: { enabled: true } };
  s.acceptingOrders = false;
  const r = await app.inject({
    method: "PATCH",
    url: "/api/owner/settings",
    headers: headers(owner),
    payload: s,
  });
  assert.equal(r.statusCode, 200, r.body);
  const pub = (await app.inject("/api/settings")).json();
  for (const method of ["BELPOST", "EUROPOST"]) {
    assert.equal(pub.carriers[method].enabled, true);
    assert.equal(pub.carriers[method].contract, undefined);
  }
  const options = (await app.inject("/api/delivery/options")).json().options;
  assert.ok(options.every((option: { enabled: boolean }) => option.enabled === pub.acceptingOrders));
});
test("T07 real HTTP disconnect after COMMIT restores exactly one order by original key", async () => {
  const fixture = (
    await pool.query(
      "INSERT INTO items(sku,title,category,price_minor,publication,physical) VALUES($1,'Тест потери ответа','tops',2500,'PUBLISHED','AVAILABLE') RETURNING id,version",
      ["HTTP-" + key()],
    )
  ).rows[0];
  await pool.query(
    "UPDATE store_settings SET value=jsonb_set(value,'{acceptingOrders}','true') WHERE id=true",
  );
  const { version: settingsVersion } = (await app.inject("/api/settings")).json();
  const operation = key(),
    body = {
      items: [fixture],
      settingsVersion,
      method: "PICKUP",
      phone: "+375291234567",
      termsAccepted: true,
    };
  const duplicates = await app.inject({
    method: "POST",
    url: "/api/orders",
    headers: headers(buyer),
    payload: { ...body, items: [fixture, fixture] },
  });
  assert.equal(duplicates.statusCode, 422, duplicates.body);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  await assert.rejects(
    fetch(address + "/api/orders", {
      method: "POST",
      headers: {
        cookie: buyer,
        "content-type": "application/json",
        "idempotency-key": operation,
        "x-test-drop-response": "1",
      },
      body: JSON.stringify(body),
    }),
  );
  const restored = await app.inject({
    url: "/api/operations/" + operation,
    headers: { cookie: buyer },
  });
  assert.equal(restored.statusCode, 200, restored.body);
  const repeated = await app.inject({
    method: "POST",
    url: "/api/orders",
    headers: { cookie: buyer, "idempotency-key": operation },
    payload: body,
  });
  assert.equal(repeated.json().id, restored.json().id);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM order_lines WHERE item_id=$1",
        [fixture.id],
      )
    ).rows[0].n,
    1,
  );
});
test("A02 bulk hiding never silently hides part; repeated command is idempotent", async () => {
  const itemIds: string[] = [];
  for (let n = 0; n < 2; n++)
    itemIds.push(
      (
        await pool.query(
          "INSERT INTO items(sku,title,category,price_minor,publication,physical) VALUES($1,'Тест массового снятия','tops',1000,'PUBLISHED','AVAILABLE') RETURNING id",
          ["BULK-" + key()],
        )
      ).rows[0].id,
    );
  const lease = (
    await app.inject({
      method: "POST",
      url: "/api/checkout/leases",
      headers: headers(buyer),
      payload: { itemIds: [itemIds[0]] },
    })
  ).json();
  const items = (
    await pool.query("SELECT id,version FROM items WHERE id=ANY($1::uuid[])", [
      itemIds,
    ])
  ).rows;
  const blocked = await app.inject({
    method: "POST",
    url: "/api/staff/items/bulk-hide",
    headers: headers(staff),
    payload: { items, confirmed: true },
  });
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM items WHERE id=ANY($1::uuid[]) AND publication='PUBLISHED'",
        [itemIds],
      )
    ).rows[0].n,
    2,
  );
  const releaseKey = key();
  for (let attempt = 0; attempt < 2; attempt++)
    assert.equal(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/checkout/leases/" + lease.id,
          headers: { cookie: buyer, "idempotency-key": releaseKey },
        })
      ).statusCode,
      200,
    );
  const operation = key();
  const first = await app.inject({
    method: "POST",
    url: "/api/staff/items/bulk-hide",
    headers: { cookie: staff, "idempotency-key": operation },
    payload: { items, confirmed: true },
  });
  assert.equal(first.statusCode, 200, first.body);
  const repeat = await app.inject({
    method: "POST",
    url: "/api/staff/items/bulk-hide",
    headers: { cookie: staff, "idempotency-key": operation },
    payload: { items, confirmed: true },
  });
  assert.deepEqual(repeat.json(), first.json());
});
test("A04 moving a photo to cover shifts all positions with no duplicate ordering", async () => {
  const i = (
    await pool.query(
      "SELECT id FROM items WHERE category='bags' ORDER BY created_at DESC LIMIT 1",
    )
  ).rows[0];
  const original = (
    await pool.query("SELECT * FROM media_assets WHERE item_id=$1 LIMIT 1", [
      i.id,
    ])
  ).rows[0];
  const id = key();
  await pool.query(
    "INSERT INTO media_assets(id,item_id,original_key,checksum,mime,width,height,variants,position) VALUES($1,$2,$3,$4,$5,20,20,$6,1)",
    [
      id,
      i.id,
      original.original_key,
      "reorder-test",
      "image/webp",
      original.variants,
    ],
  );
  const r = await app.inject({
    method: "PATCH",
    url: "/api/staff/media/" + id,
    headers: headers(staff),
    payload: { position: 0 },
  });
  assert.equal(r.statusCode, 200, r.body);
  const photos = (
    await pool.query(
      "SELECT id,position FROM media_assets WHERE item_id=$1 ORDER BY position",
      [i.id],
    )
  ).rows;
  assert.equal(photos[0].id, id);
  assert.deepEqual(
    photos.map((p) => p.position),
    [0, 1],
  );
});
test("D16 orphan photo sweep preserves referenced and fresh files, removes only old unreferenced UUID directory", async () => {
  const stale = key(),
    fresh = key();
  const old = new Date(Date.now() - 172800000);
  for (const id of [stale, fresh])
    await mkdir(path.join(config.mediaDir, id), { recursive: true });
  await utimes(path.join(config.mediaDir, stale), old, old);
  const referenced = (await pool.query("SELECT id FROM media_assets LIMIT 1"))
    .rows[0];
  await utimes(path.join(config.mediaDir, referenced.id), old, old);
  const result = await sweepOrphanMedia(true);
  assert.ok(result.removed >= 1);
  await assert.rejects(() =>
    readFile(path.join(config.mediaDir, stale, "missing")),
  );
  const { stat } = await import("node:fs/promises");
  await assert.rejects(() => stat(path.join(config.mediaDir, stale)));
  assert.ok((await stat(path.join(config.mediaDir, fresh))).isDirectory());
  assert.ok(
    (await stat(path.join(config.mediaDir, referenced.id))).isDirectory(),
  );
});
test("A03 create and edit commands recover their exact result after retry, changed body is rejected", async () => {
  const body = {
    title: "Тест идемпотентного редактора",
    category: "tops",
    priceMinor: 1100,
    attributes: {},
    measurements: {},
    storageLocation: "Тест",
  };
  const operation = key();
  const create = () =>
    app.inject({
      method: "POST",
      url: "/api/staff/items",
      headers: { cookie: staff, "idempotency-key": operation },
      payload: body,
    });
  const first = await create(),
    second = await create();
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(second.json(), first.json());
  const item = first.json(),
    editKey = key(),
    change = { ...body, title: body.title + " 2", version: item.version };
  const save = () =>
    app.inject({
      method: "PATCH",
      url: "/api/staff/items/" + item.id,
      headers: { cookie: staff, "idempotency-key": editKey },
      payload: change,
    });
  const saved = await save();
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual((await save()).json(), saved.json());
  assert.equal(
    (
      await app.inject({
        method: "PATCH",
        url: "/api/staff/items/" + item.id,
        headers: { cookie: staff, "idempotency-key": editKey },
        payload: { ...change, priceMinor: 999 },
      })
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/staff/items",
        headers: headers(staff),
        payload: { ...body, physical: "SOLD" },
      })
    ).statusCode,
    422,
  );
});
test("A17 operational issue assignment is real, protected and replayable", async () => {
  const issue = (
    await pool.query(
      "INSERT INTO operation_issues(entity_id,kind,message) VALUES($1,'WORKER_LAG','Тестовая проблема') RETURNING id",
      [key()],
    )
  ).rows[0];
  const operation = key();
  const run = () =>
    app.inject({
      method: "POST",
      url: "/api/staff/issues/" + issue.id + "/assign",
      headers: { cookie: staff, "idempotency-key": operation },
      payload: {},
    });
  const first = await run();
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().assigned, true);
  assert.deepEqual((await run()).json(), first.json());
  assert.equal(
    (
      await pool.query("SELECT assigned_to FROM operation_issues WHERE id=$1", [
        issue.id,
      ])
    ).rows[0].assigned_to,
    staffId,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/staff/issues/" + issue.id + "/assign",
        headers: headers(buyer),
        payload: {},
      })
    ).statusCode,
    403,
  );
});
test("T21 current staff session revoked immediately and invite bound to exact Telegram ID", async () => {
  const wrong = (
    await app.inject({
      method: "POST",
      url: "/api/owner/staff/invites",
      headers: headers(owner),
      payload: { telegramId: "555555555", role: "STAFF" },
    })
  ).json();
  const accept = await app.inject({
    method: "POST",
    url: "/api/me/staff-invite",
    headers: headers(buyer),
    payload: { token: wrong.token },
  });
  assert.equal(accept.statusCode, 403);
  const r = await app.inject({
    method: "DELETE",
    url: "/api/owner/staff/" + staffId,
    headers: headers(owner),
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(
    (await app.inject({ url: "/api/staff/items", headers: { cookie: staff } }))
      .statusCode,
    401,
  );
});
test("private session hashes and media processing pixel limits", async () => {
  const token = randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
    [digest(token), buyerId],
  );
  assert.equal(
    (
      await app.inject({
        url: "/api/auth/me",
        headers: { cookie: "session=" + token },
      })
    ).json().user.id,
    buyerId,
  );
  const dir = await mkdtemp(path.join(os.tmpdir(), "photo-test-"));
  try {
    await assert.rejects(() => processPhoto(Buffer.from("fake"), dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("event summary exposes only unread state for the current user and latest 200 events", async () => {
  const ids: string[] = [];
  const cookies: string[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const user = (await pool.query(
        "INSERT INTO users(telegram_id) VALUES($1) RETURNING id",
        [20_000_000_000 + randomBytes(4).readUInt32BE()],
      )).rows[0];
      ids.push(user.id);
      const token = randomBytes(32).toString("hex");
      await pool.query(
        "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [digest(token), user.id],
      );
      cookies.push("session=" + token);
    }
    const event = (await pool.query(
      "INSERT INTO user_events(user_id,type,message) VALUES($1,'TEST','private message') RETURNING id", [ids[0]],
    )).rows[0];
    const summary = async (cookie: string) => {
      const response = await app.inject({ url: "/api/me/events?summary=1", headers: { cookie } });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const read = async (cookie: string) => {
      const response = await app.inject({ method: "POST", url: `/api/me/events/${event.id}/read`, headers: headers(cookie) });
      assert.equal(response.statusCode, 200, response.body);
    };
    assert.equal((await app.inject("/api/me/events?summary=1")).statusCode, 401);
    assert.deepEqual(await summary(cookies[0]), { unread: true });
    assert.deepEqual(await summary(cookies[1]), { unread: false });
    await read(cookies[1]);
    assert.deepEqual(await summary(cookies[0]), { unread: true });
    await read(cookies[0]);
    assert.deepEqual(await summary(cookies[0]), { unread: false });
    await pool.query(
      "UPDATE user_events SET read_at=NULL,created_at=now()-interval '1 day' WHERE id=$1", [event.id],
    );
    await pool.query(
      "INSERT INTO user_events(user_id,type,message,read_at,created_at) SELECT $1,'TEST','private',now(),now() FROM generate_series(1,200)", [ids[0]],
    );
    assert.deepEqual(await summary(cookies[0]), { unread: false });
  } finally {
    for (const id of ids) {
      await pool.query("DELETE FROM user_events WHERE user_id=$1", [id]);
      await pool.query("DELETE FROM sessions WHERE user_id=$1", [id]);
      await pool.query("DELETE FROM users WHERE id=$1", [id]);
    }
  }
});
