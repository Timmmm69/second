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
    route.fulfill({ json: { channel: canWrite ? "available" : "unknown", botUsername: "test_shop_bot" } }),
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
  await button("Включить уведомления").scrollIntoViewIfNeeded();
  await screenshot(page, info, "empty-search");
  await button("Включить уведомления").click();
  await expect(button("Открыть чат")).toBeVisible();
  expect(search).toBeUndefined();
  await button("Изменить поиск").click();
  await button("Размер, цвет, цена и замеры").click();
  await button("Ширина по талии").click();
  await expect(page.getByRole("button", { name: /Талия, полуобхват 52 см/ })).toBeVisible();
  canWrite = true;
  await button("Включить уведомления").click();
  await button("Пауза").click();
  await button("Возобновить").click();
  await expect(button("Пауза")).toBeVisible();
  expect((search as SavedSearch | undefined)?.criteria).toEqual({ kind: ["тренч"], waist: ["52"] });
  await screenshot(page, info, "saved");
  await button("Удалить").click();
  await button("Да, удалить").click();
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

test("a first search can start with an example, refine its size, and choose a daily message", async ({ page, browserName }, info) => {
  const mobile = await installMobileMocks(page, browserName);
  await page.route("**/api/auth/me", route => route.fulfill({ json: { user: { id: "test", role: "BUYER" }, dev: false } }));
  await page.route("**/api/me/contact-preference", route => route.fulfill({ json: { channel: "available" } }));
  let search: SavedSearch | undefined;
  await page.route("**/api/me/searches", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: search ? [search] : [] });
    search = { id: "first", active: true, version: 1, ...route.request().postDataJSON() };
    await route.fulfill({ json: { search } });
  });
  await page.goto("/#/searches/new");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const save = button("Включить уведомления");
  await expect(save).toBeDisabled();
  await expect(page.getByText("Бесплатно", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Что ищете?" })).toHaveAccessibleDescription(/своими словами.*даже один/);
  await screenshot(page, info, "first-search");
  await button("Джинсы M").click();
  await button("Проверить наличие").click();
  await expect(page.locator(".stock-preview .search-result").first()).toBeVisible();
  expect(search).toBeUndefined();
  await button("Убрать условие «Размер M»").click();
  await page.getByLabel("Добавить условие").fill("L до 50 руб.");
  await button("Размер, цвет, цена и замеры").click();
  await page.getByLabel("Цена от, руб.").fill("60");
  await expect(save).toBeDisabled();
  await page.getByLabel("Цена от, руб.").fill("20");
  await button("Скрыть параметры").click();
  await page.getByText("Раз в день", { exact: true }).click();
  await save.click();
  await expect(button("Пауза")).toBeVisible();
  expect(search?.frequency).toBe("daily");
  expect(search?.criteria).toEqual({ kind: ["джинсы"], sizeLabel: ["L"], minPrice: ["20"], maxPrice: ["50"] });
  await button("Удалить").click();
  await button("Отмена").click();
  await expect(button("Изменить")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(mobile.pageErrors).toEqual([]);
});

test("empty store and load failure never offer an unrestricted subscription", async ({ page, browserName }) => {
  await installMobileMocks(page, browserName);
  await page.route(/\/api\/catalog(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } }),
  );
  await page.goto("/#/catalog");
  await expect(page.getByText("Пока нет вещей")).toBeVisible();
  await expect(page.getByText("Включить уведомления")).toHaveCount(0);
  await page.route(/\/api\/catalog(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 422, json: { message: "Ошибка каталога" } }),
  );
  await page.getByRole("searchbox").fill("тренч 52");
  await page.getByRole("button", { name: "Найти вещи" }).click();
  await expect(page.getByText("Ошибка каталога")).toBeVisible();
  await expect(page.getByText("Включить уведомления")).toHaveCount(0);
});

test("leaving the search editor ignores a late Telegram permission", async ({ page, browserName }) => {
  await installMobileMocks(page, browserName);
  await page.route("**/api/auth/me", route =>
    route.fulfill({ json: { user: { id: "test", role: "BUYER" }, dev: false } }));
  await page.route("**/api/me/contact-preference", route =>
    route.fulfill({ json: { channel: "unknown", botUsername: "test_shop_bot" } }));
  let writes = 0;
  await page.route("**/api/me/searches", route => {
    if (route.request().method() !== "GET") writes++;
    return route.fulfill({ json: [] });
  });
  await page.goto("/#/searches/new");
  await page.evaluate(() => {
    (window as any).Telegram.WebApp.requestWriteAccess = (cb: (result: boolean) => void) => {
      (window as any).latePermission = cb;
    };
  });
  await page.getByRole("button", { name: "Джинсы M" }).click();
  await page.getByRole("button", { name: "Включить уведомления" }).click();
  await page.waitForFunction(() => typeof (window as any).latePermission === "function");
  await page.getByRole("button", { name: "Мои поиски" }).click();
  await expect(page.getByRole("heading", { name: "Мои поиски" })).toBeVisible();
  await page.evaluate(async () => {
    (window as any).latePermission(true);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(writes).toBe(0);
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
  await expect(page.getByLabel("Добавить условие")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
