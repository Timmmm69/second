import { expect, test as base, type Page } from "@playwright/test";
import { filterHeader, installMobileMocks, openFilters, sampleId, sampleTitle } from "./helpers.js";
import type { SavedSearch } from "../../shared/search.js";

const test = base.extend<{ mobile: Awaited<ReturnType<typeof installMobileMocks>> }>({
  mobile: [async ({ page, browserName }, use) => {
    const mobile = await installMobileMocks(page, browserName);
    await use(mobile);
    expect(mobile.pageErrors).toEqual([]);
    expect(mobile.unexpectedRequests).toEqual([]);
  }, { auto: true }],
});

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const catalog = /\/api\/catalog(?:\?.*)?$/;
const saved: SavedSearch = {
  id: "saved", criteria: { kind: ["джинсы"], sizeLabel: ["M"] }, active: false,
  frequency: "daily", item_id: null, version: 7,
};

async function signedIn(page: Page) {
  await page.route("**/api/auth/me", route => route.fulfill({ json: { user: { id: "buyer", role: "BUYER" }, dev: false } }));
  await page.route("**/api/me/contact-preference", route => route.fulfill({ json: { channel: "available" } }));
}

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test("2.01 2.03 2.04 quick rows scroll and combine current category IDs with the audience", async ({ page, mobile }) => {
  await page.route("**/api/categories", route => route.fulfill({ json: [
    { id: "shirts", name: "Блузки" }, { id: "promotion", name: "Новое имя" },
  ] }));
  const item = { ...mobile.items[0], attributes: {}, category: "shirts", categories: ["shirts", "promotion"] };
  await page.route(catalog, route => route.fulfill({ json: { items: [item] } }));
  await page.goto("/#/catalog");
  const row = page.getByRole("group", { name: "Назначение" });
  await expect(page.locator(".product-card")).toContainText("Блузки · Новое имя");
  const arrow = button(page, "Прокрутить: Назначение");
  if (await row.evaluate(el => el.scrollWidth > el.clientWidth + 2)) {
    await arrow.click();
    await expect.poll(() => row.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  } else await expect(arrow).toHaveCount(0);
  await row.getByText("Женское").click();
  await expect(row.getByText("Женское")).toHaveAttribute("aria-pressed", "true");
  const request = page.waitForRequest(r => catalog.test(r.url()) && new URL(r.url()).searchParams.has("category"));
  await button(page, "Новое имя").click();
  const params = new URL((await request).url()).searchParams;
  expect(params.getAll("audience")).toEqual(["Женское"]);
  expect(params.getAll("category")).toEqual(["promotion"]);
  await expect(page.locator(".saved-box")).toContainText("Категория Новое имя");
  await expect(button(page, "Фильтры, выбрано 2")).toBeVisible();
  await row.getByText("Все", { exact: true }).click();
  await expect(button(page, "Новое имя")).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, "Фильтры, выбрано 1")).toBeVisible();
});

test("2.11 stored size system survives migration as a precise filter, separate from RU", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("catalogFilters", JSON.stringify({ sizeLabel: "42", sizeSystem: "EU" })));
  const request = page.waitForRequest(r => catalog.test(r.url()) && new URL(r.url()).searchParams.has("sizeLabel"));
  await page.goto("/#/catalog");
  expect(new URL((await request).url()).searchParams.getAll("sizeLabel")).toEqual(["42 (EU)"]);
  await expect(button(page, "Убрать фильтр: 42 (EU)")).toBeVisible();
  await expect(page.locator(".saved-box")).toContainText("Размер EU 42");
});

