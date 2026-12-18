import { expect, test, type Page } from "@playwright/test";
import { installMobileMocks } from "./helpers";
import { date, money } from "../../client/types.js";

const path = "/#/orders/buyer-order";
const endpoint = "**/api/orders/buyer-order";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const refresh = (page: Page) => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
const change = "Изменить или отменить заявку";
const edit = "Изменить данные получателя";
const time = "2026-01-22T08:00:00Z";
const line = (outcome = "RESERVED", index = 0) => ({
  id: "line-" + index, itemId: "item-" + index, sku: "SKU-" + index, priceMinor: 2200,
  title: "Снимок вещи " + (index + 1), attributes: {}, media: [], checked: false, outcome,
});
const shipment = (status: string) => ({ status, source: "Сотрудник", updatedAt: time, tracking: "BY123" });
const proposal = { packed: true, message: "Осталась одна вещь", respondBy: "2035-01-23T08:00:00Z", lineIds: ["line-0"] };

async function mockOrder(page: Page, browserName: string, fields: Record<string, unknown> = {}) {
  const fixture = await installMobileMocks(page, browserName);
  const order = {
    id: "buyer-order", number: "11235", method: "PICKUP", status: "CHECKING", version: 4,
    createdAt: time, verifyBy: "2026-01-23T08:00:00Z", totalMinor: 2200, lines: [line()],
    ...fields,
  };
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    user: { id: "test-buyer", telegramId: "123456789", role: "BUYER" }, dev: false,
  } }));
  await page.route(endpoint, route => route.fulfill({ json: order }));
  await page.route("**/api/me/orders", route => route.fulfill({ json: { orders: [order] } }));
  return { order, ...fixture };
}

test("7.03 guest, first visit and empty tabs offer an understandable next step", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName);
  const guest = "**/api/auth/me";
  await page.route(guest, route => route.fulfill({ json: { user: null, dev: false } }), { times: 1 });
  await page.goto("/#/orders");
  await expect(page.getByText(/Откройте магазин через Telegram, чтобы видеть/)).toBeVisible();
  await page.route("**/api/me/orders", route => route.fulfill({ json: { orders: [] } }), { times: 1 });
  await page.reload();
  await expect(page.getByText("У вас пока нет заявок.")).toBeVisible();
  await expect(page.getByText(/После оформления здесь появятся состав/)).toBeVisible();
  await button(page, "Открыть магазин").click();
  await expect(page).toHaveURL(/#\/catalog$/);
  await expect(page.locator(".product-card").first()).toBeVisible();
  await button(page, "Мои заявки").click();
  await expect(page.locator(".order-card")).toBeVisible();
  await button(page, "Завершённые").click();
  await expect(page.getByText("Завершённых заявок пока нет")).toBeVisible();
  order.status = "FULFILLED";
  await page.reload();
  await expect(page.getByText("Пока нет активных заявок")).toBeVisible();
});

