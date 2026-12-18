import test from "node:test";
import assert from "node:assert/strict";
import { launchPath, mainMiniAppUrl, resolveLaunch } from "../shared/telegram-launch.js";
import { minskDeadline, telegramMessages } from "../server/telegram-messages.js";
import { pickupReminderDue } from "../server/telegram-outbox.js";
import { telegramDelivery } from "../server/jobs.js";
import { config } from "../server/config.js";
import { configureTelegram } from "../scripts/telegram.js";

const id = "11111111-1111-4111-8111-111111111111";
const origin = "https://luchok.invalid";
const target = `tracking_${id}`;
const path = `/orders/${id}?section=tracking`;
const deadline = "2026-12-03T15:00:00Z";

test("new launch targets override shell routes and are consumed once", () => {
  assert.deepEqual(resolveLaunch(new URL(`${origin}/?launch=${target}#/catalog`)), { path, explicit: true });
  assert.equal(resolveLaunch(new URL(`${origin}/#tgWebAppData=start_param%3D${target}`)).path, path);
  assert.equal(resolveLaunch(new URL(`${origin}/#/orders/${id}?tgWebAppVersion=8.0`)).path, `/orders/${id}`);
  assert.equal(resolveLaunch(new URL(`${origin}/#/orders`), `start_param=${target}`, true).path, "/orders");
  assert.equal(resolveLaunch(new URL(`${origin}/?launch=https%3A%2F%2Fexample.org#/orders`)).path, "/catalog");
  assert.equal(launchPath("staff_order_definitely-not-a-uuid"), null);
  assert.equal(mainMiniAppUrl("@luchok_test_bot", target), `https://t.me/luchok_test_bot?startapp=${target}`);
  assert.equal(mainMiniAppUrl("luchok_test_bot"), "https://t.me/luchok_test_bot?startapp");
});

test("buyer messages distinguish confirmed business facts and never interpolate free text", () => {
  const messages = telegramMessages(origin, "@luchok_test_bot", "@LUCHOK_TEST_BOT");
  const order = (type: string, variant?: string) =>
    messages.order({ type, orderId: id, number: "124", method: "BELPOST", variant, deadline });
  assert.match(order("READY")!.text, /Вещи готовы к выдаче/);
  assert.match(order("SHIPMENT_ACCEPTED")!.text, /Белпочтой/);
  assert.equal(order("SHIPMENT_REGISTERED"), null);
  assert.equal(order("IN_TRANSIT"), null);
  assert.match(order("CHANGE_PROPOSED", "missing")!.text, /Не все вещи найдены/);
  assert.match(order("CHANGE_PROPOSED")!.text, /Предложены изменения/);
  assert.equal(order("CANCELLED", "buyer_partial"), null);
  assert.match(order("CANCELLED", "unavailable")!.text, /ни одной вещи из заказа №124 не оказалось в наличии/);
  assert.match(order("CANCELLED", "staff_partial")!.text, /Часть вещей убрана/);
  assert.match(order("ORDER_EXPIRED", "checking")!.text, /Не успели проверить/);
  assert.match(order("ORDER_EXPIRED", "proposal")!.text, /Срок ответа/);
  assert.match(order("ORDER_EXPIRED", "pickup")!.text, /Срок брони/);
  assert.equal(order("HANDED_OVER", "none"), null);
  assert.match(order("HANDED_OVER", "accepted")!.text, /Вещи получены/);
  assert.match(order("DELIVERED", "partial")!.text, /получена частично/);
  assert.match(order("DELIVERED", "returning")!.text, /Посылка возвращается/);
  assert.match(order("RETURN_RECEIVED", "inspected")!.text, /осмотрели/);
  assert.match(order("RETURN_RECEIVED", "buyer")!.text, /рассмотрения вашего возврата/);
  assert.equal(messages.order({ type: "ORDER_CREATED", orderId: id, number: "<b>4", method: "PICKUP" }), null);
  assert.match(messages.reply("SUPPORT").text, /Контакт магазина пока не указан/);
  assert.match(telegramMessages(origin, "luchok_test_bot", "shop_contact").reply("SUPPORT").text, /укажите её номер/);
  assert.equal(messages.ownerIssue("NOTIFICATION_FAILED"), null);
});

