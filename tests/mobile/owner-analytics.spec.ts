import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import { installMobileMocks, sampleId, sampleTitle } from "./helpers";
import { financials, type Report, type Sale } from "../../shared/owner-report";

test("phone report keeps section and period, drills into stock and downloads a workbook", async ({
  page,
  browserName,
}) => {
  const { pageErrors } = await installMobileMocks(page, browserName);
  await page.route("**/api/auth/me", (r) =>
    r.fulfill({ json: { user: { id: "staff", role: "OWNER" }, dev: false } }),
  );
  await page.route("**/api/staff/categories", (r) => r.fulfill({ json: [] }));
  const sale: Sale = {
    day: "2026-10-07",
    hour: 12,
    method: "COUNTER",
    operation: "abc",
    item: sampleId,
    amount: 3210,
    actual: null,
    price: 3210,
    cost: 1050,
    source: null,
    returned: null,
  };
  const sample: Report = {
    days: 7,
    firstDay: "2026-10-01",
    lastDay: "2026-10-07",
    today: "2026-10-07",
    digest: false,
    canNotify: false,
    tickets: [],
    staff: [],
    overdue: [],
    sales: [sale],
    refunds: [],
    expenses: [],
    totals: financials([sale], [], []),
    previous: financials([], [], []),
    previousOrders: 0,
    customers: { first: 0, returning: 0, repeat: 0, purchases: 0, people: 0 },
    steps: {},
    sources: {},
    finished: 0,
    campaigns: [],
    batches: [],
    traffic: [],
    searches: {
      active: 7,
      popular: [],
      sent: 0,
      opened: 0,
      requests: 0,
      demand: [{ label: "Джинсы · 42", people: 7 }],
    },
    pickupItems: 0,
    deliveredItems: 0,
    receivedReturnItems: 0,
    verifiedOrders: 0,
    buyers: 0,
    orders: 0,
    handedOverMinor: 0,
    products: [
      {
        id: sampleId,
        title: sampleTitle,
        sku: "ABC",
        category: "Джинсы",
        size: "42",
        brand: "",
        batch: "Осень",
        cost: 1050,
        photo: null,
        price: 3210,
        available: false,
        published: "2026-08-12",
        requests: 0,
        views: 22,
        adds: 3,
      },
    ],
  };
  await page.route("**/api/owner/analytics?*", (r) => {
    const days = Number(new URL(r.request().url()).searchParams.get("days"));
    return r.fulfill({ json: { ...sample, days, firstDay: days === 1 ? sample.lastDay : sample.firstDay } });
  });
  await page.goto("/#/owner");
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await click("30 дней");
  await click("Подробная аналитика");
  await expect(page.getByRole("button", { name: "30 дней" })).toHaveAttribute("aria-pressed", "true");
  await click("Управление");
  await click("Аналитика");
  await expect(page.getByRole("button", { name: "7 дней" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".ar-number")).toHaveText(/32,1.*BYN/);
  await click("07.10 · 32,1 BYN");
  await page.getByText(/Продажи · 07.10/).click();
  await page.getByText(sampleTitle, { exact: false }).first().click();
  await expect(page.getByText("Сверить с чеком")).toBeVisible();
  await click("Товары");
  await expect(page.getByText("Джинсы · 42", { exact: true })).toBeVisible();
  await click("Сегодня");
  await expect(page.getByText("Что привезти", { exact: true })).toBeVisible();
  for (const name of ["Товары", "Клиенты", "Реклама", "Работа", "Обзор"]) {
    await click(name);
    await expect(page.getByRole("button", { name, exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(await page.locator(".ar").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
      1,
    );
  }
  await expect(page.locator(".ar-chart button")).toHaveCount(6);
  await click("Даты");
  await expect(page.getByLabel("С", { exact: true })).toBeVisible();
  const excel = page.getByRole("button", { name: "Скачать Excel" });
  const menu = page.getByRole("dialog", { name: "Действия с отчётом" });
  await expect(excel).toBeHidden();
  await click("Ещё");
  await expect(menu).toBeVisible();
  await menu.getByRole("button", { name: "Закрыть" }).click();
  await expect(excel).toBeHidden();
  await click("Ещё");
  const download = page.waitForEvent("download", { timeout: 12000 });
  await excel.click();
  await expect(menu).toBeHidden();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.xlsx$/);
  expect(await file.failure()).toBeNull();
  const bytes = await readFile(await file.path());
  expect(bytes.subarray(0, 2).toString()).toBe("PK");
  expect(bytes.includes(Buffer.from("xl/workbook.xml"))).toBe(true);
  expect(pageErrors).toEqual([]);
});