test("7.04 detail loads once, retains the last order offline and retries", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName);
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  await page.route(endpoint, async route => { await gate; await route.fallback(); }, { times: 1 });
  await page.goto(path);
  const spinner = page.getByRole("status", { name: "Открываем заявку…" });
  await expect(spinner).toBeVisible();
  unblock();
  await expect(page.getByRole("heading", { name: "Проверяем наличие" })).toBeVisible();
  await page.route(endpoint, route => route.abort("failed"), { times: 1 });
  await refresh(page);
  await expect(page.getByRole("alert")).toContainText("Нет соединения");
  await expect(page.getByText("Снимок вещи 1")).toBeVisible();
  await expect(spinner).toHaveCount(0);
  order.status = "HANDOVER";
  await button(page, "Повторить").click();
  await expect(page.getByText("Идёт выдача")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("7.08 9.01 recipient details are collapsed, complete and omitted after cleanup", async ({ page, browserName }) => {
  const recipient = { fullName: "Иванова Анна", phone: "+375291234567", city: "Минск",
    office: "Отделение 14", officeAddress: "ул. Тестовая, 1", postalCode: "220000" };
  const { order } = await mockOrder(page, browserName, { method: "BELPOST", status: "IN_FULFILLMENT", recipient });
  await page.goto(path);
  await expect(page.locator(".order-meta")).toHaveText("Белпочта · " + date(time));
  const data = page.getByText("Данные получателя", { exact: true });
  await expect(data).toBeVisible();
  await expect(page.getByText(recipient.phone)).toBeHidden();
  await data.click();
  for (const text of Object.values(recipient)) await expect(page.getByText(text, { exact: false })).toBeVisible();
  Object.assign(order, { recipient: {} });
  await refresh(page);
  await expect(data).toHaveCount(0);
  await expect(page.getByText(recipient.phone)).toHaveCount(0);
  await expect(page.locator(".detail-section p:empty")).toHaveCount(0);
  Object.assign(order, { method: "PICKUP", status: "CHECKING", recipient: { phone: recipient.phone } });
  await refresh(page);
  await page.getByText("Телефон для связи").click();
  await expect(page.locator("#order-pickup details")).toContainText(recipient.phone);
});

test("7.13 8.11 handover, shipment, returns and terminal stages leave help without code or edits", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName, {
    status: "READY_FOR_PICKUP", pickupCode: "741258", pickupDeadline: time,
  });
  await page.goto(path);
  await button(page, "Показать код").click();
  await expect(page.getByText("741258")).toBeVisible();
  for (const [status, label] of [
    ["HANDOVER", "Идёт выдача"], ["FULFILLED", "Получено"], ["IN_FULFILLMENT", "Отправлено"],
    ["RETURNING", "Возвращается"], ["RETURNED", "Возвращено"], ["CLOSED", "Завершено"],
    ["EXPIRED", "Срок истёк"], ["CANCELLED", "Отменено"],
  ]) {
    Object.assign(order, { status, method: ["HANDOVER", "FULFILLED"].includes(status) ? "PICKUP" : "BELPOST" });
    await refresh(page);
    await expect(page.locator(".order-status h2")).toHaveText(label);
    await expect(page.getByText("741258")).toHaveCount(0);
    for (const name of ["Показать код", change, edit]) await expect(button(page, name)).toHaveCount(0);
    await expect(button(page, "Связаться с магазином")).toBeEnabled();
  }
});

test("7.15 fulfilled order opens saved searches without automatically removing them", async ({ page, browserName }) => {
  await mockOrder(page, browserName, { status: "FULFILLED", lines: [line("SOLD")] });
  const requests: string[] = [];
  await page.route("**/api/me/searches**", route => {
    requests.push(route.request().method());
    return route.fulfill({ json: [{ id: "saved-1", item_id: "item-0", title: "Мой поиск", active: true, version: 1 }] });
  });
  await page.goto(path);
  await button(page, "Нашли вещь? Завершить поиск").click();
  await expect(page.getByRole("heading", { name: "Мои поиски" })).toBeVisible();
  await expect(page.getByText("Мой поиск", { exact: true })).toBeVisible();
  await expect(button(page, "Удалить")).toBeEnabled();
  expect(requests).toEqual(["GET"]);
});

test("7.17 each saved line shows its own title, SKU, price and outcome", async ({ page, browserName }) => {
  const outcomes = {
    RESERVED: "Закреплено", HANDED_OVER: "Выдано", RELEASE_PENDING: "Ожидает осмотра", SOLD: "Продано",
    CANCELLED: "Отменено", EXPIRED: "Срок истёк", RETURNING: "Возвращается", RETURNED: "Возвращено",
  };
  await mockOrder(page, browserName, { lines: Object.keys(outcomes).map(line) });
  await page.goto(path);
  await button(page, "Показать все вещи · 8").click();
  const rows = page.locator(".item-row");
  await expect(rows).toHaveCount(8);
  for (const [index, label] of Object.values(outcomes).entries()) {
    const row = rows.nth(index);
    await expect(row).toContainText("Снимок вещи " + (index + 1));
    await expect(row).toContainText("SKU-" + index);
    await expect(row).toContainText(money(2200));
    await expect(row.locator(".small-text")).toHaveText(label);
  }
});

test("7.18 saved pickup and shipping terms, unapproved documents and legacy fallback", async ({ page, browserName }) => {
  const ruleSnapshot = { buyerGuide: { pickup: "Снимок брони", shipping: "Снимок отправки" },
    documents: { reservation: "Текст брони", shipping: "Текст отправки" }, documentStatus: "APPROVED" };
  const { order } = await mockOrder(page, browserName, { ruleSnapshot });
  await page.goto(path);
  const terms = page.locator(".order-page .document");
  await terms.getByText("Условия этой заявки").click();
  await expect(terms).toContainText("Снимок брони");
  await expect(terms).toContainText("Текст брони");
  await expect(terms).not.toContainText("Текст отправки");
  order.method = "EUROPOST";
  await refresh(page);
  await expect(terms).toContainText("Снимок отправки");
  await expect(terms).toContainText("Текст отправки");
  ruleSnapshot.documentStatus = "DRAFT";
  await refresh(page);
  await expect(terms).not.toContainText("Текст отправки");
  Object.assign(order, { ruleSnapshot: {} });
  await refresh(page);
  await expect(terms).toContainText("Состав и условия зафиксированы при оформлении");
});

