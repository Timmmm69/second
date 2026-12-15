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
export type ShopSource = keyof typeof campaigns | "unmarked" | `ad_${string}`;
export const campaignCode = /^ad_[0-9a-f]{16}$/;
export const shopSources = ["unmarked", ...Object.keys(campaigns)] as [ShopSource, ...ShopSource[]];

function telegramFragment(url: URL) {
  const hash = url.hash.slice(1);
  return new URLSearchParams(hash.startsWith("/") ? hash.split("?")[1] ?? "" : hash);
}

export function hasTelegramLaunch(url: URL) {
  return [url.searchParams, telegramFragment(url)].some(params =>
    [...params.keys()].some(key => key.startsWith("tgWebApp")));
}

export function shopSource(url: URL, telegramInit = ""): ShopSource {
  const fragment = telegramFragment(url);
  const target = new URLSearchParams(telegramInit || fragment.get("tgWebAppData") || "").get("start_param") ??
    url.searchParams.get("tgWebAppStartParam") ?? fragment.get("tgWebAppStartParam");
  const tagged = target?.startsWith("src_") ? target.slice(4) : undefined;
  if (tagged && (Object.hasOwn(campaigns, tagged) || campaignCode.test(tagged))) return tagged as ShopSource;
  for (const [source, values] of Object.entries(campaigns)) {
    if (["utm_source", "utm_medium", "utm_campaign"].every((name, i) =>
      url.searchParams.getAll(name).length === 1 && url.searchParams.get(name) === values[i]))
      return source as ShopSource;
  }
  return "unmarked";
}
