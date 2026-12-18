import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { installMobileMocks } from "./helpers";
import { money } from "../../client/types.js";

const { settings } = JSON.parse(readFileSync(new URL("../../preview/catalog.json", import.meta.url), "utf8"));

async function mockCart(page: Page, browserName: string, count: number, enabled = { EUROPOST: true, BELPOST: true }) {
  const fixture = await installMobileMocks(page, browserName);
  const items = Array.from({ length: count }, (_, index) => ({
    ...fixture.items[index % fixture.items.length],
    id: "cart-item-" + index, title: "Вещь " + (index + 1), sku: "TEST-" + index,
    priceMinor: 1000 + index * 100, available: true,
  }));
  let ids = items.map(item => item.id);
  const orders: { key: string | null; body: Record<string, unknown> }[] = [];
  let orderMode: "success" | "lost" | "changed" | "unavailable" | "profile" = "success";
  const draft = { method: "PICKUP", phone: "+375291234567", draftToken: "test-draft",
    draftRevision: 0, saveRecipient: true, recipientVersion: 0 };
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    user: { id: "cart-buyer", telegramId: "123456789", role: "BUYER" }, dev: false,
  } }));
  await page.route("**/api/settings", route => route.fulfill({ json: {
    ...settings, acceptingOrders: true,
    carriers: { EUROPOST: { enabled: enabled.EUROPOST, terms: "Условия Европочты" },
      BELPOST: { enabled: enabled.BELPOST, terms: "Условия Белпочты" } },
  } }));
  await page.route("**/api/me/selection", async route => {
    if (route.request().method() === "PUT") ids = route.request().postDataJSON().itemIds;
    await route.fulfill({ json: { itemIds: ids, items: items.filter(item => ids.includes(item.id)) } });
  });
  await page.route("**/api/me/checkout-draft", route => route.fulfill({ json: draft }));
  await page.route("**/api/orders", async route => {
    orders.push({ key: await route.request().headerValue("idempotency-key"), body: route.request().postDataJSON() });
    if (orderMode === "lost") { orderMode = "success"; await route.abort("failed"); return; }
    if (orderMode === "profile") {
      orderMode = "success";
      draft.recipientVersion++;
      await route.fulfill({ status: 409, json: { code: "PROFILE_CHANGED", message: "Контакты изменились" } });
      return;
    }
    if (orderMode === "changed") {
      orderMode = "success";
      items[0].priceMinor += 500;
      items[0].version++;
      await route.fulfill({ status: 409, json: { code: "ITEM_CHANGED", message: "Цена изменилась" } });
      return;
    }
    if (orderMode === "unavailable") {
      orderMode = "success";
      items[1].available = false;
      await route.fulfill({ status: 409, json: { code: "AVAILABILITY_CONFLICT", message: "Вещь недоступна" } });
      return;
    }
    await route.fulfill({ json: { id: "test-order", number: 1001, status: "CHECKING", method: "PICKUP",
      lines: [], totalMinor: 0, recipient: draft, createdAt: "2026-01-01T12:00:00Z", ruleSnapshot: {} } });
  });
  await page.route("**/api/operations/*", route => route.fulfill({ status: 404, json: { code: "NOT_FOUND" } }));
  await page.route("**/api/orders/test-order", route => route.fulfill({ status: 404, json: { code: "NOT_FOUND" } }));
  return { items, orders, unexpectedRequests: fixture.unexpectedRequests,
    mode: (mode: typeof orderMode) => { orderMode = mode; } };
}

const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });

for (const count of [1, 3, 8, 12]) {
  test("cart composition and undo with " + count + " items", async ({ page, browserName }) => {
    const { unexpectedRequests } = await mockCart(page, browserName, count);
    await page.goto("/#/selection");
    if (count > 3) {
      const fold = button(page, /^Показать все /);
      await expect(fold).toHaveAttribute("aria-expanded", "false");
      await fold.click();
      await expect(button(page, "Свернуть состав")).toHaveAttribute("aria-expanded", "true");
    }
    await expect(page.locator(".cart-entry")).toHaveCount(count);
    await expect(button(page, count === 1 ? /^Забронировать · / : "Проверить бронь")).toBeEnabled();
    await button(page, "Убрать Вещь 1").click();
    await expect(page.getByRole("status").getByText("Убрано из корзины")).toBeVisible();
    await button(page, "Вернуть").click();
    if (count > 3 && await button(page, /^Показать все /).isVisible()) await button(page, /^Показать все /).click();
    await expect(page.locator(".cart-entry")).toHaveCount(count);
    expect(unexpectedRequests).toEqual([]);
  });
}