test("2.14 2.15 2.17 search inside long lists, select all five attributes and remove only one group", async ({ page }) => {
  await page.route("**/api/categories", route => route.fulfill({ json: [{ id: "warm", name: "Тёплые вещи" }] }));
  await page.route("**/api/catalog/options", route => route.fulfill({ json: {
    brand: ["Ёж", "Марка"], sizeLabel: ["M", "XL"], color: ["Синий"], material: ["Хлопок"], season: ["Лето"],
  } }));
  await openFilters(page);
  const sheet = page.getByRole("dialog");
  await expect(filterHeader(page, "Размер")).toHaveAttribute("aria-expanded", "true");
  await sheet.getByRole("searchbox").fill("xl");
  await expect(sheet.getByRole("checkbox", { name: "M", exact: true })).toHaveCount(0);
  await sheet.getByRole("checkbox", { name: "XL", exact: true }).check();
  await filterHeader(page, "Категория").click();
  await sheet.getByRole("searchbox").fill("не существует");
  await expect(sheet.getByText(/Ничего не найдено/)).toBeVisible();
  await sheet.getByRole("searchbox").fill("ТЕПЛЫЕ");
  await sheet.getByRole("checkbox", { name: "Тёплые вещи" }).check();
  await filterHeader(page, "Бренд").click();
  await sheet.getByRole("searchbox").fill("ЕЖ");
  await expect(sheet.getByText(/Добавить «ЕЖ»/)).toHaveCount(0);
  await sheet.getByRole("searchbox").press("Enter");
  await expect(filterHeader(page, "Бренд")).toContainText("Ёж");
  for (const [label, value] of [["Цвет", "Синий"], ["Материал", "Хлопок"], ["Сезон", "Лето"]]) {
    await filterHeader(page, label).click();
    await sheet.getByRole("checkbox", { name: value }).check();
  }
  await sheet.getByLabel("Цена от, BYN").fill("10,50");
  await sheet.getByRole("button", { name: /^Показать вещи/ }).click();
  const input = page.getByRole("searchbox");
  await input.fill("джинсы");
  const request = page.waitForRequest(r => catalog.test(r.url()) && new URL(r.url()).searchParams.get("q") === "джинсы");
  await input.press("Enter");
  expect(Object.fromEntries(new URL((await request).url()).searchParams)).toMatchObject({
    q: "джинсы", category: "warm", minPrice: "1050", sizeLabel: "XL", brand: "Ёж", color: "Синий",
    material: "Хлопок", season: "Лето",
  });
  await expect(button(page, "Фильтры, выбрано 7")).toBeVisible();
  await expect(page.locator(".active-filters button")).toHaveCount(6);
  await button(page, "Убрать фильтр: Ёж").click();
  await expect(button(page, "Фильтры, выбрано 6")).toBeVisible();
  await expect(button(page, "Убрать фильтр: От 10,50 BYN")).toBeVisible();
  await expect(input).toHaveValue("джинсы");
});

test("2.16 option requests start on open, announce waiting, recover from failure and show current values", async ({ page }) => {
  let requests = 0;
  const hold = gate();
  await page.route("**/api/catalog/options", async route => {
    if (++requests === 1) {
      await hold.ready;
      await route.fulfill({ status: 503, json: { message: "Варианты недоступны" } });
    } else await route.fulfill({ json: { sizeLabel: ["на 110 см"], color: ["Зелёный"] } });
  });
  await page.goto("/#/catalog");
  await expect(page.locator(".product-card").first()).toBeVisible();
  expect(requests).toBe(0);
  await button(page, "Фильтры").click();
  await expect(page.getByText("Загружаем варианты…").filter({ visible: true })).toBeVisible();
  await expect(filterHeader(page, "Цвет")).toBeDisabled();
  hold.release();
  await expect(page.getByRole("alert")).toContainText("Варианты недоступны");
  await button(page, "Повторить").click();
  await expect(page.getByRole("checkbox", { name: "на 110 см" })).toBeVisible();
  await filterHeader(page, "Цвет").click();
  await expect(page.getByRole("checkbox", { name: "Зелёный" })).toBeVisible();
  expect(requests).toBe(2);
});

test("2.25 catalog skeleton and failure never announce a false empty result, retry announces count", async ({ page, mobile }) => {
  const hold = gate();
  let retry = false;
  await page.route(catalog, async route => {
    await hold.ready;
    if (retry) return route.fulfill({ json: { items: mobile.items.slice(0, 3) } });
    await route.fulfill({ status: 503, json: { message: "Каталог недоступен" } });
  });
  await page.goto("/#/catalog");
  const status = page.locator(".catalog-page > [aria-live=polite].sr-only");
  await expect(page.locator(".skeleton-grid")).toBeVisible();
  await expect(status).toHaveText("Ищем вещи");
  await expect(page.getByText("Пока нет вещей")).toHaveCount(0);
  hold.release();
  await expect(page.getByRole("alert")).toContainText("Каталог недоступен");
  await expect(status).not.toContainText("Показано вещей: 0");
  retry = true;
  await button(page, "Повторить").click();
  await expect(status).toHaveText("Показано вещей: 3");
  await expect(page.locator(".product-card")).toHaveCount(3);
});

