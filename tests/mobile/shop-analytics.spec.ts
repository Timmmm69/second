import { readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { installMobileMocks, sampleTitle } from "./helpers";

const settings = JSON.parse(readFileSync(new URL("../../preview/catalog.json", import.meta.url), "utf8")).settings;
const catalogPath = "/?utm_source=instagram&utm_medium=social&utm_campaign=profile#/catalog";
const buyer = { id: "synthetic-user-id", telegramId: "123456789", role: "BUYER", name: "Synthetic Buyer" };

async function mockShop(page: Page, browserName: string, role = "BUYER", dev = false, enabled = true) {
  const fixtures = await installMobileMocks(page, browserName);
  await page.route("**/api/settings", route => route.fulfill({
    json: { ...settings, acceptingOrders: true, usageAnalytics: enabled },
  }));
  await page.route("**/api/auth/me", route => route.fulfill({ json: { user: { ...buyer, role }, dev } }));
  const records: { data: Record<string, unknown>; referer: string | null }[] = [];
  await page.route("**/api/shop-analytics", async route => {
    const request = route.request();
    records.push({ data: request.postDataJSON(), referer: await request.headerValue("referer") });
    await route.fulfill({ status: 204 });
  });
  return { ...fixtures, records };
}

test("opted-in buyer funnel sends one private event per step and waits for the saved order", async ({ page, browserName }) => {
  const { records, unexpectedRequests } = await mockShop(page, browserName);
  const events = () => records.map(row => row.data.event);
  const draft = { method: "PICKUP", phone: "+375000000000", draftRevision: 0, draftToken: "private-draft-token" };
  await page.route("**/api/me/checkout-draft", route => route.fulfill({ json: draft }));
  const orderId = "1a2b3c4d-1111-4111-8111-111111111111";
  const order = { id: orderId, number: 1001, method: "PICKUP", status: "CHECKING", lines: [],
    totalMinor: 0, recipient: draft, createdAt: "2026-01-01T12:00:00Z", ruleSnapshot: {} };
  let allowOrder = false;
  await page.route("**/api/orders", route => allowOrder ? route.fulfill({ json: order })
    : route.fulfill({ status: 400, json: { code: "INVALID_ORDER", message: "Тестовый отказ" } }));
  await page.route("**/api/orders/" + orderId, route => route.fulfill({ json: order }));

  await page.goto(catalogPath);
  await expect(page.getByRole("button", { name: "Разрешить", exact: true })).toBeVisible();
  expect(events()).toEqual([]);
  await page.getByRole("button", { name: "Разрешить", exact: true }).click();
  await expect.poll(events).toEqual(["shop_opened"]);
  const card = page.getByRole("button", { name: "Открыть " + sampleTitle });
  await card.click();
  await expect.poll(events).toContain("product_viewed");
  await page.getByRole("button", { name: "В корзину", exact: true }).click();
  await expect.poll(events).toContain("selection_added");
  await page.getByRole("button", { name: "Перейти в корзину", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Забронировать · / })).toBeEnabled();
  await expect.poll(events).toContain("checkout_started");
  const submit = page.getByRole("button", { name: /^Забронировать · / });
  await submit.click();
  await expect(page.getByText("Тестовый отказ")).toBeVisible();
  expect(events()).not.toContain("order_submitted");
  allowOrder = true;
  await submit.click();
  await expect.poll(events).toContain("order_submitted");
  await page.goto(catalogPath);
  await card.click();
  await expect(page.getByRole("heading", { name: sampleTitle, level: 1 })).toBeVisible();
  expect(events()).toEqual(["shop_opened", "product_viewed", "selection_added", "checkout_started", "order_submitted"]);
  expect(new Set(records.map(row => row.data.visit)).size).toBe(1);
  for (const row of records) {
    expect(row.referer).toBeNull();
    expect(row.data).toEqual({ event: expect.any(String), visit: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      channel: "browser", consent: true, source: "instagram_profile",
      ...(["product_viewed","selection_added"].includes(String(row.data.event)) ? {itemId: expect.any(String)} : {}) });
  }
  expect(unexpectedRequests).toEqual([]);
});

