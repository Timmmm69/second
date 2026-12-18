import { test } from "node:test";
import assert from "node:assert/strict";
import { productSize } from "../shared/catalog-attributes.js";
import { catalogCriteria, defaultFrequency, describe, matchesSearch, parseSearch } from "../shared/search.js";

const item = {
  title: "Джинсы Zara", sku: "ЛЧ-11", category: "trousers", categories: ["trousers", "sale"], priceMinor: 1050,
  attributes: { sizeLabel: "M", sizeSystem: "INT", audience: "Унисекс", color: "Синий", material: "80% хлопок, 20% лён" },
};

test("2.03 2.04 category IDs match across all memberships, OR within a group and AND between groups", () => {
  for (const audience of ["Мужское", "Женское", "Унисекс"]) {
    assert.ok(matchesSearch(item, catalogCriteria({ category: ["shirts", "sale"], audience: ["Детское", audience] })));
  }
  assert.equal(matchesSearch(item, catalogCriteria({ category: ["shirts"], audience: ["Женское"] })), false);
  assert.equal(matchesSearch(item, catalogCriteria({ category: ["trousers"], audience: ["Детское"] })), false);
  assert.equal(matchesSearch(item, catalogCriteria({ category: ["Брюки и джинсы"] })), false);
});

test("2.08 2.09 catalog and saved searches agree on free text, title brand, compound material and color", () => {
  const phrase = "ищу синие джинсы М";
  const criteria = { kind: ["джинсы"], sizeLabel: ["M"], color: ["Синий"] };
  assert.deepEqual(parseSearch(phrase), criteria);
  assert.deepEqual(catalogCriteria({ q: phrase }), criteria);
  assert.ok(matchesSearch(item, criteria));
  assert.equal(matchesSearch({ ...item, title: "Брюки" }, criteria), false);
  const q = parseSearch("Zara хлопок синий");
  assert.deepEqual(q, { brand: ["Zara"], material: ["Хлопок"], color: ["Синий"] });
  assert.ok(matchesSearch(item, q));
  assert.ok(matchesSearch({ ...item, title: "Синие джинсы", attributes: { brand: "ZARA", material: "Хлопок" } }, q));
  for (const change of [{ brand: "Zarina" }, { color: "Красный" }, { material: "Полиэстер" }])
    assert.equal(matchesSearch({ ...item, attributes: { ...item.attributes, ...change } }, q), false);
});

test("2.10 price boundaries inside a phrase are inclusive to the kopeck", () => {
  const q = parseSearch("от 10,50 до 50 BYN");
  assert.deepEqual(q, { minPrice: ["10.50"], maxPrice: ["50"] });
  assert.equal(describe(q), "От 10.50 руб. · До 50 руб.");
  for (const priceMinor of [1049, 1050, 5000, 5001]) {
    const expected = priceMinor >= 1050 && priceMinor <= 5000;
    for (const input of [q, catalogCriteria({ minPrice: 1050, maxPrice: 5000 }, true)])
      assert.equal(matchesSearch({ ...item, priceMinor }, input), expected);
  }
});

test("2.11 size systems, growth and legacy labels round-trip without guessing a missing system", () => {
  for (const [sizeSystem, sizeLabel, label, phrase] of [
    ["CM", "110", "на 110 см", "на 110 см"], ["CM", "110,5", "на 110,5 см", "на 110,5 см"],
    ["W", "32", "W 32", "W32"], ["US", "6", "6 (US)", "US 6"], ["EU", "48", "48 (EU)", "EU 48"],
    [undefined, "48", "48 (старая маркировка)", ""], ["OLD", "48", "48 (старая маркировка)", ""],
  ] as const) {
    const sized = { ...item, attributes: { sizeSystem, sizeLabel } };
    assert.equal(productSize(sized.attributes), label);
    assert.ok(matchesSearch(sized, catalogCriteria({ sizeLabel: [label] })), label);
    if (phrase) assert.ok(matchesSearch(sized, parseSearch(phrase)), phrase);
    assert.equal(matchesSearch(sized, parseSearch("размер от 48")), false);
  }
  const q = parseSearch("размер от 48");
  assert.deepEqual(q, { sizeLabel: ["от 48"] });
  for (const sizeLabel of ["46", "48", "50"])
    assert.equal(matchesSearch({ ...item, priceMinor: 1, attributes: { sizeLabel, sizeSystem: "RU" } }, q), +sizeLabel >= 48);
});

test("2.12 half chest query accepts millimetres in both representations, including exact edges", () => {
  const q = parseSearch("ПОГ 52–55");
  assert.deepEqual(q, { chest: ["52–55"] });
  for (const chest of [519, 520, 550, 551]) {
    const expected = chest >= 520 && chest <= 550;
    assert.equal(matchesSearch({ ...item, measurements: { chest } }, q), expected);
    assert.equal(matchesSearch({ ...item, measurements: { chestCircumference: chest * 2 } }, q), expected);
  }
  assert.equal(matchesSearch(item, q), false);
});

test("3.14 cadence distinguishes a broad filter from a kind, free text, measurements or combined criteria", () => {
  for (const phrase of ["джинсы", "с вышивкой", "ПОГ 52–55", "синие М"])
    assert.equal(defaultFrequency(parseSearch(phrase)), "instant", phrase);
  for (const phrase of ["синие", "M", "Zara"]) assert.equal(defaultFrequency(parseSearch(phrase)), "daily", phrase);
});
