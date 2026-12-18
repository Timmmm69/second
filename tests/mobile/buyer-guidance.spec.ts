import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { installMobileMocks } from "./helpers";

const { settings } = JSON.parse(readFileSync(new URL("../../preview/catalog.json", import.meta.url), "utf8"));
const guide = {
  shipping: "Сотрудник согласует цену и вручную сдаст посылку в отделение.",
  dispatch: "Передадим перевозчику до закрытия следующего рабочего дня.",
  privacy: "Данные нужны для получения вещей.",
  returns: "По возврату обратитесь к продавцу с номером заявки.",
};
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const account = async (page: Page) => {
  await page.route("**/api/auth/me", r => r.fulfill({ json: { user: { id: "buyer-guidance", role: "BUYER" }, dev: false } }));
};
const setup = (page: Page, patch: object) => page.route("**/api/settings", r => r.fulfill({
  json: { ...settings, acceptingOrders: true, buyerGuide: guide, ...patch },
}));

test("5.03 rapid taps on different items preserve both selections and serialize expected IDs", async ({ page, browserName }) => {
  const fixture = await installMobileMocks(page, browserName);
  await account(page);
  const writes: { itemIds: string[]; expected: string[] }[] = [];
  let resume!: () => void;
  const first = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/api/me/selection", async r => {
    if (r.request().method() === "PUT") {
      writes.push(r.request().postDataJSON());
      if (writes.length === 1) await first;
    }
    const itemIds = writes.at(-1)?.itemIds ?? [];
    await r.fulfill({ json: { itemIds, items: fixture.items.filter(item => itemIds.includes(item.id)) } });
  });
  await page.goto("/#/catalog");
  const buttons = page.locator(".product-card .save-item");
  await buttons.first().click();
  await expect.poll(() => writes.length).toBe(1);
  await expect(buttons.first()).toBeDisabled();
  await expect(buttons.nth(1)).toBeEnabled();
  await buttons.nth(1).click();
  await expect(buttons.nth(1)).toBeDisabled();
  resume();
  await expect(page.locator(".save-item.selected")).toHaveCount(2);
  const [a, b] = fixture.items;
  expect(writes).toEqual([{ expected: [], itemIds: [a.id] }, { expected: [a.id], itemIds: [a.id, b.id] }]);
  expect(fixture.unexpectedRequests).toEqual([]);
});

test("10.06/10.08 checkout explains selected carrier, dispatch and privacy, order opens return guidance", async ({ page, browserName }) => {
  const fixture = await installMobileMocks(page, browserName);
  await account(page);
  await setup(page, { documentStatus: "APPROVED", documents: { returns: "Утверждённый документ продавца" },
    carriers: { EUROPOST: { enabled: true, terms: "Условия тестового пункта" }, BELPOST: { enabled: false, terms: "Скрытая служба" } } });
  const item = fixture.items[0];
  await page.route("**/api/me/selection", r => r.fulfill({ json: { itemIds: [item.id], items: [item] } }));
  await page.route("**/api/me/checkout-draft", r => r.fulfill({ json: {
    method: "PICKUP", draftToken: "test-draft", draftRevision: 0, recipientVersion: 0,
  } }));
  await page.route("**/api/orders/old", r => r.fulfill({ json: {
    id: "old", number: "101", method: "PICKUP", createdAt: "2026-12-01T00:00:00Z", status: "FULFILLED",
    lines: [], totalMinor: 0, ruleSnapshot: {},
  } }));
  await page.goto("/#/selection");
  await button(page, "Доставка").click();
  await expect(page.getByLabel("Домашний адрес")).toHaveCount(0);
  await button(page, "Как устроена доставка").click();
  const dialog = page.getByRole("dialog");
  for (const text of [guide.shipping, guide.dispatch, "Условия тестового пункта"])
    await expect(dialog.getByText(text, { exact: true })).toBeVisible();
  await expect(dialog).not.toContainText("Скрытая служба");
  await dialog.getByText("Данные для получения", { exact: true }).click();
  await expect(dialog.getByText(guide.privacy)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".cart-shipping")).toBeVisible();
  await page.goto("/#/orders/old");
  await button(page, "Правила возврата товаров").click();
  await expect(dialog.getByText(guide.returns)).toBeVisible();
  await expect(dialog.getByText("Утверждённый документ продавца")).toBeHidden();
  await dialog.locator("summary").filter({ hasText: "Правила возврата товаров" }).click();
  await expect(dialog.getByText("Утверждённый документ продавца")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/#\/orders\/old$/);
  expect(fixture.pageErrors).toEqual([]);
  expect(fixture.unexpectedRequests).toEqual([]);
});

test("10.09/10.11 explicit Telegram chat, fallback hours and verified phone only", async ({ page, browserName }) => {
  const fixture = await installMobileMocks(page, browserName);
  const phone = "+375290000000";
  await setup(page, { telegramUsername: "@test_shop", phone, phoneIsTest: true });
  await page.goto("/#/support");
  await expect(page.getByText("@test_shop", { exact: true })).toBeVisible();
  await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
  const opened: string[] = [];
  await page.exposeFunction("recordLink", (url: string) => opened.push(url));
  await page.evaluate(() => {
    const w = window as unknown as { recordLink: (url: string) => void; Telegram: { WebApp: { openTelegramLink: (url: string) => void } } };
    w.Telegram.WebApp.openTelegramLink = w.recordLink;
  });
  expect(opened).toEqual([]);
  await button(page, "Открыть чат магазина").click();
  await expect.poll(() => opened).toEqual(["https://t.me/test_shop"]);
  await setup(page, { telegramUsername: "", address: "Тестовый адрес магазина", phone, phoneIsTest: false });
  await page.reload();
  await expect(page.getByText("Тестовый адрес магазина", { exact: true })).toBeVisible();
  await expect(page.getByText(/\d\d:\d\d.*\d\d:\d\d/).first()).toBeVisible();
  await expect(page.locator('a[href^="tel:"]')).toHaveAttribute("href", "tel:" + phone);
  await button(page, "О магазине и условиях покупки").click();
  await expect(page.locator('.about-page a[href^="tel:"]')).toHaveAttribute("href", "tel:" + phone);
  await setup(page, { telegramUsername: "", phone: "+375337777777", phoneIsTest: false });
  await page.reload();
  await expect(page.getByText("Контакт поддержки уточняется.", { exact: false })).toBeVisible();
  await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
  expect(fixture.unexpectedRequests).toEqual([]);
});
