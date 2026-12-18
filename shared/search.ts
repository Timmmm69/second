import { productColor, productSize } from "./catalog-attributes.js";
import { clothingBrands, clothingColors } from "./clothing-options.js";

export const categories: Record<string, string> = {
  Куртки: "куртка|пуховик|ветровка|парка|пальто|плащ|тренч|бомбер|дублёнка|шуба|жилет",
  Трикотаж: "джемпер|свитер|кардиган|водолазка|кофта|худи|толстовка|свитшот|пуловер",
  Рубашки: "рубашка|блузка|блуза",
  "Футболки и топы": "футболка|топ|майка|лонгслив|поло",
  "Брюки и джинсы": "брюки|джинсы|шорты|штаны|легинсы|джоггеры",
  "Платья и юбки": "платье|юбка|сарафан",
  Сумки: "сумка|рюкзак|клатч",
  Аксессуары: "ремень|шарф|шапка|платок|кепка|перчатки|кошелёк",
};
export const measures: Record<string, string> = {
  chest: "пог|полуобхват груди|ширина под мышками|ширина по груди",
  waist: "пот|полуобхват талии|пояс",
  hips: "поб|полуобхват бедер",
  chestCircumference: "ог|обхват груди",
  waistCircumference: "от|обхват талии",
  hipCircumference: "об|обхват бедер",
  length: "длина изделия|длина по спинке|длина|ди",
  sleeve: "длина рукава|рукав|др",
  shoulders: "ширина плеч|плечи",
  inseam: "шаговый шов|внутренний шов|по внутреннему шву",
  outseam: "боковой шов|внешний шов|по внешнему шву",
  rise: "высота посадки|посадка",
  width: "ширина",
  height: "высота",
  depth: "глубина",
  strap: "длина ремня|длина ручки",
};
export const measurementNames: Record<string, string> = {
  chest: "Грудь, полуобхват",
  waist: "Талия, полуобхват",
  hips: "Бёдра, полуобхват",
  length: "Длина",
  sleeve: "Рукав",
  inseam: "Шаговый шов",
  rise: "Посадка",
  width: "Ширина",
  height: "Высота",
  depth: "Глубина",
  strap: "Длина ремня",
  shoulders: "Плечи",
  chestCircumference: "Обхват груди",
  waistCircumference: "Обхват талии",
  hipCircumference: "Обхват бёдер",
  outseam: "Боковой (внешний) шов",
};

