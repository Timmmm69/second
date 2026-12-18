import { ItemPage } from "./buyer-item";
import { catalogPhotoWidth, emptyCatalog, catalogCache, cacheCatalog, invalidateCatalog } from "./buyer-cache";
import { Cart, MiniPhotos } from "./buyer-cart";
import { catalogCriteria } from "../shared/search.js";
import { Notice, Searches, SearchOffer } from "./searches";
import { catalogAudiences, productColor, productSize } from "../shared/catalog-attributes.js";
import { lazy, useCallback, useEffect, useLayoutEffect, useId, useRef, useState, useMemo, type ReactNode, Fragment } from "react";
import { SEARCH_DEBOUNCE_MS, shouldApplyCatalogSearch } from "./catalog-search";
import { requestCatalog } from "./catalog-request";
import { CatalogFilterAccordion, CatalogFilterSelect } from "./catalog-filters";
import { useHorizontalSwipe } from "./use-horizontal-swipe";
import {
  api,
  readLocal,
  saveLocal,
} from "./api";
import { useApp } from "./context";
import { activeLine, summaryLines } from "./buyer-order-data";
import {
  Button,
  Empty,
  ErrorBox,
  Field,
  Icon,
  Loading,
  Photo,
  Sheet,
  useLoad,
} from "./ui";
import {
  date,
  itemCount,
  methodNames,
  money,
  statusNames,
  type Item,
  type Method,
  type Order,
} from "./types";
import { tapFeedback } from "./telegram";

const catalogPageSize = "16";
const catalogFreshFor = 30_000;
const About = lazy(() => import("./buyer-about"));
const Support = lazy(() => import("./buyer-support"));
const Invite = lazy(() => import("./buyer-invite"));
const Events = lazy(() => import("./buyer-events"));
const OrderPage = lazy(() => import("./buyer-order"));

export default function Buyer() {
  const { path, user } = useApp();
  if (path.startsWith("/items/")) return <ItemPage key={path} id={path.split("/")[2]} />;
  if (path === "/selection" || path === "/checkout" || path.startsWith("/checkout/"))
    return <Cart key={user?.id ?? "guest"} />;
  if (path.startsWith("/orders/")) {
    const [route, query] = path.split("?", 2);
    const params = new URLSearchParams(query);
    return <OrderPage key={path} id={route.split("/")[2]} section={params.get("section")} justCreated={params.get("created") === "1"} onInventoryChange={invalidateCatalog} />;
  }
  if (path === "/orders") return <Orders />;
  if (path === "/about") return <About />;
  if (path === "/support") return <Support />;
  if(path==="/searches" || path==="/searches/new") return <Searches key={path} create={path.endsWith("/new")}/>;
  if(path.startsWith("/notice/")) return <Notice key={path} id={path.split("/")[2]} renderItem={id=><ItemPage id={id} fresh/>}/>;
  if (path === "/events") return <Events />;
  if (path === "/invite") return <Invite />;
  return <Catalog />;
}
const catalogOptionFields = [
  ["sizeLabel", "Размер", "Найти или добавить размер"],
  ["brand", "Бренд", "Найти или добавить бренд"],
  ["color", "Цвет"],
  ["material", "Материал"],
  ["season", "Сезон"],
] as const;
type CatalogOptionKey = typeof catalogOptionFields[number][0];
type CatalogOptions = Record<CatalogOptionKey, string[]>;
type CatalogFilters = Partial<CatalogOptions & { sort: string; q: string; category: string[]; audience: string[]; minPrice: string; maxPrice: string }>;