test("welcome offers tracking, shop location and contact before the buyer has orders", () => {
  const bot = telegramMessages(origin, "luchok_test_bot", "@shop_contact");
  const first = bot.reply("WELCOME_FIRST");
  assert.equal(first.photo_file_id, origin + "/luchok-welcome.jpg");
  assert.equal(first.parse_mode, "HTML");
  assert.match(first.text, /Не нашли то, что искали/);
  assert.match(first.text, /остаток указан в карточке/);
  assert.ok(first.text.length <= 1024);
  assert.deepEqual(first.reply_markup.inline_keyboard, [
    [{ text: "🛍 Магазин", web_app: { url: origin + "/?launch=catalog" } },
      { text: "🔔 Отслеживать", callback_data: "find" }],
    [{ text: "📍 Где мы", web_app: { url: origin + "/?launch=about" } },
      { text: "💬 Написать нам", url: "https://t.me/shop_contact" }],
  ]);
  const fallback = telegramMessages(origin, "luchok_test_bot").reply("WELCOME_FIRST", "file-id");
  assert.equal(fallback.photo_file_id, "file-id");
  assert.deepEqual(fallback.reply_markup.inline_keyboard[1][1], {
    text: "💬 Написать нам", web_app: { url: origin + "/?launch=support" },
  });
  const returning = bot.reply("WELCOME_RETURN");
  assert.equal(returning.photo_file_id, first.photo_file_id);
  assert.equal(bot.reply("WELCOME_RETURN", "file-id").photo_file_id, "file-id");
  assert.match(returning.text, /С возвращением/);
  assert.deepEqual(returning.reply_markup.inline_keyboard.slice(0, 2), first.reply_markup.inline_keyboard);
  assert.deepEqual(returning.reply_markup.inline_keyboard[2].map(b => b.text), ["Мои заявки", "Мои поиски"]);
});

test("Minsk deadline and last-day window follow store hours and require two hours left", () => {
  assert.equal(minskDeadline(deadline, new Date("2026-01-01")), "3 декабря, 18:00");
  assert.equal(minskDeadline(deadline, new Date("2027-01-01")), "3 декабря 2026, 18:00");
  assert.equal(minskDeadline("invalid"), null);
  const calendar = { week: { "4": ["10:00", "21:30"] as [string, string] }, exceptions: {} };
  const due = (at: string) => pickupReminderDue(new Date(deadline), new Date(at), calendar);
  assert.equal(due("2026-12-03T06:59:59Z"), false);
  assert.equal(due("2026-12-03T07:00:00Z"), true);
  assert.equal(due("2026-12-03T13:00:00Z"), true);
  assert.equal(due("2026-12-03T13:00:01Z"), false);
});

test("photo fallback occurs only after Telegram confirms rejection", async t => {
  const oldToken = config.botToken;
  const oldMode = config.botDeliveryMode;
  config.botToken = "synthetic-token";
  config.botDeliveryMode = "live";
  t.after(() => { config.botToken = oldToken; config.botDeliveryMode = oldMode; });
  const calls: string[] = [];
  let uncertain = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const method = new URL(url).pathname.split("/").at(-1)!;
    calls.push(method);
    if (uncertain) throw new Error("timeout");
    return method === "sendPhoto"
      ? Response.json({ ok: false, error_code: 400 }, { status: 400 })
      : Response.json({ ok: true, result: { message_id: 66 } });
  });
  const welcome = telegramMessages(origin, "luchok_test_bot").reply("WELCOME_FIRST", "test-file");
  assert.deepEqual(await telegramDelivery("7", welcome), { ok: true, messageId: 66 });
  assert.deepEqual(calls, ["sendPhoto", "sendMessage"]);
  calls.length = 0;
  uncertain = true;
  assert.equal((await telegramDelivery("7", welcome)).error, "TELEGRAM_NETWORK");
  assert.deepEqual(calls, ["sendPhoto"]);
});

test("12.01 bot profile, seven commands and catalog menu in configuration preview and unconfirmed apply make zero Telegram requests", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
  const log = t.mock.method(console, "log", () => {});
  await configureTelegram([], { APP_ORIGIN: origin });
  const { planned } = JSON.parse(log.mock.calls[0].arguments[0]);
  const command = (method: string) => planned.find((entry: { method: string }) => entry.method === method);
  assert.equal(command("setMyName").body.name, "Лучок");
  assert.match(command("setMyShortDescription").body.short_description, /Минске/);
  assert.match(command("setMyDescription").body.description, /примерить/);
  const { commands } = command("setMyCommands").body;
  assert.deepEqual(commands.map((c: { command: string }) => c.command),
    ["start", "orders", "support", "notifications", "find", "searches", "help"]);
  const menu = command("setChatMenuButton");
  assert.equal(menu.type, "web_app");
  assert.equal(menu.web_app.url, origin);
  assert.equal(resolveLaunch(new URL(menu.web_app.url)).path, "/catalog");
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]).planned[0].allowed_updates,
    ["message", "my_chat_member", "channel_post", "callback_query"]);
  await assert.rejects(configureTelegram(["--apply"], { APP_ORIGIN: origin }), /подтвердите точный домен/);
  assert.equal(fetch.mock.callCount(), 0);
});