test("2.29 background check removes a vanished visible item without resetting the scroll position", async ({ page, mobile }) => {
  const now = Date.now();
  await page.clock.setFixedTime(now);
  const items = Array.from({ length: 24 }, (_, i) => ({ ...mobile.items[i % mobile.items.length], id: String(i) }));
  const hold = gate();
  let checking = false;
  let checked: string[] = [];
  await page.route(catalog, async route => {
    if (checking) await hold.ready;
    await route.fulfill({ json: { items: items.filter(item => item.id !== checked[0]) } });
  });
  await page.route("**/api/catalog/availability", route => {
    checked = route.request().postDataJSON().itemIds;
    return route.fulfill({ json: { availableIds: checked.slice(1) } });
  });
  await page.goto("/#/catalog");
  await expect(page.locator(".product-card")).toHaveCount(items.length);
  await page.locator(".product-card").nth(8).evaluate(el => el.scrollIntoView({ block: "start" }));
  const y = await page.evaluate(() => window.scrollY);
  expect(y).toBeGreaterThan(0);
  checking = true;
  await page.clock.setFixedTime(now + 121000);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".product-card")).toHaveCount(items.length - 1);
  expect(checked.length).toBeGreaterThan(0);
  expect(checked.length).toBeLessThan(items.length);
  await expect(page.locator('[data-item-id="' + checked[0] + '"]')).toHaveCount(0);
  expect(Math.abs(await page.evaluate(() => window.scrollY) - y)).toBeLessThan(3);
  const loaded = page.waitForResponse(response => catalog.test(response.url()));
  hold.release();
  await loaded;
  await expect(page.locator(".product-card")).toHaveCount(items.length - 1);
  await expect(page.locator(".catalog-page .sr-only[aria-live]")).toContainText("Показано вещей: 23");
  expect(Math.abs(await page.evaluate(() => window.scrollY) - y)).toBeLessThan(3);
});

test("2.08 2.10 2.12 3.03 offers summarize parsed conditions with results and at zero, both open the editor", async ({ page, mobile }) => {
  await page.route(catalog, route => route.fulfill({ json: {
    items: new URL(route.request().url()).searchParams.get("q") === "ПОГ 52–55" ? [] : mobile.items.slice(0, 2),
  } }));
  await page.goto("/#/catalog");
  const input = page.getByRole("searchbox");
  await input.fill("ищу синие джинсы М от 10,50 до 50 BYN");
  await input.press("Enter");
  await expect(page.locator(".search-found strong")).toHaveText("джинсы · Размер M · Цвет Синий · От 10.50 руб. · До 50 руб.");
  await expect(button(page, "Сообщать о новых")).toBeEnabled();
  await button(page, "Настроить").click();
  await expect(button(page, "Убрать условие «Размер M»")).toBeVisible();
  await button(page, "Отмена").click();
  await input.fill("ПОГ 52–55");
  await input.press("Enter");
  await expect(page.locator(".search-missing")).toContainText("Грудь, полуобхват 52–55 см");
  await expect(button(page, "Включить уведомления")).toBeEnabled();
  await expect(page.locator(".product-card")).toHaveCount(0);
  await button(page, "Изменить поиск").click();
  await expect(button(page, "Убрать условие «Грудь, полуобхват 52–55 см»")).toBeVisible();
  await expect(page.locator(".query-hint")).toContainText("ПОГ 52–55");
});

