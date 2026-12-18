import { expect, test } from "@playwright/test";
import { installMobileMocks } from "./helpers.js";

test("unread notification indicator clears after opening the notification", async ({ page, browserName }) => {
  const fixture = await installMobileMocks(page, browserName);
  let unread = true;
  let readRequests = 0;
  let summariesAfterRead = 0;
  const event = {
    id: "test-event", type: "TEST", message: "Тестовое уведомление",
    createdAt: "2026-01-01T12:00:00Z",
  };
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    user: { id: "test-buyer", role: "BUYER" }, dev: false,
  } }));
  await page.route("**/api/me/contact-preference", route => route.fulfill({ json: {
    allowBot: false, channel: "unknown", decided: true, firstOrderId: null, botUsername: null,
  } }));
  await page.route(/\/api\/me\/events(?:\?summary=1)?$/, async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("summary") === "1") {
      if (!unread) summariesAfterRead++;
      await route.fulfill({ json: { unread } });
    } else {
      await route.fulfill({ json: { events: [{ ...event, ...(!unread ? { readAt: "2026-01-01T12:01:00Z" } : {}) }] } });
    }
  });
  await page.route("**/api/me/events/test-event/read", async route => {
    expect(route.request().method()).toBe("POST");
    readRequests++;
    unread = false;
    await route.fulfill({ json: {} });
  });

  await page.goto("/#/events");
  const orders = page.getByRole("button", { name: "Мои заявки" });
  await expect(orders.locator(".unread-dot")).toBeVisible();
  await page.getByRole("button", { name: /Тестовое уведомление/ }).click();
  await expect(orders.locator(".unread-dot")).toHaveCount(0);
  await expect.poll(() => summariesAfterRead).toBeGreaterThan(0);
  expect(readRequests).toBe(1);
  expect(fixture.unexpectedRequests).toEqual([]);
});
