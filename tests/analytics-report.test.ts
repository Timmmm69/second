import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../server/db.js";
import { buildApp } from "../server/app.js";
import { migrate } from "../server/migrate.js";
import { readOwnerAnalytics } from "../server/analytics-report.js";

if (!process.env.DATABASE_URL?.match(/\/[^/]*_test(?:\?|$)/))
  throw new Error("Analytics tests require an explicit isolated *_test PostgreSQL database");
after(() => pool.end());

test("owner report counts partial fulfilments on the event date and does not erase them after a return", async () => {
  await migrate();
  const c = await pool.connect();
  const from = "2006-06-01T21:00:00Z"; // Midnight on 2 June in Minsk.
  const before = "2006-06-01T20:59:59Z";
  const asOf = new Date("2006-06-08T12:00:00Z");
  try {
    await c.query("BEGIN");
    const buyer = randomUUID(), owner = randomUUID();
    await c.query("INSERT INTO users(id, telegram_id, role) VALUES ($1, -702000001, 'BUYER'), ($2, -702000002, 'OWNER')", [buyer, owner]);
    async function order(user: string, method: string, created: string) {
      const id = randomUUID();
      await c.query(`INSERT INTO orders(id,user_id,method,total_minor,rule_snapshot,verify_by,cancel_by,created_at,verified_at)
        VALUES ($1, $2, $3, 99999, '{}', now(), now(), $4, $4)`, [id, user, method, created]);
      return id;
    }
    async function line(orderId: string, price: number, outcome: string) {
      const itemId = randomUUID(), id = randomUUID();
      await c.query("INSERT INTO items(id,sku,title,category,price_minor) VALUES ($1::uuid,($1::uuid)::text,'Test','outerwear',$2)", [itemId, price]);
      await c.query("INSERT INTO order_lines(id,order_id,item_id,snapshot,price_minor,outcome) VALUES ($1,$2,$3,'{}',$4,$5)", [id, orderId, itemId, price, outcome]);
      return id;
    }

    const pickup = await order(buyer, "PICKUP", from);
    const postal = await order(buyer, "BELPOST", before);
    await order(owner, "PICKUP", from);
    const accepted = await line(pickup, 1450, "RETURNED");
    await line(pickup, 2100, "CANCELLED");
    await c.query(`INSERT INTO audit_events(actor_id,command,entity_type,entity_id,details,created_at)
      VALUES ($1,'handover.complete','order',$2,$3,$4)`,
      [owner, pickup, JSON.stringify({ acceptedLineIds: [accepted] }), from]);

    const delivered = await line(postal, 2300, "HANDED_OVER");
    const refused = await line(postal, 3500, "RETURNED");
    const shipment = randomUUID();
    await c.query("INSERT INTO shipments(id,order_id,carrier,tracking,status,source) VALUES($1::uuid,$2,'BELPOST',($1::uuid)::text,'RETURN_RECEIVED','test')", [shipment, postal]);
    await c.query("INSERT INTO shipment_lines(shipment_id,order_line_id,outcome) VALUES($1,$2,'DELIVERED'),($1,$3,'RETURNED')", [shipment, delivered, refused]);
    await c.query("INSERT INTO shipment_events(shipment_id,status,source,created_at) VALUES($1,'DELIVERED','test',$2)", [shipment, from]);
    for (const [orderId, lineId] of [[pickup, accepted], [postal, refused]]) {
      const ret = randomUUID();
      await c.query("INSERT INTO return_cases(id,order_id,reason,received_at) VALUES($1,$2,'test',$3)", [ret, orderId, from]);
      await c.query("INSERT INTO return_lines(return_id,order_line_id) VALUES($1,$2)", [ret, lineId]);
    }

    const visit = randomUUID();
    await c.query(`INSERT INTO shop_funnel_events(visit_id,event,channel,source,occurred_at) VALUES
      ($1,'shop_opened','telegram','shop_qr',$2), ($1,'checkout_started','telegram','shop_qr',$2),
      ($3,'shop_opened','browser','unmarked',$2), ($4,'product_viewed','browser','unmarked',$5)`,
      [visit, from, randomUUID(), randomUUID(), before]);
    assert.deepEqual(await readOwnerAnalytics(c, 7, asOf), {
      days: 7, firstDay: "2006-06-02", lastDay: "2006-06-08",
      orders: 1, buyers: 1, pickupOrders: 1, belpostOrders: 0, europostOrders: 0,
      steps: { shop_opened: 2, checkout_started: 1 }, sources: { shop_qr: 1, unmarked: 1 },
      verifiedOrders: 1, pickupItems: 1, deliveredItems: 1, handedOverMinor: 3750,
      receivedReturnItems: 2,
    });
    const month = await readOwnerAnalytics(c, 30, asOf);
    assert.equal(month.orders, 2);
    assert.equal(month.buyers, 1);
    assert.equal(month.belpostOrders, 1);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});

test("only the owner can open the report; invalid periods are rejected", async () => {
  await migrate();
  const app = await buildApp({ staticFiles: false });
  const url = "/api/owner/analytics";
  try {
    assert.equal((await app.inject({ url })).statusCode, 401);
    for (const role of ["BUYER", "STAFF", "OWNER"]) {
      const login = await app.inject({ method: "POST", url: "/api/auth/dev", payload: { role } });
      assert.equal(login.statusCode, 200);
      const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
      const response = await app.inject({ url, headers });
      assert.equal(response.statusCode, role === "OWNER" ? 200 : 403, response.body);
      if (role === "OWNER") {
        assert.equal(response.json().days, 7);
        assert.equal((await app.inject({ url: url + "?days=300", headers })).statusCode, 422);
      }
    }
  } finally {
    await app.close();
  }
});
