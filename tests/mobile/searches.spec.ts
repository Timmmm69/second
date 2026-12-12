import { expect, test } from "@playwright/test";
import { installMobileMocks, screenshot } from "./helpers.js";
import type { SavedSearch } from "../../shared/search.js";

test("free search from catalog, declined permission, measurements, management and busy item", async ({
  page,
  browserName,
}, info) => {
  const mobile = await installMobileMocks(page, browserName);
  const item = mobile.items[0];
  let search: SavedSearch | undefined;
  let canWrite = false;
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { user: { id: "test", role: "BUYER" }, dev: false } }),
  );
  await page.route("**/api/me/contact-preference", (route) =>
    route.fulfill({ json: { channel: canWrite ? "available" : "unknown" } }),
  );
  await page.route("**/api/me/searches**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: search ? [search] : [] });
    if (request.method() === "DELETE") search = undefined;
    else
      search = {
        id: "s",
        active: true,
        ...search,
        ...request.postDataJSON(),
        version: (search?.version ?? 0) + 1,
      };
    await route.fulfill({ json: { search } });
  });
  await page.route(/\/api\/catalog(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        items: new URL(route.request().url()).searchParams.get("q") === "тренч 52" ? [] : [item],
        nextCursor: null,
      },
    }),
  );
  await page.route("**/api/items/" + item.id, (route) =>
    route.fulfill({ json: { ...item, available: false, temporarilyBusy: true } }),
  );
  await page.goto("/#/catalog");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Скрыть подсказку").click();
  await page.evaluate(() => {
    (window as any).Telegram.WebApp.requestWriteAccess = (cb: (result: boolean) => void) => cb(false);
  });
  const input = page.getByRole("searchbox");
  await input.fill("тренч 52");
  await button("Найти вещи").click();
  await expect(page.getByText("тренч · Размер 52")).toBeVisible();
  await expect(button("Обхват талии")).toHaveCount(0);
  await button("Сообщить бесплатно").scrollIntoViewIfNeeded();
  await screenshot(page, info, "empty-search");
  await button("Сообщить бесплатно").click();
  await expect(button("Открыть чат")).toBeVisible();
  expect(search).toBeUndefined();
  await button("Изменить поиск").click();
  await button("Ширина по талии").click();
  await expect(page.getByText(/Талия, полуобхват 52 см/)).toBeVisible();
  canWrite = true;
  await button("Сообщить бесплатно").click();
  await button("Пауза").click();
  await button("Возобновить").click();
  await expect(button("Пауза")).toBeVisible();
  expect((search as SavedSearch | undefined)?.criteria).toEqual({ kind: ["тренч"], waist: ["52"] });
  await screenshot(page, info, "saved");
  await button("Удалить").click();
  await expect(button("Пауза")).toHaveCount(0);
  await button("Вернуться в каталог").click();
  await input.fill("платье");
  await button("Найти вещи").click();
  await expect(button("Сообщать о новых")).toBeVisible();
  await button("Сообщать о новых").click();
  await expect(page.getByText("Поиск включён")).toBeVisible();
  await page
    .locator(".product-card")
    .first()
    .getByRole("button", { name: /Открыть/ })
    .first()
    .click();
  const watch = button("Сообщить, если освободится");
  await watch.scrollIntoViewIfNeeded();
  await expect(watch).toBeVisible();
  await screenshot(page, info, "busy-item");
  await watch.click();
  await expect(page.getByText(/Сообщим один раз/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(mobile.pageErrors).toEqual([]);
});

test("empty store and load failure never offer an unrestricted subscription", async ({ page, browserName }) => {
  await installMobileMocks(page, browserName);
  await page.route(/\/api\/catalog(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }),
  );
  await page.goto("/#/catalog");
  await expect(page.getByText("Пока ничего не нашли")).toBeVisible();
  await expect(page.getByText("Сообщить бесплатно")).toHaveCount(0);
  await page.route(/\/api\/catalog(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 422, json: { message: "Ошибка каталога" } }),
  );
  await page.getByRole("searchbox").fill("тренч 52");
  await page.getByRole("button", { name: "Найти вещи" }).click();
  await expect(page.getByText("Ошибка каталога")).toBeVisible();
  await expect(page.getByText("Сообщить бесплатно")).toHaveCount(0);
});
test("an alert opens a sold item directly without offering a release watch", async ({ page, browserName }) => {
  const { items } = await installMobileMocks(page, browserName);
  const id = "11111111-1111-4111-8111-111111111111";
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { user: { id: "test", role: "BUYER" }, dev: false } }),
  );
  await page.route("**/api/me/search-links/" + id, (route) => route.fulfill({ json: { ids: [items[0].id] } }));
  await page.route("**/api/me/searches", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/items/" + items[0].id, (route) =>
    route.fulfill({ json: { ...items[0], available: false } }),
  );
  await page.goto("/?launch=notice_" + id);
  await expect(page.getByText("Сейчас недоступно")).toBeVisible();
  await expect(page.getByText("Сообщить, если освободится")).toHaveCount(0);
  await page.getByRole("button", { name: "Искать похожие" }).click();
  await expect(page.getByLabel("Что мне найти?")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
