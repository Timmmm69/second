import { useEffect, useState } from "react";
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
import { Button, ErrorBox, Loading, useLoad } from "./ui";
import { money, type Item } from "./types";
import "./searches.css";

const endpoint = "/me/searches";
type Preference = { channel: string; botUsername?: string };
function useSave(done?: () => void) {
  const { user, toast } = useApp();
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
    setBusy(true);
    setError("");
    setChat("");
    let bot = "luchok_secondhand_bot";
    try {
      if (!user) {
        setChat(bot);
        return;
      }
      let granted = false;
      if (!remove && (body.active ?? old?.active ?? true)) {
        const preference = await api<Preference>("/me/contact-preference");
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
            setChat(bot);
            return;
          }
        }
      }
      for (let n = 0; ; n++) {
        try {
          const result = await command<{ search: SavedSearch; duplicate?: boolean }>(
            endpoint + (old ? "/" + old.id : ""),
            { ...body, version: old?.version },
            remove ? "DELETE" : old ? "PATCH" : "POST",
          );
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
          if (!(e instanceof ApiError) || e.code !== "BOT_ACCESS_PENDING") throw e;
          if (!granted || n >= 5) {
            setChat(bot);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить поиск");
      if (e instanceof ApiError && e.code === "STALE") done?.();
    } finally {
      setBusy(false);
    }
  }
  const feedback = (
    <>
      {error && <p role="alert">{error}</p>}
      {chat && (
        <div className="notice" role="status">
          Поиск не включён. Разблокируйте бота, нажмите «Старт» в чате и вернитесь сюда. Условия сохранены.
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
function Editor({
  initial = {},
  old,
  close,
  done,
}: {
  initial?: Criteria;
  old?: SavedSearch;
  close: () => void;
  done: () => void;
}) {
  const [text, setText] = useState("");
  const [manual, setManual] = useState<Criteria>(initial);
  const [mode, setMode] = useState<Frequency | undefined>(old?.frequency);
  const names = useNames();
  const q = parseSearch(text, manual);
  const frequency = mode ?? defaultFrequency(q);
  const error = problem(q);
  const { busy, save, feedback } = useSave(done);
  function change(k: string, v: string) {
    setManual({ ...manual, [k]: v.split(/; ?| или /) });
  }
  function convert(key: string) {
    const { sizeLabel, ...rest } = q;
    setManual({ ...rest, [key]: sizeLabel });
    setText("");
  }
  const input = (k: string) => {
    const label = fields[k] + (k in measures || k === "growth" ? " (см)" : k.endsWith("Price") ? " (руб.)" : "");
    const values = options[k];
    return (
      <label key={k}>
        {label}
        {k === "category" ? (
          <select value={manual[k]?.[0] ?? ""} onChange={(e) => change(k, e.target.value)}>
            <option value="">Любая</option>
            {Object.entries(names).map(([v, n]) => (
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
        ) : (
          <input
            maxLength={120}
            value={manual[k]?.join("; ") ?? ""}
            list={values ? "choices-" + k : undefined}
            onChange={(e) => change(k, e.target.value)}
            placeholder={
              k in measures ? "Например, 70–76" : k === "sizeLabel" ? "52, M или EU 40" : "Любое значение"
            }
          />
        )}
        {values && (
          <datalist id={"choices-" + k}>
            {values.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        )}
      </label>
    );
  };
  return (
    <section className="saved-box search-editor">
      <label>
        Что мне найти?
        <input maxLength={220} placeholder="Тренч 52" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      {Object.keys(q).length > 0 && (
        <div className="search-summary" aria-live="polite">
          <strong>{describe(q, names)}</strong>
          <button
            className="text-link"
            onClick={() => {
              setText("");
              setManual({});
            }}
          >
            Очистить
          </button>
        </div>
      )}
      {q.sizeLabel?.length === 1 && /^\d+$/.test(q.sizeLabel[0]) && (
        <div className="search-actions">
          <span>Вместо размера</span>
          <button onClick={() => convert("waistCircumference")}>Обхват талии</button>
          <button onClick={() => convert("waist")}>Ширина по талии</button>
        </div>
      )}
      {["kind", "sizeLabel", "color"].map(input)}
      <details>
        <summary>Другие параметры</summary>
        <p className="small-text">
          Варианты разделяйте точкой с запятой. Замер укажите точно, диапазоном или в строке поиска, например
          «талия 70 ±2 см».
        </p>
        {Object.keys(fields).slice(3).map(input)}
      </details>
      <label>
        Бесплатно в Telegram
        <select value={frequency} onChange={(e) => setMode(e.target.value as Frequency)}>
          <option value="instant">При появлении</option>
          <option value="daily">В 18:00 по Минску</option>
        </select>
      </label>
      <span className="small-text">Фото и цена · {cadence(frequency)}</span>
      {error && <span role="status">{error}</span>}
      <Button disabled={busy || !!error} onClick={() => save({ criteria: q, frequency }, old)}>
        {old ? "Сохранить изменения" : "Сообщить бесплатно"}
      </Button>
      {feedback}
      <Button ghost onClick={close}>
        Отмена
      </Button>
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
        Ищете что-то конкретное? Бесплатно сообщим, когда такая вещь появится.
        <button className="text-link" onClick={() => go("/searches/new")}>
          Что мне найти?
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
    <aside className="saved-box">
      {empty && <h2>Пока таких вещей нет</h2>}
      <strong>{describe(q, names)}</strong>
      {empty && <span>Как только появится подходящая вещь, пришлём фото и цену в Telegram.</span>}
      <span className="small-text">{error || "Бесплатно в Telegram · " + cadence(frequency)}</span>
      {!error && (
        <Button secondary={!empty} disabled={busy} onClick={() => save({ criteria: q, frequency })}>
          {empty ? "Сообщить бесплатно" : "Сообщать о новых"}
        </Button>
      )}
      {feedback}
      <button className="text-link" onClick={() => setEdit(true)}>
        Изменить поиск
      </button>
      {empty && (
        <Button ghost onClick={clear}>
          Показать все вещи
        </Button>
      )}
    </aside>
  );
}

function Manage({ s, reload }: { s: SavedSearch; reload: () => void }) {
  const [edit, setEdit] = useState(false);
  const { save, busy, feedback } = useSave(reload);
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
    <section className="saved-box">
      <strong>{s.item_id ? s.title : describe(s.criteria, names)}</strong>
      <span>
        {s.active ? "Включён" : "На паузе"} · {s.item_id ? "Один раз при освобождении" : cadence(s.frequency)}
      </span>
      <div className="search-actions">
        {!s.item_id && <button onClick={() => setEdit(true)}>Изменить поиск</button>}
        <button disabled={busy} onClick={() => save({ active: !s.active }, s)}>
          {s.active ? "Пауза" : "Возобновить"}
        </button>
        <button disabled={busy} onClick={() => save({}, s, true)}>
          Удалить
        </button>
      </div>
      {feedback}
    </section>
  );
}

export function Searches({ create }: { create: boolean }) {
  const { user, go } = useApp();
  const { data, error, loading, reload } = useLoad<SavedSearch[]>(user ? endpoint : null);
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) reload();
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [reload]);
  return (
    <div className="page">
      <h1>{create ? "Добавить поиск" : "Мои поиски"}</h1>
      {create ? (
        <Editor close={() => go("/searches")} done={() => go("/searches")} />
      ) : (
        <>
          <Button onClick={() => go("/searches/new")}>Добавить поиск</Button>
          {loading && <Loading />}
          <ErrorBox error={error} retry={reload} />
          {!user && <p>Откройте магазин через Telegram, чтобы увидеть свои поиски.</p>}
          {data?.length === 0 && <p>Здесь появятся ваши поиски. Сообщения с фото и ценой бесплатны.</p>}
          {data?.map((s) => (
            <Manage s={s} reload={reload} key={s.id + s.version} />
          ))}
        </>
      )}
      <Button ghost onClick={() => go("/catalog")}>
        Вернуться в каталог
      </Button>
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
      {data?.items.length === 0 && <p>Сейчас подходящих вещей нет.</p>}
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