let sessionFilters: CatalogFilters | undefined;
function readCatalogFilters(): CatalogFilters {
  if (sessionFilters) return sessionFilters;
  const saved = readLocal<Record<string, string | string[]>>("catalogFilters", {});
  // Older versions saved "new" even when the buyer never chose a sort.
  const sort = saved.sort ?? "latest";
  const filters: CatalogFilters = {
    sort: sort === "latest" || sort === "price_asc" || sort === "price_desc" ? sort : "random",
  };
  for (const key of ["q", "minPrice", "maxPrice"] as const) {
    const value = saved[key];
    if (typeof value === "string") filters[key] = value;
  }
  // Preserve filters saved as a single value by previous releases.
  for (const key of ["category", "audience"] as const) {
    const raw = saved[key];
    const values = (Array.isArray(raw) ? raw : [raw])
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim()).filter(Boolean);
    if (values.length) filters[key] = [...new Set(values)];
  }
  for (const [key] of catalogOptionFields) {
    const raw = saved[key];
    const values = (Array.isArray(raw) ? raw : [raw]).filter((value) => typeof value === "string")
      .map((value) => {
        if (key === "sizeLabel" && typeof saved.sizeSystem === "string" && saved.sizeSystem && value.trim())
          return productSize({ sizeSystem: saved.sizeSystem, sizeLabel: value });
        return key === "color" ? productColor(value) : value.trim();
      }).filter(Boolean);
    if (values.length) filters[key] = values;
  }
  return filters;
}

function catalogPath(filters: CatalogFilters, cursor = "") {
  const query = new URLSearchParams({ limit: catalogPageSize });
  for (const [key, value] of Object.entries(filters)) {
    if (key === "sort" && value === "latest") {
      query.set("sort", "new");
    } else if (Array.isArray(value)) {
      for (const choice of value) query.append(key, choice);
    } else if (value) {
      query.set(key, key === "minPrice" || key === "maxPrice"
        ? String(Math.round(Number(value.replace(",", ".")) * 100))
        : value.trim());
    }
  }
  if (cursor) query.set("cursor", cursor);
  return `/catalog?${query}`;
}

const sorts = [
  { value: "random", label: "В случайном порядке" },
  { value: "latest", label: "Новые поступления" },
  { value: "price_asc", label: "Дешевле" },
  { value: "price_desc", label: "Дороже" },
];

function QuickRow({ label, children }: { label: string; children: ReactNode }) {
  const rail = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const node = rail.current!;
    const measure = () => setMore(node.scrollWidth > node.clientWidth + node.scrollLeft + 2);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => { observer.disconnect(); node.removeEventListener("scroll", measure); };
  }, [children]);
  return <div className="quick-row">
    <div className="chips" ref={rail} role="group" aria-label={label}>{children}</div>
    {more && <button aria-label={`Прокрутить: ${label}`} onClick={() => {
      const node = rail.current!;
      node.scrollBy({ left: node.clientWidth * .75, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    }}><Icon name="next" size={17} /></button>}
  </div>;
}

function FilterCount({ path }: { path: string }) {
  const [count, setCount] = useState<number>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api<{ count: number }>(path.replace("/catalog?", "/catalog/count?"), { signal: controller.signal })
        .then(result => setCount(result.count)).catch(() => {});
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [path]);
  return <span aria-live="polite">{count != null ? " · " + count : ""}</span>;
}