test("unavailable part requires confirmation before proceeding with the remainder", async ({ page, browserName }) => {
  const { items, unexpectedRequests } = await mockCart(page, browserName, 3);
  items[1].available = false;
  items[1].temporarilyBusy = true;
  await page.goto("/#/selection");
  await expect(page.getByText("Временно занята")).toBeVisible();
  await expect(button(page, "Подождать или найти похожие")).toBeVisible();
  await expect(button(page, "Проверить бронь")).toHaveCount(0);
  await button(page, /^Продолжить · /).click();
  await expect(page.getByText("Временно занята")).toHaveCount(0);
  await button(page, "Вернуть").click();
  await expect(page.getByText("Временно занята")).toBeVisible();
  await button(page, "Убрать недоступные").click();
  await expect(button(page, "Проверить бронь")).toBeEnabled();
  expect(unexpectedRequests).toEqual([]);
});

test("6.05 carrier changes update terms, preserve the item total and clear office fields", async ({ page, browserName }) => {
  await mockCart(page, browserName, 1);
  await page.goto("/#/selection");
  await button(page, "Доставка").click();
  await button(page, "Белпочта").click();
  const carrier = page.locator(".cart-shipping");
  await expect(carrier).toContainText("Условия Белпочты");
  await expect(carrier).toContainText("Стоимость доставки уточняется при подтверждении заказа. Отправку оформляет сотрудник.");
  await expect(page.locator(".cart-sum")).toContainText("без доставки");
  await expect(page.locator(".cart-sum")).toContainText(money(1000));
  await page.getByLabel("Отделение или его адрес").fill("Тест 1");
  await page.getByLabel("Индекс отделения, если известен").fill("123456");
  await button(page, "Европочта").click();
  await expect(carrier).toContainText("Условия Европочты");
  await expect(carrier).not.toContainText("Условия Белпочты");
  await expect(page.locator(".cart-sum")).toContainText(money(1000));
  await expect(page.getByLabel("Предпочтительное отделение, если известно")).toHaveValue("");
  await expect(page.getByLabel("Индекс отделения, если известен")).toHaveCount(0);
  await button(page, "Белпочта").click();
  await expect(page.getByLabel("Отделение или его адрес")).toHaveValue("");
  await expect(page.getByLabel("Индекс отделения, если известен")).toHaveValue("");
});

test("disabled carrier is not offered", async ({ page, browserName }) => {
  await mockCart(page, browserName, 1, { EUROPOST: true, BELPOST: false });
  await page.goto("/#/selection");
  await button(page, "Доставка").click();
  await expect(button(page, "Европочта")).toBeVisible();
  await expect(button(page, "Белпочта")).toHaveCount(0);
});

