import type { ShopEvent, ShopSource } from "../shared/shop-analytics.js";

const consentKey = "luchok:usage-consent-v2";
const visitKey = "luchok:usage-visit-v2";
const pending = new Set<string>();

export function usageConsent(): "yes" | "no" | null {
  try {
    const browser = navigator as Navigator & { globalPrivacyControl?: boolean };
    if (browser.globalPrivacyControl || browser.doNotTrack === "1") return "no";
    const value = localStorage.getItem(consentKey);
    if (!value && localStorage.getItem("luchok:usage-consent-v1") === "no") return "no";
    return value === "yes" || value === "no" ? value : null;
  } catch { return "no"; }
}

export function setUsageConsent(allow: boolean) {
  try {
    localStorage.setItem(consentKey, allow ? "yes" : "no");
    if (!allow) {
      sessionStorage.removeItem(visitKey);
      sessionStorage.removeItem(visitKey + ":source");
    }
  } catch { /* Storage may be unavailable in an embedded browser. */ }
  return usageConsent();
}

export function consentedSource() {
  try {
    if (usageConsent() === "yes") return sessionStorage.getItem(visitKey + ":source") ?? undefined;
  } catch { /* Storage is optional. */ }
}

export function captureShopEvent(event: ShopEvent, source: ShopSource, channel: "browser" | "telegram", itemId?: string) {
  try {
    if (usageConsent() !== "yes") return;
    let visit = sessionStorage.getItem(visitKey);
    if (!visit) {
      visit = crypto.randomUUID();
      sessionStorage.setItem(visitKey, visit);
      sessionStorage.setItem(visitKey + ":source", source);
    }
    const marker = visitKey + ":" + event + (itemId ?? "");
    const key = visit + ":" + event + (itemId ?? "");
    if (pending.has(key) || sessionStorage.getItem(marker) === visit) return;
    pending.add(key);
    void fetch("/api/shop-analytics", {
      method: "POST", credentials: "same-origin", referrerPolicy: "no-referrer", keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, itemId, visit, channel, source: sessionStorage.getItem(visitKey + ":source") || "unmarked", consent: true }),
    }).then(response => {
      if (response.ok && sessionStorage.getItem(visitKey) === visit) sessionStorage.setItem(marker, visit!);
    }).catch(() => {}).finally(() => pending.delete(key));
  } catch { /* Statistics must never interrupt browsing or checkout. */ }
}