test("3.04 guests see Telegram sign-in guidance and can open and close a new search from the list", async ({ page }) => {
  await page.goto("/#/catalog");
  await button(page, "Мои поиски").click();
  await expect(page.getByText(/Откройте магазин через Telegram/)).toBeVisible();
  await button(page, "Добавить поиск").click();
  await expect(page).toHaveURL(/#\/searches\/new$/);
  await expect(page.getByRole("heading", { name: "Поиск вещи" })).toBeVisible();
  await button(page, "Мои поиски").click();
  await expect(page).toHaveURL(/#\/searches$/);
  await expect(page.getByRole("heading", { name: "Мои поиски" })).toBeVisible();
});

test("3.07 3.08 3.12 3.14 free alternatives and custom attributes reach the Enter preview without saving", async ({ page }) => {
  await signedIn(page);
  const writes: string[] = [];
  await page.route("**/api/me/searches**", route => {
    writes.push(route.request().method());
    return route.fulfill({ json: [] });
  });
  await page.goto("/#/searches/new");
  await button(page, "Размер, цвет, цена и замеры").click();
  const field = (name: string) => page.getByLabel(name, { exact: true });
  await field("Размер").fill("М или 46");
  await expect(field("Раз в день")).toBeChecked();
  await field("Вещь").fill("джинсы");
  await expect(field("Сразу")).toBeChecked();
  await page.getByText("Раз в день", { exact: true }).click();
  await field("Цвет").fill("Синий или Белый");
  await field("Бренд").fill("Будущий бренд");
  await field("Цена от, руб.").fill("10,50");
  await field("Цена до, руб.").fill("70");
  await page.getByText("Категория и детали", { exact: true }).click();
  await page.getByRole("combobox", { name: "Категория" }).selectOption("trousers");
  await field("Раздел").fill("Мужское или Женское");
  await field("Материал").fill("Лён или Хлопок");
  await field("Сезон").fill("Лето");
  await field("В названии, бренде или артикуле").fill("вышивка или принт");
  await expect(field("Раз в день")).toBeChecked();
  const request = page.waitForRequest(r => catalog.test(r.url()) && new URL(r.url()).searchParams.has("criteria"));
  await field("Добавить условие").press("Enter");
  const params = new URL((await request).url()).searchParams;
  expect(JSON.parse(params.get("criteria")!)).toEqual({
    kind: ["джинсы"], sizeLabel: ["46", "M"], color: ["Белый", "Синий"], brand: ["Будущий бренд"],
    minPrice: ["10.50"], maxPrice: ["70"], category: ["trousers"], audience: ["Женское", "Мужское"],
    material: ["Лён", "Хлопок"], season: ["Лето"], text: ["вышивка", "принт"],
  });
  await expect(page.locator(".stock-preview .search-result").first()).toBeVisible();
  await expect(button(page, "Включить уведомления")).toBeEnabled();
  expect(writes).toEqual([]);
});

test("3.09 3.10 all 16 measurements and growth reach the preview, both waist conversions keep other conditions", async ({ page }) => {
  await page.goto("/#/searches/new");
  const input = page.getByLabel("Что ищете?");
  await input.fill("джинсы 52 до 60 руб.");
  await button(page, "Размер, цвет, цена и замеры").click();
  await button(page, "Обхват талии").click();
  await expect(button(page, "Убрать условие «Обхват талии 52 см»")).toBeVisible();
  await expect(button(page, "Убрать условие «Размер 52»")).toHaveCount(0);
  await expect(button(page, "Убрать условие «До 60 руб.»")).toBeVisible();
  await button(page, "Очистить").click();
  await input.fill("джинсы 52 до 60 руб.");
  await button(page, "Ширина по талии").click();
  await expect(button(page, "Убрать условие «Талия, полуобхват 52 см»")).toBeVisible();
  const group = page.locator("details").filter({ hasText: "Замеры в сантиметрах" });
  await expect(group.locator("input")).toHaveCount(17);
  await expect(group.locator("input").first()).toBeHidden();
  await group.locator("summary").click();
  await expect(group.locator("label").nth(1)).toContainText("Талия, полуобхват");
  const fields: Record<string, string> = {
    growth: "Рост", chest: "Грудь, полуобхват", waist: "Талия, полуобхват", hips: "Бёдра, полуобхват",
    chestCircumference: "Обхват груди", waistCircumference: "Обхват талии", hipCircumference: "Обхват бёдер",
    length: "Длина", sleeve: "Рукав", shoulders: "Плечи", inseam: "Шаговый шов", outseam: "Боковой (внешний) шов",
    rise: "Посадка", width: "Ширина", height: "Высота", depth: "Глубина", strap: "Длина ремня",
  };
  const measurements: Record<string, string[]> = {};
  for (const [key, name] of Object.entries(fields)) {
    const value = key === "waist" ? "52" : String(30 + Object.keys(measurements).length);
    measurements[key] = [value];
    if (key !== "waist") await group.getByLabel(name, { exact: true }).fill(value);
  }
  const request = page.waitForRequest(r => catalog.test(r.url()) && new URL(r.url()).searchParams.has("criteria"));
  await button(page, "Проверить наличие").click();
  expect(JSON.parse(new URL((await request).url()).searchParams.get("criteria")!))
    .toEqual({ ...measurements, kind: ["джинсы"], maxPrice: ["60"] });
  await page.getByLabel("Вещь", { exact: true }).fill("сумка");
  await expect(group.locator("label").nth(1)).toContainText("Ширина");
});

test("3.15 3.17 server response controls when a search is saved, duplicate keeps original pause and cadence on reload", async ({ page }) => {
  await signedIn(page);
  const hold = gate();
  let writes = 0;
  let reads = 0;
  await page.route("**/api/me/searches", async route => {
    if (route.request().method() === "GET") {
      reads++;
      return route.fulfill({ json: [saved] });
    }
    writes++;
    expect(route.request().postDataJSON()).toEqual({ criteria: saved.criteria, frequency: "instant" });
    await hold.ready;
    await route.fulfill({ json: { duplicate: true, search: saved } });
  });
  await page.goto("/#/catalog");
  await page.getByRole("searchbox").fill("джинсы M");
  await button(page, "Найти вещи").click();
  const notify = button(page, "Сообщать о новых");
  await notify.click();
  await expect.poll(() => writes).toBe(1);
  await expect(notify).toBeDisabled();
  await expect(page.getByText("Поиск включён")).toHaveCount(0);
  await expect(page.getByText("Поиск на паузе")).toHaveCount(0);
  hold.release();
  await expect(page.locator(".saved-box")).toContainText("Поиск на паузе");
  await expect(page.locator(".saved-box")).toContainText("Подборка в 18:00");
  await page.locator(".saved-box").getByText("Мои поиски").click();
  await expect(page.locator(".watch")).toHaveCount(1);
  const before = reads;
  await page.reload();
  await expect(page.locator(".watch")).toContainText("На паузе");
  await expect(page.locator(".watch")).toContainText("джинсы · Размер M");
  expect(reads).toBeGreaterThan(before);
  expect(writes).toBe(1);
});

test("3.15 active confirmation appears only after POST succeeds and a new visit reads the saved search", async ({ page }) => {
  await signedIn(page);
  const hold = gate();
  let stored: SavedSearch | undefined;
  await page.route("**/api/me/searches", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: stored ? [stored] : [] });
    await hold.ready;
    stored = { ...saved, active: true, ...route.request().postDataJSON() };
    await route.fulfill({ json: { search: stored } });
  });
  await page.goto("/#/catalog");
  await page.getByRole("searchbox").fill("тренч 52");
  await button(page, "Найти вещи").click();
  await button(page, "Сообщать о новых").click();
  await expect(button(page, "Сообщать о новых")).toBeDisabled();
  await expect(page.getByText("Поиск включён")).toHaveCount(0);
  hold.release();
  await expect(page.getByText("Поиск включён")).toBeVisible();
  await page.goto("/#/searches");
  await expect(page.locator(".watch-state")).toHaveText("Включён");
  await page.reload();
  await expect(page.locator(".watch")).toContainText("тренч · Размер 52");
  await expect(page.locator(".watch-state")).toHaveText("Включён");
});