test("decline, allow in the menu and withdraw govern private search diagnostics", async ({ page, browserName }) => {
  const { records, unexpectedRequests } = await mockShop(page, browserName);
  const query = "private-search-value";
  await page.route("**/api/catalog?**", route => new URL(route.request().url()).searchParams.get("q") === query
    ? route.fulfill({ json: { items: [], nextCursor: null } }) : route.fallback());
  await page.goto("/?utm_source=private-referrer#/catalog");
  await page.getByRole("button", { name: "Отказаться" }).click();
  await page.reload();
  await expect(page.getByRole("button", { name: "Открыть " + sampleTitle })).toBeVisible();
  expect(records).toHaveLength(0);
  await page.getByRole("button", { name: "Меню магазина" }).click();
  await page.getByRole("button", { name: "Разрешить статистику" }).click();
  await expect.poll(() => records.map(row => row.data.event)).toEqual(["shop_opened"]);
  await page.keyboard.press("Escape");
  await page.getByRole("searchbox").fill(query);
  await page.getByRole("button", { name: "Найти вещи" }).click();
  await expect.poll(() => records.map(row => row.data.event)).toEqual(["shop_opened", "search_no_results"]);
  expect(records[1].data).toEqual({ event: "search_no_results", visit: records[0].data.visit,
    channel: "browser", consent: true, source: "unmarked" });
  expect(records[1].referer).toBeNull();
  await page.getByRole("button", { name: "Меню магазина" }).click();
  await page.getByRole("button", { name: "Отключить статистику" }).click();
  await page.goto("/#/catalog");
  await expect(page.getByRole("searchbox")).toHaveValue("");
  expect(await page.evaluate(() => localStorage.getItem("catalogFilters"))).not.toContain(query);
  expect(await page.evaluate(() => localStorage.getItem("catalogStartup"))).not.toContain(query);
  await page.getByRole("searchbox").fill(query);
  await page.getByRole("button", { name: "Очистить поиск" }).click();
  await page.getByRole("button", { name: "Найти вещи" }).click();
  await page.getByRole("button", { name: "Открыть " + sampleTitle }).click();
  await expect(page.getByRole("button", { name: "В корзину", exact: true })).toBeEnabled();
  expect(records).toHaveLength(2);
  expect(unexpectedRequests).toEqual([]);
});

for (const mode of ["OWNER", "STAFF", "dev", "disabled", "global-privacy"] as const) {
  test("saved consent respects the " + mode + " exclusion", async ({ page, browserName }) => {
    const role = mode === "OWNER" || mode === "STAFF" ? mode : "BUYER";
    const { records } = await mockShop(page, browserName, role, mode === "dev", mode !== "disabled");
    await page.addInitScript(globalPrivacy => {
      localStorage.setItem("luchok:usage-consent-v2", "yes");
      if (globalPrivacy) Object.defineProperty(navigator, "globalPrivacyControl", { get: () => true });
    }, mode === "global-privacy");
    await page.goto(catalogPath);
    await page.getByRole("button", { name: "Открыть " + sampleTitle }).click();
    await expect(page.getByRole("button", { name: "В корзину", exact: true })).toBeEnabled();
    expect(records).toHaveLength(0);
  });
}

for (const role of ["BUYER", "OWNER"] as const) {
  test("a Telegram launch waits for the verified " + role + " identity before tracking", async ({ page, browserName }) => {
    const { records } = await mockShop(page, browserName);
    await page.addInitScript(() => localStorage.setItem("luchok:usage-consent-v2", "yes"));
    await page.route("**/api/auth/me", route => route.fulfill({ json: { user: null, dev: false } }));
    let releaseLogin!: () => void;
    const hold = new Promise<void>(resolve => { releaseLogin = resolve; });
    await page.route("**/api/auth/telegram", async route => {
      await hold;
      await route.fulfill({ json: { user: { ...buyer, role }, dev: false } });
    });
    await page.goto("/?tgWebAppStartParam=src_shop_qr");
    await page.getByRole("button", { name: "Открыть " + sampleTitle }).click();
    await expect(page.getByRole("heading", { name: sampleTitle })).toBeVisible();
    expect(records).toHaveLength(0);

    const login = page.waitForRequest("**/api/auth/telegram");
    await page.evaluate(() => {
      const telegram = (window as Window & { Telegram?: { WebApp: { initData: string } } }).Telegram!;
      telegram.WebApp.initData = "start_param=src_shop_qr";
    });
    await page.getByRole("button", { name: "Меню магазина" }).click();
    await login;
    expect(records).toHaveLength(0);
    const authenticated = page.waitForResponse("**/api/auth/telegram");
    releaseLogin();
    await authenticated;
    if (role === "BUYER") {
      await expect.poll(() => records.some(row => row.data.event === "shop_opened")).toBe(true);
      expect(records.every(row => row.data.channel === "telegram" && row.data.source === "shop_qr")).toBe(true);
    } else {
      await expect(page.getByRole("button", { name: "Режим сотрудника" }).first()).toBeVisible();
      expect(records).toHaveLength(0);
    }
  });
}
