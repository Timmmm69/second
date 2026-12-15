import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { Settings } from "../../client/types.js";
import { installMobileMocks } from "./helpers.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../preview/catalog.json", import.meta.url), "utf8"),
) as { settings: Settings };

test("OWNER edits carrier settings without Telegram reauthorization or one-time code", async ({ page, browserName }, testInfo) => {
  const mobile = await installMobileMocks(page, browserName);
  let stored = structuredClone(fixture.settings);
  let saveCalls = 0;
  let ownerCodeSent = false;

  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: { user: { id: "owner-test", telegramId: "991122334", role: "OWNER" }, dev: false },
    }),
  );
  await page.route("**/api/staff/categories", (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route("**/api/owner/settings", (route) => {
    if (route.request().method() === "PATCH") {
      saveCalls++;
      ownerCodeSent ||= "x-owner-code" in route.request().headers();
      const input = route.request().postDataJSON() as Settings;
      stored = { ...input, version: input.version + 1 };
    }
    return route.fulfill({ json: stored });
  });
  await page.route("**/api/settings", (route) => route.fulfill({ json: stored }));

  await page.route("**/api/owner/analytics?*", route => {
    const days = Number(new URL(route.request().url()).searchParams.get("days"));
    return route.fulfill({ json: {
      days, firstDay: days === 7 ? "2026-12-09" : "2026-11-16", lastDay: "2026-12-15",
      orders: days, pickupOrders: days - 3, europostOrders: 2, belpostOrders: 1,
      pickupItems: 5, deliveredItems: 3, receivedReturnItems: 1, handedOverMinor: 35000,
    } });
  });
  await page.goto("/#/owner");
  await expect(page.getByRole("heading", { name: "Магазин", exact: true })).toBeVisible();
  await expect(page.locator(".ring strong")).toHaveText("7");
  await page.getByRole("button", { name: "30 дней" }).click();
  await expect(page.locator(".ring strong")).toHaveText("30");
  await expect(page.getByRole("button", { name: "История действий", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Состояние системы", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("owner.png"), fullPage: true });
  await page.getByRole("button", { name: "Настройки магазина" }).click();
  await expect(page.getByRole("heading", { name: "Настройки магазина", exact: true })).toBeVisible();
  await page.getByText("Часы работы", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Особый график работы" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Добавить особый день" })).toBeVisible();
  await expect(page.getByText("Тексты для покупателей", { exact: true })).toBeVisible();
  await page.locator("summary").filter({ hasText: "Приём заявок" }).click();
  await expect(page.getByRole("checkbox", { name: "Принимать новые заявки" })).toBeVisible();
  await page.getByText("Способы доставки", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Подтверждение владельца" })).toHaveCount(0);
  await expect(page.getByLabel("Одноразовый код владельца")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Подтвердить авторизацию Telegram" })).toHaveCount(0);

  const carrierCheckboxes = page.getByRole("checkbox", { name: "Доступна покупателям" });
  await expect(carrierCheckboxes).toHaveCount(2);
  await carrierCheckboxes.first().check();
  await carrierCheckboxes.nth(1).check();
  await page.getByRole("button", { name: "Сохранить настройки" }).click();
  await expect(page.getByRole("status")).toContainText("Настройки сохранены. Ранее обещанные сроки не будут сокращены.");
  expect(saveCalls).toBe(1);
  expect(ownerCodeSent).toBe(false);

  await page.reload();
  await page.getByText("Способы доставки", { exact: true }).click();
  const persistedCheckboxes = page.getByRole("checkbox", { name: "Доступна покупателям" });
  await expect(persistedCheckboxes.first()).toBeChecked();
  await expect(persistedCheckboxes.nth(1)).toBeChecked();
  expect(mobile.pageErrors).toEqual([]);
  expect(mobile.unexpectedRequests).toEqual([]);
});