test("3.19 saved matches retry, paginate by 16 and return via the original list to the filtered catalog", async ({ page, mobile }) => {
  await signedIn(page);
  await page.route("**/api/me/searches", route => route.fulfill({ json: [saved] }));
  let attempt = 0;
  const first = Array.from({ length: 16 }, (_, i) => ({
    ...mobile.items[0], id: i ? "extra-" + i : sampleId, title: i ? "Вещь " + i : sampleTitle,
  }));
  await page.route(catalog, route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("criteria")) return route.fallback();
    expect(params.get("limit")).toBe("16");
    expect(JSON.parse(params.get("criteria")!)).toEqual(saved.criteria);
    if (!attempt++) return route.fulfill({ status: 503, json: { message: "Сбой подбора" } });
    if (params.has("cursor")) {
      expect(params.get("cursor")).toBe(btoa("16"));
      return route.fulfill({ json: { items: [] } });
    }
    return route.fulfill({ json: { items: first, nextCursor: btoa("16") } });
  });
  await page.goto("/#/catalog");
  await button(page, "Женское").click();
  await page.getByRole("searchbox").fill("платье");
  await button(page, "Найти вещи").click();
  await expect(page.locator(".saved-box")).toContainText("платье");
  await button(page, "Мои поиски").click();
  await button(page, "В наличии сейчас").click();
  await expect(page.getByRole("alert")).toContainText("Сбой подбора");
  await button(page, "Повторить").click();
  const results = page.locator(".watch .search-result");
  await expect(results).toHaveCount(16);
  await expect(results.first()).toContainText(/XL.*62,00\s*BYN/);
  await button(page, "Дальше").click();
  await expect(page.getByText("Сейчас подходящих вещей нет.")).toBeVisible();
  await page.locator(".watch").getByText("Назад").click();
  await expect(results).toHaveCount(16);
  await results.first().click();
  await expect(page.getByRole("heading", { name: sampleTitle })).toBeVisible();
  await page.locator(".app-header").getByRole("button", { name: "Назад" }).click();
  await expect(page).toHaveURL(/#\/searches$/);
  await expect(page.locator(".watch")).toContainText("джинсы · Размер M");
  await button(page, "Вернуться в каталог").click();
  await expect(page.getByRole("searchbox")).toHaveValue("платье");
  await expect(button(page, "Женское")).toHaveAttribute("aria-pressed", "true");
});

