import { expect, test } from "@playwright/test";
import type { Order } from "../../client/types.js";
import { installMobileMocks } from "./helpers.js";

for (const count of [0, 1, 2]) {
  test("employee reports " + count + " of two items found", async ({ page, browserName }, testInfo) => {
    const mobile = await installMobileMocks(page, browserName);
    const user = { id: "staff-test", telegramId: "990000002", role: "STAFF" };
    const order: Order = {
      id: "packing-test", number: 1845, version: 1, method: "PICKUP", status: "CHECKING",
      reservationStatus: "VERIFYING", totalMinor: 8000,
      createdAt: "2026-12-15T13:20:00Z", verifyBy: "2026-12-16T07:16:00Z",
      recipient: { method: "PICKUP", phone: "+375291234567", fullName: "Тестовый покупатель", city: "", office: "", postalCode: "", comment: "" },
      buyer: { displayName: "Тестовый покупатель", telegramId: "900000000001", canNotify: count !== 0 },
      lines: mobile.items.slice(0, 2).map((item, i) => ({
        id: "line-" + i, itemId: item.id, title: i ? "Прямые джинсы" : "Бомбер карамельного цвета",
        sku: "ЛЧ-000" + (i + 1), priceMinor: i ? 3500 : 4500, storageLocation: "Рейл " + (i + 2),
        attributes: item.attributes, media: item.media, outcome: "RESERVED", checked: false,
      })),
    };
    const requests: unknown[] = [];
    await page.route("**/api/auth/me", route => route.fulfill({ json: { user, dev: false } }));
    await page.route("**/api/staff/categories", route => route.fulfill({ json: [] }));
    await page.route("**/api/staff/queue?*", route => route.fulfill({ json: {
      orders: [order], issues: [], counts: { checking: 1, pickup: 0, shipping: 0 },
    } }));
    await page.route("**/api/orders/packing-test", route => route.fulfill({ json: order }));
    await page.route("**/api/staff/orders/packing-test/assign", route => {
      order.assignedTo = user.id;
      order.version++;
      return route.fulfill({ json: order });
    });
    await page.route("**/api/staff/orders/packing-test/pack", route => {
      requests.push(route.request().postDataJSON());
      order.status = count === 0 ? "CANCELLED" : count === 1 ? "AWAITING_CUSTOMER" : "READY_FOR_PICKUP";
      if (!count) order.unavailableMessage = "К сожалению, ни одной вещи из заказа №1845 не оказалось в наличии.";
      if (count === 1) order.proposal = { packed: true, lineIds: ["line-0"], respondBy: order.verifyBy, message: "Заказ готов частично." };
      if (count === 2) order.pickupDeadline = order.verifyBy;
      order.version++;
      return route.fulfill({ json: order });
    });
    await page.goto("/#/staff/queue");
    const button = (name: string) => page.getByRole("button", { name });
    await expect(button("№1845")).toBeVisible();
    if (count === 1) await page.screenshot({ path: testInfo.outputPath("queue.png") });
    await button("№1845").click();
    await expect(page.getByText("Выбрано 0 из 2")).toBeVisible();
    if (count) {
      for (let i = 0; i < count; i++) {
        await page.getByRole("checkbox", { name: order.lines[i].title }).click();
        await expect(page.getByText("Выбрано " + (i + 1) + " из 2")).toBeVisible();
      }
      await expect(button("Ничего не нашли?")).toHaveCount(0);
      if (count === 1) {
        await expect(page.getByText("Нет в наличии · Прямые джинсы")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("packing.png"), fullPage: true });
      }
      await button("Сообщить о готовности").click();
      await expect(page.getByText(count === 1 ? /Ждём согласия покупателя/ : "Заказ собран")).toBeVisible();
      expect(requests).toEqual([{ version: 2, foundItemIds: order.lines.slice(0, count).map(l => l.itemId) }]);
    } else {
      await expect(page.getByRole("link", { name: /Позвоните по номеру/ })).toHaveAttribute("href", "tel:+375291234567");
      await button("Ничего не нашли?").click();
      await button("Вернуться к сборке").click();
      expect(requests).toHaveLength(0);
      await button("Ничего не нашли?").click();
      await expect(page.getByText(/ни одной вещи из заказа №1845/)).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("confirm.png") });
      await button("Отменить заказ и сообщить").click();
      await expect(page.getByText("Заказ отменён", { exact: true })).toBeVisible();
      expect(requests).toEqual([{ version: 1, unavailable: true }]);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(mobile.pageErrors).toEqual([]);
    expect(mobile.unexpectedRequests).toEqual([]);
  });
}
