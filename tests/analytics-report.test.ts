import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../server/db.js";
import { buildApp } from "../server/app.js";
import { migrate } from "../server/migrate.js";
import { dashboard, salesFor } from "../server/analytics-data.js";
import { queueDigest } from "../server/analytics-digest.js";
import { outboxMessage } from "../server/telegram-outbox.js";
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
    const buyer = randomUUID(),
      owner = randomUUID();
    await c.query(
      "INSERT INTO users(id, telegram_id, role) VALUES ($1, -702000001, 'BUYER'), ($2, -702000002, 'OWNER')",
      [buyer, owner],
    );
    async function order(user: string, method: string, created: string) {
      const id = randomUUID();
      await c.query(
        `INSERT INTO orders(id,user_id,method,total_minor,rule_snapshot,verify_by,cancel_by,created_at,verified_at)
        VALUES ($1, $2, $3, 99999, '{}', now(), now(), $4, $4)`,
        [id, user, method, created],
      );
      return id;
    }
    async function line(orderId: string, price: number, outcome: string) {
      const itemId = randomUUID(),
        id = randomUUID();
      await c.query(
        "INSERT INTO items(id,sku,title,category,price_minor) VALUES ($1::uuid,($1::uuid)::text,'Test','outerwear',$2)",
        [itemId, price],
      );
      await c.query(
        "INSERT INTO order_lines(id,order_id,item_id,snapshot,price_minor,outcome) VALUES ($1,$2,$3,'{}',$4,$5)",
        [id, orderId, itemId, price, outcome],
      );
      return id;
    }

    const pickup = await order(buyer, "PICKUP", from);
    const postal = await order(buyer, "BELPOST", before);
    await order(owner, "PICKUP", from);
    const accepted = await line(pickup, 1450, "RETURNED");
    await line(pickup, 2100, "CANCELLED");
    await c.query(
      `INSERT INTO audit_events(actor_id,command,entity_type,entity_id,details,created_at)
      VALUES ($1,'handover.complete','order',$2,$3,$4)`,
      [owner, pickup, JSON.stringify({ acceptedLineIds: [accepted] }), from],
    );

    const delivered = await line(postal, 2300, "HANDED_OVER");
    const refused = await line(postal, 3500, "RETURNED");
    const shipment = randomUUID();
    await c.query(
      "INSERT INTO shipments(id,order_id,carrier,tracking,status,source) VALUES($1::uuid,$2,'BELPOST',($1::uuid)::text,'RETURN_RECEIVED','test')",
      [shipment, postal],
    );
    await c.query(
      "INSERT INTO shipment_lines(shipment_id,order_line_id,outcome) VALUES($1,$2,'DELIVERED'),($1,$3,'RETURNED')",
      [shipment, delivered, refused],
    );
    await c.query(
      "INSERT INTO shipment_events(shipment_id,status,source,created_at) VALUES($1,'DELIVERED','test',$2)",
      [shipment, from],
    );
    for (const [orderId, lineId] of [
      [pickup, accepted],
      [postal, refused],
    ]) {
      const ret = randomUUID();
      await c.query("INSERT INTO return_cases(id,order_id,reason,received_at) VALUES($1,$2,'test',$3)", [
        ret,
        orderId,
        from,
      ]);
      await c.query("INSERT INTO return_lines(return_id,order_line_id) VALUES($1,$2)", [ret, lineId]);
    }

    const visit = randomUUID();
    await c.query(
      `INSERT INTO shop_funnel_events(visit_id,event,channel,source,occurred_at) VALUES
      ($1,'shop_opened','telegram','shop_qr',$2), ($1,'checkout_started','telegram','shop_qr',$2),
      ($3,'shop_opened','browser','unmarked',$2), ($4,'product_viewed','browser','unmarked',$5)`,
      [visit, from, randomUUID(), randomUUID(), before],
    );
    assert.deepEqual(await readOwnerAnalytics(c, 7, asOf), {
      days: 7,
      firstDay: "2006-06-02",
      lastDay: "2006-06-08",
      orders: 1,
      buyers: 1,
      pickupOrders: 1,
      belpostOrders: 0,
      europostOrders: 0,
      steps: { shop_opened: 2, checkout_started: 1 },
      sources: { shop_qr: 1, unmarked: 1 },
      verifiedOrders: 1,
      pickupItems: 1,
      deliveredItems: 1,
      handedOverMinor: 3750,
      receivedReturnItems: 2,
    });
    const extended = await dashboard(c, "2006-06-02", "2006-06-08", asOf, owner);
    assert.equal(extended.totals.value, 3750);
    assert.equal(extended.totals.checks, 2);
    assert.equal(extended.totals.average, 1875);
    assert.equal(extended.totals.refunds, 1450);
    assert.equal(extended.totals.profit, null);
    assert.equal(extended.customers.first, 1);
    assert.equal(extended.customers.repeat, 1);
    assert.equal(extended.tickets.length, 1);
    assert.equal(extended.tickets[0].picked, 1);
    assert.equal(extended.finished, 0);
    await c.query(
      `INSERT INTO shop_costs(item_id,cost_minor,batch)
      SELECT item_id,500,'Autumn' FROM order_lines WHERE order_id=ANY($1::uuid[])`,
      [[pickup, postal]],
    );
    const counted = randomUUID();
    await c.query(`INSERT INTO items(id,sku,title,category,price_minor,publication,physical,quantity)
      VALUES ($1::uuid,($1::uuid)::text,'Test batch','tops',1000,'PUBLISHED','AVAILABLE',3)`, [counted]);
    await c.query("INSERT INTO shop_costs(item_id,batch) VALUES ($1,'Counted batch')", [counted]);
    await c.query("INSERT INTO stock_units(item_id,operation_id,physical) VALUES ($1,gen_random_uuid(),'SOLD')", [counted]);
    const reconciled = await dashboard(c, "2006-06-02", "2006-06-08", asOf, owner);
    assert.deepEqual(reconciled.batches.find(b => b.label === "Counted batch"),
      { label: "Counted batch", total: 4, available: 3, sold: 1 });
    assert.equal(reconciled.totals.profit, 1800);
    assert.equal(reconciled.totals.unknownCosts, 0);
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
      if (role !== "OWNER") {
        assert.equal(
          (await app.inject({ url, method: "POST", headers, payload: { kind: "digest", enabled: true } }))
            .statusCode,
          403,
        );
      }
      if (role === "OWNER") {
        assert.equal(response.json().days, 7);
        assert.equal((await app.inject({ url: url + "?details=1&days=1", headers })).statusCode, 200);
        for (const dates of [
          "from=2025-03-01&to=2025-02-28",
          "from=2022-01-01&to=2024-01-01",
          "from=2025-02-29&to=2025-03-01",
        ])
          assert.equal((await app.inject({ url: url + "?" + dates, headers })).statusCode, 422);
        assert.equal((await app.inject({ url: url + "?days=300", headers })).statusCode, 422);
      }
    }
  } finally {
    await app.close();
  }
});