export type Criteria = Record<string, string[]>;
export type Frequency = "instant" | "daily";
export type SavedSearch = {
  id: string;
  version: number;
  criteria: Criteria;
  frequency: Frequency;
  active: boolean;
  item_id: string | null;
  title?: string;
};
export const categoryNames: Record<string, string> = {
  outerwear: "Верхняя одежда",
  knit: "Трикотаж",
  shirts: "Рубашки",
  tops: "Футболки и топы",
  trousers: "Брюки и джинсы",
  dresses: "Платья и юбки",
  bags: "Сумки",
  accessories: "Аксессуары",
  children: "Детское",
};
export const fields: Record<string, string> = {
  kind: "Вещь",
  sizeLabel: "Размер",
  color: "Цвет",
  audience: "Раздел",
  category: "Категория",
  brand: "Бренд",
  material: "Материал",
  season: "Сезон",
  minPrice: "От",
  maxPrice: "До",
  growth: "Рост",
  ...measurementNames,
  text: "В названии, бренде или артикуле",
};
export const kinds = [
  ...Object.values(categories).flatMap((s) => s.split("|")),
  "костюм",
  "пиджак",
  "жакет",
  "комбинезон",
  "кроссовки",
  "ботинки",
  "туфли",
  "сапоги",
  "купальник",
  "пижама",
  "кеды",
  "блейзер",
  "боди",
  "косуха",
  "дождевик",
  "анорак",
  "туника",
  "халат",
  "сандалии",
  "босоножки",
  "пончо",
];
export const norm = (s: unknown) =>
  String(s ?? "")
    .trim()
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/\s+/g, " ");
const roots = new Map<string, string>();
for (const kind of kinds) {
  const word = norm(kind);
  roots.set(word, kind);
  if (word.endsWith("ка")) roots.set(word.slice(0, -2) + "ок", kind);
  const base = word.replace(/[аеыи]$/, "");
  for (const ending of [
    "а",
    "у",
    "и",
    "ы",
    "ов",
    "ев",
    "ей",
    "ом",
    "ах",
    "ам",
    "ами",
    "я",
    "е",
    "ю",
    "ой",
    "у",
    "",
  ]) {
    if (base.length >= 3) roots.set(base + ending, kind);
  }
}
const aliases: Record<string, string> = {
  джинс: "джинсы",
  брюк: "брюки",
  гольф: "водолазка",
  водолазок: "водолазка",
  рубашек: "рубашка",
  футболок: "футболка",
  платьев: "платье",
};
function kindOf(s: string) {
  return roots.get(s) ?? (Object.hasOwn(aliases, s) ? aliases[s] : undefined);
}
export function inferKind(title: string) {
  return norm(title)
    .split(/[^\p{L}]+/u)
    .map(kindOf)
    .find(Boolean);
}
const adjective = (word: string) =>
  norm(word).replace(/(?:ый|ой|ий|ая|яя|ое|ее|ые|ие|ую|юю|ого|его|ые|ых|их|ому|ему|ым|им|ыми|ими)$/, "");
const colors = [...clothingColors, "Бирюзовый", "Молочный", "Лиловый", "Кремовый", "Сиреневый", "Оливковый"];
export function inferColor(s: string) {
  for (const word of norm(s).split(/[^\p{L}]+/u)) {
    const color = colors.find((c) => adjective(c) === adjective(word));
    if (color) return color;
  }
}
const materials: Record<string, string> = {
  льнян: "Лён",
  лен: "Лён",
  хлопков: "Хлопок",
  хлопок: "Хлопок",
  шерстян: "Шерсть",
  шерсть: "Шерсть",
  кожан: "Кожа",
  кожа: "Кожа",
  шелков: "Шёлк",
  шелк: "Шёлк",
  вискоз: "Вискоза",
  вискоза: "Вискоза",
  джинсов: "Деним",
  деним: "Деним",
  полиэстер: "Полиэстер",
  кашемир: "Кашемир",
  кашемиров: "Кашемир",
};
const seasons: Record<string, string> = {
  зимн: "Зима",
  зима: "Зима",
  летн: "Лето",
  лето: "Лето",
  весенн: "Весна",
  весна: "Весна",
  осенн: "Осень",
  осень: "Осень",
  демисезонн: "Демисезон",
  демисезон: "Демисезон",
  всесезонн: "Всесезон",
};
const sections: Record<string, string> = {
  женск: "Женское",
  жен: "Женское",
  мужск: "Мужское",
  муж: "Мужское",
  детск: "Детское",
  дет: "Детское",
  унисекс: "Унисекс",
  питомцы: "Питомцы",
};
export function clean(values: Criteria) {
  const result: Criteria = {};
  for (const key of Object.keys(fields)) {
    const list = values[key]?.map((v) => v.trim()).filter(Boolean);
    if (list?.length) result[key] = [...new Set(list)].sort();
  }
  return result;
}
const unit = (key: string) => (key.endsWith("Price") ? " руб." : key in measures || key === "growth" ? " см" : "");
export function describe(q: Criteria, names = categoryNames) {
  return Object.entries(clean(q))
    .map(
      ([key, list]) =>
        (key === "kind" ? "" : fields[key] + " ") +
        list.map((v) => (key === "category" ? (names[v] ?? v) : v)).join(" или ") +
        unit(key),
    )
    .join(" · ");
}
export function cadence(f: Frequency) {
  return f === "daily" ? "Подборка в 18:00 по Минску" : "При появлении · ночью отложим до утра";
}
export function defaultFrequency(q: Criteria): Frequency {
  return q.kind || q.text || Object.keys(q).length > 1 || Object.keys(q).some((k) => k in measures)
    ? "instant"
    : "daily";
}
const number = "\\d{1,6}(?:[.,]\\d{1,2})?";