test("7.19 copy confirms the number and offers a manual fallback", async ({ page, browserName }) => {
  await mockOrder(page, browserName);
  await page.goto(path);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async (value: string) => { document.body.dataset.copied = value; } },
  }));
  const copy = button(page, "Скопировать номер обращения");
  await copy.click();
  await expect(button(page, "Скопировано")).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-copied", "11235");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  const prompt = page.waitForEvent("dialog").then(async dialog => {
    const value = dialog.defaultValue();
    await dialog.dismiss();
    return value;
  });
  await page.locator(".order-heading .copy-small").click();
  expect(await prompt).toBe("11235");
  await expect(button(page, "Правила возврата товаров")).toBeEnabled();
});

test("8.03 packed counteroffer requires explicit confirmation before refusing everything", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName, { status: "AWAITING_CUSTOMER", proposal,
    lines: [line(), line("RESERVED", 1)], totalMinor: 4400 });
  const replies: unknown[] = [];
  await page.route(endpoint + "/proposal-response", route => {
    replies.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...order, status: "CANCELLED", proposal: null } });
  });
  await page.goto(path + "?section=changes");
  const refuse = button(page, "Не согласен, отменить");
  await expect(refuse).toBeVisible();
  await expect(button(page, change)).toHaveCount(0);
  await refuse.click();
  await expect(page.getByRole("dialog")).toContainText("от всех вещей");
  await button(page, "Вернуться к предложению").click();
  expect(replies).toEqual([]);
  await refuse.click();
  await button(page, "Отменить всю заявку").click();
  await expect(page.locator(".order-status h2")).toHaveText("Отменено");
  expect(replies).toEqual([{ version: 4, accept: false }]);
  await expect(refuse).toHaveCount(0);
});

test("8.04 stale proposal link refreshes after a conflict and never submits twice", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName, { status: "AWAITING_CUSTOMER", proposal });
  let replies = 0;
  await page.route(endpoint + "/proposal-response", route => {
    replies++;
    Object.assign(order, { status: "PREPARING", method: "BELPOST", proposal: null, version: 5 });
    return route.fulfill({ status: 409, json: { message: "Предложение изменилось" } });
  });
  await page.goto(path + "?section=changes");
  await button(page, "Принять изменение").click();
  await expect(page.getByText("Изменения уже рассмотрены")).toBeVisible();
  await expect(button(page, "Принять изменение")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("Изменения уже рассмотрены")).toBeVisible();
  order.status = "EXPIRED";
  await page.reload();
  await expect(page.locator(".order-status h2")).toHaveText("Срок истёк");
  await expect(page.getByText("Изменения уже рассмотрены")).toHaveCount(0);
  await expect(button(page, "Не согласен, отменить")).toHaveCount(0);
  expect(replies).toBe(1);
});

test("8.05 unavailable cancellation uses the server reason and keeps the original items", async ({ page, browserName }) => {
  const unavailableMessage = "Сотрудники не нашли ни одной вещи из заявки №11235.";
  await mockOrder(page, browserName, { status: "CANCELLED", unavailableMessage, totalMinor: 0,
    lines: [line("CANCELLED"), line("CANCELLED", 1)] });
  await page.goto(path);
  await expect(page.locator(".order-status")).toContainText(unavailableMessage);
  await expect(page.locator(".item-row")).toHaveCount(2);
  await expect(page.locator(".item-row").last()).toContainText("Снимок вещи 2");
  await button(page, "В каталог").click();
  await expect(page).toHaveURL(/#\/catalog$/);
});

test("8.09 8.10 cancellation request retains the total until reviewed and shows the refusal", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName, { method: "BELPOST", status: "DISPATCH_READY" });
  await page.route(endpoint + "/cancel", route => {
    expect(route.request().postDataJSON()).toEqual({ version: 4, lineIds: ["line-0"] });
    Object.assign(order, { version: 5, cancelRequested: { type: "CANCEL", lineIds: ["line-0"] } });
    return route.fulfill({ json: order });
  });
  await page.goto(path);
  await button(page, change).click();
  await expect(page.getByRole("dialog")).toContainText("До решения магазина вещи остаются за вами");
  await button(page, "Запросить отмену").click();
  await expect(page.getByText("Запрос на отмену", { exact: true })).toBeVisible();
  await page.getByText("Посмотреть запрос").click();
  await expect(page.locator(".notice details")).toContainText("Снимок вещи 1");
  await expect(page.locator(".order-composition-heading")).toContainText(money(2200));
  for (const name of [change, edit]) await expect(button(page, name)).toHaveCount(0);
  Object.assign(order, { version: 6, cancelRequested: null, changeDecision: "denied" });
  await refresh(page);
  await expect(page.getByText("Магазин отклонил последний запрос")).toBeVisible();
  await expect(button(page, "Написать магазину")).toBeEnabled();
  await expect(page.locator(".order-composition-heading")).toContainText(money(2200));
});

