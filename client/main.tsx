import {
  Component,
  StrictMode,
  Suspense,
  lazy,
  useCallback,
  useRef,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { api, ApiError, command, readLocal, saveLocal } from "./api";
import { captureShopEvent, setUsageConsent, usageConsent } from "./shop-analytics";
import { hasTelegramLaunch, shopSource, type ShopEvent } from "../shared/shop-analytics.js";
import { AppContext } from "./context";
import { tapFeedback, tg } from "./telegram";
import { useItemBackSwipe } from "./use-item-back-swipe";
import { hashRoute, resolveLaunch } from "../shared/telegram-launch.js";
import { createAuthBootstrap, retryableLogin } from "./auth-bootstrap";
import { createReferenceCache } from "./reference-data";
import { Button, ErrorBox, Icon, Loading, Sheet, useLoad } from "./ui";
import type { Category, Item, Settings, User, Role } from "./types";
import Buyer from "./buyer";
import luchokBrand from "./luchok-brand.webp";
import "./style.css";
import "./desk.css";
import "./packing.css";
import "./buyer.css";

type Basket = { itemIds: string[]; items: Item[] };
async function guestBasket(itemIds: string[]): Promise<Basket> {
  const items = await Promise.all(itemIds.map(id =>
    api<Item>(`/items/${encodeURIComponent(id)}`).catch(error => {
      if (error instanceof ApiError && [400, 404, 410, 422].includes(error.status)) return null;
      throw error;
    }),
  ));
  return { itemIds, items: items.filter((item): item is Item => item !== null) };
}
const Staff = lazy(() => import("./staff"));
const Owner = lazy(() => import("./owner"));

// A deployed version may remove a lazy chunk while an older Telegram WebView
// still holds the previous entry bundle. Reload at most once per minute.
window.addEventListener("vite:preloadError", (event) => {
  let retry = false;
  try {
    const key = "luchok:chunk-reload";
    const previous = Number(sessionStorage.getItem(key) || 0);
    if (!Number.isFinite(previous) || Date.now() - previous > 60_000) {
      sessionStorage.setItem(key, String(Date.now()));
      retry = true;
    }
  } catch {
    // Storage may be restricted in an embedded WebView. Use the error UI.
  }
  if (retry) {
    event.preventDefault();
    location.reload();
  }
});

class RouteErrorBoundary extends Component<
  { children: ReactNode; onCatalog: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page narrow" role="alert">
        <h1>Не удалось открыть раздел</h1>
        <p>Возможно, приложение обновилось. Перезагрузите страницу и попробуйте снова.</p>
        <div className="button-stack">
          <Button onClick={() => location.reload()}>Перезагрузить</Button>
          <Button secondary onClick={this.props.onCatalog}>В каталог</Button>
        </div>
      </div>
    );
  }
}
function UnreadDot({ revision }: { revision: string }) {
  const { data, reload } = useLoad<{ unread: boolean }>("/me/events?summary=1", revision);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) reload(); };
    document.addEventListener("visibilitychange", refresh);
    const interval = window.setInterval(refresh, 60_000);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.clearInterval(interval);
    };
  }, [reload]);
  return data?.unread ? <span id="order-updates" className="unread-dot" role="img" aria-label="Есть непрочитанные уведомления" /> : null;
}

