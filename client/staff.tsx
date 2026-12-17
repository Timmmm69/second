import { unavailableMessage } from "../shared/packing";
import { inferKind, inferColor, kinds } from "../shared/search.js";
import { catalogAudiences, parseSizeInput, productColor, productSize } from "../shared/catalog-attributes.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import { api, operationKey, readLocal, saveLocal } from "./api";
import { clothingBrands, clothingColors, clothingSeasons, russianCountries, canonicalChoice } from "../shared/clothing-options";
import { useApp } from "./context";
import { OrderCard } from "./buyer";
import { useMutation } from "./mutations";
import { PhotoEditor } from "./photo-editor";
import { tg, openTelegram } from "./telegram";
import { startVisibleQueuePolling } from "./queue-poll";
import {
  Button,
  Copy,
  Empty,
  ErrorBox,
  Field,
  Icon,
  ItemMeasurements,
  Loading,
  Photo,
  Select,
  Sheet,
  Summary,
  Textarea,
  useLoad,
} from "./ui";
import {
  date,
  itemCount,
  measurementNames,
  methodNames,
  money,
  statusNames,
  type Item,
  type Issue,
  type Media,
  type Order,
  type Return,
} from "./types";
export default function Staff() {
  const { path } = useApp();
  if (path.startsWith("/staff/items/"))
    return <ItemEditor key={path} id={path.split("/")[3]} />;
  if (path.startsWith("/staff/orders/"))
    return <StaffOrder id={path.split("/")[3]} />;
  if (path === "/staff/items") return <Items />;
  if (path === "/staff/search") return <Search />;
  if (path === "/staff/returns") return <Returns />;
  if (path === "/staff/counter") return <Counter />;
  return <Queue key={path} />;
}
/**
 * Queue-only guarded loader: aborted/out-of-order responses cannot overwrite
 * the current filter, including when a hidden tab becomes active again.
 */
function useQueueLoad<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);
    api<T>(path, { signal: controller.signal })
      .then((result) => { if (active && !controller.signal.aborted) setData(result); })
      .catch((cause) => {
        if (active && !controller.signal.aborted && cause?.name !== "AbortError")
          setError(cause);
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false);
      });
    return () => { active = false; controller.abort(); };
  }, [path, revision]);
  return { data, error, loading, reload };
}
const lanes = [
  ["checking", "Проверить"], ["pickup", "Выдать"], ["shipping", "Отправить"],
  ["deadlines", "Сроки"], ["problems", "Проблемы"],
] as const;
function due(order: Order) {
  switch (order.status) {
    case "CHECKING": return order.verifyBy;
    case "AWAITING_CUSTOMER": return order.proposal?.respondBy;
    case "READY_FOR_PICKUP": return order.pickupDeadline;
    case "PREPARING":
    case "DISPATCH_READY": return order.dispatchDeadline;
  }
}
function dueTime(order: Order) {
  return Date.parse(due(order) || "") || Infinity;
}
const clock = new Intl.DateTimeFormat("ru", { timeZone: "Europe/Minsk", hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat("ru", { timeZone: "Europe/Minsk", day: "numeric", month: "short" });
function DueTime({order}: {order: Order}) {
  const time = dueTime(order);
  if (!Number.isFinite(time)) return <span>{statusNames[order.status] || order.status}</span>;
  const remaining = (time - Date.now()) / 60000;
  const today = day.format(time) === day.format(Date.now());
  return <span className={"due" + (remaining <= 30 ? " urgent" : "")}>
    <Icon name="clock" size={15} />
    {remaining <= 0 ? "Срок прошёл" : today ? "До " + clock.format(time) : day.format(time) + " · " + clock.format(time)}
  </span>;
}
function TaskRow({order, open, deadlines}: {order: Order; open: () => void; deadlines: boolean}) {
  const offer=order.status==="AWAITING_CUSTOMER" ? order.proposal : undefined;
  const lines = order.lines.filter(l=>offer?offer.lineIds.includes(l.id):l.outcome==="RESERVED" || l.outcome==="RELEASE_PENDING");
  const action:Record<string,string> = {CHECKING:"Проверить",READY_FOR_PICKUP:"Выдать",PREPARING:"Подготовить",DISPATCH_READY:"Отправить",AWAITING_CUSTOMER:"Ждём ответа"};
  const waiting = order.status === "AWAITING_CUSTOMER";
  return <button className="task" onClick={open}>
    <span className="task-head"><b>№{order.number}</b><span>{methodNames[order.method]}</span><DueTime order={order}/></span>
    <span className="task-body">
      <span className="task-image"><Photo media={lines[0]?.media?.[0]} alt=""/></span>
      <span className="task-lines">
        {lines.slice(0,2).map(line=><span key={line.id}><b>{line.sku}</b> · {line.storageLocation || line.title}</span>)}
        {lines.length>2 && <span>Ещё {itemCount(lines.length-2)}</span>}
        {!lines.length && <span>{statusNames[order.status] || order.status}</span>}
        <span className="task-meta">{deadlines || waiting ? (action[order.status] || statusNames[order.status]) + " · " : ""}{itemCount(lines.length)} · {money(offer?lines.reduce((sum,l)=>sum+l.priceMinor,0):order.totalMinor)}</span>
      </span>
      <Icon name="next" size={18}/>
    </span>
  </button>;
}
function Queue() {
  const { go, path } = useApp();
  const filter = path === "/staff/issues" ? "problems" : path.split("/")[3] || "checking";
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const { data, error, loading, reload } = useQueueLoad<{
    orders: Order[];
    issues: Issue[];
    counts?: Record<string, number>;
  }>(`/staff/queue?filter=${filter}`);
  const mutation = useMutation();
  useEffect(() => startVisibleQueuePolling(reload), [reload]);
  const term = query.trim().toLowerCase().replace(/^№\s*/, "");
  const orders = (data?.orders || []).filter(o=>!term || [o.number,...o.lines.flatMap(l=>[l.sku,l.title,l.storageLocation])].join(" ").toLowerCase().includes(term))
    .sort((a,b)=>dueTime(a)-dueTime(b));
  function lane([key,label]: typeof lanes[number]) {
    const count = key==="problems" ? data?.issues.length : data?.counts?.[key];
    return <button key={key} aria-pressed={filter===key} onClick={()=>{go(key==="checking"?"/staff/queue":"/staff/queue/"+key)}}>
      {key==="deadlines" && <Icon name="clock" size={16}/>}
      {key==="problems" && <Icon name="warning" size={16}/>}
      {label}{count!==undefined && key!=="deadlines" && <b className={key==="problems" && count?"attention":""}>{count}</b>}
    </button>
  }
  return (
    <div className="page narrow desk queue-desk">
      <div className="desk-title">
        <h1>Очередь</h1>
        {filter!=="problems" && <button className="icon-button" aria-label="Поиск в очереди" aria-pressed={searching} onClick={()=>{setSearching(!searching);setQuery("")}}><Icon name="search" size={21}/></button>}
        <button className="icon-button" aria-label="Обновить очередь" onClick={reload}><Icon name="refresh" size={20}/></button>
      </div>
      {searching && <input autoFocus className="task-search" type="search" placeholder="Номер, артикул, вещь или место" aria-label="Поиск по текущему списку" value={query} onChange={e=>setQuery(e.target.value)}/>}
      <div className="shortcuts">
        <button onClick={()=>go("/staff/counter")}><Icon name="bag" size={19}/>Продажа в зале</button>
        <button onClick={()=>go("/staff/returns")}><Icon name="undo" size={19}/>Возвраты</button>
      </div>
      <div className="lanes">{lanes.slice(0,3).map(lane)}</div>
      <div className="extra-lanes">{lanes.slice(3).map(lane)}</div>
      <ErrorBox error={error} retry={reload} />
      {mutation.recovery}
      {!data && error ? null : loading && !data ? (
        <Loading />
      ) : filter === "problems" ? (
        <div className="issue-list">
          {!data?.issues.length ? (
            <Empty title="Проблем в очереди нет">
              Проверьте обычные задачи и сроки.
            </Empty>
          ) : (
            data.issues.map((issue) => (
              <section className="notice" key={issue.id}>
                <h2>{issue.message || issue.type || "Нужна проверка"}</h2>
                <p className="muted">
                  {date(issue.createdAt)} · {issue.status}
                </p>
                {(issue.itemId || issue.orderId) && (
                  <Button
                    ghost
                    onClick={() =>
                      go(
                        issue.itemId
                          ? `/staff/items/${issue.itemId}`
                          : `/staff/orders/${issue.orderId}`,
                      )
                    }
                  >
                    {issue.itemId
                      ? "Открыть вещь для проверки"
                      : "Открыть связанное обращение"}
                  </Button>
                )}
                <div className="button-stack">
                  <Button
                    secondary
                    disabled={mutation.busy}
                    onClick={() =>
                      mutation
                        .run(`/staff/issues/${issue.id}/assign`)
                        .then(reload)
                    }
                  >
                    Назначить себя ответственным
                  </Button>
                  {![
                    "INSPECTION",
                    "RETURN_INSPECTION",
                    "QUALITY_CHECK",
                  ].includes(issue.kind || "") && (
                    <Button
                      secondary
                      disabled={mutation.busy}
                      onClick={() => {
                        const note = window.prompt(
                          "Что проверено и как решена проблема?",
                        );
                        if (note)
                          mutation
                            .run(`/staff/issues/${issue.id}/resolve`, { note })
                            .then(reload);
                      }}
                    >
                      Закрыть по факту проверки
                    </Button>
                  )}
                </div>
              </section>
            ))
          )}
        </div>
      ) : !orders.length ? (
        <Empty title={term?"Совпадений нет":"В этой очереди пока нет задач"}>
          {term ? <button className="clear-term" onClick={()=>setQuery("")}>Сбросить поиск</button> : "Новые обращения появятся автоматически."}
        </Empty>
      ) : (
        <div className="task-list">
          {orders.map(order=><TaskRow key={order.id} order={order} deadlines={filter==="deadlines"} open={()=>go("/staff/orders/"+order.id)}/>)}
        </div>
      )}
    </div>
  );
}
function canDeleteDraft(item: Item) {
  return item.publication === "DRAFT" && ["INTAKE", "AVAILABLE"].includes(item.physical);
}
function canSelectStaffItem(item: Item) {
  return canDeleteDraft(item) || item.available;
}
type DraftDeletion = { deletedIds: string[]; cleanupPending: number };
function draftDeletionMessage(result: DraftDeletion) {
  return result.cleanupPending
    ? "Черновики удалены. Очистка части фотографий будет повторена."
    : "Удалено черновиков: " + result.deletedIds.length;
}
type StaffListPosition = { userId: string; q: string; state: string; offset: number; id: string; top: number; scrollY: number };
function Items() {
  const { go, toast, user } = useApp();
  const position = useRef<StaffListPosition | undefined>(
    history.state?.staffList?.userId === user?.id ? history.state?.staffList : undefined,
  );
  const [q, setQ] = useState(position.current?.q ?? ""),
    [offset, setOffset] = useState(position.current?.offset ?? 0),
    [state, setState] = useState(position.current?.state ?? ""),
    [selecting, setSelecting] = useState(false),
    [selected, setSelected] = useState<Map<string, Item>>(() => new Map()),
    [bulkAction, setBulkAction] = useState<"delete" | "hide" | null>(null),
    [scan, setScan] = useState(false);
  const mutation = useMutation();
  const [search, setSearch] = useState(q);
  useEffect(() => {
    if (q === search) return;
    const timer = setTimeout(() => { setOffset(0); setSearch(q); }, 220);
    return () => clearTimeout(timer);
  }, [q, search]);
  const { data, error, loading, reload } = useLoad<{ items: Item[]; nextOffset?: number }>(
    "/staff/items?q=" + encodeURIComponent(search) + "&state=" + state + "&covers=1&offset=" + offset,
  );
  const changePage = (next: number) => {
    setOffset(next);
    window.scrollTo({ top: 0, behavior: "instant" });
  };
  const visible = data?.items ?? [];
  useLayoutEffect(() => {
    const saved = position.current;
    if (!saved || !data || loading) return;
    position.current = undefined;
    const row = document.getElementById("staff-item-" + saved.id);
    const top = row ? window.scrollY + row.getBoundingClientRect().top - saved.top : saved.scrollY;
    window.scrollTo({ top, behavior: "instant" });
  }, [data, loading]);
  const eligible = visible.filter(canSelectStaffItem);
  const allSelected = eligible.length > 0 && eligible.every((item) => selected.has(item.id));
  const drafts = [...selected.values()].filter(canDeleteDraft);
  const published = [...selected.values()].filter((item) => item.available);
  const actionItems = bulkAction === "delete" ? drafts : published;
  const toggle = (item: Item) => {
    if (!canSelectStaffItem(item) || mutation.busy) return;
    setSelected((previous) => {
      const next = new Map(previous);
      if (next.has(item.id)) next.delete(item.id);
      else next.set(item.id, item);
      return next;
    });
  };
  const exitSelection = () => {
    setSelected(new Map());
    setSelecting(false);
  };
  const applyAction = async () => {
    if (!bulkAction || !actionItems.length) return;
    const items = actionItems.map(({ id, version }) => ({ id, version }));
    const body = { items, confirmed: true };
    if (bulkAction === "delete") {
      const result = await mutation.run<DraftDeletion>("/staff/items/bulk-delete-drafts", body);
      if (!result) return;
      for (const id of result.deletedIds) saveLocal("staff-editor:" + (user?.id ?? "unknown") + ":" + id, null);
      toast(draftDeletionMessage(result));
    } else {
      const result = await mutation.run("/staff/items/bulk-hide", body);
      if (!result) return;
      toast("Снято с витрины: " + items.length);
    }
    const remaining = new Map(selected);
    for (const item of items) remaining.delete(item.id);
    setSelected(remaining);
    if (!remaining.size) setSelecting(false);
    setBulkAction(null);
    reload();
  };
  return (
    <div className="page narrow">
      <div className="section-heading">
        <h1>Вещи</h1>
        <Button onClick={() => go("/staff/items/new")}>
          <Icon name="plus" size={18} />
          Добавить
        </Button>
      </div>
      <Field
        label="Найти вещь"
        type="search"
        placeholder="Артикул или название"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <Button
        secondary
        onClick={() =>
          scanSku(
            (value) => setQ(value),
            () => setScan(true),
          )
        }
      >
        <Icon name="photo" size={18} />
        Сканировать бирку
      </Button>
      <div className="chips">
        {[
          ["", "Все"],
          ["DRAFT", "Черновики"],
          ["AVAILABLE", "В продаже"],
          ["INSPECTION", "На проверке"],
          ["SOLD", "Проданные"],
          ["HIDDEN", "Скрытые"],
        ].map(([key, label]) => (
          <button
            key={key}
            className={state === key ? "selected" : ""}
            onClick={() => { setOffset(0); setState(key); }}
          >
            {label}
          </button>
        ))}
      </div>
      <ErrorBox error={error} retry={reload} />
      {!bulkAction && mutation.recovery}
      <div className={"staff-selection-toolbar" + (selecting ? " is-selecting" : "")}>
        <div className="staff-selection-heading">
          {selecting ? (
            <>
              <strong aria-live="polite">Выбрано: {selected.size}</strong>
              <Button ghost disabled={mutation.busy} onClick={exitSelection}>Отмена</Button>
            </>
          ) : (
            <>
              <span className="muted">{loading ? "" : "Вещей в списке: " + visible.length}</span>
              <Button ghost disabled={loading || !eligible.length} onClick={() => setSelecting(true)}>Выбрать</Button>
            </>
          )}
        </div>
        {selecting && (
          <>
            <div className="staff-selection-heading">
              <Button ghost disabled={loading || mutation.busy || !eligible.length} onClick={() => {
                setSelected((previous) => {
                  const next = new Map(previous);
                  for (const item of eligible) {
                    if (allSelected) next.delete(item.id);
                    else if (!next.has(item.id)) next.set(item.id, item);
                  }
                  return next;
                });
              }}>
                {allSelected ? "Снять выбор в списке" : "Выбрать все в списке"}
              </Button>
              {selected.size > 0 && <Button ghost disabled={mutation.busy} onClick={() => setSelected(new Map())}>Сбросить</Button>}
            </div>
            {selected.size > 0 && (
              <div className="staff-selection-actions">
                {drafts.length > 0 && <Button secondary danger disabled={mutation.busy} onClick={() => setBulkAction("delete")}>Удалить черновики ({drafts.length})</Button>}
                {published.length > 0 && <Button secondary disabled={mutation.busy} onClick={() => setBulkAction("hide")}>Снять с витрины ({published.length})</Button>}
              </div>
            )}
          </>
        )}
      </div>
      {loading ? (
        <Loading />
      ) : !visible.length ? (
        <Empty
          title="Вещей пока нет"
          action={
            <Button onClick={() => go("/staff/items/new")}>
              Добавить вещь
            </Button>
          }
        >
          Создайте карточку конкретной физической вещи и загрузите её
          фотографии.
        </Empty>
      ) : (
        <div className="item-list">
          {visible.map((item) => (
            <div id={"staff-item-" + item.id} className={"item-row staff-item-row" + (selecting && selected.has(item.id) ? " is-selected" : "")} key={item.id}>
              {selecting && (
                <label className="bulk-select">
                  <input
                    type="checkbox"
                    aria-label={"Выбрать " + (item.title || "Новая вещь") + " · " + item.sku}
                    checked={selected.has(item.id)}
                    disabled={!canSelectStaffItem(item) || mutation.busy}
                    onChange={() => toggle(item)}
                  />
                </label>
              )}
              <button
                type="button"
                className="staff-row-link"
                disabled={selecting && (!canSelectStaffItem(item) || mutation.busy)}
                aria-pressed={selecting ? selected.has(item.id) : undefined}
                onClick={(event) => {
                  if (selecting) return toggle(item);
                  const top = event.currentTarget.parentElement!.getBoundingClientRect().top;
                  const staffList = { userId: user?.id, q, state, offset, id: item.id, top, scrollY: window.scrollY };
                  history.replaceState({ ...history.state, staffList }, "");
                  go("/staff/items/" + item.id);
                }}
              >
                <Photo media={item.media[0]} alt={item.title} maxWidth={240} />
                <div>
                  <strong>{item.title || "Новая вещь"}</strong>
                  {item.telegramSource && <p className="small-text">Из Telegram{item.telegramSource.incomplete && " · Не все фото загружены"}</p>}
                  <p className="muted">
                    {item.sku} · {item.storageLocation || "Место не задано"}
                  </p>
                  <strong>{item.priceMissing ? "Цена не указана" : money(item.priceMinor)}</strong>
                  <p className="small-text">
                    {item.quantity == null ? statusNames[item.physical] || item.physical : `В наличии: ${item.quantity} шт.`}
                    {item.inspectionId && " · На проверке"} ·{" "}
                    {statusNames[item.publication] || item.publication}
                  </p>
                </div>
                {!selecting && !item.telegramSource?.url && <Icon name="next" size={18} />}
              </button>
              {!selecting && item.telegramSource?.url &&
                <a className="external-link" href={item.telegramSource.url} target="_blank" rel="noreferrer">Оригинал</a>}
            </div>
          ))}
        </div>
      )}
      {!loading && (offset > 0 || data?.nextOffset != null) && (
        <div className="button-stack">
          {data?.nextOffset != null && <Button secondary onClick={() => changePage(data.nextOffset!)}>Следующая страница</Button>}
          {offset > 0 && <Button secondary onClick={() => changePage(Math.max(0, offset - 300))}>Предыдущая страница</Button>}
        </div>
      )}
      {bulkAction && (
        <Sheet title={bulkAction === "delete" ? "Удалить черновики навсегда?" : "Снять вещи с витрины?"}
          onClose={() => { if (!mutation.busy) setBulkAction(null); }}>
          <p>
            {bulkAction === "delete"
              ? "Будут окончательно удалены карточки и фотографии. В архив они не попадут. Восстановить их нельзя."
              : "Вещи будут скрыты с витрины. Если хотя бы одна уже закреплена, сервер отклонит весь набор."}
          </p>
          <Summary label="Количество вещей">{actionItems.length}</Summary>
          <div className="staff-selection-review">
            {actionItems.slice(0, 3).map((item) => (
              <p key={item.id}>{item.title || "Новая вещь"} · {item.sku}</p>
            ))}
            {actionItems.length > 3 && (
              <details><summary>Ещё {actionItems.length - 3}</summary>
                {actionItems.slice(3).map((item) => <p key={item.id}>{item.title || "Новая вещь"} · {item.sku}</p>)}
              </details>
            )}
          </div>
          {mutation.recovery}
          <div className="button-stack">
            <Button secondary={bulkAction === "delete"} danger={bulkAction === "delete"} disabled={mutation.busy || !actionItems.length}
              onClick={() => void applyAction()}>
              {mutation.busy ? "Выполняем…" : bulkAction === "delete" ? "Удалить навсегда" : "Подтвердить снятие с витрины"}
            </Button>
            <Button ghost disabled={mutation.busy} onClick={() => setBulkAction(null)}>Отмена</Button>
          </div>
        </Sheet>
      )}
      {scan && (
        <Scanner
          onClose={() => setScan(false)}
          onResult={(value) => {
            setQ(value);
            setScan(false);
          }}
        />
      )}
    </div>
  );
}
const countrySuggestions = russianCountries();
const valueOptions = (values: readonly string[], current = "") =>
  [...values, ...(current && !values.some((value) => value.toLocaleLowerCase("ru") === current.toLocaleLowerCase("ru")) ? [current] : [])]
    .map((value) => ({ value, label: value }));
const validMeasurement = (raw: string) => {
  const value = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d)?$/.test(value) || Number(value) > 2000) return null;
  return Math.round(Number(value) * 10);
};
const initialItem = {
  hasDefect: false,
  defectDescription: "",
  title: "",
  description: "",
  sku: "",
  category: "",
  categories: [] as string[],
  quantity: "",
  priceMinor: 0,
  attributes: {
    sizeLabel: "",
    brand: "",
    material: "",
    color: "",
    season: "",
    audience: "",
    care: "",
    manufacturer: "",
    importer: "",
    origin: "",
    documents: "",
  } as Record<string, string | number>,
  measurements: {} as Record<string, number>,
  storageLocation: "",
};
type EditorInputs = {
  form: typeof initialItem;
  price: string;
  size: string;
  measurementInputs?: Record<string, string>;
};
type EditorBackup = EditorInputs & { version?: number };
let pendingEditorInput: { key: string; backup: EditorBackup } | undefined;

