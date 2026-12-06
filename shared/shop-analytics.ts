export const shopEvents = [
  "shop_opened", "product_viewed", "selection_added", "checkout_started",
  "order_submitted", "search_no_results",
] as const;
export type ShopEvent = typeof shopEvents[number];

const campaigns = {
  telegram_new_arrivals: ["telegram", "social", "new_arrivals"],
  telegram_minsk_mir: ["telegram", "social", "minsk_mir"],
  instagram_profile: ["instagram", "social", "profile"],
  shop_qr: ["offline", "qr", "shop"],
} as const;
export type ShopSource = keyof typeof campaigns | "unmarked";
export const shopSources = ["unmarked", ...Object.keys(campaigns)] as [ShopSource, ...ShopSource[]];

export function shopSource(url: URL, telegramInit = ""): ShopSource {
  const hash = url.hash.slice(1);
  const fragment = new URLSearchParams(hash.startsWith("/") ? hash.split("?")[1] ?? "" : hash);
  const target = url.searchParams.get("tgWebAppStartParam") ?? fragment.get("tgWebAppStartParam") ??
    new URLSearchParams(telegramInit || fragment.get("tgWebAppData") || "").get("start_param");
  for (const [source, values] of Object.entries(campaigns)) {
    if (target === "src_" + source) return source as ShopSource;
    if (["utm_source", "utm_medium", "utm_campaign"].every((name, i) =>
      url.searchParams.getAll(name).length === 1 && url.searchParams.get(name) === values[i]))
      return source as ShopSource;
  }
  return "unmarked";
}
