import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { buildApp } from "../server/app.js";
import { readItems } from "../server/catalog.js";
import { coalescePublicReads } from "../server/public-read.js";
import { pool } from "../server/db.js";
import { migrate } from "../server/migrate.js";

let app: Awaited<ReturnType<typeof buildApp>>, cookie: string;
const marker = randomUUID(), itemIds = Array.from({ length: 42 }, () => randomUUID());
const mediaIds = Array.from({ length: 4 }, () => randomUUID());
before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /_test$/);
  await migrate();
  app = await buildApp({ staticFiles: false });
  const login = await app.inject({ method: "POST", url: "/api/auth/dev", payload: { role: "STAFF" } });
  assert.equal(login.statusCode, 200, login.body);
  cookie = String(login.headers["set-cookie"]).split(";")[0];
  await pool.query(
    `INSERT INTO items(id,sku,title,category,price_minor,publication,physical,has_defect,defect_description,storage_location,created_at)
     SELECT id, $2||n, $2||n, 'accessories', n*100, CASE WHEN n=42 THEN 'HIDDEN' ELSE 'PUBLISHED' END,
       'AVAILABLE', n=1, CASE WHEN n=1 THEN 'Затяжка' ELSE '' END, 'Полка', now()+n*interval '1 second'
     FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id,n)`,
    [itemIds, marker],
  );
  // Insert out of display order; equal positions must retain created_at ordering.
  for (const [i, position, created, state, variants] of [
    [0, 2, 1, "READY", { "480": "/last.webp", "240": "/small.webp" }],
    [1, 1, 2, "READY", { "240": "/fallback.webp" }],
    [2, 1, 1, "READY", { "480": "/first.webp" }],
    [3, 0, 0, "DELETED", { "480": "/excluded.webp" }],
  ] as const) {
    await pool.query(
      `INSERT INTO media_assets(id,item_id,original_key,checksum,mime,width,height,variants,role,position,state,created_at)
       VALUES($1,$2,'test','test','image/webp',480,640,$3,'FRONT',$4,$5,'2026-01-01'::timestamptz+$6*interval '1 second')`,
      [mediaIds[i], itemIds[0], variants, position, state, created],
    );
  }
  // Another item's photo must never leak into this item's media array.
  await pool.query(
    "INSERT INTO media_assets(item_id,original_key,checksum,mime,width,height,variants) VALUES($1,'other','test','image/webp',240,320,'{}')",
    [itemIds[1]],
  );
});
after(async () => {
  await pool.query("DELETE FROM media_assets WHERE item_id=ANY($1::uuid[])", [itemIds]);
  await pool.query("DELETE FROM items WHERE id=ANY($1::uuid[])", [itemIds]);
  await app.close();
  await pool.end();
});

test("readItems batches real SQL, preserves response/media/order and reads current availability", async (t) => {
  const spy = t.mock.method(pool, "query"); // Calls the real PostgreSQL driver.
  const requested = [itemIds[2], itemIds[0], randomUUID(), itemIds[0]];
  const items = await readItems(requested);
  assert.equal(spy.mock.callCount(), 2);
  assert.deepEqual(items.map(i => i!.id), [itemIds[2], itemIds[0], itemIds[0]]);
  assert.deepEqual(items[0]!.media, []);
  assert.deepEqual(JSON.parse(JSON.stringify(items[1])), {
    id: itemIds[0], sku: marker + "1", title: marker + "1", description: "", category: "accessories", categories: ["accessories"],
    priceMinor: 100, publication: "PUBLISHED", version: 1, hasDefect: true,
    defectDescription: "Затяжка", attributes: {}, measurements: {}, available: true,
    media: [
      { id: mediaIds[2], width: 480, height: 640, variants: { "480": "/first.webp" }, role: "FRONT", position: 1, url: "/first.webp" },
      { id: mediaIds[1], width: 480, height: 640, variants: { "240": "/fallback.webp" }, role: "FRONT", position: 1, url: "/fallback.webp" },
      { id: mediaIds[0], width: 480, height: 640, variants: { "480": "/last.webp", "240": "/small.webp" }, role: "FRONT", position: 2, url: "/last.webp" },
    ],
  });
  spy.mock.resetCalls();
  assert.deepEqual(await readItems([]), []);
  assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(await readItems([randomUUID()]), []);
  assert.equal(spy.mock.callCount(), 1);
  await pool.query("UPDATE items SET physical='INSPECTION' WHERE id=$1", [itemIds[0]]);
  assert.equal((await readItems([itemIds[0]]))[0]!.available, false);
  await pool.query("UPDATE items SET physical='AVAILABLE' WHERE id=$1", [itemIds[0]]);
});