function editableSize(item: Item) {
  const label = String(item.attributes.sizeLabel ?? "").trim();
  const system = item.attributes.sizeSystem;
  if (system === "CM") return label ? `${label} см` : "";
  const parsed = parseSizeInput(label);
  if (system === "RU" && parsed?.sizeSystem === "RU") return label;
  if ((system === "INT" || system === "RU") && parsed?.sizeSystem === "INT") return parsed.sizeLabel;
  return "";
}
function ItemEditor({ id }: { id: string }) {
  const { categories, go, toast, user } = useApp();
  const backupKey = `staff-editor:${user?.id ?? "unknown"}:${id}`;
  const [incoming] = useState(() => pendingEditorInput?.key === backupKey ? pendingEditorInput : undefined);
  const [createdDraftId, setCreatedDraftId] = useState<string | null>(null);
  const targetId = id === "new" ? createdDraftId : id;
  const {
    data: item,
    setData,
    error,
    loading,
    reload,
  } = useLoad<Item>(targetId ? `/staff/items/${targetId}` : null);
  const [form, setForm] = useState(incoming?.backup.form ?? initialItem),
    [dirty, setDirty] = useState(Boolean(incoming)),
    [preview, setPreview] = useState(false),
    [uploadStatus, setUploadStatus] = useState(""),
    [uploadFiles, setUploadFiles] = useState<File[]>([]),
    [uploading, setUploading] = useState(false),
    [uploadedCount, setUploadedCount] = useState(0),
    [dropActive, setDropActive] = useState(false),
    [mediaBusy, setMediaBusy] = useState(false),
    [editingPhoto, setEditingPhoto] = useState<Media | null>(null),
    [measurementGroup, setMeasurementGroup] = useState<"base" | "top" | "bottom">("base"),
    [measurementInputs, setMeasurementInputs] = useState<Record<string, string>>(incoming?.backup.measurementInputs ?? {}),
    [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const mutation = useMutation();
  const fileInput = useRef<HTMLInputElement>(null);
  // Preserve the original payload and key across dropped responses and retries.
  const draftCreation = useRef<{
    key: string;
    payload: Record<string, unknown>;
    snapshot: EditorInputs;
  } | null>(null);
  const uploadLock = useRef(false);
  const draggedMedia = useRef<string | null>(null);
  const [backup, setBackup] = useState<EditorBackup | null>(
    () => incoming ? null : readLocal(backupKey, null),
  );
  const [checked, setChecked] = useState(false);
  const [price, setPrice] = useState(incoming?.backup.price ?? "");
  const [size, setSize] = useState(incoming?.backup.size ?? "");
  const [attempted, setAttempted] = useState(false);
  const [draftSaving, setDraftSaving] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // The version of the actual editable fields, not the most recently fetched media.
  const [editVersion, setEditVersion] = useState<number | null>(incoming?.backup.version ?? null);
  const formRef = useRef<HTMLFormElement>(null);
  // Read current inputs after awaited uploads, not a stale event closure.
  const inputs = { form, price, size, measurementInputs };
  const latestInputs = useRef({ inputs, dirty });
  latestInputs.current = { inputs, dirty };
  useEffect(() => {
    if (incoming && pendingEditorInput === incoming) pendingEditorInput = undefined;
  }, [incoming]);
  const previewUrlsRef = useRef<string[]>([]);
  const setPhotosForPreview = (files: File[]) => {
    previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    const urls = files.map((file) => URL.createObjectURL(file));
    previewUrlsRef.current = urls;
    setPreviewUrls(urls);
  };
  const selectedCategories = form.categories ?? (form.category ? [form.category] : []);
  const category = categories.find((entry) => entry.id === form.category);
  const showSize = Boolean(form.category) && !["сумки", "аксессуары"].includes(category?.name.trim().toLowerCase() ?? "");
  const previousSize = item && !editableSize(item) ? productSize(item.attributes) : "";
  const previousColor = item?.attributes.color;
  const legacyColor = previousColor && !productColor(previousColor) ? String(previousColor) : "";
  useEffect(() => {
    // Refreshing media must never overwrite edits made while uploading.
    if (item && !dirty && !uploading) {
      setForm({
        hasDefect: item.hasDefect ?? false,
        defectDescription: item.defectDescription ?? "",
        title: item.title,
        description: item.description ?? "",
        sku: item.sku,
        category: item.category,
        categories: item.categories ?? (item.category ? [item.category] : []),
        quantity: item.quantity == null ? "" : String(item.quantity),
        priceMinor: item.priceMinor,
        attributes: { ...initialItem.attributes, ...item.attributes },
        measurements: item.measurements ?? {},
        storageLocation: item.storageLocation || "",
      });
      setPrice(item.priceMissing ? "" : item.telegramSource ? (item.priceMinor / 100).toFixed(2).replace(".", ",") : String(item.priceMinor / 100));
      setSize(editableSize(item));
      setEditVersion(item.version);
      setMeasurementInputs(Object.fromEntries(Object.entries(item.measurements ?? {}).map(([key, value]) =>
        [key, item.telegramSource ? String(value / 10).replace(".", ",") : String(value / 10)])));
      setDirty(false);
    }
  }, [item]);
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, [dirty]);
  useEffect(() => () => previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url)), []);
  useEffect(() => {
    if (dirty) saveLocal(backupKey, { form, price, size, measurementInputs, version: editVersion ?? item?.version });
  }, [dirty, form, price, size, measurementInputs, backupKey, editVersion, item?.version]);
  const set = (key: string, value: string | boolean) => {
    setForm((v) => ({ ...v, [key]: value }));
    setDirty(true);
  };
  const attr = (key: string, value: string | number) => {
    setForm((v) => ({ ...v, attributes: { ...v.attributes, [key]: value } }));
    setDirty(true);
  };
  const attributes = { ...form.attributes };
  if (!attributes.kind && inferKind(form.title)) attributes.kind = inferKind(form.title)!;
  if (!attributes.color && inferColor(form.title)) attributes.color = inferColor(form.title)!;
  if (showSize && !previousSize) {
    delete attributes.sizeSystem;
    delete attributes.sizeLabel;
  }
  const parsedSize = showSize ? parseSizeInput(size) : null;
  if (parsedSize) Object.assign(attributes, parsedSize);
  const invalidSize = showSize && Boolean(size.trim()) && !parsedSize;
  const priceInput = price.trim().replace(",", ".");
  const quantity = form.quantity?.trim() ?? "";
  const priceMinor = Math.round(Number(priceInput) * 100);
  const invalidMeasurements = Object.entries(measurementInputs)
    .filter(([, raw]) => raw.trim() && validMeasurement(raw) === null)
    .map(([key]) => key);
  const fieldErrors = {
    title: form.title.trim() ? undefined : "Укажите название вещи",
    category: form.category ? undefined : "Выберите категорию",
    quantity: quantity && (!/^\d+$/.test(quantity) || Number(quantity) > 1000000)
      ? "Укажите целое число от 0 до 1 000 000" : undefined,
    size: invalidSize ? "Введите размер с бирки, например S/M, 46 или 110 см" : undefined,
    price: !priceInput ? "Укажите цену" :
      !/^\d+(\.\d{1,2})?$/.test(priceInput) || priceMinor > 100000000 ? "Укажите цену от 0 до 1 000 000 BYN с точностью до копеек" : undefined,
    defect: form.hasDefect && !form.defectDescription.trim() ? "Опишите конкретный дефект" : undefined,
  };
  const draftPayload = () => ({
    ...form,
    title: form.title.trim() || null,
    category: form.category || null,
    categories: selectedCategories,
    quantity: item && quantity === String(item.quantity ?? "") ? undefined
      : quantity && !fieldErrors.quantity ? Number(quantity) : null,
    attributes,
    sku: form.sku.trim() || undefined,
    priceMinor: !fieldErrors.price ? priceMinor : null,
    // A draft can omit any of these values; no synthetic prices/categories.
  });
  const createDraft = () => {
    const attempt = draftCreation.current ?? {
      key: operationKey(),
      payload: draftPayload(),
      snapshot: latestInputs.current.inputs,
    };
    draftCreation.current = attempt;
    return api<Item>("/staff/items/draft", {
      method: "POST",
      body: attempt.payload,
      key: attempt.key,
    });
  };
  const openCreatedDraft = (result: Item, snapshot: EditorInputs | undefined, version = result.version, preserveInput = false) => {
    const key = `staff-editor:${user?.id ?? "unknown"}:${result.id}`;
    const latest = latestInputs.current;
    if (latest.dirty && (preserveInput || JSON.stringify(latest.inputs) !== JSON.stringify(snapshot))) {
      const backup = { ...latest.inputs, version };
      saveLocal(key, backup);
      if (location.hash === "#/staff/items/new") pendingEditorInput = { key, backup };
    }
    saveLocal(backupKey, null);
    if (location.hash === "#/staff/items/new") go(`/staff/items/${result.id}`);
  };
  const save = async () => {
    setAttempted(true);
    if (uploading || mediaBusy || draftSaving || invalidMeasurements.length || invalidSize ||
      (priceInput && fieldErrors.price) || fieldErrors.quantity ||
      (item && item.publication !== "DRAFT" && missing.length)) {
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    const data = { ...draftPayload(), ...(item ? { version: editVersion ?? item.version } : {}) };
    const submitted = latestInputs.current.inputs;
    let result: Item | undefined;
    if (item) {
      result = await mutation.run<Item>(`/staff/items/${item.id}`, data, "PATCH");
    } else {
      setDraftSaving(true);
      try {
        result = await createDraft();
      } catch (e) {
        mutation.setError(e);
      } finally {
        setDraftSaving(false);
      }
    }
    if (result) {
      const savedInputs = item ? submitted : draftCreation.current?.snapshot;
      const hasNewerInput = JSON.stringify(latestInputs.current.inputs) !== JSON.stringify(savedInputs);
      setData(result);
      setEditVersion(result.version);
      setDirty(hasNewerInput);
      saveLocal(backupKey, null);
      setBackup(null);
      toast(hasNewerInput ? "Черновик создан. Проверьте несохранённые изменения." :
        item?.publication === "PUBLISHED" ? "Карточка сохранена" : "Черновик сохранён");
      if (id === "new") openCreatedDraft(result, savedInputs);
    }
    return result;
  };
  const upload = async (files: File[]) => {
    if (uploadLock.current || draftSaving || mutation.busy || !files.length) return;
    if (files.length > 6 || (item?.media.length ?? 0) + files.length > 12) {
      mutation.setError(new Error("Выберите до 6 файлов за раз; всего в карточке допускается 12 фото."));
      return;
    }
    if (files.some((file) => file.size > 15 * 1024 * 1024)) {
      mutation.setError(new Error("Каждый файл должен быть не больше 15 МБ."));
      return;
    }
    uploadLock.current = true;
    setUploading(true);
    setUploadedCount(0);
    setUploadFiles(files);
    setPhotosForPreview(files);
    let target = item;
    try {
      if (!target) {
        setUploadStatus("Создаём черновик для фотографий…");
        // The original payload is retained if a committed response was lost.
        target = await createDraft();
        setCreatedDraftId(target.id);
        setData(target);
        setEditVersion(target.version);
      }
      for (let i = 0; i < files.length; i++) {
        setUploadStatus(`Загружаем фото ${i + 1} из ${files.length}…`);
        const body = new FormData();
        body.append("itemId", target.id);
        body.append("file", files[i]);
        try {
          await api<Media>("/staff/media/uploads", { method: "POST", body });
        } catch (e) {
          setUploadFiles(files.slice(i));
          setPhotosForPreview(files.slice(i));
          setUploadStatus(`Загружено ${i} из ${files.length}. Повторите оставшиеся файлы.`);
          mutation.setError(e);
          reload();
          return;
        }
        setUploadedCount(i + 1);
        // Preview object URLs remain stable while the batch is processed.
      }
      setUploadFiles([]);
      setPhotosForPreview([]);
      setUploadStatus("Фотографии сохранены");
      if (id === "new") {
        const hasInputOmittedFromDraft = invalidSize || invalidMeasurements.length > 0 || Boolean(priceInput && fieldErrors.price);
        openCreatedDraft(target, draftCreation.current?.snapshot, editVersion ?? target.version, hasInputOmittedFromDraft);
      }
      else reload();
    } catch (e) {
      mutation.setError(e);
      setUploadStatus("Не удалось подготовить загрузку. Повторите выбор фотографий.");
    } finally {
      uploadLock.current = false;
      setUploading(false);
    }
  };
  const reorderMedia = async (sourceId: string, targetIndex: number) => {
    if (!item || mediaBusy || mutation.busy || uploading) return;
    const expectedOrder = item.media.map((media) => media.id);
    const ids = expectedOrder.filter((id) => id !== sourceId);
    if (ids.length === expectedOrder.length) return;
    ids.splice(Math.max(0, Math.min(targetIndex, ids.length)), 0, sourceId);
    if (ids.every((id, index) => id === expectedOrder[index])) return;
    setMediaBusy(true);
    try {
      await api(`/staff/items/${item.id}/media-order`, {
        method: "PUT", body: { ids, expectedOrder },
      });
      setData({ ...item, media: ids.map((id, position) => ({
        ...item.media.find((photo) => photo.id === id)!, position,
      })) });
    } catch (e) {
      mutation.setError(e);
      reload();
    } finally {
      setMediaBusy(false);
    }
  };
  const mediaAction = async (
    media: Media,
    body: Record<string, unknown>,
    method = "PATCH",
  ) => {
    const saved = await mutation.run(`/staff/media/${media.id}`, body, method);
    if (!saved) return;
    setEditingPhoto(null);
    reload();
  };
  if (loading && !item) return <Loading />;
  const categoryMeasurements = category?.measurements ?? [];
  const upperCategory = ["outerwear", "knit", "shirts", "tops"].includes(form.category);
  const lowerCategory = form.category === "trousers";
  const effectiveGroup = upperCategory ? "top" : lowerCategory ? "bottom" : measurementGroup;
  const legacyKeys = ["chest", "waist", "hips"];
  const recommended = effectiveGroup === "top"
    ? ["chestCircumference", "waistCircumference", "hipCircumference", "length", "sleeve", "shoulders"]
    : effectiveGroup === "bottom"
      ? ["waistCircumference", "hipCircumference", "inseam", "outseam", "rise", "length"]
      : [];
  const measurementKeys = [...new Set([
    ...categoryMeasurements.filter((key) => !legacyKeys.includes(key) || effectiveGroup === "base" || key in form.measurements),
    ...recommended,
    ...Object.keys(form.measurements),
    ...Object.keys(measurementInputs),
  ])];
  const canChooseMeasurementGroup = showSize && !upperCategory && !lowerCategory;
  const missing = Object.values(fieldErrors).filter(Boolean);
  return (
    <div className="page narrow item-editor">
      <div className="section-heading">
        <h1>{id === "new" ? "Новая вещь" : "Карточка вещи"}</h1>
        {item && <Button secondary
          disabled={dirty || Boolean(backup) || mutation.busy || draftSaving || uploading || mediaBusy}
          onClick={async () => {
            const copy = await mutation.run<Item>(`/staff/items/${item.id}/duplicate`);
            if (copy) {
              toast("Создан независимый черновик. Проверьте фото, состояние и сведения о вещи.");
              go(`/staff/items/${copy.id}`);
            }
          }}>
          <Icon name="copy" size={18} /> Дублировать
        </Button>}
        {item && canDeleteDraft(item) && <Button secondary danger
          disabled={mutation.busy || draftSaving || uploading || mediaBusy}
          onClick={() => setDeleteOpen(true)}>Удалить черновик</Button>}
      </div>
      {item && (dirty || backup) &&
        <p className="small-text">Перед дублированием сохраните или проверьте незавершённые изменения.</p>}
      <nav className="editor-shortcuts" aria-label="Разделы карточки"><a href="#editor-photos" onClick={e => { e.preventDefault(); document.getElementById("editor-photos")?.scrollIntoView(); }}>Фото</a><a href="#editor-basic" onClick={e => { e.preventDefault(); document.getElementById("editor-basic")?.scrollIntoView(); }}>Данные</a></nav>
      <p className="muted">Поля со * обязательны только при публикации. Черновик можно сохранить незаполненным.</p>
      {item?.telegramSource && <div className="notice">
        Из Telegram{item.telegramSource.url && <> · <a href={item.telegramSource.url} target="_blank" rel="noreferrer">Оригинал</a></>}
        {item.telegramSource.incomplete && <p>Не все фото загружены. Сверьте карточку с постом.</p>}
      </div>}
      <ErrorBox error={error} retry={reload} />
      {!editingPhoto && mutation.recovery}
      {backup && !dirty && <div className="notice">
        <p>На этом устройстве остались несохранённые поля. Серверная карточка не изменена.</p>
        <Button secondary onClick={() => {
          if (item && backup.version !== undefined && backup.version !== item.version) {
            mutation.setError(new Error("Карточку изменили на другом устройстве. Сначала сверьте данные, чтобы не перезаписать правки."));
            return;
          }
          setForm(backup.form);
          setPrice(backup.price);
          setSize(backup.size);
          setMeasurementInputs(backup.measurementInputs ?? Object.fromEntries(
            Object.entries(backup.form.measurements ?? {}).map(([key, value]) => [key, String(value / 10)]),
          ));
          setEditVersion(backup.version ?? item?.version ?? null);
          setDirty(true);
          setBackup(null);
        }}>Восстановить ввод</Button>
      </div>}
      {item && (
        <div className="status-strip">
          <span>{statusNames[item.publication] || item.publication}</span>
          <span>{item.quantity == null ? statusNames[item.physical] || item.physical : `В наличии: ${item.quantity} шт.`}</span>
          <span>Версия {item.version}</span>
        </div>
      )}
      <section className="detail-section photo-editor-section" id="editor-photos">
        <div className="section-heading">
          <h2>Фотографии <span className="muted photo-count">{item?.media.length ?? 0}/12</span></h2>
          <Button secondary disabled={uploading || mediaBusy || mutation.busy || (item?.media.length ?? 0) >= 12}
            onClick={() => fileInput.current?.click()}>
            <Icon name="plus" size={18} /> Добавить
          </Button>
        </div>
        <div className={`photo-drop-zone ${dropActive ? "is-dragging" : ""}`}
          role="button" tabIndex={0} aria-label="Выбрать фотографии"
          onClick={() => { if (!uploading) fileInput.current?.click(); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); fileInput.current?.click(); }
          }}
          onDragOver={(event) => { event.preventDefault(); setDropActive(true); }}
          onDragLeave={() => setDropActive(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDropActive(false);
            if (!uploading) void upload(Array.from(event.dataTransfer.files));
          }}>
          <Icon name="photo" size={24} />
          <span><strong>Выбрать или перетащить фото</strong><small>До 6 за один раз, до 12 всего · JPEG, PNG, WebP · 15 МБ/файл</small></span>
        </div>
        <input ref={fileInput} hidden type="file"
          accept="image/jpeg,image/png,image/webp" multiple
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            if (event.target.files) void upload(Array.from(event.target.files));
            event.target.value = "";
          }} />
        {uploadStatus && <p className="small-text" role="status" aria-live="polite">{uploadStatus}</p>}
        {uploading && <progress className="photo-upload-progress"
          value={uploadedCount} max={Math.max(1, uploadFiles.length)}
          aria-label="Прогресс загрузки фотографий" />}
        {previewUrls.length > 0 && <div className="photo-upload-preview" aria-label="Выбранные фотографии">
          {previewUrls.map((url, index) => <img key={url} src={url} alt={`Ожидает загрузки ${index + 1}`} />)}
        </div>}
        {!uploading && uploadFiles.length > 0 && (
          <Button secondary onClick={() => void upload(uploadFiles)}>Повторить оставшиеся фото</Button>
        )}
        <p className="small-text">Первое фото станет обложкой. Порядок можно изменить стрелками или перетаскиванием на компьютере. Геоданные удаляются при обработке.</p>
        <div className="media-editor">
          {item?.media.map((media, index) => (
            <div key={media.id} className="media-tile"
              draggable={!uploading && !mediaBusy && !mutation.busy && !window.matchMedia("(pointer: coarse)").matches}
              onDragStart={(event) => {
                draggedMedia.current = media.id;
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", media.id);
              }}
              onDragOver={(event) => { if (draggedMedia.current) event.preventDefault(); }}
              onDrop={(event) => {
                event.preventDefault();
                const sourceId = draggedMedia.current;
                draggedMedia.current = null;
                if (sourceId) void reorderMedia(sourceId, index);
              }}
              onDragEnd={() => { draggedMedia.current = null; }}>
              <span className={index === 0 ? "photo-order-badge cover" : "photo-order-badge"}>
                {index === 0 ? "Основное · 1" : `Фото ${index + 1}`}
              </span>
              <div className="frame-tile">
                <Photo media={media} alt={`Фото ${index + 1}`} />
                <button type="button" className="frame-open" aria-label={`Настроить кадр фото ${index + 1}`}
                  disabled={mediaBusy || uploading || mutation.busy || draftSaving}
                  onClick={() => { mutation.setError(null); setEditingPhoto(media); }}>
                  <span>Кадр</span>
                </button>
              </div>
              <div className="photo-actions">
                <button type="button" className="icon-button" aria-label={`Фото ${index + 1}: раньше`}
                  disabled={index === 0 || mediaBusy || uploading || mutation.busy}
                  onClick={() => void reorderMedia(media.id, index - 1)}><Icon name="back" size={18} /></button>
                <button type="button" className="icon-button" aria-label={`Фото ${index + 1}: позже`}
                  disabled={index === (item?.media.length ?? 0) - 1 || mediaBusy || uploading || mutation.busy}
                  onClick={() => void reorderMedia(media.id, index + 1)}><Icon name="next" size={18} /></button>
                <button type="button" className="icon-button" aria-label={`Повернуть фото ${index + 1}`}
                  disabled={mediaBusy || uploading || mutation.busy}
                  onClick={() => void mediaAction(media, { rotation: 90 })}>↻</button>
                <button type="button" className="icon-button" aria-label={`Удалить фото ${index + 1}`}
                  disabled={mediaBusy || uploading || mutation.busy}
                  onClick={() => {
                    if (confirm("Удалить фотографию из карточки?")) void mediaAction(media, {}, "DELETE");
                  }}><Icon name="close" size={18} /></button>
              </div>
            </div>
          ))}
        </div>
      </section>
      <form
        ref={formRef}
        className="form-stack editor-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset id="editor-basic"><legend>Основное</legend>
        <Field
          label="Название *"
          markEmpty
          aria-required
          maxLength={180}
          error={attempted ? fieldErrors.title : undefined}
          value={form.title}
          onChange={(e) => set("title", e.target.value)}
        />
        <Textarea
          label="Описание"
          markEmpty
          maxLength={4000}
          value={form.description}
          onChange={(value) => set("description", value)}
        />
        <Field
          label="Артикул"
          markEmpty
          maxLength={80}
          value={form.sku}
          onChange={(e) => set("sku", e.target.value)}
          hint="Оставьте пустым при создании для автоматического артикула."
        />
        <Select
          label="Категория *"
          multiple
          markEmpty
          error={attempted ? fieldErrors.category : undefined}
          value={selectedCategories}
          onValueChange={(values) => {
            setForm((current) => ({ ...current, category: values[0] ?? "", categories: values }));
            setDirty(true);
          }}
          searchPlaceholder="Найти категорию"
          options={categories
            .filter((c) => !c.archived || selectedCategories.includes(c.id))
            .map((c) => ({ value: c.id, label: c.archived ? `${c.name} (в архиве)` : c.name }))}
        />
        <p className="small-text">В карточке видны первые две категории. В поиске работают все выбранные.</p>
        <Field
          label="Цена, BYN *"
          markEmpty
          aria-required
          error={attempted ? fieldErrors.price : undefined}
          value={price}
          inputMode="decimal"
          onChange={(e) => {
            setPrice(e.target.value);
            setDirty(true);
          }}
        />
        <Field
          label="Количество, шт."
          inputMode="numeric"
          value={form.quantity ?? ""}
          error={attempted ? fieldErrors.quantity : undefined}
          placeholder="Один экземпляр"
          hint="Оставьте пустым для единственного экземпляра. Ноль убирает вещь из каталога."
          onChange={(e) => set("quantity", e.target.value)}
        />
        <Field
          label="Место хранения"
          markEmpty
          maxLength={200}
          value={form.storageLocation}
          onChange={(e) => set("storageLocation", e.target.value)}
          placeholder="Например, зал · рейл 2"
        />
        {showSize && (
          <Field
            label="Размер"
            markEmpty={!previousSize}
            value={size}
            placeholder="Например, S/M или 110 см"
            maxLength={32}
            error={attempted ? fieldErrors.size : undefined}
            hint={previousSize
              ? `Текущий размер: ${previousSize}. Оставьте поле пустым, чтобы сохранить его, или укажите размер по бирке.`
              : undefined}
            onChange={(e) => { setSize(e.target.value); setDirty(true); }}
          />
        )}
        <Select
          label="Назначение"
          markEmpty
          value={String(form.attributes.audience ?? "")}
          onValueChange={(value) => attr("audience", value)}
          options={[{ value: "", label: "Не указано" }, ...catalogAudiences.map((value) => ({ value, label: value }))]}
        />
        </fieldset>
        {(measurementKeys.length > 0 || canChooseMeasurementGroup) && <fieldset>
          <legend>Замеры, см</legend>
          {canChooseMeasurementGroup && <div className="chips" aria-label="Группа замеров">
            {([["base", "Существующие"], ["top", "Верх"], ["bottom", "Низ"]] as const).map(([group, label]) => (
              <button key={group} type="button" className={measurementGroup === group ? "selected" : ""}
                aria-pressed={measurementGroup === group} onClick={() => setMeasurementGroup(group)}>{label}</button>
            ))}
          </div>}
          <p className="small-text">Все замеры необязательны. Полные обхваты и исторические полуобхваты отмечены разными названиями.</p>
          <div className="form-pair">
            {measurementKeys.map((key) => (
              <Field
                key={key}
                label={measurementNames[key] || key}
                type="text"
                inputMode="decimal"
                maxLength={6}
                placeholder="см"
                error={attempted && measurementInputs[key]?.trim() && validMeasurement(measurementInputs[key]) === null
                  ? "Введите значение от 0 до 2000 см, до одного знака после запятой" : undefined}
                value={measurementInputs[key] ?? (form.measurements[key] === undefined ? "" : String(form.measurements[key] / 10))}
                onChange={(event) => {
                  const raw = event.target.value;
                  setMeasurementInputs((previous) => ({ ...previous, [key]: raw }));
                  setForm((previous) => {
                    const measurements = { ...previous.measurements };
                    if (!raw.trim()) delete measurements[key];
                    else {
                      const value = validMeasurement(raw);
                      if (value !== null) measurements[key] = value;
                    }
                    return { ...previous, measurements };
                  });
                  setDirty(true);
                }}
              />
            ))}
          </div>
        </fieldset>}
        <fieldset><legend>Состояние вещи</legend>
        <label className="checkbox-row">
          <input type="checkbox" checked={form.hasDefect} onChange={e => set("hasDefect", e.target.checked)} />
          Есть дефект
        </label>
        {form.hasDefect && (
          <Textarea
            label="Описание дефекта *"
            markEmpty
            aria-required
            error={attempted ? fieldErrors.defect : undefined}
            maxLength={4000}
            value={form.defectDescription}
            onChange={(value) => set("defectDescription", value)}
            hint="Укажите конкретную особенность и при необходимости добавьте её фотографию выше. При выключении флага текст удалится после сохранения."
          />
        )}
        </fieldset>
        <fieldset><legend>Сведения с бирки</legend>
        <p className="small-text">Указывайте только известные сведения. Не заменяйте отсутствующую маркировку предположениями.</p>
        {([
          ["kind", "Вид вещи", kinds],
          ["brand", "Бренд", clothingBrands],
          ["color", "Цвет", clothingColors],
          ["season", "Сезон", clothingSeasons],
          ["origin", "Страна происхождения", countrySuggestions],
        ] as const).map(([key, label, suggestions]) => (
          <Select
            key={key}
            label={label}
            markEmpty={!(key === "color" && legacyColor)}
            searchPlaceholder={key === "origin" ? "Найти страну" : `Найти или указать ${label.toLocaleLowerCase("ru")}`}
            allowCustom
            value={String(form.attributes[key] || (key==="kind"?inferKind(form.title):key==="color"?inferColor(form.title):"") || "")}
            onValueChange={(value) => attr(key, canonicalChoice(value, suggestions))}
            options={[{ value: "", label: "Не указано" }, ...valueOptions(suggestions, String(form.attributes[key] ?? ""))]}
          />
        ))}
        {[
          ["material", "Состав"],
          ["care", "Уход"],
          ["manufacturer", "Изготовитель"],
          ["importer", "Импортёр"],
          ["documents", "Маркировка и документы"],
        ].map(([key, label]) => (
          <Field
            key={key}
            label={label}
            markEmpty
            value={String(form.attributes[key] ?? "")}
            onChange={(event) => attr(key, event.target.value)}
          />
        ))}
        </fieldset>
        <Button type="submit" disabled={mutation.busy || uploading || mediaBusy || draftSaving}>
          {mutation.busy || draftSaving ? "Сохраняем…" : item?.publication === "PUBLISHED" ? "Сохранить карточку" : "Сохранить черновик"}
        </Button>
        {dirty && (
          <p className="small-text">
            Есть несохранённые изменения. Их копия останется на этом устройстве до сохранения на сервере.
          </p>
        )}
      </form>
      {item && (
        <section className="detail-section">
          <h2>Публикация и наличие</h2>
          <div className="button-stack">
            <Button secondary onClick={() => setPreview(true)}>
              Предпросмотр карточки
            </Button>
            {item.publication !== "PUBLISHED" && missing.length > 0 && (
              <p className="small-text">Перед публикацией заполните: {missing.join("; ")}.</p>
            )}
            {item.publication === "PUBLISHED" ? (
              <Button
                secondary
                disabled={mutation.busy}
                onClick={() =>
                  mutation
                    .run<Item>(`/staff/items/${id}/hide`, {
                      version: item.version,
                    })
                    .then((result) => {
                      if (result) setData(result);
                    })
                }
              >
                Снять с витрины
              </Button>
            ) : (
              <>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => setChecked(e.target.checked)}
                  />
                  <span>
                    Проверил вещь и её наличие в зале
                  </span>
                </label>
                <Button
                  disabled={!checked || dirty || mutation.busy}
                  onClick={() => {
                    setAttempted(true);
                    if (missing.length) {
                      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
                      return;
                    }
                    void mutation.run<Item>(`/staff/items/${item.id}/publish`, {
                      version: item.version,
                      checked: true,
                    }).then((result) => {
                      if (result) { setData(result); toast("Вещь опубликована"); }
                    });
                  }}
                >
                  Опубликовать
                </Button>
              </>
            )}
            {(item.physical === "INSPECTION" || item.inspectionId) && (
              <Button
                secondary
                disabled={mutation.busy}
                onClick={() => {
                  if (
                    confirm(
                      "Вещь осмотрена, пригодна к повторной продаже и возвращена на место в зале?",
                    )
                  )
                    mutation
                      .run<Item>(`/staff/items/${id}/inspect`, {
                        version: item.version,
                        inspectionId: item.inspectionId,
                        suitable: true,
                        reason: "Физически осмотрена и возвращена в зал",
                      })
                      .then((result) => {
                        if (result) setData(result);
                      });
                }}
              >
                {item.inspectionId ? "Вернуть в продажу 1 шт. после осмотра" : "Осмотрена — вернуть в продажу"}
              </Button>
            )}
            {user?.role === "OWNER" && (item.physical === "INSPECTION" || item.inspectionId) && (
              <Button
                secondary
                danger
                disabled={mutation.busy}
                onClick={() => {
                  const reason = prompt("Причина списания и документ");
                  if (reason)
                    mutation
                      .run<Item>(`/staff/items/${id}/write-off`, {
                        version: item.version,
                        inspectionId: item.inspectionId,
                        reason,
                      })
                      .then((result) => {
                        if (result) setData(result);
                      });
                }}
              >
                {item.inspectionId ? "Списать 1 шт. после осмотра" : "Списать по результату проверки"}
              </Button>
            )}
          </div>
        </section>
      )}
      {deleteOpen && item && (
        <Sheet title="Удалить черновик навсегда?" onClose={() => { if (!mutation.busy) setDeleteOpen(false); }}>
          <p>{item.title || "Новая вещь"} · {item.sku}</p>
          <p>Карточка и все её фотографии будут удалены без архива. Восстановить черновик нельзя.</p>
          {mutation.recovery}
          <div className="button-stack">
            <Button secondary danger disabled={mutation.busy || uploading || mediaBusy || draftSaving} onClick={async () => {
              const result = await mutation.run<DraftDeletion>("/staff/items/bulk-delete-drafts", {
                items: [{ id: item.id, version: item.version }], confirmed: true,
              });
              if (!result) return;
              saveLocal(backupKey, null);
              setDirty(false);
              setBackup(null);
              toast(draftDeletionMessage(result));
              go("/staff/items");
            }}>{mutation.busy ? "Удаляем…" : "Удалить навсегда"}</Button>
            <Button ghost disabled={mutation.busy} onClick={() => setDeleteOpen(false)}>Отмена</Button>
          </div>
        </Sheet>
      )}
      {editingPhoto && <PhotoEditor media={editingPhoto} busy={mutation.busy} error={mutation.error}
        onClose={() => setEditingPhoto(null)}
        onSave={(frame, rotation) => void mediaAction(editingPhoto, { frame, rotation: rotation || undefined })} />}
      {preview && (
        <Sheet title="Предпросмотр" onClose={() => setPreview(false)}>
          <Photo media={item?.media[0]} alt={form.title} contain />
          {item && item.media.length > 1 && <div className="photo-preview-strip" aria-label="Порядок фотографий">
            {item.media.map((media, index) => <div key={media.id}>
              <Photo media={media} alt={`Фото ${index + 1}`} />
              <span>{index + 1}</span>
            </div>)}
          </div>}
          <h1>{form.title || "Название не заполнено"}</h1>
          {selectedCategories.length > 0 && <p>{selectedCategories.slice(0, 2).map(id => categories.find(c => c.id === id)?.name).join(" · ")}</p>}
          {quantity && !fieldErrors.quantity && <p>В наличии: {Number(quantity)} шт.</p>}
          {productSize(attributes) && <p>{productSize(attributes)}</p>}
          <strong>{!priceInput ? "Цена не указана" : money(priceMinor)}</strong>
          {form.description.trim() && <p className="pre-wrap">{form.description}</p>}
          {productColor(attributes.color) && <p>{productColor(attributes.color)}</p>}
          {String(form.attributes.material ?? "").trim() && <p>{form.attributes.material}</p>}
          <ItemMeasurements measurements={form.measurements} />
          {form.hasDefect && <div className="defect-notice"><strong>Есть дефект</strong><p className="pre-wrap">{form.defectDescription}</p></div>}
          {missing.length > 0 && (
            <div className="notice">
              <strong>Проверьте обязательные поля</strong>
              <p>{missing.join(", ")}</p>
            </div>
          )}
          <Button onClick={() => setPreview(false)}>
            Вернуться к редактированию
          </Button>
        </Sheet>
      )}
    </div>
  );
}
const packingDrafts = new Map<string, {version:number; items:string[]}>();
function StaffOrder({ id }: { id: string }) {
  const { go, toast, demo, user } = useApp();
  const {
    data: order,
    setData,
    error,
    loading,
    reload,
  } = useLoad<Order>(`/orders/${id}`);
  const mutation = useMutation();
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [found, setFound] = useState<string[]>([]),
    [accepted, setAccepted] = useState<string[]>([]),
    [handover, setHandover] = useState<string | null>(null),
    [code, setCode] = useState(""),
    [tracking, setTracking] = useState(""),
    [source, setSource] = useState(""),
    [note, setNote] = useState(""),

    [returnReason, setReturnReason] = useState(""),
    [returnLines, setReturnLines] = useState<string[]>([]),
    [showReturn, setShowReturn] = useState(false),
    [shipmentState, setShipmentState] = useState("IN_TRANSIT");
  const [shipmentSheet, setShipmentSheet] = useState<"undo" | "cancel" | "receive" | null>(null);
  const [inStore, setInStore] = useState(false);
  const [carrierCancelled, setCarrierCancelled] = useState(false);
  const [restock, setRestock] = useState(false);
  const [shipmentNote, setShipmentNote] = useState("");
  const openShipmentSheet = (mode: "undo" | "cancel" | "receive") => {
    setInStore(false);
    setCarrierCancelled(false);
    setRestock(false);
    setShipmentNote("");
    mutation.setError(null);
    setShipmentSheet(mode);
  };
  useEffect(() => {
    if (order) {
      const key = user?.id + "/" + id;
      const draft = packingDrafts.get(key);
      setFound(draft?.version === order.version && order.status === "CHECKING"
        ? draft.items : order.lines.filter(l=>l.checked && l.outcome==="RESERVED").map(l=>l.itemId));
      setAccepted(
        order.lines
          .filter((l) => ["RESERVED", "RELEASE_PENDING"].includes(l.outcome))
          .map((l) => l.id),
      );
      const extra = order as Order & {
        handoverId?: string;
        handover?: { id: string };
      };
      if (extra.handoverId || extra.handover?.id)
        setHandover(extra.handoverId || extra.handover?.id || null);
    }
  }, [order,id,user?.id]);
  const action = async (path: string, body: Record<string, unknown>) => {
    const result = await mutation.run<Order>(path, body);
    if (result?.id) {
      if (path.endsWith("/note") && order?.status==="CHECKING") packingDrafts.set(user?.id+"/"+id,{version:result.version,items:found});
      setData(result);
    }
    else if (result) reload();
    return result;
  };
  if (loading && !order) return <Loading />;
  if (!order)
    return (
      <div className="page">
        <ErrorBox error={error} retry={reload} />
      </div>
    );
  const reserved = order.lines.filter((l) =>
    ["RESERVED", "RELEASE_PENDING"].includes(l.outcome),
  );
  const terminal = [
    "FULFILLED",
    "CANCELLED",
    "EXPIRED",
    "RETURNED",
    "CLOSED",
  ].includes(order.status);
  const canShipment = order.status === "PREPARING";
  const shipmentStatus = order.shipment?.status || "";
  const canReceiveShipment = ["ACCEPTED", "IN_TRANSIT", "AT_OFFICE", "RETURN_REQUESTED", "RETURN_IN_TRANSIT", "LOST_OR_DAMAGED"].includes(shipmentStatus)
    && ["IN_FULFILLMENT", "RETURNING"].includes(order.status);
  const canUndoAcceptance = user?.role === "OWNER" && shipmentStatus === "ACCEPTED" && order.status === "IN_FULFILLMENT";
  const nextShipmentStatuses: Record<string, string[]> = {
    ACCEPTED: ["IN_TRANSIT", "AT_OFFICE", "DELIVERED", "RETURN_IN_TRANSIT", "LOST_OR_DAMAGED"],
    IN_TRANSIT: ["AT_OFFICE", "DELIVERED", "RETURN_IN_TRANSIT", "LOST_OR_DAMAGED"],
    AT_OFFICE: ["DELIVERED", "RETURN_IN_TRANSIT", "LOST_OR_DAMAGED"],
    RETURN_REQUESTED: ["RETURN_IN_TRANSIT", "LOST_OR_DAMAGED"],
    RETURN_IN_TRANSIT: ["LOST_OR_DAMAGED"],
    LOST_OR_DAMAGED: ["RETURN_IN_TRANSIT"],
  };
  const shipmentOptions = nextShipmentStatuses[shipmentStatus] || [];
  const selectedShipmentState = shipmentOptions.includes(shipmentState) ? shipmentState : shipmentOptions[0] || "";
  const cancelRequest = order.cancelRequested as unknown as
    | { type?: string; lineIds?: string[]; recipient?: Record<string, string> }
    | undefined;
  const checking = order.status === "CHECKING";
  const pickup = order.method === "PICKUP";
  const lines = order.lines.filter(l => l.outcome === "RESERVED");
  const packed = lines.filter(l => found.includes(l.itemId));
  const skipped = lines.filter(l => !found.includes(l.itemId));
  const total = packed.reduce((sum,line)=>sum+line.priceMinor,0);
  const assignedElsewhere = Boolean(order.assignedTo && order.assignedTo !== user?.id);
  const locked = mutation.busy || loading || assignedElsewhere || Boolean(error);
  const endpoint = "/staff/orders/" + id;
  const buyer = order.buyer;
  const phone = order.recipient?.phone;
  const username = buyer?.username && /^[a-zA-Z0-9_]{5,32}$/.test(buyer.username) ? buyer.username : "";
  const contactName = order.recipient?.fullName || buyer?.displayName || "Покупатель";
  const address = [order.recipient?.city,order.recipient?.office,order.recipient?.officeAddress,order.recipient?.postalCode].filter(Boolean).join(", ");
  const contactManually = !demo && buyer?.canNotify === false &&
    (checking || order.unavailableMessage || ["AWAITING_CUSTOMER", "READY_FOR_PICKUP", "PREPARING"].includes(order.status));
  const packingKey = user?.id + "/" + id;
  const toggleLine = async (itemId: string) => {
    if (locked) return;
    const current = order.assignedTo ? order : await action(endpoint+"/assign",{version:order.version});
    if (!current || current.status !== "CHECKING" || current.assignedTo !== user?.id) return;
    const next = found.includes(itemId) ? found.filter(item => item !== itemId) : [...found,itemId];
    packingDrafts.set(packingKey, {version:current.version, items:next});
    setFound(next);
  };
  const emptyMessage = unavailableMessage(order.number);
  const canReportEmpty = checking && !packed.length && lines.length > 0 &&
    !order.cancelRequested && !assignedElsewhere;
  const reportEmpty = async () => {
    if (!canReportEmpty || locked || !confirmEmpty) return;
    const result = await action(endpoint+"/pack", { version: order.version, unavailable: true });
    if (result?.status === "CANCELLED") {
      packingDrafts.delete(packingKey);
      setConfirmEmpty(false);
      window.scrollTo({top:0,behavior:"instant"});
    }
  };
  const finishPacking = async () => {
    if (locked || !checking || !packed.length || order.cancelRequested) return;
    const result = await action(endpoint+"/pack", {
      version: order.version,
      foundItemIds: packed.map(line => line.itemId),
    });
    if (result) {
      packingDrafts.delete(packingKey);
      window.scrollTo({top:0,behavior:"instant"});
    }
  };
  return (
    <div className="page narrow staff-order desk order-work">
      <div className="ticket-head">
        <div>
          <h1>{checking ? "Сборка" : "Заказ"} №{order.number}</h1>
          <div className="ticket-meta">
            {methodNames[order.method]}
            {checking && order.verifyBy ? <span className="ticket-deadline">
              <Icon name="clock" size={15}/>Собрать до {day.format(dueTime(order))}, {clock.format(dueTime(order))}
            </span> : <span>{date(order.createdAt)}</span>}
          </div>
        </div>
        <button className="icon-button" aria-label="Обновить заказ" disabled={mutation.busy} onClick={reload}><Icon name="refresh" size={20}/></button>
      </div>
      <ErrorBox error={error} retry={reload}/>
      {mutation.recovery}
      {contactManually && <p className="notice" role="status">
        Бот не может написать покупателю. {phone
          ? <a href={"tel:" + phone}>Позвоните по номеру {phone}</a>
          : "Свяжитесь с ним через аккаунт магазина."}
      </p>}
      {checking ? <>
        {assignedElsewhere ? <div className="notice">Этот заказ уже собирает другой сотрудник.
          {user?.role==="OWNER" && <Button secondary disabled={mutation.busy} onClick={()=>action(endpoint+"/assign",{version:order.version})}>Переназначить на себя</Button>}
        </div> : <div className="packing-guide">
          <Icon name="bag" size={21}/>
          <div><strong>Отметьте найденные вещи</strong>
            <p>Сверьте артикул и размер. Поставьте галочки только у вещей, которые отложили для покупателя.</p>
          </div>
        </div>}
        <section className="picking">
          <div className="picking-summary" aria-live="polite">
            <h2>Выбрано {packed.length} из {lines.length}</h2>
            <span>{packed.length ? money(total) : ""}</span>
          </div>
          <div className="packing-list">
            {lines.map(line=>{
              const marked=found.includes(line.itemId);
              return <div className={"pick-row"+(marked?" marked":"")} key={line.id}>
                <button className="pick-photo" aria-label={"Открыть карточку: "+line.title} onClick={()=>go("/staff/items/"+line.itemId)}>
                  <Photo media={line.media?.[0]} alt=""/>
                </button>
                <label>
                  <span className="pick-info">
                    <strong>{line.title}</strong>
                    <span>{line.sku}{productSize(line.attributes) && " · "+productSize(line.attributes)} · {money(line.priceMinor)}</span>
                    <span className="pick-place"><Icon name="pin" size={15}/>{line.storageLocation || "Место в карточке вещи"}</span>
                  </span>
                  <input type="checkbox" aria-label={line.title} checked={marked} disabled={locked}
                    onChange={()=>void toggleLine(line.itemId)}/>
                </label>
                {line.hasDefect && <div className="pick-defect">Дефект · {line.defectDescription}</div>}
              </div>
            })}
          </div>
          {order.cancelRequested ? <p className="notice">Сначала проверьте запрос покупателя ниже.</p> :
           !assignedElsewhere && (packed.length ? <>
             <div className="send-summary" aria-live="polite">
               {skipped.length>0 ? <>Нет в наличии · {skipped.map(l=>l.title).join(", ")}</>
                : pickup ? "Заказ собран полностью. Поставьте пакет в зону выдачи." : "Все вещи собраны. Можно оформлять отправку."}
             </div>
             <Button className="ready-order" disabled={locked} onClick={finishPacking}>
               <Icon name="bell" size={19}/>{mutation.busy?"Сохраняем…":"Сообщить о готовности"}
             </Button>
           </> : canReportEmpty ? (
             <Button secondary className="empty-order" disabled={locked} onClick={()=>setConfirmEmpty(true)}>
               <Icon name="message" size={19}/>Ничего не нашли?
             </Button>
           ) : <p className="send-summary">{lines.length?"Можно отметить даже одну вещь.":"Нет вещей для сборки. Обновите заказ."}</p>)}
        </section>
        {canReportEmpty && confirmEmpty && (
          <Sheet title={"Отменить заказ №"+order.number+"?"} onClose={()=>{if(!mutation.busy)setConfirmEmpty(false)}}>
            <div className="empty-confirm">
              <p>{contactManually
                ? "Бот не может написать покупателю. Сообщение появится в заказе. После отмены позвоните покупателю."
                : "Если вы проверили все вещи и ничего не нашли, сообщите об этом покупателю. Заказ закроется, а остатки нужно будет сверить."}</p>
              <h3>Сообщение покупателю</h3>
              <p className="empty-message">{emptyMessage}</p>
              {mutation.recovery}
              <Button className="empty-send" disabled={locked} onClick={reportEmpty}>
                {mutation.busy?"Отправляем…":"Отменить заказ и сообщить"}
              </Button>
              <Button secondary disabled={mutation.busy} onClick={()=>setConfirmEmpty(false)}>Вернуться к сборке</Button>
            </div>
          </Sheet>
        )}
      </> : order.status==="CANCELLED" && order.unavailableMessage ? (
        <section className="pending-offer">
          <div className="packing-guide" role="status">
            <Icon name="check" size={21}/>
            <div><strong>Заказ отменён</strong>
              <p>{demo ? "Уведомление создано в демо." : "Сообщение доступно в заказе покупателя."} Проверьте остатки перед возвратом вещей в продажу.</p>
            </div>
          </div>
          <h2>Сообщение покупателю</h2>
          <p className="sent-copy">{order.unavailableMessage}</p>
          <button className="return-queue" onClick={()=>go("/staff/queue")}>Вернуться в очередь<Icon name="next" size={17}/></button>
        </section>
      ) : <>
        {order.status==="AWAITING_CUSTOMER" && order.proposal ? <section className="pending-offer">
          <div className="packing-guide"><Icon name="check" size={21}/><div>
            <strong>{demo?"Уведомление создано в демо":"Покупателю предложен новый состав"}</strong>
            <p>Ждём согласия покупателя до {date(order.proposal.respondBy)}. До ответа храните пакет №{order.number} отдельно.</p>
          </div></div>
          <h2>Сообщение покупателю</h2>
          <p className="sent-copy">{order.proposal.message}</p>
          <button className="return-queue" onClick={()=>go("/staff/queue")}>Вернуться в очередь<Icon name="next" size={17}/></button>
        </section> : <>
        {order.status!=="READY_FOR_PICKUP" && <div className="order-state"><h2>{order.status==="AWAITING_CUSTOMER"?"Ждём ответа покупателя":statusNames[order.status] || order.status}</h2>
          {due(order) && <DueTime order={order}/>}</div>}
        {order.status==="READY_FOR_PICKUP" ? <div className="packing-guide">
          <Icon name="check"/><div><strong>Заказ собран</strong>
            <p>Храните пакет №{order.number} до {date(order.pickupDeadline)}. {demo ? "Уведомление создано только в демо." : "Срок доступен покупателю."}</p>
            <button onClick={()=>go("/staff/queue")}>Вернуться в очередь</button>
          </div></div> : <p className="small-text">{{
          PREPARING:"Согласуйте расчёты и пункт выдачи. Затем оформите посылку.",
          DISPATCH_READY:"Подтвердите сдачу, когда перевозчик фактически примет посылку.",
          HANDOVER:"Отметьте выбранные покупателем вещи и завершите выдачу.",
          AWAITING_CUSTOMER:"Дождитесь ответа покупателя на предложенное изменение.",
          IN_FULFILLMENT:"Обновляйте движение только по подтверждению перевозчика."
        }[order.status] || "Сверьте историю и фактическое состояние вещей."}</p>}
        {!terminal && !order.assignedTo && <Button secondary disabled={mutation.busy} onClick={()=>action(endpoint+"/assign",{version:order.version})}>Назначить себя ответственным</Button>}
        <details className="service-fold"><summary><Icon name="bag" size={19}/>Состав · {itemCount(terminal ? order.lines.length : reserved.length)}<span>{money(order.totalMinor)}</span><Icon name="down" size={17}/></summary>
          {order.lines.map(line=><button className="placed-line" key={line.id} onClick={()=>go("/staff/items/"+line.itemId)}>
            <Photo media={line.media?.[0]} alt=""/>
            <span><strong>{line.title}</strong><br/>{[line.sku,productSize(line.attributes),line.storageLocation].filter(Boolean).join(" · ")}<br/>
            {money(line.priceMinor)} · {statusNames[line.outcome]||line.outcome}
            {line.hasDefect && <span className="pick-defect">Дефект · {line.defectDescription}</span>}</span>
          </button>)}
        </details>
        </>}
      </>}
      <section className="client-box">
        <div className="contact-primary">
          <Icon name="person" size={20}/>
          <div><h2>{pickup?"Покупатель":"Получатель"}</h2><strong>{contactName}</strong></div>
          {phone && <div className="phone-inline">
            {demo?<span>{phone}</span>:<a href={"tel:"+phone}>{phone}</a>}
            <Copy compact value={phone} label="Скопировать телефон"/>
          </div>}
        </div>
        {!pickup && <div className="postal-info"><span>{order.method==="EUROPOST"?"Европочта":"Белпочта"} · {address}</span>
          <Copy compact value={[contactName,phone,address].filter(Boolean).join("\n")} label="Скопировать данные для почты"/></div>}
        {order.recipient?.comment && <p className="delivery-comment">{order.recipient.comment}</p>}
        {username && !demo && <Button secondary onClick={()=>openTelegram(username)}>Написать @{username}</Button>}
        {buyer && <details className="service-fold">
          <summary><Icon name="message" size={18}/>Telegram<span>{username?"@"+username:buyer.displayName || "Данные аккаунта"}</span><Icon name="down" size={17}/></summary>
          <div className="telegram-info">
            <div>Telegram ID · {buyer.telegramId}<Copy compact value={buyer.telegramId} label="Скопировать Telegram ID"/></div>
            {!username && <p>У аккаунта нет имени пользователя. {phone?"Свяжитесь по телефону.":"Проверьте переписку магазина."}</p>}
            {buyer.atCheckout && (buyer.atCheckout.displayName!==buyer.displayName || buyer.atCheckout.username!==buyer.username) &&
              <p>При оформлении · {buyer.atCheckout.displayName} {buyer.atCheckout.username && "@"+buyer.atCheckout.username} · ID {buyer.atCheckout.telegramId}</p>}
          </div>
        </details>}
      </section>
      {cancelRequest && (
        <section className="notice">
          <h2>
            Запрос покупателя:{" "}
            {cancelRequest.type === "RECIPIENT"
              ? "новые данные получателя"
              : "отмена"}
          </h2>
          {cancelRequest.recipient && (
            <p>{Object.values(cancelRequest.recipient).join(", ")}</p>
          )}
          <Field
            label="Источник подтверждения / пояснение"
            value={source}
            onChange={(e) => setSource(e.target.value)}
          />
          <div className="button-stack">
            <Button
              disabled={!source || mutation.busy}
              onClick={() =>
                action(`/staff/orders/${id}/change-request`, {
                  version: order.version,
                  approve: true,
                  source,
                })
              }
            >
              Подтвердить после проверки
            </Button>
            <Button
              secondary
              disabled={!source || mutation.busy}
              onClick={() =>
                action(`/staff/orders/${id}/change-request`, {
                  version: order.version,
                  approve: false,
                  source,
                })
              }
            >
              Отклонить с пояснением
            </Button>
          </div>
          <p>До решения не сдавайте посылку перевозчику.</p>
        </section>
      )}
      {order.status === "READY_FOR_PICKUP" && (
        <section className="detail-section">
          <h2>Когда покупатель придёт</h2>
          <p className="small-text">Попросите показать код из приложения. Проверьте его перед примеркой.{demo && " В демо откройте заказ в режиме покупателя, чтобы посмотреть код."}</p>
          <Field
            label="Код выдачи"
            inputMode="numeric"
            autoComplete="off"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <Button
            disabled={!code || mutation.busy}
            onClick={async () => {
              const result = await mutation.run<{
                id: string;
                orderId: string;
              }>(`/staff/orders/${id}/handovers`, {
                version: order.version,
                code,
              });
              if (result) {
                setHandover(result.id);
                reload();
              }
            }}
          >
            Проверить код и начать выдачу
          </Button>
        </section>
      )}
      {order.status === "HANDOVER" && (
        <section className="detail-section">
          <h2>Выдача и примерка</h2>
          <p>
            Отметьте фактически принимаемые вещи. Остальные перейдут на осмотр.
            Расчёт проводится вне приложения.
          </p>
          {reserved.map((line) => (
            <label className="check-row" key={line.id}>
              <input
                type="checkbox"
                checked={accepted.includes(line.id)}
                onChange={(e) =>
                  setAccepted((v) =>
                    e.target.checked
                      ? [...v, line.id]
                      : v.filter((i) => i !== line.id),
                  )
                }
              />
              <span>
                {line.title}
                <small>{money(line.priceMinor)}</small>
              </span>
            </label>
          ))}
          <Summary label="Принимаемые вещи">
            {money(
              order.lines
                .filter((l) => accepted.includes(l.id))
                .reduce((s, l) => s + l.priceMinor, 0),
            )}
          </Summary>
          <Button
            disabled={!handover || mutation.busy}
            onClick={() => {
              if (
                confirm(
                  "Фактическая выдача подтверждена? Неотмеченные вещи уйдут на осмотр.",
                )
              )
                action(`/staff/handovers/${handover}/complete`, {
                  acceptedLineIds: accepted,
                });
            }}
          >
            Подтвердить фактическую выдачу
          </Button>
          {!handover && (
            <p className="field-error">
              Не найден ID выдачи. Обновите обращение; до выяснения не
              передавайте вещи повторно.
            </p>
          )}
        </section>
      )}
      {canShipment && (
        <section className="detail-section">
          <h2>Оформление вручную</h2>
          <p>
            Оформите посылку в корпоративном кабинете выбранной почты. Ввод
            трека ещё не означает сдачу.
          </p>
          <Field
            label="Номер отправления / трек"
            value={tracking}
            onChange={(e) => setTracking(e.target.value)}
          />
          <Field
            label="Источник / документ оформления"
            value={source}
            onChange={(e) => setSource(e.target.value)}
          />
          <Button
            disabled={
              !tracking || !source || mutation.busy || Boolean(cancelRequest)
            }
            onClick={() =>
              action("/staff/shipments", {
                orderId: id,
                version: order.version,
                tracking,
                source,
              })
            }
          >
            Сохранить оформленное отправление
          </Button>
        </section>
      )}
      {order.shipment && (
        <section className="detail-section">
          <h2>
            Посылка ·{" "}
            {statusNames[order.shipment.status] || order.shipment.status}
          </h2>
          <Summary label="Трек">{order.shipment.tracking}</Summary>
          <Copy value={order.shipment.tracking} label="Скопировать трек" />
          <p className="small-text">
            Последняя проверка {date(order.shipment.updatedAt)} ·{" "}
            {order.shipment.source}
          </p>
          {canReceiveShipment && (
            <div className="button-stack section-space">
              <Button disabled={mutation.busy} onClick={() => openShipmentSheet("receive")}>
                Посылка вернулась в магазин
              </Button>
              <p className="small-text">Если вещи уже у вас, не нужно последовательно отмечать движение возврата.</p>
              {canUndoAcceptance && (
                <Button secondary disabled={mutation.busy} onClick={() => openShipmentSheet("undo")}>
                  Отправку подтвердили по ошибке
                </Button>
              )}
              {canUndoAcceptance && (
                <Button ghost disabled={mutation.busy} onClick={() => openShipmentSheet("cancel")}>
                  Отменить заказ, если посылку не сдавали
                </Button>
              )}
            </div>
          )}
          {order.shipment.status === "REGISTERED" && (
            <div className="button-stack">
              <Field label="Подтверждённый источник / документ" value={source}
                onChange={(e) => setSource(e.target.value)}
                hint="Например, квитанция приёмки или сведения официального отслеживания." />
              <Button
                disabled={!source || mutation.busy || Boolean(cancelRequest)}
                onClick={() => {
                  if (
                    confirm(
                      "Почта фактически приняла посылку, есть подтверждение?",
                    )
                  )
                    action(
                      `/staff/shipments/${order.shipment?.id}/acceptance`,
                      { version: order.version, source },
                    );
                }}
              >
                Подтвердить фактическую сдачу
              </Button>
              <Button
                secondary
                disabled={!source || mutation.busy}
                onClick={() => {
                  if (
                    confirm(
                      "Отмена оформленного отправления у перевозчика подтверждена?",
                    )
                  )
                    action(`/staff/shipments/${order.shipment?.id}/cancel`, {
                      version: order.version,
                      source,
                    });
                }}
              >
                Почта подтвердила отмену
              </Button>
              {user?.role === "OWNER" && (
                <Button ghost disabled={mutation.busy} onClick={() => openShipmentSheet("cancel")}>
                  Отменить заказ и освободить вещи
                </Button>
              )}
            </div>
          )}
          {shipmentOptions.length > 0 && (
            <details className="section-space">
              <summary>Другие статусы посылки</summary>
              <div className="form-stack section-space">
              <Field label="Подтверждённый источник / документ" value={source}
                onChange={(e) => setSource(e.target.value)}
                hint="Например, сведения официального отслеживания." />
              <Select
                label="Подтверждённый статус"
                value={selectedShipmentState}
                onValueChange={setShipmentState}
                options={shipmentOptions.map((value) => ({ value, label: statusNames[value] }))}
              />
              {selectedShipmentState === "DELIVERED" && (
                <>
                  <p>
                    Отметьте фактически выданные строки. Частичная выдача
                    возможна только по подтверждённой услуге перевозчика.
                  </p>
                  {order.lines
                    .filter(
                      (l) => !["CANCELLED", "EXPIRED"].includes(l.outcome),
                    )
                    .map((line) => (
                      <label className="check-row" key={line.id}>
                        <input
                          type="checkbox"
                          checked={accepted.includes(line.id)}
                          onChange={(e) =>
                            setAccepted((v) =>
                              e.target.checked
                                ? [...v, line.id]
                                : v.filter((i) => i !== line.id),
                            )
                          }
                        />
                        <span>{line.title}</span>
                      </label>
                    ))}
                </>
              )}
              <Button
                disabled={!source || mutation.busy}
                onClick={() =>
                  action(`/staff/shipments/${order.shipment?.id}/events`, {
                    version: order.version,
                    status: selectedShipmentState,
                    source,
                    ...(selectedShipmentState === "DELIVERED"
                      ? { deliveredLineIds: accepted }
                      : {}),
                  })
                }
              >
                Зафиксировать подтверждённый статус
              </Button>
              {["ACCEPTED", "IN_TRANSIT", "AT_OFFICE", "LOST_OR_DAMAGED"].includes(shipmentStatus) && (
                <>
                  <Button secondary disabled={!source.trim() || mutation.busy}
                    onClick={() => action(`/staff/shipments/${order.shipment?.id}/return-request`, { version: order.version, source })}>
                    Зафиксировать запрос на возврат
                  </Button>
                  <p className="small-text">Сначала запросите возврат у перевозчика. Приложение только фиксирует его.</p>
                </>
              )}
              </div>
            </details>
          )}
        </section>
      )}
      <details className="service-fold notes-fold">
        <summary><Icon name="orders" size={18}/>Заметки для смены<span>{note?"Черновик":order.notes?.length||"Добавить"}</span><Icon name="down" size={17}/></summary>
        <div className="note-body">
        <p className="small-text">Только для сотрудников. Не записывайте контактные данные.</p>
        <Textarea
          label="Что важно знать следующей смене?" rows={2}
          value={note}
          onChange={setNote}
        />
        <Button
          secondary
          disabled={!note.trim() || mutation.busy}
          onClick={async () => {
            const result = await action(`/staff/orders/${id}/note`, {
              version: order.version,
              note,
            });
            if (result) { setNote(""); toast("Заметка сохранена"); }
          }}
        >
          Сохранить заметку
        </Button>
        {order.notes?.map((n, i) => (
          <p className="small-text pre-wrap" key={i}>
            {date(n.createdAt)} · {n.note}
          </p>
        ))}
        </div>
      </details>
      <details className="service-fold return-fold">
        <summary><Icon name="undo" size={18}/>Отказ и возврат<Icon name="down" size={17}/></summary>
        <div className="button-stack">
          {!terminal && order.status !== "HANDOVER" && (
            <Button
              secondary
              disabled={mutation.busy}
              onClick={() => {
                if (
                  confirm(
                    "Отменить обращение? Если посылка готовится или уже сдана, будет создан запрос проверки.",
                  )
                )
                  action(`/orders/${id}/cancel`, { version: order.version });
              }}
            >
              Отменить по согласованному отказу
            </Button>
          )}
          {order.lines.some(l => ["HANDED_OVER", "SOLD"].includes(l.outcome)) && (
            <Button secondary onClick={() => {
              setReturnLines(order.lines.filter(l => ["HANDED_OVER", "SOLD"].includes(l.outcome)).map(l => l.id));
              setShowReturn(true);
            }}>
              Возврат товара после получения покупателем
            </Button>
          )}
          <Button ghost onClick={() => go("/staff/returns")}>
            Открыть очередь возвратов
          </Button>
        </div>
      </details>
      {shipmentSheet && order.shipment && (
        <Sheet title={shipmentSheet === "receive" ? "Получение возврата" : shipmentSheet === "undo" ? "Исправить отправку" : "Отменить заказ"}
          onClose={() => { if (!mutation.busy) setShipmentSheet(null); }}>
          <div className="form-stack">
            <p>{shipmentSheet === "receive"
              ? user?.role === "OWNER"
                ? "Подтвердите фактическое получение всех перечисленных вещей. Можно сразу вернуть осмотренные вещи в продажу."
                : "Подтвердите фактическое получение всех перечисленных вещей. Владелец завершит осмотр в разделе «Возвраты»."
              : shipmentSheet === "undo"
                ? "Вернём посылку к оформленному состоянию. Трек и бронь останутся, история исправления сохранится."
                : "Отменим заказ и освободим товары. История обращения и посылки сохранится."}</p>
            <div className="notice">
              <strong>Вещи в посылке</strong>
              {order.lines.filter(l => ["RESERVED", "RETURNING"].includes(l.outcome)).map(l => (
                <p key={l.id}>{l.title} · {l.sku}</p>
              ))}
            </div>
            <label className="check-row">
              <input type="checkbox" checked={inStore} onChange={e => setInStore(e.target.checked)} disabled={mutation.busy} />
              <span>{shipmentSheet === "receive" ? "Все перечисленные вещи физически получены магазином" : "Посылка не была сдана почте, все вещи в магазине"}</span>
            </label>
            {shipmentSheet === "cancel" && (
              <label className="check-row">
                <input type="checkbox" checked={carrierCancelled} onChange={e => setCarrierCancelled(e.target.checked)} disabled={mutation.busy} />
                <span>Оформление отменено у перевозчика</span>
              </label>
            )}
            {shipmentSheet !== "undo" && user?.role === "OWNER" && (
              <label className="check-row">
                <input type="checkbox" checked={restock} onChange={e => setRestock(e.target.checked)} disabled={mutation.busy} />
                <span>Все вещи осмотрены, пригодны и возвращены в зал</span>
              </label>
            )}
            {shipmentSheet !== "undo" && <p className="small-text">{restock
              ? "Опубликованные вещи сразу станут доступны. Скрытые карточки останутся скрытыми."
              : "Без подтверждения осмотра вещи останутся недоступными до проверки."}</p>}
            <Field label="Комментарий (необязательно)" value={shipmentNote} maxLength={300}
              disabled={mutation.busy} onChange={e => setShipmentNote(e.target.value)} />
            <ErrorBox error={mutation.error} />
            <Button disabled={mutation.busy || !inStore || (shipmentSheet === "cancel" && !carrierCancelled)}
              onClick={async () => {
                const mode = shipmentSheet;
                const evidence = (mode === "receive" ? "Все вещи физически получены магазином" : "Посылка не сдавалась; все вещи в магазине")
                  + (mode === "cancel" ? ". Оформление отменено у перевозчика" : "")
                  + (restock ? ". Вещи осмотрены и возвращены в зал" : "")
                  + (shipmentNote.trim() ? ". " + shipmentNote.trim() : "");
                const prefix = `/staff/shipments/${order.shipment?.id}`;
                const result = await action(mode === "receive" ? prefix + "/events" : prefix + "/correct",
                  mode === "receive" ? { version: order.version, status: "RETURN_RECEIVED", source: evidence, confirmedReceipt: true, restoreToSale: restock }
                    : { version: order.version, mode, inStore: true, ...(mode === "cancel" ? { carrierCancelled: true, restoreToSale: restock } : {}), source: evidence });
                if (result) {
                  setShipmentSheet(null);
                  toast(mode === "undo" ? "Отправка исправлена" : restock ? "Вещи возвращены в зал" : mode === "cancel" ? "Заказ отменён. Вещи на осмотре" : "Возврат получен. Вещи на осмотре");
                }
              }}>
              {mutation.busy ? "Сохраняем…" : shipmentSheet === "undo" ? "Отменить отметку об отправке" :
                shipmentSheet === "cancel" ? (restock ? "Отменить и вернуть в продажу" : "Отменить заказ") :
                restock ? "Получить и вернуть в продажу" : "Подтвердить получение"}
            </Button>
            <Button secondary disabled={mutation.busy} onClick={() => setShipmentSheet(null)}>Назад</Button>
          </div>
        </Sheet>
      )}

      {showReturn && (
        <Sheet title="Возврат товара" onClose={() => setShowReturn(false)}>
          <p>
            История исходной продажи сохраняется. Возврат денег при
            необходимости выполняется отдельно.
          </p>
          {order.lines
            .filter((l) => ["HANDED_OVER", "SOLD"].includes(l.outcome))
            .map((line) => (
              <label key={line.id} className="check-row">
                <input
                  type="checkbox"
                  checked={returnLines.includes(line.id)}
                  onChange={(e) =>
                    setReturnLines((v) =>
                      e.target.checked
                        ? [...v, line.id]
                        : v.filter((i) => i !== line.id),
                    )
                  }
                />
                <span>{line.title}</span>
              </label>
            ))}
          <Textarea
            label="Причина и требование покупателя"
            value={returnReason}
            onChange={setReturnReason}
          />
          {mutation.recovery}
          <Button
            disabled={!returnLines.length || !returnReason || mutation.busy}
            onClick={async () => {
              const result = await mutation.run<Return>("/staff/returns", {
                orderId: id,
                lineIds: returnLines,
                reason: returnReason,
              });
              if (result) {
                setShowReturn(false);
                toast("Возврат зафиксирован");
                go("/staff/returns");
              }
            }}
          >
            Создать служебный возврат
          </Button>
        </Sheet>
      )}
    </div>
  );
}
function Search() {
  const { go } = useApp();
  const [q, setQ] = useState(""),
    [search, setSearch] = useState("");
  const { data, error, loading, reload } = useLoad<{
    items: Item[];
    orders: Order[];
  }>(search ? `/staff/search?q=${encodeURIComponent(search)}` : null);
  return (
    <div className="page narrow">
      <h1>Найти</h1>
      <form
        className="search-row"
        onSubmit={(e) => {
          e.preventDefault();
          setSearch(q);
        }}
      >
        <Field
          label="Поиск по магазину"
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Артикул, номер, имя, телефон"
        />
        <button className="search-cta" type="submit" aria-label="Найти">
          <Icon name="search" />
        </button>
      </form>
      <p className="small-text">Поиск по данным покупателей журналируется.</p>
      <ErrorBox error={error} retry={reload} />
      {loading ? (
        <Loading />
      ) : !search ? (
        <Empty title="Введите артикул или номер">
          Также можно найти обращение по телефону или имени получателя.
        </Empty>
      ) : (
        <>
          {data?.items.length ? (
            <section>
              <h2>Вещи</h2>
              {data.items.map((item) => (
                <button
                  key={item.id}
                  className="item-row staff-item-row"
                  onClick={() => go(`/staff/items/${item.id}`)}
                >
                  <Photo media={item.media[0]} alt={item.title} />
                  <div>
                    <strong>{item.title}</strong>
                    <p>{item.sku}</p>
                    <p className="muted">
                      {item.quantity == null ? statusNames[item.physical] || item.physical : `В наличии: ${item.quantity} шт.`}
                    </p>
                  </div>
                  <Icon name="next" />
                </button>
              ))}
            </section>
          ) : null}
          {data?.orders.length ? (
            <section>
              <h2>Обращения</h2>
              {data.orders.map((order) => (
                <OrderCard
                  key={order.id}
                  order={order}
                  onOpen={() => go(`/staff/orders/${order.id}`)}
                />
              ))}
            </section>
          ) : null}
          {!data?.items.length && !data?.orders.length && (
            <Empty title="Ничего не найдено">
              Проверьте номер или попробуйте другой запрос.
            </Empty>
          )}
        </>
      )}
    </div>
  );
}
function Counter() {
  const { go, toast } = useApp();
  const [q, setQ] = useState(""),
    [chosen, setChosen] = useState<Item[]>([]),
    [scan, setScan] = useState(false),
    [operation, setOperation] = useState<{ id: string; items: Item[] } | null>(
      () => {
        const saved = readLocal<{ id: string; itemIds: string[] } | null>(
          "counter-operation",
          null,
        );
        return saved ? { id: saved.id, items: [] } : null;
      },
    );
  const { data, error, loading, reload } = useLoad<{ items: Item[] }>(
    `/staff/items?q=${encodeURIComponent(q)}&state=AVAILABLE`,
  );
  const mutation = useMutation();
  useEffect(() => {
    const saved = readLocal<{ id: string; itemIds: string[] } | null>(
      "counter-operation",
      null,
    );
    if (saved)
      Promise.all(
        saved.itemIds.map((itemId) => api<Item>(`/staff/items/${itemId}`)),
      )
        .then((items) => setOperation({ id: saved.id, items }))
        .catch(mutation.setError);
  }, []);
  return (
    <div className="page narrow">
      <h1>Продажа в магазине</h1>
      <p className="muted">
        Закрепите опубликованные вещи до расчёта и фактической передачи. Чужую
        бронь перезаписать нельзя.
      </p>
      {mutation.recovery}
      <ErrorBox error={error} retry={reload} />
      {!operation ? (
        <>
          <Field
            label="Артикул / название"
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <Button
            secondary
            onClick={() =>
              scanSku(
                (value) => setQ(value),
                () => setScan(true),
              )
            }
          >
            <Icon name="photo" size={18} />
            Сканировать бирку
          </Button>
          {loading ? (
            <Loading />
          ) : (
            <div>
              {data?.items.map((item) => (
                <label key={item.id} className="item-row check-item">
                  <input
                    type="checkbox"
                    checked={chosen.some((i) => i.id === item.id)}
                    onChange={(e) =>
                      setChosen((v) =>
                        e.target.checked
                          ? [...v, item]
                          : v.filter((i) => i.id !== item.id),
                      )
                    }
                  />
                  <Photo media={item.media[0]} alt={item.title} />
                  <span>
                    <strong>{item.title}</strong>
                    <small>
                      {item.sku} · {money(item.priceMinor)}
                    </small>
                  </span>
                </label>
              ))}
            </div>
          )}
          <Summary label={`Выбрано: ${itemCount(chosen.length)}`}>
            {money(chosen.reduce((s, i) => s + i.priceMinor, 0))}
          </Summary>
          <Button
            disabled={!chosen.length || mutation.busy}
            onClick={async () => {
              const result = await mutation.run<{ id: string; items: Item[] }>(
                "/staff/availability-operations",
                { itemIds: chosen.map((i) => i.id) },
              );
              if (result) {
                setOperation(result);
                saveLocal("counter-operation", {
                  id: result.id,
                  itemIds: chosen.map((i) => i.id),
                });
              }
            }}
          >
            Закрепить перед продажей
          </Button>
        </>
      ) : (
        <section className="notice">
          <h2>Вещи закреплены за этой операцией</h2>
          {(operation.items || chosen).map((item) => (
            <p key={item.id}>
              {item.title} · {item.sku} · {money(item.priceMinor)}
            </p>
          ))}
          <p>
            Расчёт проводится в кассе вне Mini App. После фактической передачи
            подтвердите продажу. При неизвестном результате вещи останутся
            недоступны до проверки.
          </p>
          <div className="button-stack">
            <Button
              disabled={mutation.busy}
              onClick={async () => {
                if (
                  !confirm("Фактическая передача выбранных вещей подтверждена?")
                )
                  return;
                const result = await mutation.run(
                  `/staff/availability-operations/${operation.id}/complete`,
                  { sold: true },
                );
                if (result) {
                  saveLocal("counter-operation", null);
                  toast("Продажа отмечена");
                  go("/staff/items");
                }
              }}
            >
              Фактически продано
            </Button>
            <Button
              secondary
              disabled={mutation.busy}
              onClick={async () => {
                const result = await mutation.run(
                  `/staff/availability-operations/${operation.id}/complete`,
                  { sold: false },
                );
                if (result) {
                  saveLocal("counter-operation", null);
                  setOperation(null);
                  setChosen([]);
                  reload();
                  toast(
                    "Продажа отменена. Проверьте вещи перед возвратом в зал.",
                  );
                }
              }}
            >
              Продажа не состоялась
            </Button>
          </div>
        </section>
      )}
      {scan && (
        <Scanner
          onClose={() => setScan(false)}
          onResult={(value) => {
            setQ(value);
            setScan(false);
          }}
        />
      )}
    </div>
  );
}
function Returns() {
  const { user, go, toast } = useApp();
  const { data, error, loading, reload } = useLoad<{ returns: Return[] }>(
    "/staff/returns",
  );
  const mutation = useMutation();
  return (
    <div className="page narrow">
      <h1>Возвраты и осмотр</h1>
      <p className="muted">
        До физического приёма и проверки вещи остаются недоступны.
      </p>
      <ErrorBox error={error} retry={reload} />
      {mutation.recovery}
      {loading ? (
        <Loading />
      ) : !data?.returns.length ? (
        <Empty title="Возвратов пока нет">
          Служебный возврат создаётся из исходного обращения.
        </Empty>
      ) : (
        data.returns.map((ret) => (
          <section className="notice" key={ret.id}>
            <h2>Возврат · {statusNames[ret.status] || ret.status}</h2>
            <p>{ret.reason}</p>
            {ret.lines?.map((line) => (
              <p key={line.id}>
                {line.title} · {line.sku}
              </p>
            ))}
            <Button ghost onClick={() => go(`/staff/orders/${ret.orderId}`)}>
              Исходное обращение
            </Button>
            {ret.status === "OPEN" && (
              <Button
                secondary
                disabled={mutation.busy}
                onClick={async () => {
                  if (
                    !confirm(
                      "Возвращённые вещи фактически получены магазином и сверены?",
                    )
                  )
                    return;
                  const result = await mutation.run(
                    `/staff/returns/${ret.id}/receive`,
                    { version: ret.version },
                  );
                  if (result) {
                    reload();
                    toast("Возврат принят на осмотр");
                  }
                }}
              >
                Фактически принять вещи
              </Button>
            )}
            {user?.role === "OWNER" &&
              ["RECEIVED", "INSPECTION"].includes(ret.status) && (
                <div className="button-stack">
                  <Button
                    secondary
                    disabled={mutation.busy}
                    onClick={async () => {
                      if (!confirm("Все перечисленные вещи осмотрены, пригодны к повторной продаже и возвращены в зал? Опубликованные товары станут доступны.")) return;
                      const result = await mutation.run(
                        `/owner/returns/${ret.id}/resolve`,
                        { version: ret.version, suitable: true, restoreToSale: true, note: "Все вещи физически осмотрены, пригодны и возвращены в зал" },
                      );
                      if (result) {
                        reload();
                        toast("Возврат закрыт, вещи возвращены в зал");
                      }
                    }}
                  >
                    Осмотрены — вернуть в продажу
                  </Button>
                  <Button ghost disabled={mutation.busy}
                    onClick={async () => {
                      const note = prompt("Осмотр завершён. Почему пока не возвращаем вещи в зал?");
                      if (!note?.trim()) return;
                      const result = await mutation.run(
                        `/owner/returns/${ret.id}/resolve`,
                        { version: ret.version, suitable: true, note },
                      );
                      if (result) { reload(); toast("Осмотр завершён. Вещи пока недоступны"); }
                    }}>
                    Пригодны, но оставить на проверке
                  </Button>
                  <Button
                    secondary
                    disabled={mutation.busy}
                    onClick={async () => {
                      const note = prompt(
                        "Что выявлено и какое решение принято?",
                      );
                      if (!note) return;
                      const result = await mutation.run(
                        `/owner/returns/${ret.id}/resolve`,
                        { version: ret.version, suitable: false, note },
                      );
                      if (result) reload();
                    }}
                  >
                    Не возвращать в продажу
                  </Button>
                </div>
              )}
          </section>
        ))
      )}
    </div>
  );
}

