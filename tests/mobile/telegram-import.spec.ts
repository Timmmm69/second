import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { installMobileMocks, sampleId } from "./helpers.js";
import { parseCaption } from "../../server/telegram-caption.js";

test("owner connects a channel and reviews a Telegram draft before normal publication", async ({ page, browserName }, testInfo) => {
  const mobile = await installMobileMocks(page, browserName);
  const fixture = JSON.parse(readFileSync(new URL("../../preview/catalog.json", import.meta.url), "utf8"));
  const categories = [{ id: "shirts", name: "Рубашки", measurements: ["chest"], archived: false }];
  const draft = {
    ...parseCaption("Рубашка Zara, размер M, цена 85,50 BYN, ПОГ 51,5 см", true, categories),
    id: sampleId, sku: "V-12345678", publication: "DRAFT", physical: "INTAKE", version: 1,
    media: [], telegramSource: { url: "https://t.me/shop_test/7", incomplete: false },
  };
  let connected = false, published = false;
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    user: { id: "owner-test", telegramId: "991122334", role: "OWNER" }, dev: false,
  } }));
  await page.route("**/api/staff/categories", route => route.fulfill({ json: categories }));
  await page.route("**/api/owner/settings", route => route.fulfill({ json: fixture.settings }));
  await page.route("**/api/owner/telegram-channel", route => {
    if (route.request().method() === "PUT") {
      if (route.request().postDataJSON().channel === "@denied")
        return route.fulfill({ status: 403, json: { message: "Нет доступа к каналу" } });
      connected = route.request().postDataJSON().channel === "@shop_test";
    }
    return route.fulfill({ json: { generation: sampleId, chatId: connected ? "-10077" : null, title: "Лучок" } });
  });
  await page.route(/\/api\/staff\/items\?/, route => route.fulfill({ json: { items: connected ? [draft] : [] } }));
  await page.route("**/api/staff/items/" + sampleId, route => route.fulfill({ json: draft }));
  await page.route("**/api/staff/items/" + sampleId + "/publish", route => {
    published = route.request().postDataJSON().checked;
    return route.fulfill({ json: { ...draft, publication: "PUBLISHED", physical: "AVAILABLE", telegramSource: undefined } });
  });
  await page.goto("/#/owner/settings");
  await page.getByText("Telegram-канал", { exact: true }).click();
  const input = page.getByLabel("Имя или ID канала");
  await input.fill("@denied");
  await page.getByRole("button", { name: "Подключить канал" }).click();
  await expect(page.getByRole("alert")).toContainText("Нет доступа к каналу");
  await input.fill("@shop_test");
  await page.getByRole("button", { name: "Подключить канал" }).click();
  await expect(page.getByText(/Доступ проверен/)).toBeVisible();
  await page.locator("details").filter({ hasText: "Telegram-канал" }).screenshot({ path: testInfo.outputPath("channel.png") });
  await page.goto("/#/staff/items");
  await page.getByRole("button", { name: "Черновики" }).click();
  await expect(page.getByText("Из Telegram")).toBeVisible();
  await expect(page.getByRole("link", { name: "Оригинал" })).toHaveAttribute("href", draft.telegramSource.url);
  const row = page.locator(".staff-item-row").first();
  await row.screenshot({ path: testInfo.outputPath("draft.png") });
  expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.getByRole("button", { name: /Рубашка Zara/ }).click();
  await expect(page.getByLabel("Цена, BYN *")).toHaveValue("85,50");
  await expect(page.getByLabel("Грудь, полуобхват")).toHaveValue("51,5");
  const publish = page.getByRole("button", { name: "Опубликовать", exact: true });
  await expect(publish).toBeDisabled();
  expect(published).toBe(false);
  await page.getByLabel("Проверил вещь и её наличие в зале").check();
  await publish.click();
  await expect(page.getByRole("button", { name: "Снять с витрины" })).toBeVisible();
  expect(published).toBe(true);
  expect(mobile.pageErrors).toEqual([]);
  expect(mobile.unexpectedRequests).toEqual([]);
});
