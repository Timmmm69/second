import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultFrequency, matchesSearch, parseSearch, problem, type Criteria } from "../shared/search.js";
import { dueAt, quiet } from "../server/search-delivery.js";

test("free text and catalog choices produce the same explicit conditions", () => {
  const trench = { kind: ["тренч"] };
  const cases: [string, Criteria][] = [
    ["Тренч 52", { ...trench, sizeLabel: ["52"] }],
    ["Обхват талии 52 тренч", { ...trench, waistCircumference: ["52"] }],
    ["Тренч ширина по талии 52 см", { ...trench, waist: ["52"] }],
    ["Размер М верхней одежды", { sizeLabel: ["M"], category: ["outerwear"] }],
    ["Синие водолазки", { kind: ["водолазка"], color: ["Синий"] }],
    ["M", { sizeLabel: ["M"] }],
    ["Чёрное", { color: ["Чёрный"] }],
    ["Nike", { brand: ["Nike"] }],
    [
      "Женские синие джинсы 44–46 до 60 руб.",
      { kind: ["джинсы"], sizeLabel: ["44–46"], audience: ["Женское"], color: ["Синий"], maxPrice: ["60"] },
    ],
    ["Платье M или L, чёрное или белое", { kind: ["платье"], sizeLabel: ["L", "M"], color: ["Белый", "Чёрный"] }],
    ["Платье до 50", { kind: ["платье"], maxPrice: ["50"] }],
    ["платье размер до 50", { kind: ["платье"], sizeLabel: ["до 50"] }],
    ["Детское на рост 116", { audience: ["Детское"], growth: ["116"] }],
    ["Льняная рубашка", { kind: ["рубашка"], material: ["Лён"] }],
    ["зимняя куртка XL", { season: ["Зима"], kind: ["куртка"], sizeLabel: ["XL"] }],
    ["Джинсы, талия 70–76 см", { kind: ["джинсы"], waistCircumference: ["70–76"] }],
    ["тренч с вышивкой", { ...trench, text: ["с вышивкой"] }],
    ["размер от 40", { sizeLabel: ["от 40"] }],
    ["от 40 руб.", { minPrice: ["40"] }],
    ["ОТ 70", { waistCircumference: ["70"] }],
    ["ПОТ 52 ±2 см", { waist: ["50–54"] }],
  ];
  for (const [raw, expected] of cases) assert.deepEqual(parseSearch(raw), expected, raw);
  assert.deepEqual(parseSearch("тренч", { sizeLabel: ["52"] }), cases[0][1]);
  assert.ok(problem(parseSearch("платье М и куртка L")));
  assert.equal(defaultFrequency(parseSearch("всё размера M")), "daily");
});
test("kind, measurements, size system and price never substitute missing fields", () => {
  const item = {
    title: "Джинсы",
    sku: "V-234",
    category: "trousers",
    priceMinor: 6000,
    attributes: { sizeSystem: "RU", sizeLabel: "46", color: "Синий", audience: "Женское" },
    measurements: { waist: 380 },
  };
  for (const s of [
    "V-234",
    "джинсы 46",
    "ширина по талии 38",
    "талия 70–76 см",
    "талия 71 ±5 см",
    "Женские синие джинсы 44–46 до 60 руб.",
  ])
    assert.ok(matchesSearch(item, parseSearch(s)), s);
  for (const s of [
    "брюки",
    "талия 38",
    "EU 46",
    "W46",
    "M",
    "рост 46",
    "до 59 руб",
    "плечи 38",
    "талия 73 ±2 см",
    "джинсы 47",
  ])
    assert.equal(matchesSearch(item, parseSearch(s)), false, s);
  for (const [title, kind] of [
    ["Куртка", "тренч"],
    ["Свитер", "водолазка"],
    ["Брюки", "джинсы"],
  ])
    assert.equal(matchesSearch({ ...item, title }, parseSearch(kind)), false);
});
test("Minsk delivery times, including night and next-day digest", () => {
  const night = new Date("2026-01-01T19:00Z");
  assert.ok(quiet(night));
  assert.equal(dueAt(night, false).toISOString(), "2026-01-02T06:00:00.000Z");
  assert.equal(dueAt(night, true).toISOString(), "2026-01-02T15:00:00.000Z");
});
