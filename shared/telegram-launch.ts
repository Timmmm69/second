const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const entityTarget = new RegExp(`^(order|pickup|changes|tracking|return|item|notice|staff_order)_(${uuid})$`, "i");
const destinations = new Map([
  ["", "/catalog"], ["catalog", "/catalog"], ["orders", "/orders"],
  ["about", "/about"], ["support", "/support"], ["events", "/events"],
  ["staff_issues", "/staff/issues"],
]);

export function launchPath(target: string) {
  const path = destinations.get(target);
  if (path) return path;
  const match = entityTarget.exec(target);
  if (!match) return null;
  const [, kind, id] = match;
  switch (kind.toLowerCase()) {
    case "notice": return `/notice/${id.toLowerCase()}`;
    case "item": return `/items/${id.toLowerCase()}`;
    case "staff_order": return `/staff/orders/${id.toLowerCase()}`;
    case "order": return `/orders/${id.toLowerCase()}`;
    default: return `/orders/${id.toLowerCase()}?section=${kind.toLowerCase()}`;
  }
}

export function telegramUsername(value: string | null | undefined) {
  const username = value?.trim().replace(/^@/, "");
  return username && /^[a-zA-Z0-9_]{5,32}$/.test(username) ? username : null;
}

export function launchUrl(origin: string, target: string) {
  const url = new URL("/", origin);
  url.searchParams.set("launch", launchPath(target) ? target : "catalog");
  return url.href;
}

export function mainMiniAppUrl(username: string | null | undefined, target = "") {
  const safe = telegramUsername(username);
  if (!safe) return null;
  return `https://t.me/${safe}?startapp${target && launchPath(target) ? `=${encodeURIComponent(target)}` : ""}`;
}

export function hashRoute(hash: string) {
  const value = hash.replace(/^#/, "");
  if (!/^\/[a-zA-Z0-9]/.test(value)) return "/catalog";
  const [route, query = ""] = value.split("?", 2);
  const params = new URLSearchParams(query);
  for (const key of [...params.keys()]) if (key.startsWith("tgWebApp")) params.delete(key);
  return params.size ? `${route}?${params}` : route;
}

export function resolveLaunch(url: URL, initData = "", consumed = false) {
  const hash = url.hash.slice(1);
  const telegram = new URLSearchParams(hash.startsWith("/") ? hash.split("?")[1] : hash);
  const target = url.searchParams.get("launch") ?? url.searchParams.get("tgWebAppStartParam") ??
    telegram.get("tgWebAppStartParam") ??
    new URLSearchParams(telegram.get("tgWebAppData") ?? "").get("start_param") ??
    (consumed ? null : new URLSearchParams(initData).get("start_param"));
  return { path: target === null ? hashRoute(url.hash) : launchPath(target) ?? "/catalog", explicit: target !== null };
}