test("8.10 recipient request distinguishes proposed and actual data until approval", async ({ page, browserName }) => {
  const updated = { city: "Гродно", phone: "+375291112233" };
  const { order } = await mockOrder(page, browserName, {
    status: "PREPARING", method: "EUROPOST", recipient: { city: "Минск" },
    cancelRequested: { type: "RECIPIENT", recipient: updated },
  });
  await page.goto(path);
  await expect(page.getByText("Запрос на изменение получателя")).toBeVisible();
  await page.getByText("Запрошенные данные").click();
  await expect(page.locator(".notice details")).toContainText("Гродно");
  await page.getByText("Данные получателя", { exact: true }).click();
  await expect(page.locator(".detail-section details")).toContainText("Минск");
  for (const name of [change, edit]) await expect(button(page, name)).toHaveCount(0);
  Object.assign(order, { version: 5, changeDecision: "approved", cancelRequested: null, recipient: updated });
  await refresh(page);
  await expect(page.getByText("Магазин одобрил последний запрос")).toBeVisible();
  await expect(page.locator(".detail-section details")).toContainText("Гродно");
  await expect(page.getByText("Запрошенные данные")).toHaveCount(0);
});

test("8.12 after conflict only freshly eligible lines can be submitted", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName, {
    lines: [line(), line("RESERVED", 1), line("RELEASE_PENDING", 2)], totalMinor: 4400,
  });
  const sent: unknown[] = [];
  await page.route(endpoint + "/cancel", route => {
    sent.push(route.request().postDataJSON());
    if (sent.length === 1) {
      Object.assign(order, { version: 5, lines: [line("CANCELLED"), line("RESERVED", 1)], totalMinor: 2200 });
      return route.fulfill({ status: 409, json: { code: "VERSION", message: "Заявка изменена" } });
    }
    return route.fulfill({ json: { ...order, status: "CANCELLED", version: 6 } });
  });
  await page.goto(path);
  await button(page, change).click();
  await expect(page.getByRole("checkbox")).toHaveCount(2);
  await page.getByRole("checkbox").first().check();
  await button(page, "Продолжить").click();
  await button(page, "Подтвердить отказ").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("Проверьте заявку ещё раз");
  await expect(page.locator(".item-row").first()).toContainText("Отменено");
  await button(page, change).click();
  await expect(page.getByRole("dialog", { name: "Отменить всю заявку?" })).toBeVisible();
  await button(page, "Подтвердить отказ").click();
  await expect(page.locator(".order-status h2")).toHaveText("Отменено");
  expect(sent).toEqual([{ version: 4, lineIds: ["line-0"] }, { version: 5, lineIds: ["line-1"] }]);
});

test("9.08 corrected shipment loses the stale stage and a carrier issue offers help", async ({ page, browserName }) => {
  const { order } = await mockOrder(page, browserName, { status: "IN_FULFILLMENT", method: "BELPOST",
    shipment: shipment("ACCEPTED") });
  await page.goto(path + "?section=tracking");
  const tracking = page.locator("#order-tracking");
  await expect(tracking).toContainText("Принято почтой");
  Object.assign(order, { version: 5, status: "DISPATCH_READY", shipment: shipment("REGISTERED") });
  await refresh(page);
  await expect(page.locator(".order-status")).toContainText("Посылка ещё в магазине");
  await expect(tracking).toContainText("Оформлено");
  await expect(tracking).not.toContainText("Принято почтой");
  Object.assign(order, { version: 6, status: "IN_FULFILLMENT", shipment: shipment("LOST_OR_DAMAGED") });
  await refresh(page);
  await expect(tracking.locator(".field-error")).toHaveText("Проблема с посылкой");
  await expect(page.locator(".order-status")).not.toContainText("Следите за посылкой");
  await tracking.getByRole("button", { name: "Написать магазину" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});