function App() {
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navRef.current; if (!nav) return;
    const measure = () => { const height = nav.getBoundingClientRect().height; if (height > 0) document.documentElement.style.setProperty("--measured-nav-height", `${height}px`); };
    const observer = new ResizeObserver(measure);
    // Telegram safe-area updates change padding, not the content-box height.
    observer.observe(nav, { box: "border-box" });
    measure();
    return () => observer.disconnect();
  }, []);
  const [entryUrl] = useState(() => new URL(location.href));
  const [telegramLaunch] = useState(() => hasTelegramLaunch(entryUrl));
  const [path, setPath] = useState(() => resolveLaunch(entryUrl, tg()?.initData, history.state?.launchConsumed).path),
    [user, setUser] = useState<User | null>(null),
    [dev, setDev] = useState(false),
    [authLoading, setAuthLoading] = useState(true),
    [authenticatedInit, setAuthenticatedInit] = useState<string | undefined>(undefined),
    [authError, setAuthError] = useState<unknown>(null),
    [authAttempt, setAuthAttempt] = useState(0),
    [settings, setSettings] = useState<Settings | null>(null),
    [categoryData, setCategoryData] = useState<{ key: string; categories: Category[] } | null>(null),
    [basket, setBasket] = useState<{ account?: string; itemIds: string[]; items: Item[] }>({ itemIds: [], items: [] }),
    [menu, setMenu] = useState(false),
    [toast, setToast] = useState(""),
    [offline, setOffline] = useState(!navigator.onLine),
    [sdkReady, setSdkReady] = useState(Boolean(tg()));
  const [eventRevision, setEventRevision] = useState(0);
  const account = user?.id;
  const selectionIds = basket.account === account ? basket.itemIds : [];
  const selection = basket.account === account ? basket.items : [];
  const navigated = useRef(false);
  const launchConsumed = useRef(Boolean(history.state?.launchConsumed));
  const go = useCallback((to: string) => {
    navigated.current = true;
    const current = hashRoute(location.hash);
    const fromCatalog = current === "/catalog";
    if (fromCatalog) saveLocal("catalogScroll", window.scrollY);
    if (to !== location.hash.slice(1)) {
      if (current === "/staff/items" && history.state?.staffList && to === "/staff/items/" + history.state.staffList.id) {
        history.pushState({ ...history.state, staffItemFromList: to }, "", "#" + to);
        setPath(to);
        window.scrollTo({ top: 0, behavior: "instant" });
      } else if (to === "/staff/items" && history.state?.staffItemFromList === current) {
        history.back();
      } else if (to.startsWith("/items/") && !current.startsWith("/staff") && !current.startsWith("/owner")) {
        // Mark this specific entry so back never leaves the shop on a deep link.
        history.replaceState({ ...history.state, returnY: window.scrollY }, "");
        history.pushState({ launchConsumed: true, buyerItem: to }, "", "#" + to);
        setPath(to);
      } else {
        location.hash = to;
      }
    }
    setMenu(false);
  }, []);
  const closeItem = useCallback(() => {
    const current = hashRoute(location.hash);
    if (current.startsWith("/staff/items/")) {
      tapFeedback("light");
      if (history.length > 1) history.back();
      else location.replace("#/staff/items");
      return;
    }
    if (!current.startsWith("/items/")) return;
    tapFeedback("light");
    if (history.state?.buyerItem === current) history.back();
    else location.replace("#/catalog");
  }, []);
  const itemSwipeRef = useItemBackSwipe((path.startsWith("/items/") || path.startsWith("/staff/items/")) && !menu, closeItem);
  useEffect(() => {
    const script = document.getElementById("telegram-sdk");
    const ready = () => {
      if (tg()) setSdkReady(true);
    };
    script?.addEventListener("load", ready);
    let attempts = 0;
    const timer = setInterval(() => {
      ready();
      if (tg() || ++attempts > 50) clearInterval(timer);
    }, 100);
    return () => {
      script?.removeEventListener("load", ready);
      clearInterval(timer);
    };
  }, []);
  const authenticate = useRef(createAuthBootstrap<User>(
    (initData) => command("/auth/telegram", { initData }),
    () => api("/auth/me"),
  ));
  const initData = sdkReady ? tg()?.initData || undefined : undefined;
  useEffect(() => {
    const url = new URL(location.href);
    // The Telegram script reads the bootstrap fragment before the router normalizes it.
    if (!sdkReady && /(?:#|[?&])tgWebAppData=/.test(url.hash)) return;
    const launch = resolveLaunch(url, initData, history.state?.launchConsumed);
    if (launch.explicit && !navigated.current) {
      url.searchParams.delete("launch");
      url.searchParams.delete("tgWebAppStartParam");
      url.hash = launch.path;
      history.replaceState({ ...history.state, launchConsumed: true }, "", url);
      launchConsumed.current = true;
      setPath(launch.path);
    }
  }, [sdkReady, initData]);
  const refreshUser = useCallback(async () => {
    const data = await api<{ user: User | null; dev: boolean }>("/auth/me");
    setUser(data.user);
    setDev(data.dev);
  }, []);
  useEffect(() => {
    let active = true;
    setAuthLoading(true);
    (async () => {
      try {
        const result = await authenticate.current(initData);
        if (active) {
          setUser(result.user);
          setAuthenticatedInit(initData);
          setDev(result.dev);
          setAuthError(null);
        }
      } catch (e) {
        if (active) setAuthError(e);
      } finally {
        if (active) setAuthLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [initData, authAttempt]);
  const staff = path.startsWith("/staff") || path.startsWith("/owner");
  const [consent, setConsent] = useState(usageConsent);
  // A late Telegram SDK can follow an anonymous /auth/me response in the same tab.
  const resolvedIdentity = initData ? authenticatedInit === initData && Boolean(user) : !telegramLaunch;
  const allowStats = resolvedIdentity && settings?.usageAnalytics === true && !staff && !authLoading && !authError && !dev &&
    import.meta.env.VITE_PUBLIC_DEMO !== "1" && (!user || user.role === "BUYER");
  const track = useCallback((event: ShopEvent, itemId?: string) => {
    if (allowStats && consent === "yes") captureShopEvent(event, shopSource(entryUrl, initData), initData ? "telegram" : "browser", itemId);
  }, [allowStats, consent, entryUrl, initData]);
  useEffect(() => { track("shop_opened"); }, [track]);
  const changeConsent = (allow: boolean) => setConsent(setUsageConsent(allow));
  const staffCategories = staff && (user?.role === "OWNER" || user?.role === "STAFF");
  const categoryPath = staffCategories ? "/staff/categories" : "/categories";
  const categoryKey = staffCategories ? `staff:${user.id}` : staff && authLoading ? null : categoryPath;
  const categories = categoryData && categoryData.key === categoryKey ? categoryData.categories : [];
  const activeCategoryKey = useRef(categoryKey);
  activeCategoryKey.current = categoryKey;
  const [settingsCache] = useState(() => createReferenceCache(api<Settings>));
  const [categoriesCache] = useState(() => createReferenceCache(api<Category[]>));
  const loadSettings = useCallback(async () => {
    const request = settingsCache.load("/settings");
    const data = await request;
    if (settingsCache.isCurrent("/settings", request)) setSettings(data);
  }, [settingsCache]);
  const refreshSettings = useCallback(async () => {
    settingsCache.invalidate("/settings");
    await loadSettings();
  }, [settingsCache, loadSettings]);
  const loadCategories = useCallback(async () => {
    if (!categoryKey) return;
    const request = categoriesCache.load(categoryPath, categoryKey);
    const data = await request;
    if (activeCategoryKey.current === categoryKey && categoriesCache.isCurrent(categoryKey, request)) {
      setCategoryData((current) => current?.key === categoryKey && current.categories === data
        ? current
        : { key: categoryKey, categories: data });
    }
  }, [categoriesCache, categoryKey, categoryPath]);
  const refreshCategories = useCallback(async () => {
    categoriesCache.invalidate("/categories");
    if (categoryKey) categoriesCache.invalidate(categoryKey);
    await loadCategories();
  }, [categoriesCache, categoryKey, loadCategories]);
  useEffect(() => {
    loadCategories().catch(() => {});
    const refresh = () => {
      if (!document.hidden) {
        loadCategories().catch(() => {});
        loadSettings().catch(() => {});
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadCategories, loadSettings]);
  useEffect(() => {
    loadSettings().catch(setAuthError);
    const fn = () => {
      navigated.current = true;
      if (launchConsumed.current) history.replaceState({ ...history.state, launchConsumed: true }, "");
      const nextPath = hashRoute(location.hash);
      setPath(nextPath);
      // The item page resets after it commits, without inheriting smooth scrolling.
      if (!nextPath.startsWith("/items/")) window.scrollTo({ top: 0, behavior: "instant" });
    };
    const net = () => setOffline(!navigator.onLine);
    window.addEventListener("hashchange", fn);
    window.addEventListener("online", net);
    window.addEventListener("offline", net);
    return () => {
      window.removeEventListener("hashchange", fn);
      window.removeEventListener("online", net);
      window.removeEventListener("offline", net);
    };
  }, [loadSettings]);
  useEffect(() => {
    const app = tg();
    if (!app) return;
    app.ready();
    app.expand();
    // Telegram shows its native confirmation when the user tries to close the Mini App.
    if (app.isVersionAtLeast?.("6.2")) app.enableClosingConfirmation?.();
    // Do not let content scrolling collapse the Telegram Mini App sheet.
    // Native header gestures remain under Telegram control.
    if (app.isVersionAtLeast?.("7.7")) app.disableVerticalSwipes?.();
    app.setHeaderColor?.("#ffffff");
    app.setBackgroundColor?.("#ffffff");
    app.setBottomBarColor?.("#ffffff");
    const insets = () => {
      document.documentElement.style.setProperty(
        "--tg-top",
        `${Math.max(app.safeAreaInset?.top || 0, app.contentSafeAreaInset?.top || 0)}px`,
      );
      document.documentElement.style.setProperty(
        "--tg-bottom",
        `${Math.max(app.safeAreaInset?.bottom || 0, app.contentSafeAreaInset?.bottom || 0)}px`,
      );
      if (app.viewportStableHeight)
        document.documentElement.style.setProperty(
          "--viewport-height",
          `${app.viewportStableHeight}px`,
        );
    };
    insets();
    for (const event of [
      "safeAreaChanged",
      "contentSafeAreaChanged",
      "viewportChanged",
    ])
      app.onEvent(event, insets);
    return () => {
      for (const event of [
        "safeAreaChanged",
        "contentSafeAreaChanged",
        "viewportChanged",
      ])
        app.offEvent(event, insets);
    };
  }, [sdkReady]);
  useEffect(() => {
    if (path !== "/catalog") return;
    const shell = document.querySelector<HTMLElement>(".app-shell");
    if (!shell) return;

    let gesture: { id: number; x: number; y: number; axis: "pending" | "pull" | "other" } | null = null;
    let settleTimer: number | undefined;
    const finish = () => {
      gesture = null;
      if (!shell.classList.contains("is-pulling")) return;
      shell.classList.remove("is-pulling");
      shell.classList.add("pull-settling");
      shell.style.setProperty("--pull-distance", "0px");
      shell.style.setProperty("--pull-reveal-opacity", "0");
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        shell.classList.remove("pull-settling");
        shell.style.removeProperty("--pull-distance");
        shell.style.removeProperty("--pull-reveal-opacity");
      }, 240);
    };
    const start = (event: TouchEvent) => {
      if (event.touches.length !== 1 || window.scrollY > 1 ||
        document.body.classList.contains("keyboard-open") ||
        document.querySelector(".sheet-backdrop") ||
        (event.target instanceof Element && event.target.closest(
          ".bottom-nav, input, textarea, select, [contenteditable='true']",
        ))) return;
      window.clearTimeout(settleTimer);
      shell.classList.remove("pull-settling");
      const point = event.touches[0];
      gesture = { id: point.identifier, x: point.clientX, y: point.clientY, axis: "pending" };
    };
    const move = (event: TouchEvent) => {
      if (!gesture) return;
      if (event.touches.length !== 1 || event.touches[0].identifier !== gesture.id) {
        finish();
        return;
      }
      const dx = event.touches[0].clientX - gesture.x;
      const dy = event.touches[0].clientY - gesture.y;
      if (gesture.axis === "pending" && Math.max(Math.abs(dx), Math.abs(dy)) > 10)
        gesture.axis = dy > 0 && dy > Math.abs(dx) * 1.15 ? "pull" : "other";
      if (gesture.axis !== "pull") return;
      if (window.scrollY > 1 || !event.cancelable) {
        finish();
        return;
      }
      event.preventDefault();
      const distance = Math.min(130, Math.max(0, (dy - 10) * 0.6));
      shell.classList.add("is-pulling");
      shell.style.setProperty("--pull-distance", `${distance}px`);
      // The hint only appears after a deliberate, longer pull.
      shell.style.setProperty("--pull-reveal-opacity", String(Math.min(1, Math.max(0, (distance - 65) / 25))));
    };
    window.addEventListener("touchstart", start, { passive: true });
    window.addEventListener("touchmove", move, { passive: false });
    window.addEventListener("touchend", finish, { passive: true });
    window.addEventListener("touchcancel", finish, { passive: true });
    return () => {
      window.clearTimeout(settleTimer);
      window.removeEventListener("touchstart", start);
      window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", finish);
      window.removeEventListener("touchcancel", finish);
      shell.classList.remove("is-pulling", "pull-settling");
      shell.style.removeProperty("--pull-distance");
      shell.style.removeProperty("--pull-reveal-opacity");
    };
  }, [path]);
  useEffect(() => {
    const app = tg();
    if (!app) return;
    const root = [
      "/catalog",
      "/selection",
      "/orders",
      "/staff/queue",
      "/staff/items",
      "/staff/search",
      "/owner",
    ].includes(path);
    const back = () => {
      if (window.__veshiCloseSheet) {
        window.__veshiCloseSheet();
        return;
      }
      if (menu) {
        setMenu(false);
        return;
      }
      if (path.startsWith("/items/")) closeItem();
      else if (history.length > 1) history.back();
      else go("/catalog");
    };
    if (root && !menu) app.BackButton.hide();
    else app.BackButton.show();
    app.BackButton.onClick(back);
    return () => app.BackButton.offClick(back);
  }, [path, menu, go, sdkReady, closeItem]);
  useEffect(() => {
    const app = tg();
    const viewport = window.visualViewport;
    const coarsePointer = window.matchMedia("(pointer: coarse)");
    const keyboardThreshold = 80;
    let bridgeWidth = window.innerWidth;
    let staleTelegramViewport: { height?: number; stableHeight?: number } | null = null;
    const telegramViewportIsStale = () => {
      if (staleTelegramViewport && (app?.viewportHeight !== staleTelegramViewport.height ||
        app?.viewportStableHeight !== staleTelegramViewport.stableHeight)) staleTelegramViewport = null;
      return staleTelegramViewport !== null;
    };
    const mobile = () => coarsePointer.matches || ["android", "android_x", "ios"].includes(app?.platform ?? "");
    const editable = () => {
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement) return !active.disabled && !active.readOnly;
      if (active instanceof HTMLInputElement)
        return !active.disabled && !active.readOnly &&
          ["text", "search", "email", "url", "tel", "password", "number"].includes(active.type);
      return active instanceof HTMLElement && active.isContentEditable;
    };
    const browserHeight = () => Math.min(
      window.innerHeight,
      viewport?.scale === 1 && Math.abs(viewport.width - window.innerWidth) < 2
        ? viewport.height : window.innerHeight,
    );
    const visibleHeight = () => Math.min(
      browserHeight(),
      !telegramViewportIsStale() && app?.viewportHeight && app.viewportHeight > 0
        ? app.viewportHeight : window.innerHeight,
    );
    const landscape = () => {
      if (!mobile()) return window.innerWidth > window.innerHeight;
      if (screen.orientation?.type) return screen.orientation.type.startsWith("landscape");
      const legacy = (window as Window & { orientation?: number }).orientation;
      if (typeof legacy === "number") return Math.abs(legacy) === 90;
      return screen.width > screen.height;
    };
    let keyboardOpen = false;
    let heightBeforeKeyboard = visibleHeight();
    let physicalLandscape = landscape();
    let compactLandscape = physicalLandscape && window.innerHeight <= 500;
    let layoutWidth = window.innerWidth;
    let rotatedKeyboardHeight: number | null = null;
    let frame = 0;
    let closingTimer: number | undefined;
    const sync = () => {
      const nextLandscape = landscape();
      const orientationChanged = nextLandscape !== physicalLandscape;
      const widthChanged = Math.abs(window.innerWidth - layoutWidth) > 1;
      if (widthChanged) {
        // Rotation's layout resize and Telegram event can arrive separately.
        // Until the bridge catches up, use the new browser geometry directly.
        staleTelegramViewport = app && bridgeWidth !== window.innerWidth
          ? { height: app.viewportHeight, stableHeight: app.viewportStableHeight } : null;
        bridgeWidth = 0;
        if (keyboardOpen) rotatedKeyboardHeight = browserHeight();
        else heightBeforeKeyboard = visibleHeight();
      }
      const height = visibleHeight();
      const focused = editable();
      const shrunk = heightBeforeKeyboard - height > keyboardThreshold;
      // Android can dismiss its keyboard while the input keeps DOM focus.
      // Focus alone must not leave the navigation hidden afterwards.
      if (rotatedKeyboardHeight !== null) {
        // The old portrait baseline cannot describe a landscape keyboard.
        // Use the new layout width to pick the screen axes even before the
        // orientation event arrives. A near-full viewport signals dismissal.
        const shortSide = Math.min(screen.width, screen.height);
        const longSide = Math.max(screen.width, screen.height);
        const screenHeight = window.innerWidth > (shortSide + longSide) / 2 ? shortSide : longSide;
        const nearFullHeight = Math.abs(screenHeight - height) <= keyboardThreshold;
        rotatedKeyboardHeight = Math.min(rotatedKeyboardHeight, height);
        keyboardOpen = mobile() && !nearFullHeight &&
          height - rotatedKeyboardHeight <= keyboardThreshold && (focused || keyboardOpen);
        if (!keyboardOpen) heightBeforeKeyboard = height;
      } else keyboardOpen = mobile() && shrunk && (focused || keyboardOpen);
      if (!keyboardOpen) rotatedKeyboardHeight = null;
      if (focused || !keyboardOpen) {
        window.clearTimeout(closingTimer);
        closingTimer = undefined;
      } else if (closingTimer === undefined) {
        closingTimer = window.setTimeout(() => {
          closingTimer = undefined;
          if (!editable()) {
            // The Mini App itself may have been resized while typing. Do not
            // wait forever for an old viewport height after the input blurs.
            keyboardOpen = false;
            rotatedKeyboardHeight = null;
            heightBeforeKeyboard = visibleHeight();
            sync();
          }
        }, 700);
      }
      document.body.classList.toggle("keyboard-open", keyboardOpen);
      // A keyboard can make a portrait viewport wider than it is tall. Keep the
      // physical layout until the keyboard closes or the device really rotates.
      if (!keyboardOpen || orientationChanged || widthChanged)
        compactLandscape = nextLandscape && window.innerHeight <= 500;
      physicalLandscape = nextLandscape;
      layoutWidth = window.innerWidth;
      document.body.classList.toggle("compact-landscape", compactLandscape);
      if (!keyboardOpen && (!focused || height >= heightBeforeKeyboard)) {
        // Freeze both the baseline and the bottom gap through gradual keyboard
        // animation, including its first few pixels before the threshold.
        heightBeforeKeyboard = height;
        const visualBottom = viewport?.scale === 1
          ? viewport.offsetTop + viewport.height : window.innerHeight;
        // The bridge's stable height can lag behind an already expanded WebView.
        // Only the actual browser viewport may lift fixed bottom controls.
        const bottom = Math.min(window.innerHeight, visualBottom);
        document.documentElement.style.setProperty("--app-bottom-offset", `${Math.max(0, window.innerHeight - bottom)}px`);
      }
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => sync());
    };
    const focus = () => sync();
    const viewportChanged = () => {
      bridgeWidth = window.innerWidth;
      staleTelegramViewport = null;
      schedule();
    };
    sync();
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    screen.orientation?.addEventListener("change", schedule);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    app?.onEvent("viewportChanged", viewportChanged);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(closingTimer);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
      screen.orientation?.removeEventListener("change", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      app?.offEvent("viewportChanged", viewportChanged);
      document.body.classList.remove("keyboard-open", "compact-landscape");
      document.documentElement.style.removeProperty("--app-bottom-offset");
    };
  }, [sdkReady]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 4500);
    return () => clearTimeout(timer);
  }, [toast]);
  // Account baskets are authoritative on the server. Never seed a guest
  // basket from the last account to use this WebView.
  const basketRequest = useRef(0);
  const basketWrite = useRef<Promise<Basket> | null>(null);
  const basketSession = useRef(0);
  const refreshSelection = useCallback(async () => {
    await basketWrite.current?.catch(() => {});
    const request = ++basketRequest.current;
    const data = account
      ? await api<Basket>("/me/selection")
      : await guestBasket(readLocal<string[]>("guestSelection", []));
    if (request === basketRequest.current) setBasket({ account, ...data });
  }, [account]);
  useEffect(() => {
    if (!authLoading) refreshSelection().catch(() => {});
    return () => {
      basketSession.current++;
      basketRequest.current++;
      basketWrite.current = null;
    };
  }, [authLoading, refreshSelection]);
  const setSelection = useCallback(
    async (update: string[] | ((current: string[]) => string[])) => {
      // Consecutive taps on different cards must use the last acknowledged basket.
      const previous = basketWrite.current;
      const session = basketSession.current;
      basketRequest.current++;
      const change = (async () => {
        const expected = previous ? (await previous).itemIds : selectionIds;
        if (session !== basketSession.current) throw new Error("Аккаунт изменился");
        const itemIds = [...new Set(typeof update === "function" ? update(expected) : update)];
        const data = account
          ? await command<Basket>("/me/selection", { itemIds, expected }, "PUT")
          : await guestBasket(itemIds);
        if (session !== basketSession.current) throw new Error("Аккаунт изменился");
        if (!account) {
          if (JSON.stringify(readLocal("guestSelection", [])) !== JSON.stringify(expected))
            throw new ApiError(409, { code: "SELECTION_CHANGED", message: "Корзина изменилась. Проверьте состав." });
          saveLocal("guestSelection", itemIds);
        }
        setBasket({ account, ...data });
        for (const id of itemIds) if (!expected.includes(id)) track("selection_added", id);
        return data;
      })();
      basketWrite.current = change;
      try {
        await change;
      } catch (e) {
        if (basketWrite.current === change && e instanceof ApiError && e.code === "SELECTION_CHANGED")
          await refreshSelection();
        throw e;
      } finally {
        if (basketWrite.current === change) basketWrite.current = null;
      }
    },
    [account, selectionIds, track, refreshSelection],
  );
  const authenticated = () => {
    if (user) return true;
    setMenu(true);
    setToast(
      "Для оформления откройте магазин через Telegram. Просмотр доступен без входа.",
    );
    return false;
  };
  const rootPath = [
    "/catalog",
    "/selection",
    "/orders",
    "/staff/queue",
    "/staff/items",
    "/staff/search",
    "/owner",
  ].includes(path);
  const login = async (role: string) => {
    try {
      setAuthError(null);
      await command(import.meta.env.VITE_PUBLIC_DEMO === "1" ? "/demo/role" : "/auth/dev", { role });
      await refreshUser();
      setMenu(false);
      go(role === "BUYER" ? "/catalog" : role === "OWNER" ? "/owner" : "/staff/queue");
    } catch (e) {
      setAuthError(e);
    }
  };
  return (
    <AppContext.Provider
      value={{
        user,
        authLoading,
        track,
        dev,
        demo: import.meta.env.VITE_PUBLIC_DEMO === "1",
        settings,
        categories,
        refreshCategories,
        refreshSettings,
        selection,
        selectionIds,
        setSelection,
        refreshSelection,
        refreshEvents: () => setEventRevision(value => value + 1),
        go,
        path,
        refreshUser,
        toast: setToast,
        authenticated,
        offline,
      }}
    >
      <div className={`app-shell ${staff ? "service-shell" : "buyer-shell"}`}>
        {!staff && path === "/catalog" && (
          <p className="pull-secret" aria-hidden="true">Здесь ничего интересного🦄</p>
        )}
        <header className={`app-header${!staff && path !== "/catalog" ? " sub-header" : ""}`}>
          <div className="header-start">
            {(!rootPath || (!staff && path !== "/catalog")) && (
              <button
                className="icon-button"
                aria-label="Назад"
                onClick={() =>
                  path.startsWith("/items/") ? closeItem() : history.length > 1 ? history.back() : go("/catalog")
                }
              >
                <Icon name="back" />
              </button>
            )}
            <button
              className="brand"
              onClick={() => go(staff ? "/staff/queue" : "/catalog")}
              aria-label={`${settings?.name || "Лучок"} — главная`}
            >
              <img src={luchokBrand} alt="" width={516} height={80} />
              {staff && <span className="mode-caption">{user?.role === "OWNER" ? "Владелец" : "Сотрудник"}</span>}
            </button>
          </div>
          {!staff && path === "/catalog" && import.meta.env.VITE_PUBLIC_DEMO !== "1" &&
            <button className="icon-button search-bell" aria-label="Мои поиски" onClick={() => go("/searches")}>
              <Icon name="bell" />
            </button>}
          <button
            className="icon-button"
            aria-label="Меню магазина"
            onClick={() => setMenu(true)}
          >
            <Icon name="menu" />
          </button>
        </header>
        {import.meta.env.VITE_PUBLIC_DEMO === "1" ? <aside className="demo-toolbar" aria-label="Управление демонстрацией">
          <p role="note">Демонстрация · все действия тестовые</p>
          <div className="demo-role-switch" aria-label="Режим демонстрации">
            {([["BUYER", "Покупатель"], ["STAFF", "Менеджер"], ["OWNER", "Владелец"]] as [Role,string][]).map(([role,label]) => <button key={role} aria-pressed={user?.role === role} onClick={() => login(role)}>{label}</button>)}
            <button className="demo-reset" onClick={async () => { if (!confirm("Сбросить ваши тестовые обращения и изменения магазина?")) return; try { await command("/demo/reset"); for (const key of Object.keys(localStorage)) if (key.startsWith("luchok-demo:")) localStorage.removeItem(key); location.hash = "/catalog"; location.reload(); } catch(e) { setAuthError(e); setMenu(true); } }}>Сбросить</button>
          </div>
        </aside> : dev && <aside className="preview-note" role="note">Локальная тестовая среда</aside>}
        {allowStats && consent === null && (
          <aside className="usage-choice" aria-label="Настройка статистики">
            <span>Разрешить статистику магазина? Учтём просмотры вещей, корзину и шаги оформления. В заявке сохраним метку источника перехода. При включённом экспорте в PostHog уходят только шаги и источник без контактов и вещей.</span>
            <div><button onClick={() => changeConsent(true)}>Разрешить</button><button onClick={() => changeConsent(false)}>Отказаться</button></div>
          </aside>
        )}
        {offline && (
          <div className="network-bar" role="status">
            Нет соединения. Оформление и выдача временно недоступны.
          </div>
        )}
        {authLoading && path !== "/catalog" && !path.startsWith("/items/") ? (
          <Loading label={path.startsWith("/orders/") ? "Открываем заявку…" : undefined} />
        ) : (
          <main id="main-content" ref={itemSwipeRef}>
            <RouteErrorBoundary key={path} onCatalog={() => go("/catalog")}>
              <Suspense fallback={<Loading />}>
              {staff ? (
                user?.role === "STAFF" || user?.role === "OWNER" ? (
                  path.startsWith("/owner") ? (
                    user.role === "OWNER" ? (
                      <Owner />
                    ) : (
                      <ErrorBox
                        error={new Error("Этот раздел доступен владельцу")}
                      />
                    )
                  ) : (
                    <Staff />
                  )
                ) : (
                  <div className="page">
                    <p role="alert">Этот раздел недоступен.</p>
                    <Button onClick={() => go("/catalog")}>Открыть магазин</Button>
                  </div>
                )
              ) : (
                <Buyer />
              )}
              </Suspense>
            </RouteErrorBoundary>
          </main>
        )}
        <nav
          ref={navRef}
          className="bottom-nav"
          aria-label={staff ? "Навигация сотрудника" : "Навигация покупателя"}
        >
          {(staff
            ? [
                ["/staff/queue", "orders", "Очередь"],
                ["/staff/items", "bag", "Вещи"],
                ["/staff/search", "search", "Поиск"],
                ...(user?.role === "OWNER"
                  ? [["/owner", "chart", "Магазин"]]
                  : []),
              ]
            : [
                ["/catalog", "search", "Каталог"],
                ["/selection", "bag", "Корзина"],
                ["/orders", "orders", "Мои заявки"],
              ]
          ).map(([to, icon, label]) => {
            const active = path === to || (to === "/staff/queue" && (path.startsWith("/staff/orders/") || path.startsWith("/staff/queue/"))) ||
              (to === "/owner" && path.startsWith("/owner/")) || (to === "/orders" && path.startsWith("/orders/")) ||
              (to === "/selection" && path.startsWith("/checkout"));
            return (
            <button
              key={to}
              className={active ? "active" : ""}
              onClick={() => go(to)}
              aria-current={active ? "page" : undefined}
              aria-label={to === "/orders" ? label : undefined}
              aria-describedby={to === "/orders" ? "order-updates" : undefined}
            >
              <span className="nav-icon">
                <Icon name={icon} />
                {to === "/orders" && account && !authLoading && import.meta.env.VITE_PUBLIC_DEMO !== "1" && (
                  <UnreadDot key={account} revision={eventRevision + (path.startsWith("/orders") ? path : "")} />
                )}
                {to === "/selection" && selectionIds.length > 0 && (
                  <span className="count-badge">{selectionIds.length}</span>
                )}
              </span>
              <span>{label}</span>
            </button>
          ); })}
        </nav>
      </div>
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
      {menu && (
        <Sheet title="Меню магазина" onClose={() => setMenu(false)}>
          <div className="menu-list">
            {allowStats && consent !== "yes" && <p className="small-text">Статистика включает шаги по каталогу и оформлению. При включённой интеграции эти события передаются в PostHog без контактных данных.</p>}
            {allowStats && <button onClick={() => changeConsent(consent !== "yes")}>
              <Icon name="settings" />{consent === "yes" ? "Отключить статистику" : "Разрешить статистику"}
            </button>}
            <button onClick={() => go("/about")}>
              <Icon name="pin" />О магазине и документы
              <Icon name="next" />
            </button>
            <button onClick={() => go("/support")}>
              <Icon name="person" />
              Связаться с магазином
              <Icon name="next" />
            </button>
            {import.meta.env.VITE_PUBLIC_DEMO!=="1" && <button onClick={() => go("/searches")}><Icon name="bell" />Мои поиски<Icon name="next" /></button>}
            <button onClick={() => go("/events")}>
              <Icon name="bell" />
              Уведомления и данные
              <Icon name="next" />
            </button>
            {user && (user.role === "STAFF" || user.role === "OWNER") && (
              <button onClick={() => go(staff ? "/catalog" : "/staff/queue")}>
                <Icon name="bag" />
                {staff ? "Режим покупателя" : "Режим сотрудника"}
                <Icon name="next" />
              </button>
            )}
            <button onClick={() => go("/invite")}>
              <Icon name="person" />
              Принять приглашение сотрудника
              <Icon name="next" />
            </button>
          </div>
          {!user && (
            <p className="muted">
              Каталог можно смотреть без телефона. Для бронирования откройте
              Mini App через Telegram.
            </p>
          )}
          {dev && (
            <section className="dev-login">
              <h3>Локальная проверка</h3>
              <p>Изолированная тестовая среда</p>
              <div className="button-stack">
                {[
                  ["BUYER", "Покупатель"],
                  ["STAFF", "Сотрудник"],
                  ["OWNER", "Владелец"],
                ].map(([role, label]) => (
                  <Button secondary key={role} onClick={() => login(role)}>
                    Войти: {label}
                  </Button>
                ))}
              </div>
            </section>
          )}
          <ErrorBox error={authError} retry={!authLoading && retryableLogin(authError) ? () => {
            setAuthAttempt(attempt => attempt + 1);
            if (!settings) void refreshSettings().catch(setAuthError);
          } : undefined} />
        </Sheet>
      )}
    </AppContext.Provider>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