test("counter tickets freeze their price, support private corrections and idempotent expenses", async () => {
  await migrate();
  const app = await buildApp({ staticFiles: false });
  const item = randomUUID();
  try {
    const login = await app.inject({ method: "POST", url: "/api/auth/dev", payload: { role: "OWNER" } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const url = "/api/owner/analytics";
    async function write(payload: object, path = url, key = randomUUID()) {
      const res = await app.inject({
        method: "POST",
        url: path,
        headers: { cookie, "idempotency-key": key },
        payload,
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    }
    await pool.query(
      `INSERT INTO items(id,sku,title,category,price_minor,physical,publication)
      VALUES($1::uuid,$1::uuid::text,'Coat','outerwear',2450,'AVAILABLE','PUBLISHED')`,
      [item],
    );
    const op = await write({ itemIds: [item] }, "/api/staff/availability-operations");
    await write({ sold: true }, "/api/staff/availability-operations/" + op.id + "/complete");
    await pool.query("UPDATE items SET price_minor=5000 WHERE id=$1", [item]);
    const ticket = async () =>
      (await pool.query("SELECT price,actual,amount FROM shop_sales WHERE operation_id=$1", [op.id])).rows[0];
    assert.deepEqual(await ticket(), { price: 2450, actual: null, amount: 2450 });
    await write({ kind: "receipt", item, operation: op.id, actual: 2230 });
    await write({ kind: "product", item, cost: 1100, batch: "December" });
    assert.deepEqual(await ticket(), { price: 2450, actual: 2230, amount: 2230 });
    const key = randomUUID(),
      expense = { kind: "expense", day: "2001-02-10", label: key, amount: 300 };
    await write(expense, url, key);
    await write(expense, url, key);
    const result = await app.inject({
      url: url + "?details=1&from=2001-02-10&to=2001-02-10",
      headers: { cookie },
    });
    assert.equal(result.statusCode, 200, result.body);
    const rows = result.json().expenses.filter((r: { label: string }) => r.label === key);
    assert.equal(rows.length, 1);
    await write({ kind: "removeExpense", id: rows[0].id });
  } finally {
    await app.close();
  }
});

test("missing historical prices remain unknown and weekly digests respect opt-in, retries and owner role", async () => {
  await migrate();
  const c = await pool.connect(),
    id = randomUUID(),
    item = randomUUID();
  try {
    await c.query("BEGIN");
    await c.query(
      "INSERT INTO users(id,telegram_id,role,allow_bot,bot_channel) VALUES($1,-702000009,'OWNER',true,'available')",
      [id],
    );
    await c.query(
      "INSERT INTO items(id,sku,title,category,price_minor) VALUES($1::uuid,$1::uuid::text,'Test','outerwear',3000)",
      [item],
    );
    await c.query(
      `INSERT INTO availability_operations(actor_id,item_ids,state,completed_at,expires_at)
      VALUES($1,ARRAY[$2::uuid],'SOLD','2005-01-06 12:00Z',now())`,
      [id, item],
    );
    const week = await salesFor(c, new Date("2005-01-03"), new Date("2005-01-10"));
    assert.equal(week.totals.missing, 1);
    assert.equal(week.totals.average, null);
    const monday = new Date("2005-01-10T07:00Z");
    await queueDigest(c, monday);
    const events = async () =>
      (
        await c.query(
          `SELECT e.*,u.allow_bot,u.bot_channel,u.role AS recipient_role FROM outbox_events e
      JOIN users u ON e.recipient_id=u.id WHERE recipient_id=$1 AND event_type='SHOP_WEEK'`,
          [id],
        )
      ).rows;
    assert.equal((await events()).length, 0);
    await c.query("INSERT INTO shop_digest VALUES ($1)", [id]);
    await queueDigest(c, monday);
    await queueDigest(c, monday);
    const rows = await events();
    assert.equal(rows.length, 1);
    assert.ok((await outboxMessage(c, rows[0])).message?.text.includes("пропуски"));
    assert.equal((await outboxMessage(c, { ...rows[0], recipient_role: "STAFF" })).message, null);
    await c.query("DELETE FROM shop_digest WHERE owner_id=$1", [id]);
    assert.equal((await outboxMessage(c, rows[0])).message, null);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});