test("catalog pagination/filters and staff visibility use one item and one media query", async (t) => {
  const spy = t.mock.method(pool, "query");
  async function list(url: string, staff = false) {
    spy.mock.resetCalls();
    const response = await app.inject({ url, headers: staff ? { cookie } : {} });
    assert.equal(response.statusCode, 200, response.body);
    const queries = spy.mock.calls.map(call => String(call.arguments[0]));
    assert.equal(queries.filter(sql => /FROM (?:items|searchable_items|item_stock) i\b/.test(sql)).length, 1);
    assert.equal(queries.filter(sql => /FROM media_assets\b/.test(sql)).length, 1);
    return response.json();
  }
  const page = await list(`/api/catalog?q=${marker}&sort=price_asc`);
  assert.deepEqual(page.items.map((i: any) => i.id), itemIds.slice(0, 40));
  assert.equal(page.nextCursor, Buffer.from("40").toString("base64url"));
  assert.equal(page.items[0].hasDefect, true);
  assert.deepEqual(page.items[0].media.map((m: any) => m.id), [mediaIds[2], mediaIds[1], mediaIds[0]]);
  assert.equal(page.items[0].physical, undefined);
  assert.equal(page.items[0].storageLocation, undefined);
  const next = await list(`/api/catalog?q=${marker}&sort=price_asc&cursor=${page.nextCursor}`);
  assert.deepEqual(next.items.map((i: any) => i.id), [itemIds[40]]);
  assert.equal(next.nextCursor, null);
  const compact = await list(`/api/catalog?q=${marker}&sort=price_asc&limit=16`);
  assert.deepEqual(compact.items.map((i: any) => i.id), itemIds.slice(0, 16));
  const compactNext = await list(`/api/catalog?q=${marker}&sort=price_asc&limit=16&cursor=${compact.nextCursor}`);
  assert.deepEqual(compactNext.items.map((i: any) => i.id), itemIds.slice(16, 32));
  const filtered = await list(`/api/catalog?q=${marker}&category=accessories&minPrice=200&maxPrice=300&sort=price_desc`);
  assert.deepEqual(filtered.items.map((i: any) => i.id), [itemIds[2], itemIds[1]]);
  const staff = await list(`/api/staff/items?q=${marker}`, true);
  assert.deepEqual(staff.items.map((i: any) => i.id), [...itemIds].reverse());
  assert.equal(staff.items[0].publication, "HIDDEN");
  assert.equal(staff.items[0].available, false);
  assert.equal(staff.items[0].physical, "AVAILABLE");
  assert.equal(staff.items[0].storageLocation, "Полка");
  const last = staff.items.at(-1);
  assert.deepEqual(last, { ...page.items[0], description: "", physical: "AVAILABLE", storageLocation: "Полка" });
  const hidden = await list(`/api/staff/items?q=${marker}&state=HIDDEN`, true);
  assert.deepEqual(hidden.items.map((i: any) => i.id), [itemIds[41]]);
  await pool.query("UPDATE items SET attributes=$2 WHERE id=$1", [
    itemIds[0], { sizeSystem: "INT", sizeLabel: "XL" },
  ]);
  const sized = await list(`/api/catalog?q=${marker}&sizeLabel=xl`);
  assert.deepEqual(sized.items.map((i: any) => i.id), [itemIds[0]]);
  await pool.query("UPDATE items SET attributes=$2 WHERE id=$1", [
    itemIds[1], { brand: marker, material: "Хлопок", sizeSystem: "INT", sizeLabel: "M" },
  ]);
  await pool.query("UPDATE items SET attributes=$2 WHERE id=$1", [
    itemIds[41], { brand: marker + "-hidden" },
  ]);
  const multiple = await list(`/api/catalog?q=${marker}&sizeLabel=xl&sizeLabel=m&sort=price_asc`);
  assert.deepEqual(multiple.items.map((i: any) => i.id), itemIds.slice(0, 2));
  const intersected = await list(`/api/catalog?q=${marker}&sizeLabel=XL&sizeLabel=M&brand=${marker}`);
  assert.deepEqual(intersected.items.map((i: any) => i.id), [itemIds[1]]);
  const options = await app.inject("/api/catalog/options");
  assert.equal(options.statusCode, 200, options.body);
  assert.ok(options.json().brand.includes(marker));
  assert.ok(!options.json().brand.includes(marker + "-hidden"));
});