const bounds = (v: string) =>
  v
    .replaceAll(",", ".")
    .split(/\s*[-–—]\s*/)
    .map(Number);
function range(raw: string, tolerance?: string) {
  const [a, b = a] = bounds(raw);
  const d = Number(tolerance || 0);
  return a === b && !d ? String(a) : Math.max(0, a - d) + "–" + (b + d);
}
const measureAliases: Record<string, string> = {
  ...measures,
  growth: "рост|на рост",
  waist: "ширина по талии|ширина талии|" + measures.waist,
  hips: "ширина по бедрам|" + measures.hips,
  waistCircumference: "талия|талии|" + measures.waistCircumference,
  hipCircumference: "бедра|" + measures.hipCircumference,
  chestCircumference: "грудь|" + measures.chestCircumference,
};
// Lowercase «от» is a price bound. Uppercase ОТ is the waist abbreviation.
measureAliases.waistCircumference = measureAliases.waistCircumference.replace("от|", "");
const measureKeys = new Map(
  Object.entries(measureAliases).flatMap(([k, v]) => v.split("|").map((s) => [s, k] as const)),
);
const measurement = new RegExp(
  "(?<![а-я])(" +
    [...measureKeys.keys()].sort((a, b) => b.length - a.length).join("|") +
    ")\\s*:?\\s*(" +
    number +
    "(?:\\s*[-–—]\\s*" +
    number +
    ")?)\\s*(?:см|cm)?(?:\\s*±\\s*([25])\\s*(?:см)?)?",
  "gu",
);
export function sizeValue(raw: string) {
  if (/^(?:от|до)\s+\d+$/i.test(raw)) return norm(raw);
  const s = norm(raw)
    .replaceAll("м", "m")
    .replace(/\s*\/\s*/g, "/")
    .toUpperCase();
  const match = /^(?:(RU|EU|US|W|INT)\s*)?(\d{1,4})(?:\s*\(?(RU|EU|US|W)\)?)?$/.exec(s);
  if (match) {
    const system = match[1] ?? match[3] ?? "RU";
    return system === "RU" ? match[2] : system + " " + match[2];
  }
  return s;
}
export function parseSearch(raw: string, filters: Criteria = {}): Criteria {
  const result: Criteria = {};
  const add = (k: string, v: string) => {
    (result[k] ??= []).push(v);
    return " ";
  };
  let s = norm(raw.replace(/(?<![а-яА-Я])ОТ(?=\s*\d)/g, "обхват талии"))
    .replace(/верхн(?:яя|ей|юю) одежд[аыуе]/g, () => add("category", "outerwear"))
    .replace(/брюки и джинсы|платья и юбки|футболки и топы|трикотаж|аксессуары/g, (x) =>
      add("category", Object.keys(categoryNames).find((k) => norm(categoryNames[k]) === x)!),
    )
    .replace(measurement, (_, name, value, d) => add(measureKeys.get(name)!, range(value, d)))
    .replace(/(?:размер(?:а|ы)?|р-р|разм\.?)\s*(до|от)\s*(\d+)/g, (_, dir, v) => add("sizeLabel", dir + " " + v))
    .replace(
      /(?<![а-я])(?:(до|от)\s*)?(\d+(?:[.,]\d{1,2})?)\s*(руб(?:лей|ля)?\.?|р\.?|byn)(?![а-я])/g,
      (_, dir, v) => add(dir === "от" ? "minPrice" : "maxPrice", v.replace(",", ".")),
    )
    .replace(/(?<![а-я])(до|от)\s*(\d+(?:[.,]\d+)?)/g, (_, dir, v) =>
      add(dir === "от" ? "minPrice" : "maxPrice", v.replace(",", ".")),
    )
    .replace(/(?<![\p{L}\d-])(\d{1,3}\s*[-–—]\s*\d{1,3})(?![\p{L}\d-])/gu, (_, v) => add("sizeLabel", range(v)))
    .replace(/(?<![\p{L}\d-])((?:ru|eu|us|w)\s*\d{1,3}|\d{1,3}\s*(?:ru|eu|us))(?![\p{L}\d-])/gu, (_, v) =>
      add("sizeLabel", sizeValue(v)),
    )
    .replace(/(?<![\p{L}\d-])(\d{1,3}(?:[.,]\d)?)\s*см/gu, (_, v) => add("growth", v.replace(",", ".")));
  for (const brand of clothingBrands) {
    if (!s.includes(norm(brand))) continue;
    s = s.replace(new RegExp("(?<![\\p{L}\\d-])" + norm(brand) + "(?![\\p{L}\\d-])", "gu"), () =>
      add("brand", brand),
    );
  }
  const rest: string[] = [];
  for (const word of s.split(/[\s,;!?:.]+/).filter(Boolean)) {
    if (
      /^(или|и|ищу|ищем|нужн[аоы]?|хочу|найти|найди|мне|пожалуйста|все|размер[аы]?|разм|р-р|на|по|в|цвет[а]?|бренд|цена|покажи|вещи|\/)$/.test(
        word,
      )
    )
      continue;
    const root = adjective(word),
      kind = kindOf(word),
      color = colors.find((c) => adjective(c) === root);
    if (kind) add("kind", kind);
    else if (color) add("color", color);
    else if (Object.hasOwn(sections, root)) add("audience", sections[root]);
    else if (Object.hasOwn(materials, root)) add("material", materials[root]);
    else if (Object.hasOwn(seasons, root)) add("season", seasons[root]);
    else if (/^(?:\d{1,3}|(?:x*s|[мm]|x*l|\dxl)(?:\/(?:x*s|[мm]|x*l))?)$/.test(word))
      add("sizeLabel", sizeValue(word));
    else rest.push(word);
  }
  if (rest.length) add("text", rest.join(" "));
  for (const [key, values] of Object.entries(filters)) {
    if (!Object.hasOwn(fields, key)) continue;
    for (const v of values) {
      if (key === "sizeLabel" && /^на .+ см$/i.test(v)) add("growth", v.slice(3, -3).replace(",", "."));
      else if (key.endsWith("Price")) add(key, v.replace(",", "."));
      else if (key === "kind") add(key, kindOf(norm(v)) ?? norm(v));
      else if (key === "color") add(key, colors.find((c) => adjective(c) === adjective(v)) ?? v);
      else if (key === "sizeLabel" && /^\d+\s*[-–]\s*\d+$/.test(v)) add(key, range(v));
      else add(key, key === "sizeLabel" ? sizeValue(v) : v);
    }
  }
  return clean(result);
}
export function problem(q: Criteria) {
  if (!Object.keys(q).length || Object.values(q).some((list) => list.some((v) => !/[\p{L}\p{N}]/u.test(v))))
    return "Укажите хотя бы одно условие";
  if ((q.kind?.length ?? 0) > 1) return "Для разных вещей создайте отдельные поиски";
  if (q.text?.some((v) => !/[а-яa-z0-9]/i.test(v))) return "Уточните текст поиска";
  for (const [key, values] of Object.entries(q)) {
    if (key in measures || key === "growth" || key.endsWith("Price")) {
      for (const v of values) {
        const [a, b = a] = bounds(v);
        if (
          !/^\d+(?:[.,]\d+)?(?:[-–]\d+(?:[.,]\d+)?)?$/.test(v) ||
          a > b ||
          !Number.isFinite(b) ||
          (key.endsWith("Price") && a !== b)
        )
          return "Проверьте условие «" + fields[key] + "»";
      }
    }
    if (key === "sizeLabel" && values.some((v) => /^\d+–\d+$/.test(v) && bounds(v)[0] > bounds(v)[1]))
      return "Проверьте диапазон размера";
  }
  if (Number(q.minPrice?.[0]) > Number(q.maxPrice?.[0])) return "Минимальная цена больше максимальной";
}
type Product = {
  title: string;
  sku: string;
  category: string;
  categories?: string[];
  priceMinor: number;
  attributes?: Record<string, unknown>;
  measurements?: Record<string, number>;
};
function within(value: number, raw: string) {
  const [low, high = low] = bounds(raw);
  return value >= low && value <= high;
}
export function matchesSearch(item: Product, q: Criteria) {
  const a = item.attributes ?? {},
    m = item.measurements ?? {};
  const paired: Record<string, string> = {
    waist: "waistCircumference",
    chest: "chestCircumference",
    hips: "hipCircumference",
  };
  return Object.entries(q).every(([key, values]) =>
    values.some((value) => {
      const v = norm(value);
      if (key === "kind") return norm(a.kind || inferKind(item.title)) === v;
      if (key === "brand")
        return norm(a.brand) === v || (!a.brand && (" " + norm(item.title) + " ").includes(" " + v + " "));
      if (key === "text")
        return norm([item.title, item.sku, a.brand, productColor(a.color)].join(" ")).includes(v);
      if (key === "minPrice") return item.priceMinor >= Math.round(Number(v.replace(",", ".")) * 100);
      if (key === "maxPrice") return item.priceMinor <= Math.round(Number(v.replace(",", ".")) * 100);
      if (key === "category") return item.category === value || !!item.categories?.includes(value);
      if (key === "audience")
        return (
          norm(a.audience) === v ||
          (norm(a.audience) === "унисекс" && ["женское", "мужское"].includes(v)) ||
          (v === "детское" && (item.category === "children" || item.categories?.includes("children")) && !a.audience)
        );
      if (key === "color")
        return (
          norm(productColor(a.color) || inferColor(item.title)) === v ||
          adjective(productColor(a.color)) === adjective(v)
        );
      if (key === "growth") return a.sizeSystem === "CM" && within(Number(norm(a.sizeLabel).replace(",", ".")), v);
      if (key === "sizeLabel") {
        if (!a.sizeLabel || a.sizeSystem === "CM") return false;
        if (/^(до |от |\d+–)/.test(v)) {
          if (a.sizeSystem !== "RU") return false;
          const n = Number(a.sizeLabel);
          return v.startsWith("до ")
            ? n <= Number(v.slice(3))
            : v.startsWith("от ")
              ? n >= Number(v.slice(3))
              : within(n, v);
        }
        const label = a.sizeSystem === "INT" ? String(a.sizeLabel) : productSize(a);
        return sizeValue(label) === sizeValue(v);
      }
      if (key in measures) {
        const half = Object.keys(paired).find((k) => paired[k] === key);
        const mm = m[key] ?? (half ? m[half] * 2 : m[paired[key]] / 2);
        return within(mm / 10, v);
      }
      if (key === "material")
        return (
          norm(a.material)
            .split(/[^а-яa-z]+/)
            .includes(v) || norm(a.material) === v
        );
      return !!a[key] && norm(a[key]) === v;
    }),
  );
}

export function catalogCriteria(filters: Record<string, string | string[] | number | undefined>, minor = false) {
  const choices: Criteria = {};
  for (const [k, v] of Object.entries(filters)) {
    if (!v || !Object.hasOwn(fields, k)) continue;
    choices[k] = Array.isArray(v)
      ? v
      : k.endsWith("Price")
        ? [String(Number(String(v).replace(",", ".")) / (minor ? 100 : 1))]
        : [String(v)];
  }
  return parseSearch(String(filters.q ?? ""), choices);
}
