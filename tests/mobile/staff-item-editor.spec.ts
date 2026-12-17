import { expect, test, type Page, type Route } from "@playwright/test";
import { installMobileMocks, layoutFrames, updateTelegram, sampleId } from "./helpers.js";
import type { Item, Media } from "../../client/types.js";

async function editorFixture(page: Page, browserName: string, firstUpload?: Promise<void>) {
  const mobile = await installMobileMocks(page, browserName);
  const categories = [
    { id: "tops", name: "Футболки и топы", measurements: ["chest", "length"], sortOrder: 10, version: 1, archived: false },
    { id: "trousers", name: "Брюки и джинсы", measurements: ["waist", "inseam"], sortOrder: 20, version: 1, archived: false },
    { id: "dresses", name: "Платья и юбки", measurements: ["chest", "waist", "length"], sortOrder: 30, version: 1, archived: false },
    { id: "accessories", name: "Спортивная одежда", measurements: ["length", "width"], sortOrder: 40, version: 1, archived: false },
  ];
  let saved: Item | null = null;
  let uploaded = 0;
  let draftCreates = 0;
  let savedOrder: string[] = [];
  let lastPatch: Record<string, unknown> | undefined;
  const respond = (route: Route, data: unknown) => route.fulfill({ json: data });
  await page.route("**/api/auth/me", (route) => respond(route, {
    user: { id: "staff-editor-mobile", telegramId: "990000002", role: "STAFF" }, dev: false,
  }));
  await page.route("**/api/staff/categories", (route) => respond(route, categories));
  await page.route("**/api/staff/items/draft", async (route) => {
    draftCreates++;
    const body = route.request().postDataJSON();
    saved = { id: sampleId, sku: "V-MOBILE", title: body.title ?? "",
      category: body.category ?? "", priceMinor: body.priceMinor ?? 0,
      priceMissing: body.priceMinor == null, publication: "DRAFT",
      physical: "INTAKE", version: 1, hasDefect: body.hasDefect ?? false,
      description: body.description ?? "", defectDescription: body.defectDescription ?? "",
      attributes: body.attributes ?? {}, measurements: body.measurements ?? {},
      storageLocation: body.storageLocation ?? "", available: false, media: [] };
    await respond(route, saved);
  });
  await page.route("**/api/staff/media/uploads", async (route) => {
    if (uploaded === 0) await firstUpload;
    uploaded++;
    const media: Media = { id: `mobile-photo-${uploaded}`, url: `/media/mobile-photo-${uploaded}.svg`,
      position: uploaded - 1, role: "DETAIL" };
    if (!saved) throw new Error("Photo must have a draft");
    saved.media = [...saved.media, media];
    await respond(route, media);
  });
  await page.route("**/api/staff/media/mobile-photo-1", async (route) => {
    const { frame, rotation } = route.request().postDataJSON();
    const media = saved!.media[0];
    if (rotation) {
      expect(rotation).toBe(90);
      media.url = "/media/rotated.svg";
    }
    media.frame = frame;
    await respond(route, media);
  });
  await page.route("**/media/rotated.svg", route => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#9bbaa5"/></svg>',
  }));
  await page.route(/\/api\/staff\/items\/[a-f0-9-]+\/media-order$/, async (route) => {
    const body = route.request().postDataJSON();
    if (!saved) throw new Error("Missing draft");
    savedOrder = [...body.ids];
    saved.media = savedOrder.map((id: string, index: number) => ({
      ...saved!.media.find((media) => media.id === id)!, position: index,
    }));
    await respond(route, { ids: savedOrder });
  });
  await page.route(/\/api\/staff\/items\/[a-f0-9-]+$/, async (route) => {
    if (!saved) { await route.fulfill({ status: 404, json: { message: "Не найдено" } }); return; }
    if (route.request().method() === "PATCH") {
      const change = route.request().postDataJSON();
      lastPatch = change;
      saved = { ...saved, ...change, title: change.title ?? "", category: change.category ?? "",
        priceMinor: change.priceMinor ?? 0, priceMissing: change.priceMinor == null,
        version: saved.version + 1 };
    }
    await respond(route, saved);
  });
  return {
    mobile,
    get draftCreates() { return draftCreates; },
    get uploaded() { return uploaded; },
    get attributes() { return saved?.attributes; },
    get savedOrder() { return savedOrder; },
    get lastPatch() { return lastPatch; },
  };
}

