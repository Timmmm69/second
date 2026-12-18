import {useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent} from "react";
import { productColor, productSize } from "../shared/catalog-attributes.js";
import { ApiError } from "./api";
import { useApp } from "./context";
import { Defect, ShopQuestion } from "./buyer-widgets";
import { Unavailable } from "./searches";
import { Button, Empty, ErrorBox, frameStyle, Icon, ItemMeasurements, Loading, Photo, preloadPhoto, Sheet, useLoad } from "./ui";
import { money, type Item } from "./types";
import { shareTelegramItem, tapFeedback, tg } from "./telegram";
import { useHorizontalSwipe } from "./use-horizontal-swipe";
import { catalogPhotoWidth, getCatalogItem, itemDetails } from "./buyer-cache";
import "./buyer-item.css";

const detailFreshFor = 15_000;
export function ItemPage({ id,fresh }: { id: string; fresh?:boolean }) {
  useLayoutEffect(() => {
    // A keyed item mounts once per route. Reset before paint, never on API or photo updates.
    window.scrollTo({ top: 0, behavior: "instant" });
  }, []);
  const { go, authLoading, selectionIds, setSelection, settings, toast, track, categories } = useApp();
  const [catalogItem] = useState(() => getCatalogItem(id));
  const [cachedDetail] = useState(() => {
    if(fresh) return;
    const cached = itemDetails.get(id);
    return cached && cached.item.quantity == null && Date.now() - cached.receivedAt < detailFreshFor ? cached.item : undefined;
  });
  const { data, error, loading, reload } = useLoad<Item>(cachedDetail ? null : `/items/${id}`);
  const confirmed = data ?? cachedDetail;
  const counted = confirmed?.quantity != null;
  useEffect(() => {
    if (!counted) return;
    const refresh = () => { if (document.visibilityState === "visible") reload(); };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [counted, reload]);
  useEffect(() => { if (confirmed?.id === id) track("product_viewed", id); }, [confirmed?.id, id, track]);
  const item = confirmed ?? (error ? undefined : catalogItem);
  useEffect(() => {
    if (!data) return;
    itemDetails.set(id, { item: data, receivedAt: Date.now() });
    if (itemDetails.size > 40) itemDetails.delete(itemDetails.keys().next().value!);
  }, [data, id]);
  const [asking, setAsking] = useState(false);
  const [gallery, setGallery] = useState(false),
    [index, setIndex] = useState(0),
    [zoom, setZoom] = useState(1),
    [actionError, setActionError] = useState<unknown>(null);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const galleryImage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const view = galleryImage.current?.parentElement;
    if (!view) return;
    view.scrollLeft = (view.scrollWidth - view.clientWidth) / 2;
    view.scrollTop = (view.scrollHeight - view.clientHeight) / 2;
  }, [gallery, zoom, index]);
  const startPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (zoom <= 1 || event.pointerType !== "mouse" || event.button !== 0) return;
    const view = event.currentTarget;
    drag.current = { x: event.clientX, y: event.clientY, left: view.scrollLeft, top: view.scrollTop };
    view.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const movePan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    event.currentTarget.scrollLeft = drag.current.left - (event.clientX - drag.current.x);
    event.currentTarget.scrollTop = drag.current.top - (event.clientY - drag.current.y);
  };
  const mainPurchase = useRef<HTMLDivElement>(null);
  const updating = useRef(false);
  const [busy, setBusy] = useState(false);
  const [showPurchaseBar, setShowPurchaseBar] = useState(false);
  const available = !authLoading && confirmed?.available === true;
  useEffect(() => {
    const button = mainPurchase.current?.querySelector("button");
    if (!available || !button) return;
    const nav = document.querySelector(".bottom-nav");
    const header = document.querySelector(".app-header");
    const app = tg();
    const viewport = window.visualViewport;
    let observer: IntersectionObserver | undefined;
    let frame = 0;
    const observe = () => {
      observer?.disconnect();
      const fixedHeight = (element: Element | null) => element &&
        ["fixed", "sticky"].includes(getComputedStyle(element).position) ? Math.ceil(element.getBoundingClientRect().height) : 0;
      const css = getComputedStyle(document.body);
      const bottomOffset = Math.max(0, parseFloat(css.getPropertyValue("--app-bottom-offset")) || 0);
      const safeBottom = Math.max(0,
        parseFloat(css.getPropertyValue("--device-safe-bottom")) || 0,
        parseFloat(css.getPropertyValue("--tg-bottom")) || 0,
      );
      const navBounds = nav?.getBoundingClientRect();
      const bottom = nav && navBounds && navBounds.height > 0 && getComputedStyle(nav).position === "fixed"
        ? Math.max(0, window.innerHeight - navBounds.top)
        : bottomOffset + safeBottom;
      observer = new IntersectionObserver(([entry]) => setShowPurchaseBar(entry.intersectionRatio < 0.99), {
        rootMargin: `-${fixedHeight(header)}px 0px -${Math.ceil(bottom)}px 0px`,
        threshold: [0.99],
      });
      observer.observe(button);
    };
    const schedule = () => {
      if (frame) return;
      // App's viewport listener is mounted before this fetched item. Read the
      // updated bottom offset after its animation-frame style update.
      frame = requestAnimationFrame(() => {
        frame = 0;
        observe();
      });
    };
    schedule();
    const resize = new ResizeObserver(schedule);
    if (header) resize.observe(header, { box: "border-box" });
    if (nav) resize.observe(nav, { box: "border-box" });
    window.addEventListener("resize", schedule);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    for (const event of ["viewportChanged", "safeAreaChanged", "contentSafeAreaChanged"])
      app?.onEvent(event, schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      for (const event of ["viewportChanged", "safeAreaChanged", "contentSafeAreaChanged"])
        app?.offEvent(event, schedule);
    };
  }, [available]);
  const size = productSize(item?.attributes);
  const media = item?.media ?? [];
  const coverSwipeRef = useHorizontalSwipe<HTMLDivElement>({
    enabled: media.length > 1,
    onSwipe: (delta) => {
      setIndex((current) => Math.min(media.length - 1, Math.max(0, current + delta)));
      tapFeedback("selection");
    },
  });
  const gallerySwipeRef = useHorizontalSwipe<HTMLDivElement>({
    enabled: zoom === 1 && media.length > 1,
    onSwipe: (delta) => setIndex((current) => Math.min(media.length - 1, Math.max(0, current + delta))),
  });
  if (loading && !item) return <Loading cards />;
  if (!item)
    return (
      <div className="page">
        {error instanceof ApiError && [400, 404, 410, 422].includes(error.status)
          ? <Empty title="Вещь недоступна" action={<Button onClick={() => go("/catalog")}>Открыть магазин</Button>}>
              Посмотрите другие вещи в магазине.
            </Empty>
          : <ErrorBox error={error} retry={reload} />}
      </div>
    );
  const chosen = selectionIds.includes(id);
  const categoryNames = (item.categories ?? [item.category]).slice(0, 2)
    .map(id => categories.find(c => c.id === id)?.name).filter(Boolean);
  const stock = item.quantity == null ? null : item.quantity ? `В наличии: ${item.quantity} шт.` : "Нет в наличии";
  const floating = available && showPurchaseBar && !gallery;
  const buy = async () => {
    if (!available || updating.current) return;
    if (chosen) {
      go("/selection");
      return;
    }
    updating.current = true;
    setBusy(true);
    setActionError(null);
    try {
      await setSelection(current => [...current, id]);
      tapFeedback("success");
      toast("Вещь в корзине");
    } catch (e) {
      setActionError(e);
    } finally {
      updating.current = false;
      setBusy(false);
    }
  };
  const purchaseButton = <Button disabled={!available || busy} onClick={buy}>
    {busy ? "Добавляем…" : chosen ? "Перейти в корзину" : "В корзину"}
  </Button>;
  const details = [
    ["brand", "Бренд"],
    ["material", "Состав"],
    ["color", "Цвет"],
    ["season", "Сезон"],
    ["sizeLabel", "Размер"],
    ["care", "Уход"],
    ["manufacturer", "Изготовитель"],
    ["importer", "Импортёр"],
    ["origin", "Страна происхождения"],
    ["documents", "Сведения о документах"],
  ]
    .map(([key, label]) => ({
      label,
      value: String((key === "sizeLabel" ? size : key === "color"
        ? productColor(item.attributes.color) : item.attributes[key]) ?? "").trim(),
    }))
    .filter(detail => detail.value);
  if (categoryNames.length) details.unshift({
    label: categoryNames.length === 1 ? "Категория" : "Категории",
    value: categoryNames.join(" · "),
  });
  return (
    <div className={`page item-page ${available ? "has-purchase-bar" : ""}`}>
      <div className="item-layout">
        <div>
          <div
            className="gallery-cover"
            data-has-previous={index > 0 || undefined}
            ref={coverSwipeRef}
            style={media.length > 1 ? { touchAction: "pan-y pinch-zoom" } : undefined}
          >
            <Photo
              media={media[index]}
              alt={item.title}
              contain
              priority
              previewMaxWidth={media[index]?.id === catalogItem?.media[0]?.id ? catalogPhotoWidth : undefined}
              onLoad={() => {
                // Only the open item's neighbours, after the selected photo loads.
                preloadPhoto(media[index - 1], true);
                preloadPhoto(media[index + 1], true);
              }}
            />
            {media.length > 0 && <>
              <button className="cover-open" onClick={() => { setZoom(1); setGallery(true); }}
                aria-label="Открыть фотогалерею">
                {media.length > 1 && <span className="photo-counter">{index + 1} / {media.length}</span>}
              </button>
            </>}
          </div>
          {media.length > 1 && (
            <div className="photo-thumbs">
              {media.map((m, i) => (
                <button
                  key={m.id}
                  className={index === i ? "selected" : ""}
                  onClick={() => setIndex(i)}
                  aria-label={`Фото ${i + 1}`}
                  aria-pressed={index === i}
                >
                  <span className="thumb-picture" aria-hidden="true">
                    <img src={m.variants?.["240"] ?? m.url} sizes="56px"
                      srcSet={m.variants?.["240"] ? `${m.variants["240"]} 240w` : undefined} alt="" loading="lazy"
                      style={m.frame ? frameStyle(m.frame) : undefined} />
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="item-details">
          <h1>{item.title}</h1>
          <p className="muted">
            {size && <><span>{size}</span> · </>}
            арт. {item.sku}
          </p>
          <p className="item-price">{money(item.priceMinor)}</p>
          <div className="item-facts">
            <span>{confirmed ? stock ?? "Единственный экземпляр" : "Проверяем наличие…"}</span>
            {!!Object.values(item.measurements ?? {}).some(value => Number.isFinite(value) && value > 0) &&
              <button className="text-link" onClick={() => document.getElementById("buyer-item-measurements")?.scrollIntoView({ behavior: "smooth", block: "start" })}>Замеры <Icon name="next" size={16} /></button>}
          </div>
          <Defect item={item} expanded />
          {item.hasDefect && media.map((photo, i) => photo.role === "DEFECT" &&
            <button key={photo.id} className="text-link" onClick={() => { setIndex(i); setZoom(1); setGallery(true); }}>
              Фото дефекта · {i + 1}
            </button>)}
          <div className="item-social-actions">
            <Button secondary onClick={() => {
              tapFeedback("light");
              shareTelegramItem(item.id, item.title, money(item.priceMinor));
            }}>
              <Icon name="share" size={18} /> Поделиться в Telegram
            </Button>
            <Button ghost onClick={() => setAsking(true)}>
              <Icon name="message" size={18} /> Спросить о вещи
            </Button>
            <small>Артикул {item.sku} будет указан в вопросе.</small>
          </div>
          {confirmed && !confirmed.available && <Unavailable item={confirmed}/>}
          {item.description && (
            <section className="detail-section">
              <h2>Описание</h2>
              <p className="pre-wrap">{!descriptionExpanded && item.description.length > 145
                ? `${item.description.slice(0, 145).replace(/\s\S*$/, "")}…` : item.description}</p>
              {item.description.length > 145 && <button className="text-link" onClick={() => setDescriptionExpanded(v => !v)} aria-expanded={descriptionExpanded}>
                {descriptionExpanded ? "Свернуть" : "Читать полностью"}
              </button>}
            </section>
          )}
          <details className="item-specifications">
            <summary>Характеристики</summary>
            {details.length > 0 && (
              <dl className="details-list">
                {details.map(({ label, value }) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            )}
          </details>
          <div id="buyer-item-measurements"><ItemMeasurements measurements={item.measurements} /></div>
          <section className="detail-section">
            <h2>Получение</h2>
            <p>
              Бесплатная бронь. Самовывоз с примеркой
              {settings?.carriers.BELPOST?.enabled ||
              settings?.carriers.EUROPOST?.enabled
                ? " или отправка в отделение почты"
                : ""}
              .
            </p>
            <Button ghost onClick={() => go("/about")}>
              О магазине и условиях покупки
            </Button>
          </section>
          {!floating && <ErrorBox error={actionError} />}
          {item.hasDefect && available && !chosen && <div className="purchase-defect" role="note">
            <strong>Есть дефект</strong> · {item.defectDescription || "Описание указано выше"}
          </div>}
          <div className="item-cta" ref={mainPurchase} data-floating={floating || undefined}>
            <div>
              <strong>{money(item.priceMinor)}</strong>
              <small>{stock ?? "Один экземпляр"}</small>
            </div>
            {purchaseButton}
            <small>Вещь бронируется после оформления заявки</small>
          </div>
        </div>
      </div>
      {floating && (
        <div className="purchase-bar" role="region" aria-label="Добавление вещи в корзину">
          <ErrorBox error={actionError} />
          {item.hasDefect && !chosen && <div className="purchase-defect" role="note">
            <button className="text-link" onClick={() => {
              const details = document.querySelector<HTMLDetailsElement>(".item-details .defect-notice");
              if (details) { details.open = true; details.scrollIntoView({ block: "center" }); }
            }}>Есть дефект · Посмотреть</button>
          </div>}
          <div className="purchase-bar-content">
            <div className="purchase-bar-price">
              <small>{stock ?? "Цена"}</small>
              <strong>{money(item.priceMinor)}</strong>
            </div>
            {purchaseButton}
          </div>
        </div>
      )}
      {asking && <ShopQuestion onClose={() => setAsking(false)}
        initial={`Здравствуйте! Подскажите, пожалуйста, по вещи «${item.title}» (арт. ${item.sku}): `} />}
      {gallery && media.length > 0 && (
        <Sheet
          title={`Фото ${index + 1} из ${media.length}`}
          onClose={() => { setGallery(false); setZoom(1); }}
        >
          <div
            className="gallery-view"
            ref={gallerySwipeRef}
            onPointerDown={startPan}
            onPointerMove={movePan}
            onPointerUp={() => { drag.current = null; }}
            onPointerCancel={() => { drag.current = null; }}
            data-zoomed={zoom > 1 || undefined}
            style={{ touchAction: zoom === 1 ? "pan-y pinch-zoom" : "pan-x pan-y pinch-zoom" }}
          >
            <div
              className="gallery-image"
              ref={galleryImage}
              style={{ width: `${zoom * 100}%` }}
              onDoubleClick={() => setZoom((z) => (z === 1 ? 2 : 1))}
            >
              <Photo
                media={
                  zoom > 1 && media[index]?.variants?.["1600"]
                    ? {
                        ...media[index],
                        url: media[index].variants!["1600"],
                        variants: undefined,
                      }
                    : media[index]
                }
                alt={item.title}
                contain
                priority
              />
            </div>
          </div>
          <div className="gallery-controls">
            <button
              className="icon-button"
              aria-label="Предыдущее фото"
              disabled={index === 0}
              onClick={() => {
                setIndex((i) => i - 1);
                setZoom(1);
              }}
            >
              <Icon name="back" />
            </button>
            <label>
              Масштаб
              <input
                type="range"
                min="1"
                max="3"
                step="0.25"
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
              />
              <output>{Math.round(zoom * 100)}%</output>
            </label>
            <button
              className="icon-button"
              aria-label="Следующее фото"
              disabled={index === media.length - 1}
              onClick={() => {
                setIndex((i) => i + 1);
                setZoom(1);
              }}
            >
              <Icon name="next" />
            </button>
          </div>
        </Sheet>
      )}
    </div>
  );
}
