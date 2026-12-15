import { useState, type ReactNode, type FormEvent } from "react";
import { channels, type Report, type Sale, type Ticket, type Product } from "../shared/owner-report";
import { statusNames } from "./types";
import { useApp } from "./context";
import { operationKey, command } from "./api";

export const byn = (n: number | null) =>
  n === null ? "—" : (n / 100).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " BYN";
export const short = (day: string) => day.slice(5).split("-").reverse().join(".");
export const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) + "%" : "—");
export function Row({ name, value, sub }: { name: ReactNode; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="ar-row">
      <div>
        {name}
        {sub && <small>{sub}</small>}
      </div>
      <strong>{value}</strong>
    </div>
  );
}
export function Fold({
  name,
  value,
  children,
  sub,
}: {
  name: string;
  value?: ReactNode;
  children: ReactNode;
  sub?: ReactNode;
}) {
  const [shown, set] = useState(false);
  return (
    <details className="ar-fold" onToggle={(e) => set(e.currentTarget.open)}>
      <summary>
        <Row name={name} value={value} sub={sub} />
      </summary>
      {shown && <div className="ar-detail">{children}</div>}
    </details>
  );
}
export function List<T>({
  rows,
  render,
  empty = "Нет данных за период",
}: {
  rows: T[];
  render: (row: T, i: number) => ReactNode;
  empty?: string;
}) {
  const [max, set] = useState(8);
  return rows.length ? (
    <>
      {rows.slice(0, max).map(render)}
      {max < rows.length && (
        <button className="ar-link" onClick={() => set(max + 20)}>
          Показать ещё · {rows.length - max}
        </button>
      )}
    </>
  ) : (
    <p>{empty}</p>
  );
}
export function Trial({ rows }: { rows: Ticket[] }) {
  const { go } = useApp();
  return (
    <List
      rows={rows}
      render={(t) => (
        <button className="ar-open" key={t.id} onClick={() => go("/staff/orders/" + t.id)}>
          <Row
            name={"№ " + t.number + " · " + short(t.day)}
            sub={channels[t.method]}
            value={t.outcome || statusNames[t.status] || t.status}
          />
        </button>
      )}
    />
  );
}
export function Ranking({ rows }: { rows: [string, number][] }) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return (
    <List
      rows={rows}
      render={([k, n]) => (
        <div className="ar-rank" key={k}>
          <Row name={k} value={n} />
          <div>
            <i style={{ width: (n / max) * 100 + "%" }} />
          </div>
        </div>
      )}
    />
  );
}
export type Model = { d: Report; index: Map<string, Product>; reload: () => void };

export function Edit({
  reload,
  create,
  children,
  label = "Сохранить",
}: {
  reload: () => void;
  create: (form: FormData) => object;
  children?: ReactNode;
  label?: string;
}) {
  const [busy, set] = useState(false),
    [error, fail] = useState("");
  const [attempt, remember] = useState<{ key: string; payload: string }>();
  const { toast } = useApp();
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formElement = e.currentTarget;
    if (busy) return;
    set(true);
    fail("");
    try {
      const action = create(new FormData(e.currentTarget));
      const payload = JSON.stringify(action);
      const key = attempt?.payload === payload ? attempt.key : operationKey();
      remember({ key, payload });
      await command("/owner/analytics", action, "POST", key);
      remember(undefined);
      formElement.reset();
      toast("Сохранено");
      reload();
    } catch (err) {
      fail(err instanceof Error ? err.message : "Не удалось сохранить");
    } finally {
      set(false);
    }
  }
  return (
    <form className="ar-edit" onSubmit={send}>
      {children}
      {error && <p role="alert">{error}</p>}
      <button disabled={busy}>{busy ? "Сохраняем…" : label}</button>
    </form>
  );
}
export function minor(form: FormData, name: string) {
  const raw = String(form.get(name) ?? "")
    .trim()
    .replace(",", ".");
  if (!raw) return null;
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(raw) || Number(raw) > 1000000)
    throw Error("Проверьте сумму в BYN, до двух знаков после запятой");
  return Math.round(Number(raw) * 100);
}
function ProductEntry({ p, s, m }: { p: Product; s?: Sale; m: Model }) {
  const { go } = useApp();
  return (
    <details className="ar-product">
      <summary>
        {p.photo ? (
          <img src={p.photo} alt="" loading="lazy" />
        ) : (
          <span className="ar-initial">{p.title.slice(0, 1)}</span>
        )}
        <span>
          {p.title}
          <small>
            {s
              ? short(s.day) + " · " + channels[s.method]
              : [p.size, p.brand, p.sku].filter(Boolean).join(" · ")}
          </small>
        </span>
        <b>{byn(s ? s.amount : p.price)}</b>
      </summary>
      <div className="ar-editor">
        <button className="ar-link" onClick={() => go("/staff/items/" + p.id)}>
          Карточка · {p.sku} ↗
        </button>
        <small>
          Просмотры · {p.views} · Корзины · {p.adds} · Заявки · {p.requests}
        </small>
        {p.published && <small>Первая публикация · {p.published}</small>}
        {s && (
          <>
            <Edit
              key={s.operation + ":" + s.actual}
              reload={m.reload}
              create={(f) => ({
                kind: "receipt",
                operation: s.operation,
                item: p.id,
                actual: minor(f, "actual"),
              })}
              label="Сверить с чеком"
            >
              <label>
                За эту вещь по чеку, BYN
                <input
                  name="actual"
                  inputMode="decimal"
                  placeholder={s.price === null ? "Цена неизвестна" : String(s.price / 100)}
                  defaultValue={s.actual === null ? "" : s.actual / 100}
                />
              </label>
              <small>Без значения используется исходная цена · {byn(s.price)}</small>
            </Edit>
            {s.method !== "COUNTER" && (
              <button className="ar-link" onClick={() => go("/staff/orders/" + s.operation)}>
                Открыть заявку ↗
              </button>
            )}
          </>
        )}
        <Edit
          key={p.id + ":" + p.cost + ":" + p.batch}
          reload={m.reload}
          create={(f) => ({
            kind: "product",
            item: p.id,
            cost: minor(f, "cost"),
            batch: String(f.get("batch")).trim() || null,
          })}
        >
          <label>
            Закупка, BYN
            <input
              inputMode="decimal"
              name="cost"
              placeholder="Не задана"
              defaultValue={p.cost === null ? "" : p.cost / 100}
            />
          </label>
          <label>
            Завоз
            <input maxLength={60} name="batch" placeholder="Название партии" defaultValue={p.batch ?? ""} />
          </label>
        </Edit>
      </div>
    </details>
  );
}
export function Products({ rows, m }: { rows: Product[]; m: Model }) {
  return <List rows={rows} render={(p) => <ProductEntry p={p} key={p.id} m={m} />} />;
}
export function Sales({ rows, m }: { rows: Sale[]; m: Model }) {
  return (
    <List
      rows={rows}
      render={(s) => <ProductEntry p={m.index.get(s.item)!} key={s.operation + s.item} s={s} m={m} />}
    />
  );
}
