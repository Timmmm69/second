import { catalogAudiences, parseSizeInput, productColor } from "../shared/catalog-attributes.js";
import { canonicalChoice, clothingBrands, clothingColors, clothingSeasons, russianCountries } from "../shared/clothing-options.js";

const countries = russianCountries();
const norm = (s: string) => s.trim().toLowerCase().replaceAll("ё", "е").replace(/\s+/g, " ");
const categories: Record<string, string> = {
  "Куртки": "куртка|пуховик|ветровка|парка|пальто|плащ|тренч|бомбер|дублёнка|шуба|жилет",
  "Трикотаж": "джемпер|свитер|кардиган|водолазка|кофта|худи|толстовка|свитшот|пуловер",
  "Рубашки": "рубашка|блузка|блуза",
  "Футболки и топы": "футболка|топ|майка|лонгслив|поло",
  "Брюки и джинсы": "брюки|джинсы|шорты|штаны|легинсы|джоггеры",
  "Платья и юбки": "платье|юбка|сарафан",
  "Сумки": "сумка|рюкзак|клатч",
  "Аксессуары": "ремень|шарф|шапка|платок|кепка|перчатки|кошелёк",
};
const types = new Map(Object.entries(categories).flatMap(([name, words]) =>
  words.split("|").map(word => [norm(word), name] as const)));
const product = new RegExp("(?<![а-яёa-z])(" + [...types.keys(),
  "костюм", "пиджак", "жакет", "комбинезон", "кроссовки", "ботинки", "туфли", "сапоги",
  "боди", "купальник", "пижама", "босоножки", "кеды", "блейзер", "платье-халат",
  "косуха", "дождевик", "анорак", "болеро", "туника", "корсет", "жакетка", "шарфик",
  "комплект", "халат", "блузон", "сандалии", "сумочка", "пончо", "безрукавка",
].join("|") + ")(?![а-яёa-z])", "giu");

const measures: Record<string, string> = {
  chest: "пог|полуобхват груди|ширина под мышками|ширина по груди",
  waist: "пот|полуобхват талии|пояс", hips: "поб|полуобхват бедер",
  chestCircumference: "ог|обхват груди", waistCircumference: "от|обхват талии",
  hipCircumference: "об|обхват бедер", length: "длина изделия|длина по спинке|длина|ди",
  sleeve: "длина рукава|рукав|др", shoulders: "ширина плеч|плечи",
  inseam: "шаговый шов|внутренний шов|по внутреннему шву",
  outseam: "боковой шов|внешний шов|по внешнему шву",
  rise: "высота посадки|посадка", width: "ширина", height: "высота",
  depth: "глубина", strap: "длина ремня|длина ручки",
};
const labels: Record<string, string> = {
  title: "название|наименование", description: "описание", article: "артикул|арт.|арт|sku|артикул поставщика",
  category: "категория", price: "цена|стоимость", size: "размер на бирке|размер|р-р|разм.|размер по бирке",
  brand: "бренд|марка", color: "цвет|расцветка", season: "сезон",
  audience: "аудитория|для кого|пол", material: "состав|материал|ткань", care: "уход|рекомендации по уходу",
  manufacturer: "изготовитель|производитель", importer: "импортер",
  origin: "страна производства|страна происхождения|страна-изготовитель|сделано в|произведено в|made in",
  documents: "маркировка и документы|маркировка|документы|документ",
  storage: "место хранения|хранение|склад|локация", defect: "дефект|дефекты|нюанс|нюансы|недостаток",
  delivery: "доставка|пересылка|стоимость доставки|цена доставки|за доставку|с доставкой", ...measures,
};
const keys = new Map(Object.entries(labels).flatMap(([key, names]) => names.split("|").map(name => [name, key] as const)));
const field = new RegExp("(?<![\\p{L}\\d])(" + [...keys.keys()].sort((a,b) => b.length-a.length)
  .join("|").replaceAll(".", "\\.").replaceAll("е", "[её]") + ")(?=\\s|[:=—–-]|\\d)", "giu");