test("3.20 editing a paused search PATCHes its ID and version, a one-shot watch has no edit action", async ({ page }) => {
  await signedIn(page);
  let current = saved;
  let edits = 0;
  await page.route("**/api/me/searches**", route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: [current,
      { ...saved, id: "once", item_id: sampleId, title: sampleTitle, criteria: {} },
    ] });
    expect(request.method()).toBe("PATCH");
    expect(new URL(request.url()).pathname).toBe("/api/me/searches/saved");
    expect(request.postDataJSON()).toEqual({ version: 7, criteria: { kind: ["джинсы"], sizeLabel: ["L"] }, frequency: "instant" });
    edits++;
    current = { ...current, ...request.postDataJSON(), version: 8 };
    return route.fulfill({ json: { search: current } });
  });
  await page.goto("/#/searches");
  await expect(page.locator(".watch")).toHaveCount(2);
  await expect(page.locator(".watch").last().getByText("Изменить")).toHaveCount(0);
  await button(page, "Изменить").click();
  await expect(page.getByText(/Поиск останется на паузе/)).toBeVisible();
  await expect(page.getByLabel("Раз в день", { exact: true })).toBeChecked();
  await button(page, "Размер, цвет, цена и замеры").click();
  await expect(page.getByLabel("Размер", { exact: true })).toHaveValue("M");
  await page.getByLabel("Размер", { exact: true }).fill("L");
  await page.getByText("Сразу", { exact: true }).click();
  await button(page, "Сохранить изменения").click();
  const updated = page.locator(".watch").first();
  await expect(updated).toContainText("На паузе");
  await expect(updated).toContainText("джинсы · Размер L");
  await expect(updated).toContainText("При появлении");
  expect(edits).toBe(1);
});