function Catalog() {
  const { authLoading, categories, go, selectionIds, setSelection, toast, settings, track } = useApp();
  const [rememberText, setRememberText] = useState(() => readLocal("rememberCatalogText", false));
  const [sorting, setSorting] = useState(false);
  const [filters, setFilters] = useState(readCatalogFilters),
    [q, setQ] = useState(filters.q || ""),
    [filterOpen, setFilterOpen] = useState(false),
    [draft, setDraft] = useState(filters),
    [page, setPage] = useState(() =>
      catalogCache?.filterKey === JSON.stringify(filters) ? catalogCache : null,
    ),
    [cursor, setCursor] = useState(() => page?.cursor ?? ""),
    [refresh, setRefresh] = useState(0),
    [error, setError] = useState<unknown>(null),
    [loading, setLoading] = useState(true);
  const filterKey = JSON.stringify(filters);
  const currentPage = page?.filterKey === filterKey ? page : null;
  const emptySearch = Boolean(filters.q?.trim() && currentPage && !currentPage.cursor && !currentPage.items.length);
  useEffect(() => { if (emptySearch) track("search_no_results"); }, [emptySearch, track]);
  const items = currentPage?.items ?? emptyCatalog;
  const more = currentPage?.next;
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const gridRef = useRef<HTMLDivElement>(null);
  const [nearbyPhotos, setNearbyPhotos] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!gridRef.current) return;
    const observer = new IntersectionObserver((entries) => {
      // Let the WebView release decoded photos as cards leave the viewport.
      setNearbyPhotos((previous) => {
        const nearby = new Set(previous);
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.itemId!;
          if (entry.isIntersecting) nearby.add(id);
          else nearby.delete(id);
        }
        return nearby;
      });
    }, { rootMargin: "100px 0px" });
    gridRef.current.querySelectorAll("[data-item-id]").forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [items]);
  const catalogOptions = useLoad<CatalogOptions>(filterOpen ? "/catalog/options" : null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const applySearch = useCallback((value: string) => {
    if (!shouldApplyCatalogSearch(filters.q, value)) return;
    setCursor("");
    setFilters((previous) => shouldApplyCatalogSearch(previous.q, value)
      ? { ...previous, q: value } : previous);
  }, [filters.q]);
  const previousSearchInput = useRef(q);
  useEffect(() => {
    // A filter reset changes filters.q but must not restore stale input text.
    if (previousSearchInput.current === q) return;
    previousSearchInput.current = q;
    const timer = window.setTimeout(() => applySearch(q), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [q, applySearch]);
  useEffect(() => {
    sessionFilters = filters;
    const safe = { ...filters };
    if (!rememberText) {
      delete safe.q;
      delete safe.brand;
      delete safe.sizeLabel;
    }
    saveLocal("rememberCatalogText", rememberText);
    saveLocal("catalogFilters", safe);
    saveLocal("catalogStartup", { filters: JSON.stringify(safe), path: catalogPath(safe) });
  }, [filters, rememberText]);
  const scrollRestored = useRef(false);
  const lastCatalogRefresh = useRef(Date.now());
  useEffect(() => {
    if (page) cacheCatalog(page);
  }, [page]);
  useLayoutEffect(() => {
    if (!items.length || scrollRestored.current) return;
    // Restore before paint. A later frame can overwrite the buyer's first scroll.
    scrollRestored.current = true;
    window.scrollTo({ top: readLocal<number>("catalogScroll", 0), behavior: "instant" });
  }, [items.length]);
  useEffect(() => {
    let frame: number | null = null;
    const save = () => {
      if (
        !scrollRestored.current ||
        (location.hash.slice(1) || "/catalog") !== "/catalog"
      )
        return;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() =>
        saveLocal("catalogScroll", window.scrollY),
      );
    };
    window.addEventListener("scroll", save, { passive: true });
    return () => {
      window.removeEventListener("scroll", save);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, []);
  const requestPath = catalogPath(filters, cursor);
  const handledRefresh = useRef(0);
  useEffect(() => {
    setError(null);
    const cached = currentPageRef.current;
    const forced = refresh !== handledRefresh.current;
    if (!forced && cached?.cursor === cursor && Date.now() - cached.receivedAt < catalogFreshFor) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(() => requestCatalog<{ items: Item[]; nextCursor: string | null }>(
      requestPath,
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        handledRefresh.current = refresh;
        setPage((previous) => ({
          filterKey,
          cursor,
          next: data.nextCursor,
          receivedAt: Date.now(),
          items: cursor && previous?.filterKey === filterKey
            ? [...previous.items.filter((item) => !data.items.some((next) => next.id === item.id)), ...data.items]
            : data.items,
        }));
      })
      .catch((e) => {
        if (e.name !== "AbortError") setError(e);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      }), 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [requestPath, refresh, cursor, filterKey]);
  useEffect(() => {
    const update = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastCatalogRefresh.current < 120_000) return;
      lastCatalogRefresh.current = Date.now();
      setRefresh((v) => v + 1);
      const ids = Array.from(document.querySelectorAll<HTMLElement>("article[data-item-id]"))
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return rect.bottom >= 0 && rect.top <= window.innerHeight;
        })
        .map((el) => el.dataset.itemId)
        .filter((id): id is string => Boolean(id));
      if (!ids.length) return;
      api<{ availableIds: string[] }>("/catalog/availability", {
        method: "POST",
        body: { itemIds: ids },
      }).then(({ availableIds }) => {
        const checked = new Set(ids), available = new Set(availableIds);
        setPage((previous) => previous && ({
          ...previous,
          items: previous.items.filter((item) => !checked.has(item.id) || available.has(item.id)),
        }));
      }).catch(() => {});
    };
    const timer = setInterval(update, 120_000);
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
    };
  }, []);
  const toggle = (key: "audience" | "category", value: string) => {
    tapFeedback("selection");
    setCursor("");
    setFilters((v) => {
      const selected = v[key] ?? [];
      return {
        ...v,
        [key]: selected.includes(value)
          ? selected.filter((entry) => entry !== value)
          : [...selected, value],
      };
    });
  };
  const clear = (key: "audience" | "category") => {
    tapFeedback("selection");
    setCursor("");
    setFilters((v) => ({ ...v, [key]: undefined }));
  };
  const validPrice = [draft.minPrice, draft.maxPrice].every(price => !price || /^\d+(?:[.,]\d{1,2})?$/.test(price));
  const validRange = validPrice && (!draft.minPrice || !draft.maxPrice ||
    Number(draft.minPrice.replace(",", ".")) <= Number(draft.maxPrice.replace(",", ".")));
  const searchId = useId();
  const appliedCount = Object.entries(filters).filter(
    ([key, value]) => !["q", "sort"].includes(key) && (Array.isArray(value) ? value.length : value),
  ).length;
  const criteria=useMemo(()=>catalogCriteria(filters),[filters]);
  const hasConditions=Object.keys(criteria).length>0;
  const clearSearch=()=>{
    setQ("");
    setCursor("");
    setFilters({ sort: filters.sort });
    tapFeedback("selection");
  };
  const offer = currentPage && !error && (!loading || items.length > 0) &&
    !shouldApplyCatalogSearch(filters.q,q) && import.meta.env.VITE_PUBLIC_DEMO !== "1"
    ? <SearchOffer key={filterKey} q={criteria} empty={!items.length} clear={clearSearch} /> : null;
  return (
    <div className="page catalog-page">
      <form className="search-row" role="search" onSubmit={(event) => {
        event.preventDefault();
        const button = searchButtonRef.current;
        if (button && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
          button.getAnimations().forEach((animation) => animation.cancel());
          button.animate([
            { transform: "scale(1)" },
            { transform: "scale(0.9)", offset: 0.45 },
            { transform: "scale(1)" },
          ], { duration: 180, easing: "ease-out" });
        }
        applySearch(q);
      }}>
        <div className="search-pill">
          <button ref={searchButtonRef} type="submit" className="search-submit" aria-label="Найти вещи">
            <Icon name="search" />
          </button>
          <div>
            <input
              id={searchId}
              type="search"
              placeholder="Что ищем?" aria-label="Что ищем?"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          {q && (
            <button
              type="button"
              className="icon-button search-clear"
              aria-label="Очистить поиск"
              onClick={() => setQ("")}
            >
              <Icon name="close" size={18} />
            </button>
          )}
        </div>
        <button type="button" className="icon-button filter-open"
          aria-label={`Фильтры${appliedCount ? `, выбрано ${appliedCount}` : ""}`}
          onClick={() => { setDraft({ ...filters, q: q || undefined }); setFilterOpen(true); }}>
          <Icon name="filter" />
          {appliedCount > 0 && <span className="small-count">{appliedCount}</span>}
        </button>
      </form>
      <QuickRow label="Назначение">
        <button className={!filters.audience?.length ? "selected" : ""}
          aria-pressed={!filters.audience?.length} onClick={() => clear("audience")}>Все</button>
        {catalogAudiences.map((audience) => (
          <button key={audience} className={filters.audience?.includes(audience) ? "selected" : ""}
            aria-pressed={Boolean(filters.audience?.includes(audience))}
            onClick={() => toggle("audience", audience)}>{audience}</button>
        ))}
      </QuickRow>
      <QuickRow label="Категории">
        <button className={!filters.category?.length ? "selected" : ""}
          aria-pressed={!filters.category?.length} onClick={() => clear("category")}>Все вещи</button>
        {categories.map((c) => (
          <button key={c.id} className={filters.category?.includes(c.id) ? "selected" : ""}
            aria-pressed={Boolean(filters.category?.includes(c.id))}
            onClick={() => toggle("category", c.id)}>{c.name}</button>
        ))}
      </QuickRow>
      <div className="section-heading">
        <h1>{hasConditions ? (more || loading || error ? "Результаты" : `Найдено · ${items.length}`) :
          sorts.find(option => option.value === filters.sort)?.label}</h1>
        {hasConditions && <button className="text-link" onClick={clearSearch}>Сбросить</button>}
        <button className="icon-button" aria-label="Сортировка" onClick={() => setSorting(true)}>
          <Icon name="sort" />
        </button>
      </div>
      {appliedCount > 0 && <div className="active-filters">
        {(["minPrice","maxPrice", ...catalogOptionFields.map(([key]) => key)] as const).map(key => {
          const value = filters[key];
          if (!value?.length) return null;
          const label = key === "minPrice" ? "От " + value + " BYN" : key === "maxPrice" ? "До " + value + " BYN" :
            Array.isArray(value) ? value.join(", ") : value;
          return <button key={key} aria-label={`Убрать фильтр: ${label}`} onClick={() => {
            setCursor(""); setFilters({ ...filters, [key]: undefined });
          }}>{label} <Icon name="close" size={15} /></button>;
        })}
      </div>}
      {sorting && <Sheet title="Сначала показывать" onClose={() => setSorting(false)}>
        {sorts.map(option => <button className="sort-choice" key={option.value} aria-pressed={option.value === filters.sort}
          onClick={() => { setCursor(""); setFilters({ ...filters, sort: option.value }); setSorting(false); }}>
          {option.label}{option.value === filters.sort && <Icon name="check" />}
        </button>)}
      </Sheet>}
      {Boolean(error) && (
        <ErrorBox error={error} retry={() => setRefresh((v) => v + 1)} />
      )}
      <p className="sr-only" aria-live="polite">
        {loading ? "Ищем вещи" : error ? "" : `Показано вещей: ${items.length}`}
      </p>
      {!items.length && offer}
      {loading && !items.length ? (
        <Loading cards />
      ) : !items.length && !error ? (
        hasConditions && import.meta.env.VITE_PUBLIC_DEMO!=="1" ? null : !hasConditions ?
        <Empty title="Пока нет вещей">Загляните позже, чтобы увидеть новые поступления.</Empty> :
        <Empty title="Пока ничего не нашли" action={<Button secondary onClick={clearSearch}>Показать все вещи</Button>}>
          Попробуйте другой запрос или уберите один из фильтров.
        </Empty>
      ) : (
        <div className={`product-grid${items.length === 1 ? " single-result" : ""}`} ref={gridRef}>
          {items.map((item, i) => (
            <Fragment key={item.id}><CatalogProductCard item={item} categoryName={(item.categories ?? [item.category]).slice(0, 2)
              .map(id => categories.find(c => c.id === id)?.name).filter(Boolean).join(" · ")}
              priority={i < 2} loadPhoto={i < 2 || nearbyPhotos.has(item.id)}
              selectionDisabled={authLoading}
              onOpen={() => go(`/items/${item.id}`)}
              selected={selectionIds.includes(item.id)}
              onToggle={async () => {
                const chosen = selectionIds.includes(item.id);
                await setSelection(current => chosen ? current.filter(id => id !== item.id) : [...current, item.id]);
                tapFeedback("success");
                toast(chosen ? "Вещь убрана из корзины" : "В корзине. Закрепим при оформлении.");
              }} />
              {i === Math.min(1, items.length - 1) && offer}
            </Fragment>
          ))}
        </div>
      )}
      {more && (
        <Button secondary onClick={() => setCursor(more)} disabled={loading}>
          {loading ? "Загружаем…" : "Показать ещё"}
        </Button>
      )}
      <section className="catalog-note">
        <Icon name="bag" />
        <div>
          <h2>Бронь с примеркой</h2>
          <p>
            Выберите вещи и заберите их в магазине.
            <br />
            {Object.entries(settings?.carriers || {}).filter(([,c]) => c.enabled).length ? `Доставка — ${Object.entries(settings?.carriers || {}).filter(([,c]) => c.enabled).map(([k]) => methodNames[k as Method]).join(" и ")}.` : ""}
          </p>
          <button className="text-link" onClick={() => go("/about")}>Условия и документы</button>
        </div>
      </section>
      {filterOpen && (
        <Sheet
          title="Фильтры и сортировка"
          onClose={() => setFilterOpen(false)}
        >
          <CatalogFilterAccordion initialOpen="catalog-sizeLabel">
            <CatalogFilterSelect
              label="Сначала показывать"
              value={draft.sort || "random"}
              onValueChange={(sort) => setDraft((v) => ({ ...v, sort }))}
              options={sorts}
            />
            <CatalogFilterSelect
              label="Назначение"
              multiple
              value={draft.audience ?? []}
              onValueChange={(audience) => setDraft((v) => ({ ...v, audience: audience.length ? audience : undefined }))}
              options={catalogAudiences.map((value) => ({ value, label: value }))}
            />
            <CatalogFilterSelect
              label="Категория"
              multiple
              value={draft.category ?? []}
              onValueChange={(category) => setDraft((v) => ({ ...v, category: category.length ? category : undefined }))}
              searchPlaceholder="Найти категорию"
              options={categories.map((c) => ({ value: c.id, label: c.name }))}
            />
            <div className="form-pair">
              <Field
                label="Цена от, BYN"
                type="text"
                inputMode="decimal"
                value={draft.minPrice || ""}
                onChange={(e) =>
                  setDraft((v) => ({ ...v, minPrice: e.target.value }))
                }
              />
              <Field
                label="Цена до, BYN"
                type="text"
                inputMode="decimal"
                value={draft.maxPrice || ""}
                onChange={(e) =>
                  setDraft((v) => ({ ...v, maxPrice: e.target.value }))
                }
              />
            </div>
            {Boolean(catalogOptions.error) && <ErrorBox error={catalogOptions.error} retry={catalogOptions.reload} />}
            {catalogOptionFields.map(([key, label, searchPlaceholder]) => (
              <CatalogFilterSelect
                key={key}
                id={`catalog-${key}`}
                loading={catalogOptions.loading}
                label={label}
                multiple
                value={draft[key] ?? []}
                options={(catalogOptions.data?.[key] ?? []).map((value) => ({ value, label: value }))}
                searchPlaceholder={searchPlaceholder}
                allowCustom={Boolean(searchPlaceholder)}
                disabled={catalogOptions.loading && !searchPlaceholder}
                onValueChange={(values) => setDraft((v) => ({ ...v, [key]: values.length ? values : undefined }))}
              />
            ))}
            {!validRange && (
              <p className="field-error">
                {validPrice ? "Значение «от» не может быть больше значения «до»." : "Укажите цену в BYN, например 10,50."}
              </p>
            )}
            <div className="button-stack">
              <Button
                disabled={!validRange}
                onClick={() => {
                  setCursor("");
                  setQ(draft.q ?? "");
                  setFilters(draft);
                  setFilterOpen(false);
                }}
              >
                Показать вещи
                {validRange && import.meta.env.VITE_PUBLIC_DEMO !== "1" &&
                  <FilterCount key={catalogPath(draft)} path={catalogPath(draft)} />}
              </Button>
              <Button secondary onClick={() => setDraft({ sort: filters.sort })}>
                Сбросить
              </Button>
            </div>
            <label className="check-row remember-filter">
              <input type="checkbox" checked={rememberText} onChange={event => setRememberText(event.target.checked)} />
              Запоминать текст поиска, бренд и размер на этом устройстве
            </label>
          </CatalogFilterAccordion>
        </Sheet>
      )}
    </div>
  );
}