const money = /(?<![\d.,])(\d{1,7}(?:[.,]\d{1,2})?)\s*(?:byn|бел\.?\s*руб\.?|руб(?:лей|ля|ль)?\.?|р\.?)(?!\p{L})/giu;
const foreignMoney = /(?:\d\s*(?:usd|eur|rub|rur|долл|евро|росс)|[$€₽])/i;
const unsupported = /(?<![a-z])(?:eu|us|uk)\s*\d+|\bW\s*\d+\s*[/ -]?\s*L\s*\d+|\d+\s*\(?(?:eu|us|uk)\b/i;
const audience = (s: string) => {
  const v = norm(s);
  if (/^(?:женск|для женщин|жен\.?$)/.test(v)) return catalogAudiences[0];
  if (/^(?:мужск|для мужчин|муж\.?$)/.test(v)) return catalogAudiences[1];
  if (/^(?:детск|для детей|для девоч|для мальч)/.test(v)) return catalogAudiences[2];
  return catalogAudiences.find(a => norm(a) === v);
};

function fragments(text: string) {
  return text.split(/[\n;|•]+|,(?!\d|\s*\d+(?:[.,]\d+)?\s*%)|\.\s+(?=[А-ЯЁ])/u).flatMap(raw => {
    const line = raw.trim().replace(/^[^\p{L}\d#]+/u, "");
    const starts = [...line.matchAll(field)].filter(m => {
      const name = norm(m[1]);
      if (name === "ткань" && m.index > 0 && !/^\s*[:—-]/.test(line.slice(m.index + m[0].length))) return false;
      // "от" and "об" in prose are prepositions. "бренд из ..." is not a brand name.
      if (name === "бренд" && /^\s+из\s/i.test(line.slice(m.index + m[0].length))) return false;
      if (name === "от" || name === "об") return m[1] === m[1].toUpperCase();
      return true;
    });
    const result = [{ key: "", value: line.slice(0, starts[0]?.index).trim(), raw: "" }];
    starts.forEach((m, i) => {
      const part = line.slice(m.index, starts[i+1]?.index).trim();
      result.push({ key: keys.get(norm(m[1]))!, value: part.slice(m[1].length).replace(/^[\s:=—–-]+/, ""), raw: part });
    });
    return result.filter(p => p.value || p.raw);
  });
}

type Category = { id: string; name: string };
export function parseCaption(text: string, hasPhoto: boolean, active: Category[]) {
  text = text.trim().replace(/\u00a0/g, " ");
  if (!text || /подборк|дайджест|анонс|обзор|розыгрыш|пересказ|новое поступление|новинки|расписание|завтра в продаже|скоро в продаже|несколько вещей|распродажа всего|итоги недели|напоминаем|рассказываем|история о|как выбрать|вчера продали|продано|бронь снята/i.test(text)) return null;
  if (/(?:вспомним|помните|история про|расскажу|покажем|появится|привез[её]м|завоз|поступят|будут в продаже|в наличии несколько|цены от|(?:два|три|две|несколько)\s+(?:платья|юбки|куртки|рубашки|вещи|модели))/i.test(text)) return null;
  const pieces = fragments(text);
  const lines = pieces.filter(p => !p.key || p.key === "title");
  const items = lines.flatMap(p => [...norm(p.value).matchAll(product)]);
  const itemHeading = lines.find(p => norm(p.value).match(product));
  if (items.length > 1 || lines.filter(p => p.key === "title").length > 1 ||
      pieces.filter(p => p.key === "article").length > 1) return null;
  const values = new Map<string, Set<string>>();
  const notes: string[] = [];
  const add = (key: string, value: string) => {
    if (!value || /^(?:нет данных|неизвестно|не указан[ао]?|по запросу|[-—?]+)$/i.test(value)) return;
    if (!values.has(key)) values.set(key, new Set());
    values.get(key)!.add(value);
  };
  const one = (key: string) => {
    const candidates = values.get(key);
    return candidates?.size === 1 ? [...candidates][0] : undefined;
  };
  const remember = (v: string) => { if (v && !notes.includes(v)) notes.push(v); };
  const addPrice = (v: string) => {
    const minor = Math.round(Number(v.replace(",", ".")) * 100);
    if (minor <= 100000000) add("price", String(minor));
  };
  const hasCategory = pieces.some(p => p.key === "category");
  const explicitTitle = pieces.some(p => p.key === "title");
  for (const piece of pieces) {
    const { key, raw } = piece;
    let { value } = piece;
    if (key === "delivery") continue;
    // A trailing price may follow the size or a label on the same line.
    if (key && key !== "price" && !["article", "description", "storage", "documents"].includes(key)) {
      value = value.replace(money, (match, amount: string, offset: number) => {
        if (offset + match.length !== value.length || /(?:от|до)\s*$/i.test(value.slice(0, offset))) return match;
        addPrice(amount);
        return "";
      }).trim();
    }
    if (key in measures) {
      const match = /^(\d{1,4}(?:[.,]\d)?)\s*(см|cm|мм|mm)?\.?$/i.exec(value);
      if (match && !/на бирке\s*[:—-]?\s*$/i.test(text.slice(0, text.indexOf(raw)))) {
        const n = Number(match[1].replace(",", ".")) * (/^(?:мм|mm)$/i.test(match[2]) ? 1 : 10);
        if (n > 0 && n <= 20000 && Number.isInteger(n)) { add(key, String(n)); continue; }
      }
      remember(raw);
    } else if (key === "price") {
      const exact = /^(\d{1,7}(?:[.,]\d{1,2})?)$/.exec(value);
      if (exact) addPrice(exact[1]);
      else if (!/^(?:от|до)\s/i.test(value)) for (const m of value.matchAll(money)) addPrice(m[1]);
      remember(raw);
    } else if (key === "size") {
      const parsed = parseSizeInput(value.replace(/^(?:ru|рф|int)\s*/i, ""));
      if (parsed && !unsupported.test(value) && !/^int\s*\d/i.test(value)) add("size", JSON.stringify(parsed));
      remember(raw);
    } else if (key === "audience") {
      add(key, audience(value) ?? "");
      remember(raw);
    } else if (key === "defect") {
      if (!/^(нет|отсутствуют|без дефектов|не обнаружено)\.?$/i.test(value)) add(key, value);
      remember(raw);
    } else if (key === "category") {
      add(key, norm(value));
      remember(raw);
    } else if (key === "storage") {
      if (value.length <= 200) add(key, value);
    } else if (key === "article" || key === "description") {
      remember(key === "article" ? raw : value);
    } else if (key && key !== "title") {
      const options = { brand: clothingBrands, color: clothingColors, season: clothingSeasons, origin: countries };
      if (key !== "color" || productColor(value))
        add(key, canonicalChoice(value, options[key as keyof typeof options] ?? []));
      remember(raw);
    } else {
      const standalone = value.replace(money, (match, amount: string, offset: number) => {
        if (!/(?:от|до|пересылка|доставка)\s*$/i.test(value.slice(0, offset))) addPrice(amount);
        return "";
      }).trim();
      const simpleSize = /(?:^|\s)(?:RU\s*\d{1,4}|[Xx]*[SLM](?:\/[Xx]*[SLM])?)(?=\s|$)/i.exec(standalone)?.[0].trim();
      if (simpleSize && !unsupported.test(standalone)) add("size", JSON.stringify(parseSizeInput(simpleSize.replace(/^ru\s*/i, ""))));
      const name = standalone.replace(unsupported, "").replace(/\s+[-–—:]\s*$/, "").trim();
      const heading = key === "title" || (!explicitTitle && !one("title") &&
        (itemHeading ? itemHeading === piece : hasPhoto && name && !unsupported.test(value) && !/^(замеры|бренд из|без дефект|на бирке|доставка)/i.test(name)));
      if (heading && name.length <= 180 && /\p{L}/u.test(name)) add("title", name);
      for (const word of name.split(/\s+/)) {
        const a = audience(word);
        if (a) add("audience", a);
        for (const [k, list] of [["season", clothingSeasons], ["color", clothingColors], ["brand", clothingBrands]] as const) {
          const match = list.find(x => norm(x) === norm(word));
          if (match) add(k, match);
        }
      }
      if (/(?:пятн[оа]|дырк[аи]|затяжк[аи]|пот[её]ртост[ьи])/i.test(value) && !/без |нет /i.test(value)) add("defect", value);
      if (!heading || name !== value) remember(value);
    }
  }
  const title = one("title");
  const inferred = items[0] && types.get(items[0][0]);
  const requested = one("category");
  const category = active.find(c => norm(c.name) === (hasCategory ? requested : norm(inferred ?? "")) ||
    (requested && norm(c.id) === requested));
  const evidence = one("brand") || one("price") || one("size") || category;
  if (!items.length && !(explicitTitle && title && (evidence || hasPhoto)) &&
      !(hasPhoto && evidence && (category || one("brand") || (title && one("size"))))) return null;
  if (!hasPhoto && !explicitTitle && (!items.length || (!evidence && !/^(?:продам\s+)?\S+(?:\s+\S+){0,3}$/i.test(title ?? "")))) return null;

  const attributes: Record<string, string> = {};
  for (const key of ["brand", "color", "season", "audience", "material", "care", "manufacturer", "importer", "origin", "documents"]) {
    const value = one(key);
    if (value) attributes[key] = value;
  }
  if (one("size") && !unsupported.test(text)) Object.assign(attributes, JSON.parse(one("size")!));
  const measurements: Record<string, number> = {};
  for (const key of Object.keys(measures)) if (one(key)) measurements[key] = Number(one(key));
  for (const [key, set] of values) if (key in measures && set.size > 1)
    for (const part of pieces.filter(p => p.key === key)) remember(part.raw);
  const defectDescription = [...(values.get("defect") ?? [])].join("; ");
  // Keep ambiguous source fragments, but don't publish a second, stale copy of editable fields.
  const mapped = new Set(pieces.filter(({ key, value }) => {
    if (key === "price") return one("price") && !foreignMoney.test(text) &&
      (/^\d+(?:[.,]\d{1,2})?$/.test(value) || !value.replace(money, "").trim());
    if (key === "size") return attributes.sizeLabel && parseSizeInput(value.replace(/^(?:ru|рф|int)\s*/i, ""));
    if (key === "category") return category;
    if (key === "defect") return defectDescription && defectDescription.includes(value);
    return attributes[key] && norm(attributes[key]) === norm(value);
  }).map(p => p.raw));
  const description = notes.filter(note => !mapped.has(note)).join("\n");
  return {
    title, category: category?.id, priceMinor: one("price") && !foreignMoney.test(text) ? Number(one("price")) : null,
    description: description.slice(0, 4000), attributes, measurements,
    storageLocation: one("storage"), hasDefect: Boolean(defectDescription), defectDescription,
  };
}