test("3.23 returning from chat reloads frequency, blocks repeated action and explains a stale edit", async ({ page }) => {
  await signedIn(page);
  const hold = gate();
  let current = saved;
  let writes = 0;
  await page.route("**/api/me/searches**", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: [current] });
    writes++;
    expect(route.request().postDataJSON().version).toBe(8);
    await hold.ready;
    current = { ...current, active: true, criteria: { kind: ["куртка"] }, version: 9 };
    await route.fulfill({ status: 409, json: { code: "STALE", message: "Поиск изменился" } });
  });
  await page.goto("/#/searches");
  await expect(page.locator(".watch")).toContainText("Подборка в 18:00");
  current = { ...current, frequency: "instant", version: 8 };
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator(".watch")).toContainText("При появлении");
  await button(page, "Изменить").click();
  await button(page, "Сохранить изменения").click();
  await expect(button(page, "Сохраняем…")).toBeDisabled();
  await expect.poll(() => writes).toBe(1);
  hold.release();
  await expect(page.getByText(/Поиск уже изменился.*Откройте его снова/)).toBeVisible();
  await expect(page.locator(".watch")).toContainText("куртка");
  await expect(page.locator(".watch-state")).toHaveText("Включён");
  await button(page, "Изменить").click();
  await expect(button(page, "Убрать условие «куртка»")).toBeVisible();
  expect(writes).toBe(1);
});

test("4.14 4.17 item summary, conditional facts and measurement link show exact names and millimetres in cm", async ({ page, mobile }) => {
  const item = { ...mobile.items[0], measurements: { chest: 525, outseam: 1010, inseam: 0 } };
  await page.route("**/api/items/" + sampleId, route => route.fulfill({ json: item }));
  await page.goto("/#/items/" + sampleId);
  const details = page.locator(".item-details");
  await expect(details.getByRole("heading", { name: sampleTitle })).toBeVisible();
  await expect(details.locator(".muted").first()).toContainText("XL · арт. " + item.sku);
  await expect(details.locator(".item-price")).toHaveText(/62,00\s*BYN/);
  await details.getByText("Характеристики", { exact: true }).click();
  const facts = details.locator(".item-specifications");
  for (const [key, value] of [["Бренд", "Линия"], ["Состав", "Вискоза"], ["Размер", "XL"], ["Сезон", "Лето"]])
    await expect(facts.locator("div").filter({ hasText: key })).toContainText(value);
  await expect(facts.getByText("Изготовитель")).toHaveCount(0);
  await button(page, "Замеры").click();
  const measurements = details.locator("#buyer-item-measurements");
  await expect(measurements.getByRole("heading")).toBeInViewport();
  await expect(measurements.locator("dt")).toHaveText(["Грудь, полуобхват", "Боковой (внешний) шов"]);
  await expect(measurements.locator("dd")).toHaveText(["52,5 см", "101 см"]);
});

test("4.14 4.17 missing details and non-positive measurements have no empty rows or unusable link", async ({ page, mobile }) => {
  await page.route("**/api/items/" + sampleId, route => route.fulfill({ json: {
    ...mobile.items[0], attributes: { color: "#abcdef" }, measurements: { length: 0, sleeve: -1 }, description: "",
  } }));
  await page.goto("/#/items/" + sampleId);
  await expect(page.getByRole("heading", { name: sampleTitle })).toBeVisible();
  await expect(page.locator(".item-details .muted").first()).toHaveText("арт. " + mobile.items[0].sku);
  await expect(button(page, "Замеры")).toHaveCount(0);
  await expect(page.locator("#buyer-item-measurements section")).toHaveCount(0);
  await expect(page.locator(".item-specifications dt")).toHaveText(["Категория"]);
});

for (const status of [400, 404, 410, 422, 503]) {
  test("4.24 direct item HTTP " + status + " offers only the appropriate recovery", async ({ page }) => {
    let calls = 0;
    await page.route("**/api/items/" + sampleId, route => {
      if (++calls > 1) return route.fallback();
      return route.fulfill({ status, json: { message: "Не удалось получить вещь" } });
    });
    await page.goto("/#/items/" + sampleId);
    if (status === 503) {
      await expect(page.getByRole("alert")).toBeVisible();
      await button(page, "Повторить").click();
      await expect(page.getByRole("heading", { name: sampleTitle })).toBeVisible();
      expect(calls).toBe(2);
    } else {
      await expect(page.getByText("Вещь недоступна")).toBeVisible();
      await expect(button(page, "Повторить")).toHaveCount(0);
      await button(page, "Открыть магазин").click();
      await expect(page).toHaveURL(/#\/catalog$/);
      await expect(page.locator(".product-card").first()).toBeVisible();
      expect(calls).toBe(1);
    }
  });
}