test("public catalog count uses the full matching set without loading media", async (t) => {
  const spy = t.mock.method(pool, "query");
  const count = async (query: string) => {
    spy.mock.resetCalls();
    const response = await app.inject(`/api/catalog/count?${query}`);
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(!spy.mock.calls.some(call => String(call.arguments[0]).includes("media_assets")));
    return response.json();
  };
  assert.deepEqual(await count(`q=${marker}&limit=16&sort=price_asc`), { count: 41 });
  assert.deepEqual(await count(`q=${marker}&category=accessories&minPrice=200&maxPrice=300`), { count: 2 });
  assert.deepEqual(await count(`ids=${[itemIds[0], itemIds[41]].join(",")}`), { count: 1 });
  for (const query of ["minPrice=-1", "minPrice=300&maxPrice=200", "criteria=%7Binvalid", "ids=invalid"]) {
    const list = await app.inject(`/api/catalog?${query}`);
    const total = await app.inject(`/api/catalog/count?${query}`);
    assert.equal(list.statusCode, 422);
    assert.equal(total.statusCode, 422);
  }
  assert.equal((await app.inject("/api/staff/items")).statusCode, 401);
});

test("each public reference shares one SQL read per burst, never a response across bursts", async (t) => {
  const spy = t.mock.method(pool, "query");
  for (const path of ["/api/categories", "/api/settings", "/api/catalog/options"]) {
    spy.mock.resetCalls();
    const replies = await Promise.all(Array.from({ length: 5 }, () => app.inject(path)));
    assert.equal(spy.mock.callCount(), 1, path);
    for (const reply of replies) {
      assert.equal(reply.statusCode, 200);
      assert.equal(reply.body, replies[0].body);
      assert.equal(reply.headers["cache-control"], "no-store");
    }
    assert.equal(new Set(replies.map(r => r.headers["x-request-id"])).size, replies.length);
    await app.inject(path);
    assert.equal(spy.mock.callCount(), 2, path);
  }
});

test("queued public reads share one checkout across turns and release it after a failed query", async () => {
  const held = await Promise.all(Array.from({ length: pool.options.max }, () => pool.connect()));
  try {
    const ahead = pool.query("SELECT 1");
    assert.equal(pool.waitingCount, 1);
    let calls = 0;
    const read = coalescePublicReads(async db => {
      calls++;
      assert.notEqual(db, pool);
      await db.query("SELECT 1/0");
    });
    const first = read();
    assert.equal(pool.waitingCount, 2);
    await setImmediate();
    assert.equal(read(), first);
    assert.equal(pool.waitingCount, 2);
    held.pop()!.release();
    await ahead;
    await assert.rejects(first, { code: "22012" });
    assert.equal(calls, 1);
    assert.equal(pool.waitingCount, 0);
    await pool.query("SELECT 1");
  } finally {
    for (const client of held) client.release();
  }
});

test("a failed checkout clears the public read group for a retry", async t => {
  t.mock.getter(pool, "waitingCount", () => 1);
  const checkout = t.mock.method(pool, "connect", async () => { throw new Error("checkout failed"); });
  const read = coalescePublicReads(async () => "ok");
  await assert.rejects(read(), /checkout failed/);
  checkout.mock.restore();
  assert.equal(await read(), "ok");
});

test("a socket error discards the checked-out connection and removes the listener", async t => {
  const release = t.mock.fn();
  const client = Object.assign(new EventEmitter(), { release });
  t.mock.getter(pool, "waitingCount", () => 1);
  t.mock.method(pool, "connect", async () => client);
  const read = coalescePublicReads(async () => {
    const error = new Error("connection lost");
    client.emit("error", error);
    throw error;
  });
  await assert.rejects(read(), /connection lost/);
  assert.equal(client.listenerCount("error"), 0);
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[true]]);
});