/** Catalogue image swipes reuse media from the current catalogue response. */
function CatalogProductCard({ item, categoryName, priority, loadPhoto, onOpen, selected, selectionDisabled, onToggle }: {
  item: Item; categoryName?: string; priority: boolean; loadPhoto: boolean; onOpen: () => void; selected: boolean; selectionDisabled: boolean; onToggle: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>();
  const toggleSelection = async () => {
    if (saving || selectionDisabled) return;
    setSaving(true);
    setSaveError(undefined);
    try { await onToggle(); }
    catch (e) { setSaveError(e); }
    finally { setSaving(false); }
  };
  const photos = item.media ?? [];
  const [photoIndex, setPhotoIndex] = useState(0);
  const [photoSelected, setPhotoSelected] = useState(false);
  const photo = photos[photoIndex];
  const changePhoto = (delta: number) => {
    setPhotoSelected(true);
    setPhotoIndex((index) => Math.min(photos.length - 1, Math.max(0, index + delta)));
    tapFeedback("selection");
  };
  const swipeRef = useHorizontalSwipe<HTMLButtonElement>({
    enabled: photos.length > 1,
    onSwipe: changePhoto,
  });
  return <article className="product-card" data-item-id={item.id}>
    <div className="catalog-photo">
      <button className="product-image-button" aria-label={`Открыть ${item.title}`}
        ref={swipeRef} onClick={onOpen}>
        {loadPhoto
          ? <Photo media={photo} alt={item.title} priority={priority || photoSelected} maxWidth={catalogPhotoWidth} />
          : <div className="photo-placeholder" aria-hidden="true" />}
      </button>
      {photos.length > 1 && <div className="catalog-photo-nav" aria-label="Фотографии">
        <button type="button" aria-label="Предыдущее фото" disabled={photoIndex === 0}
          onClick={() => changePhoto(-1)}><Icon name="back" size={15} /></button>
        <span aria-live="off">{photoIndex + 1} / {photos.length}</span>
        <button type="button" aria-label="Следующее фото" disabled={photoIndex === photos.length - 1}
          onClick={() => changePhoto(1)}><Icon name="next" size={15} /></button>
      </div>}
    <button className={`save-item ${selected ? "selected" : ""}`}
      disabled={selectionDisabled || saving} aria-busy={saving}
      aria-label={selected ? `Убрать ${item.title} из корзины` : `Добавить ${item.title} в корзину`}
      onClick={toggleSelection}><Icon name={selected ? "check" : "bag"} size={18} /></button>
    </div>
    <button className="product-link" onClick={onOpen}>
      <h2>{item.title}</h2>
      <p className="muted">{productSize(item.attributes) || categoryName}
        {item.hasDefect && <span className="defect-badge"> · Есть дефект</span>}</p>
      <strong className="price">{money(item.priceMinor)}</strong>
    </button>
    <ErrorBox error={saveError} retry={toggleSelection} />
  </article>;
}

export function OrderCard({
  order,
  onOpen,
}: {
  order: Order;
  onOpen: () => void;
}) {
  return (
    <button className="order-card" onClick={onOpen}>
      <div className="order-card-header">
        <strong>
          {order.method === "PICKUP" ? "Бронь" : "Заявка"} №{order.number}
        </strong>
        <Icon name="next" size={18} />
      </div>
      <p className="muted">
        {methodNames[order.method]} ·{" "}
        {itemCount(order.lines.filter((l) => activeLine(l) || ["HANDED_OVER", "SOLD"].includes(l.outcome)).length)}
      </p>
      <div className="order-card-content">
        <div className="mini-photos">
          {order.lines.slice(0, 3).map((line) => (
            <Photo key={line.id} media={line.media?.[0]} alt={line.title} />
          ))}
        </div>
        <strong>{money(order.totalMinor)}</strong>
      </div>
      <p className="status-text">
        <Icon
          name={order.status === "READY_FOR_PICKUP" ? "check" : "clock"}
          size={17}
        />
        {statusNames[order.status] || order.status}
      </p>
      {order.pickupDeadline && order.status === "READY_FOR_PICKUP" && (
        <p className="small-text">Храним до {date(order.pickupDeadline)}</p>
      )}
      {order.status === "CHECKING" && (
        <p className="small-text">Проверим до {date(order.verifyBy)}</p>
      )}
    </button>
  );
}
function BuyerOrderCard({
  order,
  onOpen,
}: {
  order: Order;
  onOpen: () => void;
}) {
  const lines = summaryLines(order.lines);
  const deadline = order.status === "AWAITING_CUSTOMER" && order.proposal
    ? "Ответьте до " + date(order.proposal.respondBy)
    : order.status === "READY_FOR_PICKUP" && order.pickupDeadline
    ? "Храним до " + date(order.pickupDeadline)
    : order.status === "CHECKING" && order.verifyBy ? "Проверим до " + date(order.verifyBy) : null;
  return (
    <button className="order-card" onClick={onOpen}>
      <span className="order-card-header">
        <strong>{order.method === "PICKUP" ? "Бронь" : "Заявка"} №{order.number}</strong>
        <span className="muted">{date(order.createdAt)}</span>
      </span>
      <span className="order-state">{statusNames[order.status] || order.status}<Icon name="next" size={18} /></span>
      {deadline && <span className="deadline">{deadline}</span>}
      <span className="muted">{methodNames[order.method]} · {itemCount(lines.length)} · {money(order.totalMinor)}</span>
      <MiniPhotos items={lines} />
    </button>
  );
}

function Orders() {
  const { user, go } = useApp();
  const [tab, setTab] = useState("active");
  const { data, error, loading, reload } = useLoad<{ orders: Order[] }>(
    user ? "/me/orders" : null,
  );
  const terminal = ["CANCELLED", "EXPIRED", "FULFILLED", "CLOSED", "RETURNED"];
  return (
    <div className="page narrow orders-page">
      <div className="section-heading">
        <h1>Мои заявки</h1>
        <button
          className="icon-button"
          aria-label="Уведомления"
          onClick={() => go("/events")}
        >
          <Icon name="bell" />
        </button>
      </div>
      <div className="segmented">
        <button
          className={tab === "active" ? "selected" : ""}
          onClick={() => setTab("active")}
        >
          Активные
        </button>
        <button
          className={tab === "done" ? "selected" : ""}
          onClick={() => setTab("done")}
        >
          Завершённые
        </button>
      </div>
      <ErrorBox error={error} retry={reload} />
      {loading ? (
        <Loading />
      ) : !user ? (
        <Empty title="Ваши брони — здесь">
          Откройте магазин через Telegram, чтобы видеть свои обращения.
        </Empty>
      ) : !data?.orders.filter(
          (o) => terminal.includes(o.status) === (tab === "done"),
        ).length ? (
        <Empty
          title={
            !data?.orders.length
              ? "У вас пока нет заявок."
              : tab === "active" ? "Пока нет активных заявок" : "Завершённых заявок пока нет"
          }
          action={<Button onClick={() => go("/catalog")}>Открыть магазин</Button>}
        >
          После оформления здесь появятся состав, сроки и следующий шаг.
        </Empty>
      ) : (
        <div className="order-list">
          {data?.orders
            .filter((o) => terminal.includes(o.status) === (tab === "done"))
            .map((order) => (
              <BuyerOrderCard
                key={order.id}
                order={order}
                onOpen={() => go(`/orders/${order.id}`)}
              />
            ))}
        </div>
      )}
    </div>
  );
}
