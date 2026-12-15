import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { config, loadConfig } from "../server/config.js";
import { pool } from "../server/db.js";
import { migrate } from "../server/migrate.js";
import { exportShopEvents, registerShopAnalytics, orderSource } from "../server/shop-analytics.js";
import { shopSource } from "../shared/shop-analytics.js";

after(async () => { await pool.end(); });

test("campaign allowlist accepts Telegram launch and web campaign, hides arbitrary text", () => {
  assert.equal(shopSource(new URL("https://test.invalid/?tgWebAppStartParam=src_shop_qr")), "shop_qr");
  assert.equal(shopSource(new URL("https://test.invalid/#/catalog"), "start_param=src_instagram_profile"), "instagram_profile");
  assert.equal(shopSource(new URL("https://test.invalid/?utm_source=telegram&utm_medium=social&utm_campaign=new_arrivals")), "telegram_new_arrivals");
  assert.equal(shopSource(new URL("https://test.invalid/?utm_source=private-text")), "unmarked");
  const conflict = new URL("https://test.invalid/?utm_source=telegram&utm_medium=social&utm_campaign=new_arrivals&tgWebAppStartParam=src_shop_qr");
  assert.equal(shopSource(conflict), "shop_qr");
  assert.equal(shopSource(conflict, "start_param=src_instagram_profile"), "instagram_profile");
});

test("production intake deduplicates visits and exports only contracted fields with stable UUIDs", async t => {
  assert.match(process.env.DATABASE_URL ?? "", /_test$/);
  await migrate();
  const app = Fastify();
  const visit = randomUUID();
  const first=randomUUID(),second=randomUUID();
  for(const id of [first,second]) await pool.query(`INSERT INTO items(id,sku,title,category,price_minor,publication,physical)
    VALUES($1::uuid,$1::uuid::text,'Test','outerwear',1200,'PUBLISHED','AVAILABLE')`,[id]);
  const prev = { production: config.production, shopPostHog: config.shopPostHog };
  Object.assign(config, { production: true, shopPostHog: { token: "phc_synthetic_for_test_only", origin: "https://example.invalid" } });
  t.after(async () => {
    Object.assign(config, prev); await app.close();
    await pool.query("DELETE FROM items WHERE id=ANY($1::uuid[])",[[first,second]]);
    await pool.query("DELETE FROM shop_funnel_events WHERE visit_id=$1", [visit]);
  });
  app.addHook("preHandler", async req => {
    if (req.headers["x-test-role"]) req.actor = { id: randomUUID(), role: "OWNER", telegramId: "0" };
  });
  registerShopAnalytics(app);
  const request = { method: "POST" as const, url: "/shop-analytics", payload: { visit, event: "shop_opened", consent: true, source: "unmarked", channel: "browser" } };
  const count = async () => Number((await pool.query("SELECT count(*) FROM shop_funnel_events WHERE visit_id=$1", [visit])).rows[0].count);
  await app.inject({ ...request, headers: { "x-test-role": "OWNER" } });
  await app.inject({ ...request, headers: { "sec-gpc": "1" } });
  await app.inject({ ...request, payload: { ...request.payload, phone: "test" } });
  assert.equal(await count(), 0);
  for (const reply of await Promise.all([app.inject(request), app.inject(request)])) assert.equal(reply.statusCode, 204);
  assert.equal(await count(), 1);
  const payloads: any[] = [];
  t.mock.method(globalThis, "fetch", async (_uri: string, init: RequestInit) => {
    payloads.push(JSON.parse(String(init.body)));
    return new Response(null, { status: payloads.length === 1 ? 503 : 200 });
  });
  await assert.rejects(exportShopEvents);
  await pool.query("UPDATE shop_funnel_events SET export_after=now() WHERE visit_id=$1", [visit]);
  await exportShopEvents();
  await exportShopEvents();
  assert.equal(payloads.length, 2);
  for (const itemId of [first,first,second]) {
    const response=await app.inject({...request,payload:{...request.payload,event:"product_viewed",itemId}});
    assert.equal(response.statusCode,204);
  }
  assert.equal((await pool.query("SELECT * FROM shop_item_events WHERE visit_id=$1",[visit])).rowCount,2);
  assert.equal(await count(),2);
  const source={actor:{role:"BUYER"},headers:{},body:{consentedSource:"shop_qr"}};
  assert.equal(await orderSource(source as any),"shop_qr");
  assert.equal(await orderSource({...source,headers:{dnt:"1"}} as any),undefined);
  assert.equal(await orderSource({...source,body:{consentedSource:"phone number"}} as any),undefined);
  const event = payloads[1].batch.find((value: any) => value.properties.distinct_id === visit);
  assert.equal(payloads[0].batch.find((value: any) => value.properties.distinct_id === visit).uuid, event.uuid);
  assert.deepEqual(event.properties, { distinct_id: visit, channel: "browser", source: "unmarked", app: "luchok_shop",
    environment: "production", $process_person_profile: false, $geoip_disable: true });
  assert.equal(loadConfig({ APP_MODE: "local", POSTHOG_ANALYTICS_ENABLED: "true", POSTHOG_PROJECT_TOKEN: "phc_synthetic_for_test_only" }).shopPostHog, undefined);
});
