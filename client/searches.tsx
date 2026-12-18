import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { catalogAudiences, productSize } from "../shared/catalog-attributes.js";
import { clothingBrands, clothingColors, clothingSeasons } from "../shared/clothing-options.js";
import {
  cadence,
  categoryNames,
  clean,
  defaultFrequency,
  describe,
  fields,
  inferColor,
  inferKind,
  kinds,
  matchesSearch,
  measures,
  parseSearch,
  problem,
  type Criteria,
  type Frequency,
  type SavedSearch,
} from "../shared/search.js";
import { api, ApiError, command, readLocal, saveLocal } from "./api";
import { useApp } from "./context";
import { openTelegram, tg } from "./telegram";
import { usageConsent } from "./shop-analytics";
import { Button, ErrorBox, Icon, Loading, useLoad } from "./ui";
import { money, type Item } from "./types";
import knit from "./search-knit.webp";
import "./searches.css";

const endpoint = "/me/searches";
type Preference = { channel: string; botUsername?: string };
function useSave(done?: () => void) {
  const { user, settings, toast } = useApp();
  const generation = useRef(0);
  useLayoutEffect(() => {
    generation.current++;
    setBusy(false);
    setChat("");
    setError("");
    setSaved(undefined);
    return () => { generation.current++; };
  }, [user?.id]);
  const [busy, setBusy] = useState(false);
  const [chat, setChat] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<SavedSearch>();
  useEffect(() => {
    if (!saved) return;
    const sync = () => {
      if (!document.hidden)
        api<SavedSearch[]>(endpoint)
          .then((all) => setSaved(all.find((s) => s.id === saved.id)))
          .catch(() => setSaved(undefined));
    };
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [saved]);
  async function save(body: Partial<SavedSearch> & { itemId?: string }, old?: SavedSearch, remove = false) {
    if (busy) return;
    const ticket = generation.current;
    const current = () => generation.current === ticket;
    setBusy(true);
    setError("");
    setChat("");
    let bot = settings?.botUsername || "";
    const offerChat = () => {
      if (bot) setChat(bot);
      else setError("Не удалось получить имя бота. Попробуйте ещё раз.");
    };
    try {
      if (!user) {
        offerChat();
        return;
      }
      let granted = false;
      if (!remove && (body.active ?? old?.active ?? true)) {
        const preference = await api<Preference>("/me/contact-preference");
        if (!current()) return;
        bot = preference.botUsername || bot;
        if (preference.channel !== "available") {
          const app = tg();
          if (
            preference.channel !== "blocked" &&
            app?.requestWriteAccess &&
            app.isVersionAtLeast?.("6.9") !== false
          ) {
            granted = await new Promise<boolean>((resolve) => {
              try {
                app.requestWriteAccess?.(resolve);
              } catch {
                resolve(false);
              }
            });
          }
          if (!granted) {
            if (current()) offerChat();
            return;
          }
        }
      }
      for (let n = 0; ; n++) {
        if (!current()) return;
        try {
          const result = await command<{ search: SavedSearch; duplicate?: boolean }>(
            endpoint + (old ? "/" + old.id : ""),
            { ...body, version: old?.version },
            remove ? "DELETE" : old ? "PATCH" : "POST",
          );
          if (!current()) return;
          if (!remove) setSaved(result.search);
          toast(
            result.duplicate
              ? "Такой поиск уже есть"
              : remove
                ? "Поиск удалён"
                : !result.search.active
                  ? "Поиск на паузе"
                  : "Готово! Напишем в Telegram",
          );
          done?.();
          break;
        } catch (e) {
          if (!current()) return;
          if (!(e instanceof ApiError) || e.code !== "BOT_ACCESS_PENDING") throw e;
          if (!granted || n >= 5) {
            offerChat();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    } catch (e) {
      if (!current()) return;
      setError(e instanceof Error ? e.message : "Не удалось сохранить поиск");
      if (e instanceof ApiError && e.code === "STALE") {
        toast("Поиск уже изменился. Откройте его снова, чтобы внести изменения.");
        done?.();
      }
    } finally {
      if (current()) setBusy(false);
    }
  }
  const feedback = (
    <>
      {error && <p role="alert">{error}</p>}
      {chat && (
        <div className="notice" role="status">
          Чтобы включить поиск, откройте чат с ботом, нажмите «Старт» и повторите попытку здесь.
          <Button secondary onClick={() => openTelegram(chat)}>
            Открыть чат
          </Button>
        </div>
      )}
    </>
  );
  return { save, busy, saved, feedback };
}

function useNames() {
  const { categories } = useApp();
  return { ...categoryNames, ...Object.fromEntries(categories.map((c) => [c.id, c.name])) };
}
const options: Record<string, readonly string[]> = {
  kind: kinds,
  sizeLabel: ["XS", "S", "M", "L", "XL", "XXL", "44", "46", "48", "50", "52"],
  color: clothingColors,
  brand: clothingBrands,
  audience: catalogAudiences,
  season: clothingSeasons,
};
const examples = ["Джинсы M", "Платье до 70 руб.", "Тренч 52"];
const primaryFields = ["kind", "sizeLabel", "color", "brand", "minPrice", "maxPrice"];
function measurementFields(kind = "") {
  const first = /сумка|рюкзак|клатч/.test(kind) ? ["width", "height", "depth", "strap"]
    : /джинсы|брюки|шорты/.test(kind) ? ["waist", "hips", "inseam", "rise"]
    : ["chest", "length", "sleeve", "shoulders"];
  return [...new Set(["growth", ...first, ...Object.keys(measures)])];
}

function Editor({
  initial = {}, old, close, done, standalone = false,
}: {
  initial?: Criteria;
  old?: SavedSearch;
  close: () => void;
  done: () => void;
  standalone?: boolean;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [manual, setManual] = useState<Criteria>(initial);
  const [chosenFrequency, setFrequency] = useState<Frequency | undefined>(old?.frequency);
  const [details, setDetails] = useState(false);
  const [checkStock, setCheckStock] = useState(false);
  const names = useNames();
  const q = parseSearch(text, manual);
  const keys = Object.keys(q);
  const frequency = chosenFrequency ?? (keys.length ? defaultFrequency(q) : "instant");
  const hasManual = Object.keys(clean(manual)).length > 0;
  const error = problem(q);
  const { busy, save, feedback } = useSave(done);

  // Once a chip or field is edited, move the parsed phrase into editable values.
  // Keeping the phrase as a second source would silently restore removed criteria.
  function replace(values: Criteria) {
    setCheckStock(false);
    setManual(values);
    setText("");
  }
  function change(key: string, values: string[]) {
    replace({ ...(text ? q : manual), [key]: values });
  }
  function convert(key: string) {
    const { sizeLabel, ...rest } = q;
    replace({ ...rest, [key]: sizeLabel });
  }
  function input(key: string) {
    const list = options[key];
    const values = (text ? q : manual)[key] ?? [];
    const price = key.endsWith("Price");
    const label = price ? (key === "minPrice" ? "Цена от, руб." : "Цена до, руб.") : fields[key];
    return (
      <label key={key} className={key === "text" ? "wide" : ""}>
        {label}
        {key === "category" ? (
          <select value={values[0] ?? ""} onChange={(e) => change(key, [e.target.value])}>
            <option value="">Любая</option>
            {Object.entries(names).map(([v, n]) => <option key={v} value={v}>{n}</option>)}
          </select>
        ) : (
          <input
            maxLength={240}
            inputMode={price ? "decimal" : undefined}
            value={values.join("; ")}
            list={list ? id + key : undefined}
            onChange={(e) => change(key, e.target.value.split(/; ?| или /))}
            placeholder={key in measures ? "70–76" : key === "sizeLabel" ? "M или 46" : price ? "Не задана" : "Любой вариант"}
          />
        )}
        {list && <datalist id={id + key}>{list.map((v) => <option key={v} value={v} />)}</datalist>}
      </label>
    );
  }
  return (
    <section className="search-editor">
      <div className="search-intro">
        <div>
          {!old && <span className="search-free">Бесплатно</span>}
          {standalone ? <h1>Поиск вещи</h1> : <h2>{old ? "Изменить поиск" : "Уточнить поиск"}</h2>}
          <p>{old && !old.active ? "Поиск останется на паузе, пока вы его не возобновите." :
            "Как только вещь появится, пришлём фото и цену в Telegram."}</p>
        </div>
        <img src={knit} width="112" height="112" alt="" />
      </div>
      <div className="query-label">
        <label htmlFor={id}>{hasManual ? "Добавить условие" : "Что ищете?"}</label>
        {(keys.length > 0 || text) && <button onClick={() => replace({})}>Очистить</button>}
      </div>
      <p id={id + "-hint"} className="query-hint">
        Пишите своими словами. Можно указать сколько угодно параметров, даже один. Например, ПОГ 52–55.
      </p>
      <div className="query-line">
        <Icon name="search" size={21} />
        <input id={id} aria-describedby={id + "-hint"} maxLength={220} placeholder={hasManual ? "Например, до 50 руб." : "Например, чёрное платье M"}
          value={text} onChange={(e) => { setCheckStock(false); setText(e.target.value); }}
          enterKeyHint={standalone ? "search" : "done"}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (standalone && !error) setCheckStock(true);
            e.currentTarget.blur();
          }} />
      </div>
      <div className="query-options" aria-live="polite">
        {!keys.length && !text.trim() ? examples.map((example) => (
          <button key={example} onClick={() => setText(example)}>{example}</button>
        )) : keys.map((k) => {
          const value = describe({ [k]: q[k] }, names);
          return (
            <button key={k} className="query-chip" aria-label={"Убрать условие «" + value + "»"}
              onClick={() => replace({ ...q, [k]: [] })}>
              {value}<Icon name="close" size={14} />
            </button>
          );
        })}
      </div>
      {error && (text.trim() || keys.length > 0) && <p className="search-error" role="status">{error}</p>}
      <button className="query-details" aria-controls={id + "-details"} aria-expanded={details} onClick={() => setDetails(!details)}>
        <Icon name="filter" size={19} />{details ? "Скрыть параметры" : "Размер, цвет, цена и замеры"}<Icon name="down" size={18} />
      </button>
      <div id={id + "-details"} hidden={!details} className="query-extra">
        <p>Для нескольких вариантов напишите «M или L».</p>
        <div className="query-grid">{primaryFields.map(input)}</div>
        {q.sizeLabel?.length === 1 && /^\d+$/.test(q.sizeLabel[0]) && (
          <div className="search-actions">
            <span>{q.sizeLabel[0]} см вместо размера?</span>
            <button onClick={() => convert("waistCircumference")}>Обхват талии</button>
            <button onClick={() => convert("waist")}>Ширина по талии</button>
          </div>
        )}
        <details>
          <summary>Категория и детали</summary>
          <div className="query-grid">{["audience", "category", "material", "season", "text"].map(input)}</div>
        </details>
        <details>
          <summary>Замеры в сантиметрах</summary>
          <div className="query-grid">{measurementFields(q.kind?.[0]).map(input)}</div>
        </details>
      </div>
      {standalone && !error && (
        <>
          <button className="query-details" aria-expanded={checkStock} onClick={() => setCheckStock(!checkStock)}>
            <Icon name="bag" size={19} />Проверить наличие<Icon name="down" size={18} />
          </button>
          {checkStock && <div className="stock-preview"><Results q={q} /></div>}
        </>
      )}
      <fieldset className="query-time">
        <legend>Когда сообщать?</legend>
        <div>
          {(["instant", "daily"] as const).map((f) => (
            <label key={f}>
              <input type="radio" name={id + "-time"} checked={frequency === f} onChange={() => setFrequency(f)} />
              <Icon name={f === "instant" ? "bell" : "clock"} size={19} />
              {f === "instant" ? "Сразу" : "Раз в день"}
            </label>
          ))}
        </div>
        <p>{frequency === "instant" ? "С 9:00 до 21:00 по Минску. Ночью не беспокоим." : "Одна подборка в 18:00 по Минску, если есть новинки."}</p>
      </fieldset>
      <Button className="query-save" disabled={busy || !!error} onClick={() => save({ criteria: q, frequency }, old)}>
        {busy ? "Сохраняем…" : old ? "Сохранить изменения" : "Включить уведомления"}
      </Button>
      {feedback}
      {standalone ? <button className="query-manage" onClick={close}>Мои поиски<Icon name="next" size={16} /></button>
        : <Button ghost disabled={busy} onClick={close}>Отмена</Button>}
    </section>
  );
}

export function SearchOffer({ q, empty, clear }: { q: Criteria; empty: boolean; clear: () => void }) {
  const { go } = useApp();
  const names = useNames();
  const [edit, setEdit] = useState(false);
  const [hide, setHide] = useState(() => readLocal("hideSearchHint", false));
  const { busy, save, saved, feedback } = useSave();
  const frequency = defaultFrequency(q);
  if (edit) return <Editor initial={q} close={() => setEdit(false)} done={() => go("/searches")} />;
  if (!Object.keys(q).length)
    return hide || empty ? null : (
      <aside className="saved-box search-hint">
        <button
          aria-label="Скрыть подсказку"
          onClick={() => {
            saveLocal("hideSearchHint", true);
            setHide(true);
          }}
        >
          ×
        </button>
        <button className="search-invite" onClick={() => go("/searches/new")}>
          <img src={knit} width="60" height="60" alt="" />
          <span><strong>Ищете конкретную вещь?</strong>Сообщим в Telegram, когда она появится.</span>
          <Icon name="next" size={17} />
        </button>
      </aside>
    );
  if (saved)
    return (
      <aside className="saved-box" role="status">
        <strong>{saved.active ? "Поиск включён" : "Поиск на паузе"}</strong>
        {describe(saved.criteria, names)} · {cadence(saved.frequency)}
        <Button secondary onClick={() => go("/searches")}>
          Мои поиски
        </Button>
        {empty && (
          <Button ghost onClick={clear}>
            Показать все вещи
          </Button>
        )}
      </aside>
    );
  const error = problem(q);
  return (
    <aside className={"saved-box " + (empty ? "search-missing" : "search-found")}>
      <div className="offer-copy">
        {empty && <img src={knit} alt="" width="78" height="78" />}
        <div>
          {empty && <h2>Пока таких вещей нет</h2>}
          <strong>{describe(q, names)}</strong>
          {error ? <p role="status">{error}</p> : (
            <p>{empty ? "Пришлём фото и цену в Telegram бесплатно" : "Бесплатно в Telegram"}
              {frequency === "instant" ? " при поступлении" : " в 18:00 по Минску"}.</p>
          )}
        </div>
      </div>
      <div className="offer-actions">
        {!error && (
          <Button secondary={!empty} disabled={busy} onClick={() => save({ criteria: q, frequency })}>
            <Icon name="bell" size={18} />{empty ? "Включить уведомления" : "Сообщать о новых"}
          </Button>
        )}
        <button className="text-link" onClick={() => setEdit(true)}>
          {empty ? "Изменить поиск" : "Настроить"}
        </button>
        {empty && <Button ghost onClick={clear}>Показать все вещи</Button>}
      </div>
      {feedback}
    </aside>
  );
}

function Manage({ s, reload }: { s: SavedSearch; reload: () => void }) {
  const [edit, setEdit] = useState(false);
  const { save, busy, feedback } = useSave(reload);
  const [confirm, setConfirm] = useState(false);
  const [show, setShow] = useState(false);
  const names = useNames();
  if (edit)
    return (
      <Editor
        initial={s.criteria}
        old={s}
        close={() => setEdit(false)}
        done={() => {
          setEdit(false);
          reload();
        }}
      />
    );
  return (
    <section className="watch">
      <div className="watch-state">
        <Icon name={s.active ? "bell" : "clock"} size={18} />
        {s.active ? "Включён" : "На паузе"}
      </div>
      <h2>{s.item_id ? s.title : describe(s.criteria, names)}</h2>
      <p>{s.item_id ? "Один раз, когда вещь освободится" : cadence(s.frequency)}</p>
      {confirm ? (
        <div className="search-actions">
          <strong>Удалить этот поиск?</strong>
          <button disabled={busy} onClick={() => setConfirm(false)}>Отмена</button>
          <button className="remove-watch" disabled={busy} onClick={() => save({}, s, true)}>Да, удалить</button>
        </div>
      ) : (
        <div className="search-actions">
          {!s.item_id && <button disabled={busy} onClick={() => setEdit(true)}>Изменить</button>}
          <button disabled={busy} onClick={() => save({ active: !s.active }, s)}>
            {s.active ? "Пауза" : "Возобновить"}
          </button>
          <button disabled={busy} onClick={() => setConfirm(true)}>Удалить</button>
        </div>
      )}
      {!s.item_id && (
        <>
          <button className="query-details" aria-expanded={show} onClick={() => setShow(!show)}>
            <Icon name="search" size={18} />В наличии сейчас<Icon name="down" size={18} />
          </button>
          {show && <Results q={s.criteria} />}
        </>
      )}
      {feedback}
    </section>
  );
}

export function Searches({ create }: { create: boolean }) {
  const { user, go } = useApp();
  const { data, error, loading, reload } = useLoad<SavedSearch[]>(user && !create ? endpoint : null);
  useEffect(() => {
    if (create) return;
    const refresh = () => {
      if (!document.hidden) reload();
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [reload, create]);
  return (
    <div className="page narrow watch-page">
      {create ? (
        <Editor standalone close={() => go("/searches")} done={() => go("/searches")} />
      ) : (
        <>
          <h1>Мои поиски</h1>
          {loading && <Loading />}
          <ErrorBox error={error} retry={reload} />
          {!user && <p>Откройте магазин через Telegram, чтобы увидеть свои поиски.</p>}
          {data?.length === 0 && (
            <div className="watch-empty">
              <img src={knit} width="128" height="128" alt="" />
              <h2>Какую вещь вам найти?</h2>
              <p>Опишите её один раз. Когда она появится в магазине, пришлём фото и цену в Telegram.</p>
            </div>
          )}
          {data?.map((s) => <Manage s={s} reload={reload} key={s.id + s.version} />)}
          <Button onClick={() => go("/searches/new")}><Icon name="plus" size={18} />Добавить поиск</Button>
          <Button ghost onClick={() => go("/catalog")}>Вернуться в каталог</Button>
        </>
      )}
    </div>
  );
}

function Results({ q, ids }: { q?: Criteria; ids?: string[] }) {
  const { go } = useApp();
  const [page, setPage] = useState(0);
  const params = new URLSearchParams({ limit: "16" });
  if (page && !ids) params.set("cursor", btoa(String(page * 16)));
  if (q) params.set("criteria", JSON.stringify(q));
  if (ids) params.set("ids", ids.slice(page * 16, page * 16 + 16).join(","));
  const { data, error, loading, reload } = useLoad<{ items: Item[]; nextCursor?: string }>(
    (q && Object.keys(q).length) || ids?.length ? "/catalog?" + params : null,
  );
  return (
    <>
      {loading && <Loading />}
      <ErrorBox error={error} retry={reload} />
      {data?.items.length === 0 && <p role="status">Сейчас подходящих вещей нет.</p>}
      {data?.items.map((item) => (
        <button className="search-result" key={item.id} onClick={() => go("/items/" + item.id)}>
          {item.media[0] && <img src={item.media[0].url} width="56" height="72" alt="" />}
          <span>
            {item.title}
            <br />
            {productSize(item.attributes)} · {money(item.priceMinor)}
          </span>
        </button>
      ))}
      <div className="search-actions">
        {page > 0 && <button onClick={() => setPage(page - 1)}>Назад</button>}
        {(ids ? ids.length > (page + 1) * 16 : data?.nextCursor) && (
          <button onClick={() => setPage(page + 1)}>Дальше</button>
        )}
      </div>
    </>
  );
}

export function Notice({ id, renderItem }: { id: string; renderItem: (id: string) => React.ReactNode }) {
  const { go, user, dev } = useApp();
  const [link, setLink] = useState<{ criteria?: Criteria; ids?: string[] }>();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    command<{ criteria?: Criteria; ids?: string[] }>("/me/search-links/" + id, {
      consent: !dev && usageConsent() === "yes" && user.role === "BUYER",
    })
      .then((result) => {
        if (!cancelled) setLink(result);
      })
      .catch(setError);
    return () => {
      cancelled = true;
    };
  }, [id, user, dev]);
  if (link?.ids?.length === 1) return renderItem(link.ids[0]);
  return (
    <div className="page">
      <h1>Подходящие вещи</h1>
      {!user ? (
        <p>Откройте ссылку из чата с ботом в Telegram.</p>
      ) : error ? (
        <p>Не удалось открыть подборку.</p>
      ) : link ? (
        <>
          <Results q={link.criteria} ids={link.ids} />
          <Button secondary onClick={() => go("/searches")}>
            Мои поиски
          </Button>
        </>
      ) : (
        <Loading />
      )}
      <Button ghost onClick={() => go("/catalog")}>
        Открыть магазин
      </Button>
    </div>
  );
}

export function Unavailable({ item }: { item: Item }) {
  const { go, user } = useApp();
  const [edit, setEdit] = useState(false);
  const { busy, save, saved, feedback } = useSave();
  const { data } = useLoad<SavedSearch[]>(user ? endpoint : null);
  const a = item.attributes;
  const kind = String(a.kind || inferKind(item.title) || "");
  const q = parseSearch(
    "",
    clean({
      kind: [kind],
      ...(!kind ? { category: [item.category] } : {}),
      sizeLabel: [productSize(a)],
      color: [String(a.color || inferColor(item.title) || "")],
      audience: [String(a.audience || "")],
    }),
  );
  return (
    <aside className="saved-box">
      <strong>{item.temporarilyBusy ? "Вещь временно занята" : "Сейчас недоступно"}</strong>
      {data?.some((s) => s.active && !s.item_id && matchesSearch(item, s.criteria)) && (
        <span>Ваш поиск продолжается.</span>
      )}
      {item.temporarilyBusy &&
        (saved?.active || data?.some((s) => s.item_id === item.id && s.active) ? (
          <span>Сообщим один раз в Telegram, если вещь освободится.</span>
        ) : (
          <>
            <span className="small-text">Один раз в Telegram · бесплатно, без автоматической брони</span>
            <Button disabled={busy} onClick={() => save({ itemId: item.id })}>
              Сообщить, если освободится
            </Button>
          </>
        ))}
      {feedback}
      {edit ? (
        <Editor initial={q} close={() => setEdit(false)} done={() => go("/searches")} />
      ) : (
        <Button secondary onClick={() => setEdit(true)}>
          Искать похожие
        </Button>
      )}
      <button className="text-link" onClick={() => go("/searches")}>
        Мои поиски
      </button>
      <strong>Похожие вещи</strong>
      <Results q={kind ? { kind: [kind] } : { category: [item.category] }} />
    </aside>
  );
}