function scanSku(onResult: (value: string) => void, fallback: () => void) {
  const app = tg();
  if (
    app?.showScanQrPopup &&
    (!app.isVersionAtLeast || app.isVersionAtLeast("6.4"))
  ) {
    app.showScanQrPopup(
      { text: "Наведите камеру на QR-код бирки с артикулом" },
      (value) => {
        onResult(value.trim().slice(0, 80));
        app.closeScanQrPopup?.();
        return true;
      },
    );
  } else fallback();
}
interface BarcodeReader {
  detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]>;
}
function Scanner({
  onResult,
  onClose,
}: {
  onResult: (value: string) => void;
  onClose: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null),
    [error, setError] = useState<unknown>(null),
    [started, setStarted] = useState(false);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;
  useEffect(() => {
    if (!started) return;
    let stream: MediaStream | undefined,
      timer: ReturnType<typeof setInterval> | undefined,
      stopped = false,
      detecting = false;
    const start = async () => {
      try {
        const detectorClass = (
          window as unknown as {
            BarcodeDetector?: new (options: {
              formats: string[];
            }) => BarcodeReader;
          }
        ).BarcodeDetector;
        if (!detectorClass || !navigator.mediaDevices?.getUserMedia)
          throw new Error(
            "Камера сканера недоступна в этом браузере. Введите артикул в поле поиска или используйте QR-сканер Telegram.",
          );
        const detector = new detectorClass({
          formats: ["qr_code", "code_128", "ean_13"],
        });
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (stopped) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        if (video.current) {
          video.current.srcObject = stream;
          await video.current.play();
        }
        timer = setInterval(async () => {
          if (detecting || !video.current || video.current.readyState < 2)
            return;
          detecting = true;
          try {
            const results = await detector.detect(video.current);
            if (results[0]?.rawValue) {
              stopped = true;
              clearInterval(timer);
              stream?.getTracks().forEach((track) => track.stop());
              resultRef.current(results[0].rawValue.trim().slice(0, 80));
            }
          } catch (e) {
            setError(e);
          } finally {
            detecting = false;
          }
        }, 350);
      } catch (e) {
        setError(e);
      }
    };
    start();
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [started]);
  return (
    <Sheet title="Сканировать артикул" onClose={onClose}>
      <p>
        Наведите камеру на QR-код или штрихкод бирки магазина. Изображение
        обрабатывается на устройстве.
      </p>
      {started && (
        <video
          ref={video}
          playsInline
          muted
          className="scanner-video"
          aria-label="Камера сканера"
        />
      )}
      <ErrorBox error={error} />
      {!started && (
        <Button onClick={() => setStarted(true)}>
          Разрешить камеру и начать
        </Button>
      )}
      <Button secondary onClick={onClose}>
        Ввести артикул вручную
      </Button>
    </Sheet>
  );
}