test("rules close back to review and changed price requires a fresh review", async ({ page, browserName }) => {
  const { items, orders, mode } = await mockCart(page, browserName, 3);
  await page.goto("/#/selection");
  await button(page, "Проверить бронь").click();
  const review = page.getByRole("dialog", { name: "Проверьте бронь" });
  await expect(review).toBeVisible();
  await review.getByRole("button", { name: "правила магазина и условия обработки данных" }).click();
  await expect(page.getByRole("dialog", { name: "Правила магазина" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(review).toBeVisible();
  mode("changed");
  await review.getByRole("button", { name: /^Забронировать · / }).click();
  await expect(page.getByText("Цена изменилась")).toBeVisible();
  await button(page, "Проверить бронь").click();
  await expect(review.getByText(money(items.reduce((sum, item) => sum + item.priceMinor, 0)), { exact: true }).last()).toBeVisible();
  await review.getByRole("button", { name: /^Забронировать · / }).click();
  await expect.poll(() => orders.length).toBe(2);
  expect(orders[0].body.items).not.toEqual(orders[1].body.items);
});

test("lost response retries the identical operation key and snapshot", async ({ page, browserName }) => {
  const { orders, mode } = await mockCart(page, browserName, 1);
  mode("lost");
  await page.goto("/#/selection");
  await button(page, /^Забронировать · /).click();
  await expect(button(page, "Повторить отправку")).toBeVisible();
  await button(page, "Повторить отправку").click();
  await expect.poll(() => orders.length).toBe(2);
  expect(orders[0].key).toBeTruthy();
  expect(orders[1]).toEqual(orders[0]);
});

test("a checkout availability conflict requires accepting the new composition", async ({ page, browserName }) => {
  const { orders, mode } = await mockCart(page, browserName, 3);
  mode("unavailable");
  await page.goto("/#/selection");
  await button(page, "Проверить бронь").click();
  const review = page.getByRole("dialog", { name: "Проверьте бронь" });
  await review.getByRole("button", { name: /^Забронировать · / }).click();
  await expect(page.getByText("Вещь недоступна", { exact: true })).toBeVisible();
  await button(page, /^Продолжить · /).click();
  await button(page, "Проверить бронь").click();
  await review.getByRole("button", { name: /^Забронировать · / }).click();
  await expect.poll(() => orders.length).toBe(2);
  expect(orders[1].body.items).toEqual([0, 2].map(index => expect.objectContaining({ id: "cart-item-" + index })));
});

test("partially cancelled orders show only remaining photos and count", async ({ page, browserName }) => {
  const { items, unexpectedRequests } = await mockCart(page, browserName, 3);
  await page.route("**/api/me/orders", route => route.fulfill({ json: { orders: [{
    id: "partial-order", number: 1002, method: "PICKUP", status: "CHECKING",
    createdAt: "2026-01-01T12:00:00Z", verifyBy: "2026-01-02T12:00:00Z", totalMinor: items[1].priceMinor + items[2].priceMinor,
    lines: items.map((item, index) => ({
      id: `line-${index}`, itemId: item.id, title: item.title, sku: item.sku,
      priceMinor: item.priceMinor, attributes: item.attributes, media: item.media,
      outcome: index === 0 ? "CANCELLED" : "RESERVED", checked: false,
    })),
  }] } }));
  await page.goto("/#/orders");
  const card = page.locator(".order-card");
  await expect(card).toHaveCount(1);
  await expect(card.getByText(/2 вещи/)).toBeVisible();
  await expect(card.locator(".mini-strip img")).toHaveCount(2);
  expect(unexpectedRequests).toEqual([]);
});

test("5.03 catalog add waits on one card, rolls back an error and retries", async ({ page, browserName }) => {
  const { items } = await installMobileMocks(page, browserName);
  await page.route("**/api/auth/me", route => route.fulfill({ json: { user: { id: "cart-buyer", role: "BUYER" } } }));
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  let writes = 0;
  await page.route("**/api/me/selection", async route => {
    if (route.request().method() === "PUT" && ++writes === 1) {
      await gate;
      await route.fulfill({ status: 503, json: { message: "Не удалось добавить вещь" } });
      return;
    }
    await route.fallback();
  });
  await page.goto("/#/catalog");
  const first = page.locator(".product-card").first();
  const add = first.getByRole("button", { name: "Добавить " + items[0].title + " в корзину" });
  await add.click();
  await expect(add).toBeDisabled();
  await expect(page.locator(".product-card").nth(1).locator(".save-item")).toBeEnabled();
  unblock();
  await expect(first.getByRole("alert")).toContainText("Не удалось добавить вещь");
  await expect(add).toBeEnabled();
  await first.getByRole("button", { name: "Повторить" }).click();
  await expect(first.getByRole("button", { name: /^Убрать .* из корзины$/ })).toBeEnabled();
  await expect(first.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("В корзине. Закрепим при оформлении.")).toBeVisible();
  expect(writes).toBe(2);
});

test("5.14 all unavailable hides checkout and only busy items offer a wait", async ({ page, browserName }) => {
  const { items } = await mockCart(page, browserName, 2);
  for (const item of items) item.available = false;
  items[0].temporarilyBusy = true;
  await page.route("**/api/me/searches", route => route.fulfill({ json: [] }));
  await page.goto("/#/selection");
  await expect(page.getByText("Пока нет доступных вещей.", { exact: false })).toBeVisible();
  await expect(page.locator(".cart-form, .cart-dock")).toHaveCount(0);
  await expect(button(page, "Продолжить выбирать")).toBeEnabled();
  await button(page, "Подождать или найти похожие").click();
  await expect(button(page, "Сообщить, если освободится")).toBeVisible();
  await expect(button(page, "Искать похожие")).toBeEnabled();
  await page.keyboard.press("Escape");
  await button(page, "Похожие вещи").click();
  await expect(button(page, "Искать похожие")).toBeVisible();
  await expect(button(page, "Сообщить, если освободится")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await button(page, "Убрать недоступные").click();
  await expect(button(page, "Посмотреть каталог")).toBeEnabled();
});

test("5.15 failed availability read retains items and retry uses fresh prices and versions", async ({ page, browserName }) => {
  const { items, orders } = await mockCart(page, browserName, 1);
  await page.goto("/#/selection");
  const submit = button(page, /^Забронировать · /);
  await expect(submit).toBeEnabled();
  await page.route("**/api/me/selection", route => route.abort("failed"), { times: 1 });
  await button(page, "Проверить наличие").click();
  await expect(page.getByRole("alert")).toContainText("Нет соединения");
  await expect(page.locator(".cart-entry")).toContainText("Вещь 1");
  await expect(page.locator(".cart-loss")).toHaveCount(0);
  await expect(submit).toBeDisabled();
  items[0].version++;
  items[0].priceMinor = 1800;
  await button(page, "Повторить").click();
  await expect(page.locator(".cart-price")).toHaveText(money(1800));
  await submit.click();
  await expect.poll(() => orders.length).toBe(1);
  expect(orders[0].body.items).toEqual([{ id: items[0].id, version: items[0].version }]);
});

test("5.16 paused checkout keeps viewing and removing items available", async ({ page, browserName }) => {
  const { orders } = await mockCart(page, browserName, 2);
  await page.route("**/api/settings", route => route.fulfill({ json: { ...settings, acceptingOrders: false } }));
  await page.goto("/#/selection");
  await expect(page.getByText("Магазин пока не принимает заявки. Вещи остаются в корзине.")).toBeVisible();
  await expect(button(page, "Проверить бронь")).toBeDisabled();
  await expect(button(page, "Открыть Вещь 1")).toBeEnabled();
  await button(page, "Убрать Вещь 1").click();
  await expect(page.locator(".cart-entry")).toHaveCount(1);
  await expect(button(page, /^Забронировать · /)).toBeDisabled();
  expect(orders).toEqual([]);
});

test("6.07 unsupported Telegram hides contact, refusal and delayed consent preserve manual input", async ({ page, browserName }) => {
  await mockCart(page, browserName, 1);
  await page.goto("/#/selection");
  const phone = page.getByLabel("Телефон для связи");
  const request = button(page, "Взять из Telegram");
  await expect(phone).toBeEditable();
  await expect(request).toHaveCount(0);
  await page.evaluate(() => {
    const app = (window as unknown as { Telegram: { WebApp: { requestContact?: (cb: (ok: boolean) => void) => void } } }).Telegram.WebApp;
    app.requestContact = cb => {
      window.addEventListener("contact-result", event => cb((event as CustomEvent<boolean>).detail), { once: true });
    };
  });
  const respond = (success: boolean) => page.evaluate(ok => { window.dispatchEvent(new CustomEvent("contact-result", { detail: ok })); }, success);
  await phone.fill("+375291234568");
  let reads = 0;
  await page.route("**/api/me/contact", route => route.fulfill({ json: ++reads === 1 ? {} : { phone: "+375331234567" } }));
  await request.click();
  await respond(false);
  await expect(phone).toHaveValue("+375291234568");
  expect(reads).toBe(0);
  await request.click();
  await respond(true);
  await expect(page.getByText("Контакт передан. При необходимости введите номер вручную.")).toBeVisible();
  await request.click();
  await phone.fill("+375291234569");
  await respond(true);
  await expect(phone).toHaveValue("+375291234569");
  expect(reads).toBe(1);
  await request.click();
  await respond(true);
  await expect(phone).toHaveValue("+375331234567");
});

test("6.11 multiline comment is reviewed once and absent from the next checkout", async ({ page, browserName }) => {
  const { orders } = await mockCart(page, browserName, 2);
  await page.goto("/#/selection");
  const comment = page.getByLabel("Комментарий, необязательно");
  const text = "Если возможно,\nподготовьте к вечеру";
  await expect(page.locator(".cart-comment")).toBeVisible();
  await expect(comment).toBeHidden();
  await page.getByText("Комментарий магазину").click();
  await comment.fill(text);
  await button(page, "Проверить бронь").click();
  await expect(page.getByRole("dialog").locator(".pre-wrap").filter({ hasText: "Если возможно" })).toHaveText(text);
  await button(page, /^Забронировать · /).click();
  await expect(page).toHaveURL(/orders\/test-order/);
  expect(orders[0].body.comment).toBe(text);
  await page.goto("/#/selection");
  await page.getByText("Комментарий магазину").click();
  await expect(comment).toHaveValue("");
});

for (const useSaved of [true, false]) {
  test("6.17 changed profile compares both numbers and retries with a fresh version and the same basket, saved contacts: " + useSaved, async ({ page, browserName }) => {
    const { orders, mode } = await mockCart(page, browserName, 1);
    mode("profile");
    const phone = "+375331112233";
    await page.route("**/api/me/recipient-profile", route => route.fulfill({ json: { version: 1, enabled: true, recipient: { phone } } }));
    await page.goto("/#/selection");
    const submit = button(page, /^Забронировать · /);
    await submit.click();
    await expect(page.getByRole("alert")).toContainText("Контакты изменились");
    await expect(submit).toBeDisabled();
    await button(page, "Загрузить актуальные данные").click();
    const comparison = page.getByRole("dialog", { name: "Проверьте контакты" });
    await expect(comparison).toContainText("+375291234567");
    await expect(comparison).toContainText(phone);
    const selectedPhone = useSaved ? phone : "+375291234567";
    await button(page, useSaved ? "Использовать сохранённые" : "Оставить введённые").click();
    await expect(page.getByLabel("Телефон для связи")).toHaveValue(selectedPhone);
    await expect(page.locator(".cart-entry")).toContainText("Вещь 1");
    await submit.click();
    await expect.poll(() => orders.length).toBe(2);
    expect(orders[1].body).toMatchObject({ items: orders[0].body.items, phone: selectedPhone, recipientVersion: 1 });
  });
}

for (const oldKey of [false, true]) {
  test("6.24 stale lease is released without a timer, checking the old key first when present: " + oldKey, async ({ page, browserName }) => {
    await mockCart(page, browserName, 1);
    await page.addInitScript(withKey => {
      localStorage.setItem("cart-buyer:checkout-lease", JSON.stringify({ id: "old-lease" }));
      if (withKey) localStorage.setItem("cart-buyer:checkout-operation", JSON.stringify("old-key"));
    }, oldKey);
    const requests: string[] = [];
    await page.route("**/api/operations/old-key", route => {
      requests.push("check");
      return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
    });
    await page.route("**/api/checkout/leases/old-lease", route => {
      requests.push(route.request().method());
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto("/#/selection");
    if (oldKey) {
      await expect(button(page, "Проверить результат")).toBeVisible();
      expect(requests).toEqual([]);
      await button(page, "Проверить результат").click();
    }
    await expect(button(page, /^Забронировать · /)).toBeEnabled();
    await expect.poll(() => requests).toEqual(oldKey ? ["check", "DELETE"] : ["DELETE"]);
    await expect(page.getByRole("timer")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.locator(".cart-page")).not.toContainText(/осталось \d+:\d{2}|удержани[ея]/i);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("cart-buyer:checkout-lease"))).toBe("null");
  });
}