test("later reads never join an older snapshot or retain a rejected query", async () => {
  let release!: (value: number) => void;
  const delayed = new Promise<number>(resolve => { release = resolve; });
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  const read = coalescePublicReads(async () => {
    calls++;
    if (calls === 1) {
      started();
      return delayed;
    }
    if (calls === 3) throw new Error("database unavailable");
    return calls;
  });
  const old = read();
  await reading;
  const fresh = read();
  assert.notEqual(fresh, old);
  assert.equal(await fresh, 2);
  release(1);
  assert.equal(await old, 1);
  await assert.rejects(read(), /database unavailable/);
  assert.equal(await read(), 4);
});

test("public reads with a staff cookie skip session SQL without changing private access", async (t) => {
  const spy = t.mock.method(pool, "query");
  const id = itemIds[0];
  for (const path of ["categories", "settings", "catalog/options", "catalog/count", "catalog?ids=" + id, "items/" + id, "catalog/availability"]) {
    const response = await app.inject({
      url: "/api/" + path, headers: { cookie },
      ...(path === "catalog/availability" ? { method: "POST" as const, payload: { itemIds: [id] } } : {}),
    });
    assert.equal(response.statusCode, 200, path);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.doesNotMatch(response.body, /"storageLocation"|"telegramSource"|"inspectionId"/);
  }
  const sessions = () => spy.mock.calls.filter(call => /FROM sessions\b/.test(String(call.arguments[0]))).length;
  assert.equal(sessions(), 0);
  const privateUrl = "/api/staff/items/" + id;
  const staff = await app.inject({ url: privateUrl, headers: { cookie } });
  assert.equal(staff.json().storageLocation, "Полка");
  assert.equal(sessions(), 1);
  assert.equal((await app.inject({ url: privateUrl, headers: { cookie: "session=invalid" } })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/owner/categories", headers: { cookie } })).statusCode, 403);
  assert.equal((await app.inject({
    method: "POST", url: "/api/catalog/availability", headers: { cookie, origin: "https://other.invalid" },
    payload: { itemIds: [id] },
  })).statusCode, 403);
});

test("SQL count and pagination respect extra categories, inclusive prices and the shared matcher", async (t) => {
  const ids = itemIds.slice(0, 5);
  await pool.query("UPDATE items SET extra_categories=ARRAY['tops','bags'] WHERE id=ANY($1)", [ids]);
  try {
    const spy = t.mock.method(pool, "query");
    const query = "ids=" + ids.join(",") + "&category=bags&category=shirts&minPrice=200&maxPrice=400";
    const count = await app.inject("/api/catalog/count?" + query);
    assert.deepEqual(count.json(), { count: 3 });
    assert.equal(spy.mock.callCount(), 1);
    assert.match(String(spy.mock.calls[0].arguments[0]), /SELECT count\(\*\)/i);
    const url = "/api/catalog?" + query + "&limit=2&sort=price_desc";
    const first = (await app.inject(url)).json();
    assert.deepEqual(first.items.map((i: { id: string }) => i.id), [ids[3], ids[2]]);
    const last = (await app.inject(url + "&cursor=" + first.nextCursor)).json();
    assert.deepEqual(last.items.map((i: { id: string }) => i.id), [ids[1]]);
    assert.equal(last.nextCursor, null);
    // Neither an OR of bounds nor a comma decimal can use the single-bound SQL shortcut.
    for (const criteria of [{ minPrice: ["2", "4"] }, { minPrice: ["1,99"] }, { minPrice: ["2"], text: [marker] }]) {
      const params = new URLSearchParams({ ids: ids.join(","), criteria: JSON.stringify(criteria) });
      assert.deepEqual((await app.inject("/api/catalog/count?" + params)).json(), { count: 4 });
    }
  } finally {
    await pool.query("UPDATE items SET extra_categories='{}' WHERE id=ANY($1)", [ids]);
  }
});

test("public reads see only committed changes to stock, price and publication", async () => {
  const id = randomUUID();
  await pool.query("INSERT INTO items(id,sku,title,category,price_minor,publication,physical,quantity) VALUES($1,$2,'Тест','tops',100,'PUBLISHED','AVAILABLE',1)", [id, id]);
  const c = await pool.connect();
  const check = async (expected: number) => {
    const filter = "?ids=" + id + "&minPrice=100";
    const [count, page, stock] = await Promise.all([
      app.inject("/api/catalog/count" + filter), app.inject("/api/catalog" + filter),
      app.inject({ method: "POST", url: "/api/catalog/availability", payload: { itemIds: [id] } }),
    ]);
    assert.equal(count.json().count, expected);
    assert.equal(page.json().items.length, expected);
    assert.deepEqual(stock.json().availableIds, expected ? [id] : []);
  };
  try {
    await c.query("BEGIN");
    await c.query("UPDATE items SET quantity=0 WHERE id=$1", [id]);
    await check(1);
    await c.query("COMMIT");
    await check(0);
    await c.query("UPDATE items SET quantity=2,price_minor=299 WHERE id=$1", [id]);
    await check(1);
    const item = (await app.inject("/api/items/" + id)).json();
    assert.deepEqual([item.quantity, item.priceMinor], [2, 299]);
    await c.query("UPDATE items SET publication='HIDDEN' WHERE id=$1", [id]);
    await check(0);
    await c.query("DELETE FROM items WHERE id=$1", [id]);
    assert.equal((await app.inject("/api/items/" + id)).statusCode, 404);
  } finally {
    await c.query("ROLLBACK");
    c.release();
    await pool.query("DELETE FROM items WHERE id=$1", [id]);
  }
});

test("staff can reach records beyond the first 300 and request just their covers", async () => {
  const extra = randomUUID();
  await pool.query(`INSERT INTO items(sku,title,category,price_minor,created_at)
    SELECT $1||n,$1||n,'tops',100,now()+n*interval '1 second' FROM generate_series(1,301) n`, [extra]);
  try {
    const list = async (query: string) => (await app.inject({
      url: "/api/staff/items?covers=1&q=" + query, headers: { cookie },
    })).json();
    const first = await list(extra);
    assert.equal(first.items.length, 300);
    const last = await list(extra + "&offset=" + first.nextOffset);
    assert.deepEqual(last.items.map((item: { sku: string }) => item.sku), [extra + "1"]);
    assert.equal(last.nextOffset, undefined);
    assert.deepEqual((await list(marker)).items.at(-1).media.map((m: { id: string }) => m.id), [mediaIds[2]]);
  } finally {
    await pool.query("DELETE FROM items WHERE sku LIKE $1", [extra + "%"]);
  }
});

test("one shuffle covers every available item across pages and survives filtering", async () => {
  async function list(query: string) {
    const response = await app.inject("/api/catalog?" + query);
    assert.equal(response.statusCode, 200, response.body);
    const { items, nextCursor } = response.json();
    return { ids: items.map((item: { id: string }) => item.id) as string[], nextCursor };
  }
  const query = `ids=${itemIds.join(",")}&sort=random&seed=123&limit=16`;
  const first = await list(query);
  const second = await list(query + "&cursor=" + first.nextCursor);
  const third = await list(query + "&cursor=" + second.nextCursor);
  const all = [...first.ids, ...second.ids, ...third.ids];
  assert.equal(third.nextCursor, null);
  assert.deepEqual([...all].sort(), itemIds.slice(0, 41).sort());
  assert.deepEqual(await list(query), first);
  assert.notDeepEqual((await list(query.replace("seed=123", "seed=456"))).ids, first.ids);
  const filtered = await list(`q=${marker}&maxPrice=2000&sort=random&seed=123`);
  const underLimit = new Set<string>(itemIds.slice(0, 20));
  assert.deepEqual(filtered.ids, all.filter(id => underLimit.has(id)));
  assert.deepEqual((await list(`q=${marker}&sort=new&limit=16`)).ids, itemIds.slice(25, 41).reverse());
});

test("centimeter and combined sizes appear in catalog options and match filters", async () => {
  await pool.query("UPDATE items SET attributes=$2 WHERE id=$1", [
    itemIds[2], { sizeSystem: "CM", sizeLabel: "110,5" },
  ]);
  await pool.query("UPDATE items SET attributes=$2 WHERE id=$1", [
    itemIds[3], { sizeSystem: "INT", sizeLabel: "S/M" },
  ]);
  const options = await app.inject("/api/catalog/options");
  assert.equal(options.statusCode, 200, options.body);
  assert.ok(options.json().sizeLabel.includes("на 110,5 см"));
  assert.ok(options.json().sizeLabel.includes("S/M"));
  for (const [label, id] of [["на 110,5 см", itemIds[2]], ["s / m", itemIds[3]]]) {
    const query = new URLSearchParams({ q: marker, sizeLabel: label });
    const response = await app.inject(`/api/catalog?${query}`);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().items.map((item: { id: string }) => item.id), [id]);
  }
});

test("2.03/2.04 multiple categories intersect with audience and unisex expansion", async () => {
  const samples = [
    [itemIds[0], "accessories", "Женское"],
    [itemIds[1], "accessories", "Унисекс"],
    [itemIds[2], "tops", "Мужское"],
    [itemIds[3], "trousers", "Детское"],
    [itemIds[4], "bags", "Питомцы"],
  ] as const;
  for (const [id, category, audience] of samples)
    await pool.query(
      "UPDATE items SET category=$2,attributes=attributes || jsonb_build_object('audience',$3::text) WHERE id=$1",
      [id, category, audience],
    );
  async function filtered(query: string) {
    const response = await app.inject("/api/catalog?q=" + marker + "&sort=price_asc&" + query);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().items.map((item: any) => item.id);
  }
  assert.deepEqual(await filtered("audience=Женское"), [itemIds[0], itemIds[1]]);
  assert.deepEqual(await filtered("audience=Мужское"), [itemIds[1], itemIds[2]]);
  assert.deepEqual(await filtered("audience=Унисекс"), [itemIds[1]]);
  assert.deepEqual(await filtered("audience=Детское"), [itemIds[3]]);
  assert.deepEqual(await filtered("audience=Питомцы"), [itemIds[4]]);
  assert.deepEqual(
    await filtered("category=accessories&category=tops&audience=Женское&audience=Мужское"),
    [itemIds[0], itemIds[1], itemIds[2]],
  );
  assert.deepEqual(await filtered("category=trousers&category=bags"), [itemIds[3], itemIds[4]]);
  assert.deepEqual(await filtered("audience=Детское&audience=Питомцы"), [itemIds[3], itemIds[4]]);
  await pool.query("UPDATE items SET extra_categories=ARRAY['tops','bags'] WHERE id=$1", [itemIds[1]]);
  assert.deepEqual(await filtered("category=bags&audience=Женское"), [itemIds[1]]);
  assert.deepEqual(await filtered("category=accessories&category=tops&audience=Мужское"), [itemIds[1], itemIds[2]]);
  assert.deepEqual(await filtered("category=tops&audience=Детское"), []);
});

test("2.11/2.16 live facets deduplicate labels, discard hidden stock and round-trip every size system", async () => {
  const samples = [
    ["W", "31", "W 31"], ["EU", "43", "43 (EU)"], ["US", "9", "9 (US)"],
    [undefined, "48", "48 (старая маркировка)"], ["RU", "48", "48"], ["INT", "s / m", "S/M"],
  ] as const;
  for (const [index, [sizeSystem, sizeLabel]] of samples.entries()) {
    await pool.query("UPDATE items SET attributes=$2 WHERE id=$1", [itemIds[index + 10], {
      sizeSystem, sizeLabel, brand: index % 2 ? marker : marker.toUpperCase(),
      color: index % 2 ? "#ABCDEF" : "abcdef",
    }]);
  }
  await pool.query("UPDATE items SET attributes=$2 WHERE id=$1", [itemIds[41], { brand: marker + "-hidden" }]);
  const options = (await app.inject("/api/catalog/options")).json();
  assert.deepEqual(options.brand.map((b: string) => b.toLowerCase()).filter((b: string) => b.startsWith(marker)), [marker]);
  assert.equal(options.color.some((c: string) => /^#?abcdef$/i.test(c)), false);
  for (const [index, [, , label]] of samples.entries()) {
    assert.ok(options.sizeLabel.includes(label), label);
    const query = new URLSearchParams({ brand: marker, sizeLabel: label });
    const r = await app.inject("/api/catalog?" + query);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().items.map((i: { id: string }) => i.id), [itemIds[index + 10]], label);
  }
});

test("description is editable and omitted from catalog lists; availability is batched", async (t) => {
  const id = itemIds[0];
  const description = "Описание вещи.\nХорошее состояние.";
  const edit = await app.inject({
    method: "PATCH", url: "/api/staff/items/" + id,
    headers: { cookie, "idempotency-key": randomUUID() },
    payload: { title: marker + "1", category: "accessories", priceMinor: 100, version: 1, description },
  });
  assert.equal(edit.statusCode, 200, edit.body);
  assert.equal(edit.json().description, description);
  const detail = await app.inject("/api/items/" + id);
  assert.equal(detail.json().description, description);
  const catalog = await app.inject("/api/catalog?q=" + marker + "&sort=price_asc");
  assert.equal(catalog.statusCode, 200, catalog.body);
  assert.equal(catalog.json().items.find((item: any) => item.id === id).description, undefined);
  const spy = t.mock.method(pool, "query");
  const check = await app.inject({ method: "POST", url: "/api/catalog/availability", payload: { itemIds: [id, itemIds[41]] } });
  assert.equal(check.statusCode, 200, check.body);
  assert.deepEqual(check.json().availableIds, [id]);
  assert.equal(spy.mock.calls.filter(call => String(call.arguments[0]).includes("FROM searchable_items i WHERE i.id=ANY")).length, 1);
  spy.mock.restore();
  assert.equal((await app.inject({
    method: "PATCH", url: "/api/staff/items/" + id,
    headers: { cookie, "idempotency-key": randomUUID() },
    payload: { title: marker + "1", category: "accessories", priceMinor: 100, version: 2, description: "x".repeat(4001) },
  })).statusCode, 422);
});

test("Telegram item preview is public, escaped, and never exposes hidden stock", async (t) => {
  const id = itemIds[0];
  const initialTitle = (await pool.query("SELECT title FROM items WHERE id=$1", [id])).rows[0].title;
  await pool.query("UPDATE items SET title=$2 WHERE id=$1", [id, "<script>alert(1)</script> & находка"]);
  await pool.query("UPDATE media_assets SET variants=$2 WHERE id=$1", [mediaIds[2], { "960": `/media/${mediaIds[2]}/960`, "480": "/first.webp" }]);
  try {
    const spy = t.mock.method(pool, "query");
    const preview = await app.inject("/share/item/" + id);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.match(String(preview.headers["content-type"]), /text\/html/);
    assert.match(preview.body, /property="og:title"/);
    assert.match(preview.body, new RegExp('property="og:image" content="http://localhost:5173/media/' + mediaIds[2] + '/960"'));
    assert.match(preview.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; находка/);
    assert.doesNotMatch(preview.body, /<script>alert\(1\)<\/script>/);
    assert.match(preview.body, /name="robots" content="noindex"/);
    assert.match(preview.body, new RegExp("/#/items/" + id));
    assert.equal(spy.mock.calls.filter(call => String(call.arguments[0]).includes("FROM item_stock i WHERE i.id=ANY")).length, 1);
    assert.equal(spy.mock.calls.filter(call => String(call.arguments[0]).includes("FROM media_assets")).length, 1);
    spy.mock.restore();
    assert.equal((await app.inject("/share/item/" + itemIds[41])).statusCode, 404);
    assert.equal((await app.inject("/share/item/invalid")).statusCode, 404);
  } finally {
    await pool.query("UPDATE items SET title=$2 WHERE id=$1", [id, initialTitle]);
    await pool.query("UPDATE media_assets SET variants=$2 WHERE id=$1", [mediaIds[2], { "480": "/first.webp" }]);
  }
});

test("small catalog: inspect real search and options query plans without adding indexes", async (t) => {
  const spy = t.mock.method(pool, "query");
  const catalog = await app.inject("/api/catalog?q=" + marker + "&sort=price_asc");
  const options = await app.inject("/api/catalog/options");
  const statements = spy.mock.calls.map(call => ({
    sql: String(call.arguments[0]),
    params: call.arguments[1] as unknown[] | undefined,
  }));
  spy.mock.restore();
  assert.equal(catalog.statusCode, 200, catalog.body);
  assert.equal(options.statusCode, 200, options.body);
  const search = statements.find(call => call.sql.includes("FROM searchable_items i") && call.sql.includes("ORDER BY"));
  const facets = statements.find(call => call.sql.includes("array_agg(DISTINCT"));
  assert.ok(search, "capture actual catalog SQL");
  assert.ok(facets, "capture actual options SQL");
  for (const [name, statement] of [["search", search], ["options", facets]] as const) {
    const { rows } = await pool.query(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + statement.sql,
      statement.params,
    );
    const plan = rows[0]["QUERY PLAN"][0];
    assert.ok(Number.isFinite(plan["Execution Time"]));
    console.log(JSON.stringify({
      catalogPlan: name,
      fixtureItems: itemIds.length,
      node: plan.Plan["Node Type"],
      planningMs: plan["Planning Time"],
      executionMs: plan["Execution Time"],
    }));
  }
});
