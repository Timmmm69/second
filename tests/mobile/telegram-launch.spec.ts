import { expect, test, type Page } from "@playwright/test";
import { installMobileMocks, screenshot } from "./helpers.js";

const id = "11111111-1111-4111-8111-111111111111";
const anotherId = "22222222-2222-4222-8222-222222222222";
const user = { id: anotherId, role: "BUYER", telegramId: "2001" };
const order = {
  id, number: "124", version: 1, method: "PICKUP", status: "READY_FOR_PICKUP",
  createdAt: "2026-12-02T15:00:00Z", pickupDeadline: "2026-12-03T15:00:00Z",
  lines: [], totalMinor: 4200,
};

async function authenticatedOrders(page: Page, browserName: string) {
  const mocks = await installMobileMocks(page, browserName);
  await page.route("**/api/auth/me", route => route.fulfill({ json: { user, dev: false } }));
  await page.route("**/api/orders/*", route => {
    return new URL(route.request().url()).pathname.endsWith(id)
      ? route.fulfill({ json: order })
      : route.fulfill({ status: 404, json: { code: "NOT_FOUND", message: "Internal private data" } });
  });
  await page.route("**/api/me/orders", route => route.fulfill({ json: { orders: [order] } }));
  return mocks;
}

test("launch targets override old hash, open a section and stay consumed after navigation", async ({ page, browserName }) => {
  await authenticatedOrders(page, browserName);
  await page.goto(`/?launch=pickup_${id}#/catalog`);
  await expect(page.getByRole("heading", { name: "Как забрать" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/orders/${id}\\?section=pickup$`));
  await page.getByRole("navigation").getByRole("button", { name: "Мои заявки" }).click();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Мои заявки" })).toBeVisible();
});

test("legacy hash, startapp and protected order and staff targets", async ({ page, browserName }) => {
  await authenticatedOrders(page, browserName);
  await page.goto(`/#/orders/${id}`);
  await expect(page.getByRole("heading", { name: "Бронь №124" })).toBeVisible();
  await page.goto(`/?tgWebAppStartParam=order_${anotherId}`);
  await expect(page.getByRole("heading", { name: "Заявка недоступна" })).toBeVisible();
  await expect(page.getByText("Internal private data")).toHaveCount(0);
  await page.goto(`/?launch=staff_order_${id}`);
  await expect(page.getByRole("alert")).toContainText("Этот раздел недоступен.");
});

test("first-order prompt dismisses after an explicit decision and old clients keep preference off", async ({ page, browserName }, info) => {
  await authenticatedOrders(page, browserName);
  let decided = false;
  const enableRequests: boolean[] = [];
  await page.route("**/api/me/contact-preference", route => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      if (body.allowBot) {
        enableRequests.push(body.allowBot);
        return route.fulfill({ status: 409, json: { code: "BOT_ACCESS_PENDING", message: "Not approved" } });
      }
      decided = Boolean(body.dismiss);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { allowBot: false, channel: "unknown", decided, firstOrderId: id, botUsername: "luchok_test_bot" } });
  });
  await page.goto(`/#/orders/${id}?created=1`);
  const enable = page.getByRole("button", { name: "Включить уведомления" });
  await expect(enable).toBeEnabled();
  if (info.project.name === "chromium-390x844") await screenshot(page, info, "first-order-notifications");
  await enable.click();
  await expect(page.getByRole("button", { name: "Открыть чат с ботом" })).toBeVisible();
  await page.getByRole("button", { name: "Не сейчас" }).click();
  await expect(enable).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Бронь №124" })).toBeVisible();
  await expect(enable).toHaveCount(0);
  expect(enableRequests).toEqual([]);
});