test("staff can select six photos first on iOS/Android and reorder without disrupting text input", async ({ page, browserName }) => {
  let releaseUpload!: () => void;
  const activeUpload = new Promise<void>((resolve) => { releaseUpload = resolve; });
  const mock = await editorFixture(page, browserName, activeUpload);
  await page.goto("/#/staff/items/new");
  const uploader = page.getByRole("button", { name: "Выбрать фотографии", exact: true });
  await expect(uploader).toBeVisible();
  const title = page.getByLabel("Название *");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO8B4goAAAAASUVORK5CYII=", "base64");
  await page.locator('input[type="file"]').setInputFiles(
    Array.from({ length: 6 }, (_, i) => ({ name: `photo-${i + 1}.png`, mimeType: "image/png", buffer: png })),
  );
  try {
    await expect(page.getByText("Загружаем фото 1 из 6…")).toBeVisible();
    await title.fill("Не потерять текст");
    await page.getByLabel("Описание").fill("Введено во время загрузки");
    await page.getByLabel("Цена, BYN *").fill("12,50");
    await page.getByRole("button", { name: /Категория/ }).click();
    await page.getByRole("option", { name: "Спортивная одежда" }).click();
    await page.getByLabel("Размер", { exact: true }).fill("s / m");
  } finally {
    releaseUpload();
  }
  await expect(page.getByText("6/12")).toBeVisible();
  expect(mock.draftCreates).toBe(1);
  expect(mock.uploaded).toBe(6);
  await expect(page.getByRole("heading", { name: "Карточка вещи" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Восстановить ввод" })).toHaveCount(0);
  await expect(title).toHaveValue("Не потерять текст");
  await expect(page.getByLabel("Описание")).toHaveValue("Введено во время загрузки");
  await expect(page.getByLabel("Цена, BYN *")).toHaveValue("12,50");
  const size = page.getByLabel("Размер", { exact: true });
  await expect(size).toHaveValue("s / m");
  await page.getByRole("button", { name: "Фото 2: раньше" }).click();
  await expect.poll(() => mock.savedOrder[0]).toBe("mobile-photo-2");
  await expect(page.locator(".media-tile").first()).toContainText("Основное · 1");
  await page.getByRole("button", { name: "Сохранить черновик" }).click();
  await expect.poll(() => mock.attributes).toMatchObject({ sizeSystem: "INT", sizeLabel: "S/M" });
  await expect(size).toHaveValue("S/M");
  await size.fill("110,5 см");
  await page.getByRole("button", { name: "Сохранить черновик" }).click();
  await expect.poll(() => mock.attributes).toMatchObject({ sizeSystem: "CM", sizeLabel: "110,5" });
  await page.reload();
  await expect(size).toHaveValue("110,5 см");
  expect(mock.mobile.pageErrors).toEqual([]);
  expect(mock.mobile.unexpectedRequests.filter((url) => !url.startsWith("blob:"))).toEqual([]);
});

test("catalog framing survives rotation and reload, closing discards changes", async ({ page, browserName }) => {
  const mock = await editorFixture(page, browserName);
  await page.goto("/#/staff/items/new");
  await page.locator('input[type="file"]').setInputFiles({
    name: "photo.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO8B4goAAAAASUVORK5CYII=", "base64"),
  });
  const open = page.getByRole("button", { name: "Настроить кадр фото 1" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Фото в каталоге" });
  const save = dialog.getByText("Сохранить фото");
  await expect(save).toBeEnabled();
  await dialog.getByLabel("Повернуть вправо").click();
  await expect(dialog.getByText("Целиком")).toHaveAttribute("aria-pressed", "true");
  await dialog.getByText("Заполнить").click();
  const preview = dialog.locator(".frame-preview");
  const area = (await preview.boundingBox())!;
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width * 0.7, area.y + area.height / 2);
  await page.mouse.up();
  const image = preview.locator("img");
  await expect.poll(() => image.evaluate(el => parseFloat(el.style.left))).toBeGreaterThan(60);
  const left = await image.evaluate(el => el.style.left);
  await save.click();
  await expect(dialog).toHaveCount(0);
  const thumbnail = page.getByRole("img", { name: "Фото 1", exact: true });
  // Let the post-save refetch commit before WebKit tears down the document.
  await expect(thumbnail).toHaveAttribute("src", "/media/rotated.svg");
  await page.reload();
  await expect(thumbnail).toHaveAttribute("src", "/media/rotated.svg");
  await open.click();
  await expect.poll(() => image.evaluate(el => el.style.left)).toBe(left);
  await dialog.getByText("Целиком").click();
  await dialog.getByLabel("Закрыть").click();
  await expect.poll(() => thumbnail.evaluate(el => el.style.left)).toBe(left);
  expect(mock.mobile.pageErrors).toEqual([]);
});

test("empty draft can be saved and measured; color accepts free text and keyboard does not switch routes", async ({ page, browserName }) => {
  const mock = await editorFixture(page, browserName);
  await page.goto("/#/staff/items/new");
  await page.getByRole("button", { name: "Сохранить черновик" }).click();
  await expect(page.getByRole("heading", { name: "Карточка вещи" })).toBeVisible();
  expect(mock.draftCreates).toBe(1);
  const price = page.getByLabel("Цена, BYN *");
  await price.click();
  const hash = await page.evaluate(() => location.hash);
  await updateTelegram(page, { height: 330 });
  await expect(price).toBeFocused();
  expect(await page.evaluate(() => location.hash)).toBe(hash);
  await price.fill("12,50");
  await page.getByRole("button", { name: "Сохранить черновик" }).click();
  await expect(page.getByText(/Черновик сохранён/)).toBeVisible();
  const color = page.getByRole("button", { name: /Цвет/ });
  await color.click();
  const search = page.getByRole("combobox", { name: /Найти или указать цвет/ });
  await search.fill("Мятный");
  await page.getByRole("option", { name: "Добавить «Мятный»" }).click();
  await expect(color).toContainText("Мятный");
  expect(mock.mobile.pageErrors).toEqual([]);
  expect(mock.mobile.unexpectedRequests.filter((url) => !url.startsWith("blob:"))).toEqual([]);
});


test("staff selection mode deletes only selected drafts and keeps the existing bulk hide action", async ({ page, browserName }) => {
  const mobile = await installMobileMocks(page, browserName);
  const makeItem = (id: string, title: string, publication: string, physical: string): Item => ({
    id, sku: id, title, category: "tops", priceMinor: 1000, publication, physical,
    version: 1, attributes: {}, measurements: {}, media: [], available: publication === "PUBLISHED" && physical === "AVAILABLE",
  });
  let items = [
    makeItem("draft-one", "Черновик 1", "DRAFT", "INTAKE"),
    makeItem("draft-two", "Черновик 2", "DRAFT", "INTAKE"),
    makeItem("published", "Витрина 1", "PUBLISHED", "AVAILABLE"),
    makeItem("sold", "Проданная 1", "PUBLISHED", "SOLD"),
  ];
  let deleted: string[] = [], hidden: string[] = [];
  await page.route("**/api/auth/me", (route) => route.fulfill({ json: {
    user: { id: "staff-editor-mobile", telegramId: "990000002", role: "STAFF" }, dev: false,
  } }));
  await page.route("**/api/staff/categories", (route) => route.fulfill({ json: [] }));
  await page.route(/\/api\/staff\/items\?/, (route) => {
    const state = new URL(route.request().url()).searchParams.get("state");
    return route.fulfill({ json: { items: items.filter(item => !state || item.publication === state || item.physical === state) } });
  });
  await page.route("**/api/staff/items/bulk-delete-drafts", (route) => {
    deleted = route.request().postDataJSON().items.map((item: { id: string }) => item.id);
    items = items.filter(item => !deleted.includes(item.id));
    return route.fulfill({ json: { deletedIds: deleted, cleanupPending: 0 } });
  });
  await page.route("**/api/staff/items/bulk-hide", (route) => {
    hidden = route.request().postDataJSON().items.map((item: { id: string }) => item.id);
    items = items.map(item => hidden.includes(item.id) ? { ...item, publication: "HIDDEN", available: false } : item);
    return route.fulfill({ json: { items } });
  });
  await page.goto("/#/staff/items");
  await expect(page.getByText("Черновик 1", { exact: true })).toBeVisible();
  await expect(page.locator(".bulk-select")).toHaveCount(0);
  await page.getByRole("button", { name: "Выбрать", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: /Проданная 1/ })).toBeDisabled();
  await page.getByRole("button", { name: "Выбрать все в списке" }).click();
  await expect(page.getByText("Выбрано: 3", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Удалить черновики (2)" }).click();
  await expect(page.getByText("Удалить черновики навсегда?")).toBeVisible();
  await page.getByRole("button", { name: "Удалить навсегда", exact: true }).click();
  await expect.poll(() => deleted).toEqual(["draft-one", "draft-two"]);
  await expect(page.getByText("Черновик 1", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Выбрано: 1", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Снять с витрины (1)" }).click();
  await page.getByRole("button", { name: "Подтвердить снятие с витрины" }).click();
  await expect.poll(() => hidden).toEqual(["published"]);
  await expect(page.locator(".bulk-select")).toHaveCount(0);
  await expect(page.getByText("Проданная 1", { exact: true })).toBeVisible();
  expect(mobile.pageErrors).toEqual([]);
});

test("staff editor saves ordered categories and integer quantity", async ({ page, browserName }) => {
  const mock = await editorFixture(page, browserName);
  await page.goto("/#/staff/items/new");
  await page.getByRole("button", { name: "Сохранить черновик" }).click();
  await expect(page.getByRole("heading", { name: "Карточка вещи" })).toBeVisible();
  const category = page.getByRole("button", { name: /Категория/ });
  await category.click();
  await page.getByRole("option", { name: "Платья и юбки" }).click();
  await page.getByRole("option", { name: "Футболки и топы" }).click();
  await page.getByRole("option", { name: "Брюки и джинсы" }).click();
  await expect(page.getByRole("option", { name: "Брюки и джинсы" })).toBeVisible();
  await page.getByRole("heading", { name: "Карточка вещи" }).click();
  await expect(page.getByRole("option", { name: "Брюки и джинсы" })).toHaveCount(0);
  await page.getByLabel("Количество, шт.").fill("7");
  await page.getByRole("button", { name: "Сохранить черновик" }).click();
  await expect.poll(() => mock.lastPatch).toMatchObject({
    category: "dresses", categories: ["dresses", "tops", "trousers"], quantity: 7,
  });
  expect(mock.mobile.pageErrors).toEqual([]);
});

test("staff returns to the same filtered row after editing from a long list", async ({ page, browserName }) => {
  const mobile = await installMobileMocks(page, browserName);
  const items: Item[] = Array.from({ length: 160 }, (_, index) => ({
    id: "item-" + index, sku: "SKU-" + index, title: index === 0 ? "Другая поставка" : "Партия " + String(index).padStart(3, "0"),
    category: "tops", priceMinor: 1000, publication: index === 1 ? "PUBLISHED" : "DRAFT", physical: "INTAKE",
    version: 1, attributes: {}, measurements: {}, media: [], available: false,
  }));
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    user: { id: "staff-list-mobile", telegramId: "990000002", role: "STAFF" }, dev: false,
  } }));
  await page.route("**/api/staff/categories", route => route.fulfill({ json: [
    { id: "tops", name: "Футболки и топы", measurements: [], archived: false },
  ] }));
  await page.route(/\/api\/staff\/items\?/, route => {
    const params = new URL(route.request().url()).searchParams;
    const q = params.get("q") ?? "";
    const state = params.get("state");
    return route.fulfill({ json: { items: items.filter(item =>
      (!q || (item.title + " " + item.sku).includes(q)) && (!state || item.publication === state)
    ) } });
  });
  await page.route(/\/api\/staff\/items\/item-\d+$/, route => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    return route.fulfill({ json: items.find(item => item.id === id) });
  });
  await page.goto("/#/staff/items");
  await page.getByLabel("Найти вещь").fill("Партия");
  await page.getByRole("button", { name: "Черновики" }).click();
  // Each filter removes a different row. Wait for the debounced search and the state filter.
  const rows = page.locator(".staff-item-row");
  await expect(rows).toHaveCount(items.length - 2);
  const row = rows.filter({ hasText: "Партия 080" });
  await row.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await layoutFrames(page);
  await expect(row).toBeInViewport();
  const before = await row.boundingBox();
  expect(before).not.toBeNull();
  await row.getByRole("button").click();
  await expect(page.getByRole("heading", { name: "Карточка вещи" })).toBeVisible();
  await page.getByRole("button", { name: "Назад", exact: true }).click();
  await expect(page.getByLabel("Найти вещь")).toHaveValue("Партия");
  await expect(page.getByRole("button", { name: "Черновики" })).toHaveClass(/selected/);
  await expect(rows).toHaveCount(items.length - 2);
  await expect(row).toBeInViewport();
  await expect.poll(async () => {
    const after = await row.boundingBox();
    return after && before ? Math.abs(after.y - before.y) : Infinity;
  }).toBeLessThan(16);
  expect(mobile.pageErrors).toEqual([]);
});
