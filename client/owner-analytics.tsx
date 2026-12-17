import { useMemo, useState } from "react";
import { ageAt, channels, groupByLabel, sources, type Report } from "../shared/owner-report";
import { useApp } from "./context";
import { Copy, ErrorBox, Icon, Loading, Sheet, useLoad } from "./ui";
import {
  byn,
  short,
  pct,
  Row,
  Fold,
  List,
  Trial,
  Ranking,
  Sales,
  Products,
  Edit,
  minor,
  type Model,
} from "./analytics-parts";
import "./owner-analytics.css";

const tabs = ["Обзор", "Товары", "Клиенты", "Реклама", "Работа"];
const dateKey = (day: string, n: number) =>
  new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
const week = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const older = (d: Report) =>
  d.products
    .filter((p) => p.available && (ageAt(p, d.today) ?? 0) >= 30 && !p.requests)
    .sort((a, b) => a.published!.localeCompare(b.published!));
const count = <T,>(rows: T[], key: (r: T) => string): [string, number][] =>
  groupByLabel(rows, key).map(([k, v]) => [k, v.length]);

function Trend({ m }: { m: Model }) {
  const { d } = m;
  const [metric, set] = useState(0),
    [day, select] = useState<number>();
  const hourly = d.days === 1;
  const step = hourly ? 4 : Math.ceil(d.days / 7);
  const buckets = Array.from({ length: hourly ? 6 : Math.ceil(d.days / step) }, (_, i) => {
    const from = dateKey(d.firstDay, hourly ? 0 : i * step);
    const to = dateKey(from, hourly ? 0 : Math.min(step, d.days - i * step) - 1);
    const label = hourly
      ? String(i * step).padStart(2, "0") + " ч"
      : d.days === 7
        ? week[new Date(from).getUTCDay()]
        : short(from);
    const sales = d.sales.filter(
      (s) => s.day >= from && s.day <= to && (!hourly || Math.floor(s.hour / 4) === i),
    );
    const tickets = d.tickets.filter(
      (s) => s.day >= from && s.day <= to && (!hourly || Math.floor(s.hour / 4) === i),
    );
    const amount = sales.reduce((a, s) => a + (s.amount ?? 0), 0);
    return {
      label,
      sales,
      tickets,
      value: [amount, sales.length, tickets.length][metric],
      title: hourly ? i * 4 + "–" + (i + 1) * 4 + " ч" : short(from) + (from === to ? "" : " – " + short(to)),
    };
  });
  const high = Math.max(...buckets.map((b) => b.value));
  const selected = day === undefined ? undefined : buckets[day];
  const total = [d.totals.value, d.totals.count, d.orders][metric];
  const was = [d.previous.value, d.previous.count, d.previousOrders][metric];
  const delta = was ? Math.round(((total - was) * 100) / was) : null;
  const fmt = (n: number) => (metric === 0 ? byn(n) : n);
  return (
    <>
      <div className="ar-hero">
        <div className="ar-metrics">
          {["Сумма", "Вещи", "Заявки"].map((k, i) => (
            <button
              key={k}
              aria-pressed={i === metric}
              onClick={() => {
                set(i);
                select(undefined);
              }}
            >
              {k}
            </button>
          ))}
        </div>
        <div aria-live="polite" className="ar-number">
          {fmt(selected?.value ?? total)}
          {!selected && delta !== null && (metric !== 0 || (!d.totals.missing && !d.previous.missing)) && (
            <em className={delta < 0 ? "negative" : ""}>
              {delta > 0 ? "+" : ""}
              {delta}%
            </em>
          )}
        </div>
        <small>{selected ? selected.title : "Ранее за такой же срок · " + fmt(was)}</small>
        {high === 0 ? (
          <div className="ar-blank">
            {metric === 2
              ? "За этот период заявок нет"
              : metric === 0 && d.totals.count
                ? "Нет положительных сумм за период"
                : "За этот период продаж нет"}
          </div>
        ) : (
          <div className="ar-chart">
            {buckets.map((b, i) => (
              <button
                key={i}
                aria-pressed={day === i}
                aria-label={b.title + " · " + fmt(b.value)}
                onClick={() => select(day === i ? undefined : i)}
              >
                <span
                  style={{ height: (high ? (b.value / high) * 72 : 0) + 2 + "px" }}
                  className={(selected ? day === i : b.value === high && high > 0) ? "hot" : ""}
                />
                <small>{b.label}</small>
              </button>
            ))}
          </div>
        )}
      </div>
      {selected && (
        <Fold
          key={day}
          name={metric === 2 ? "Заявки · " + selected.title : "Продажи · " + selected.title}
          value={metric === 2 ? selected.tickets.length : selected.sales.length}
        >
          {metric === 2 ? <Trial rows={selected.tickets} /> : <Sales rows={selected.sales} m={m} />}
        </Fold>
      )}
      <p>
        {metric === 2
          ? "Заявки по дате создания."
          : "Продажи по дате выдачи, вручения или расчёта в зале. До возвратов."}
        {d.totals.missing > 0 && " Есть строки без цены."}
      </p>
    </>
  );
}

function Overview({ m, open }: { m: Model; open: (i: number) => void }) {
  const { d } = m,
    t = d.totals,
    stale = older(d);
  const gap = d.searches.demand[0];
  const peak = count(d.tickets, (t) => t.hour + ":00")[0];
  return (
    <>
      <Trend m={m} />
      <div className="ar-kpis">
        <button onClick={() => open(1)}>
          <small>Продано</small>
          <b>{t.count}</b>
        </button>
        <button onClick={() => open(2)}>
          <small>Заявок</small>
          <b>{d.orders}</b>
        </button>
        <button onClick={() => open(4)}>
          <small>Просрочено</small>
          <b>{d.overdue.length}</b>
        </button>
      </div>
      {(gap || stale.length > 0 || d.overdue.length > 0 || (peak?.[1] ?? 0) >= 3) && (
        <section className="ar-focus">
          <h2>На что обратить внимание</h2>
          {peak && peak[1] >= 3 && (
            <button onClick={() => open(2)}>
              Пик заявок за период · {peak[0]} ({peak[1]})
            </button>
          )}
          {!!d.overdue.length && (
            <button onClick={() => open(4)}>Проверить просроченные заявки · {d.overdue.length}</button>
          )}
          {gap && (
            <button onClick={() => open(1)}>
              Ищут {gap.label.toLowerCase()} · {gap.people} чел.
            </button>
          )}
          {!!stale.length && (
            <button onClick={() => open(1)}>Проверить вещи от 30 дней · {stale.length}</button>
          )}
        </section>
      )}
      <h2>Продажи</h2>
      <Fold name="Все чеки" value={t.checks} sub={"Средний чек · " + byn(t.average)}>
        <Sales rows={d.sales} m={m} />
      </Fold>
      {Object.entries(channels).map(([k, label]) => {
        const sales = d.sales.filter((s) => s.method === k);
        return (
          <Fold
            key={k}
            name={label}
            value={byn(sales.reduce((a, s) => a + (s.amount ?? 0), 0))}
            sub={sales.length + " шт."}
          >
            <Sales rows={sales} m={m} />
          </Fold>
        );
      })}
      <Fold name="Возвраты после продажи" value={byn(t.refunds)} sub={d.refunds.length + " шт."}>
        <Sales rows={d.refunds} m={m} />
      </Fold>
      <p>
        По заявке или ценнику, если не указана сумма по чеку. Сверено вещей · {t.confirmed} из {t.count}.
        Касса работает отдельно.
      </p>
      <h2>Финансы</h2>
      {t.missing > 0 && (
        <p>
          Без цены · {t.missing} строк продаж и возвратов. Суммы неполные. Откройте вещь и укажите цену по
          чеку.
        </p>
      )}
      <Fold name="Сверить с кассой" value={t.count - t.confirmed}>
        <Sales rows={d.sales.filter((s) => s.actual === null)} m={m} />
      </Fold>
      <Fold name="Указать закупку" value={t.unknownCosts}>
        <Products
          rows={d.products.filter(
            (p) => p.cost === null && [...d.sales, ...d.refunds].some((s) => s.item === p.id),
          )}
          m={m}
        />
      </Fold>
      <Fold name="Другие расходы" value={byn(t.expenses)}>
        <Edit
          create={(f) => ({
            kind: "expense",
            day: f.get("day"),
            label: f.get("label"),
            amount: minor(f, "amount"),
          })}
          reload={m.reload}
          label="Добавить расход"
        >
          <label>
            Дата
            <input
              name="day"
              type="date"
              min={d.firstDay}
              max={d.lastDay}
              required
              defaultValue={d.lastDay}
            />
          </label>
          <label>
            Статья
            <input name="label" maxLength={60} placeholder="Например, аренда" required />
          </label>
          <label>
            Сумма, BYN
            <input name="amount" inputMode="decimal" required />
          </label>
        </Edit>
        {d.expenses.map((e) => (
          <Fold key={e.id} name={e.label + " · " + short(e.day)} value={byn(e.amount)}>
            <Edit
              reload={m.reload}
              create={() => ({ kind: "removeExpense", id: e.id })}
              label="Убрать из расходов"
            />
          </Fold>
        ))}
      </Fold>
      <Row name="Расчётная прибыль" value={byn(t.profit)} />
      <p>
        {t.profit === null ? "Заполните цены и закупку для всех продаж и возвратов. " : ""}Из суммы продаж
        вычитаем закупку и внесённые расходы. При возврате сторнируем цену и закупку.
      </p>
    </>
  );
}

function Inventory({ m }: { m: Model }) {
  const { d, index } = m;
  const [q, set] = useState("");
  const [group, choose] = useState(0);
  const stock = d.products.filter((p) => p.available);
  const stale = older(d);
  const popular = stock.filter((p) => p.views > 0 && !p.requests).sort((a, b) => b.views - a.views);
  const items = d.sales.map((s) => index.get(s.item)!);
  const speed = d.sales
    .map((s) => ageAt(index.get(s.item)!, s.day))
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
  const middle = Math.floor(speed.length / 2);
  const dimensions = ["Категории", "Размеры", "Бренды", "Цены", "Завозы"];
  const groups = groupByLabel(d.sales, (s) => {
    const p = index.get(s.item)!;
    return [
      p.category,
      p.size,
      p.brand,
      s.amount === null
        ? "Цена неизвестна"
        : s.amount < 2000
          ? "До 20 BYN"
          : s.amount < 4000
            ? "20–39,99 BYN"
            : s.amount < 7000
              ? "40–69,99 BYN"
              : "От 70 BYN",
      p.batch || "Без завоза",
    ][group];
  });
  return (
    <>
      <h2>Что привезти</h2>
      {d.searches.demand.length ? (
        <>
          <p>Нет совпадений в наличии. Покупатели с активным поиском по типу и размеру.</p>
          <Ranking rows={d.searches.demand.map((g) => [g.label, g.people])} />
        </>
      ) : (
        <p>Пока нет активных поисков без совпадений по типу или размеру.</p>
      )}
      <Fold
        name="Уведомления о поступлениях"
        value={d.searches.sent}
        sub={"Активных поисков сейчас · " + d.searches.active}
      >
        <Row name="Переходы" value={d.searches.opened} />
        <Row name="Заявки в течение суток" value={d.searches.requests} />
        <p>Заявки на вещи из сообщения после перехода с согласия покупателя.</p>
      </Fold>
      <h2>Внимание к ассортименту</h2>
      <Fold name="В продаже от 30 дней" sub="Без заявок в выбранный период" value={stale.length}>
        <Products rows={stale} m={m} />
      </Fold>
      <Fold name="Смотрят без заявки" sub="Проверьте фото, замеры и цену" value={popular.length}>
        <Products rows={popular} m={m} />
      </Fold>
      <Row
        name="До продажи · медиана"
        value={speed.length ? (speed[middle] + speed[Math.floor((speed.length - 1) / 2)]) / 2 + " дн." : "—"}
        sub={"Известна дата публикации · " + speed.length + " из " + items.length}
      />
      <h2>Что купили</h2>
      <div className="ar-chips">
        {dimensions.map((n, i) => (
          <button key={n} aria-pressed={group === i} onClick={() => choose(i)}>
            {n}
          </button>
        ))}
      </div>
      <List
        key={group}
        rows={groups}
        render={([key, rows]) => (
          <Fold
            key={key}
            name={key}
            value={rows.length + " шт."}
            sub={
              byn(rows.reduce((n, s) => n + (s.amount ?? 0), 0)) +
              (group === 4
                ? " · в наличии " + stock.filter((p) => (p.batch || "Без завоза") === key)
                  .reduce((sum, p) => sum + (p.quantity ?? 1), 0)
                : "")
            }
          >
            <Sales m={m} rows={rows} />
          </Fold>
        )}
      />
      <Fold
        name="Как распродаются завозы"
        sub="За всё время · продажи без возвращённых вещей"
        value={d.batches.length}
      >
        <List
          rows={d.batches}
          empty="Укажите название завоза в карточке вещи ниже."
          render={(b) => (
            <Row
              key={b.label}
              name={b.label}
              value={pct(b.sold, b.total)}
              sub={"Продано " + b.sold + " из " + b.total + " · доступно " + b.available}
            />
          )}
        />
      </Fold>
      <h2>Карточки и закупка</h2>
      <p>
        Доступные вещи и товары с активностью за период. Просмотры и корзины учитываются по визитам с
        согласием за последние 45 дней.
      </p>
      <input
        type="search"
        value={q}
        placeholder="Название или артикул"
        aria-label="Поиск вещей"
        onChange={(e) => set(e.target.value)}
      />
      <Products
        m={m}
        rows={d.products.filter((p) =>
          (p.title + " " + p.sku).toLowerCase().includes(q.trim().toLowerCase()),
        )}
      />
    </>
  );
}

function Customers({ d }: { d: Report }) {
  const c = d.customers,
    started = d.steps.checkout_started ?? 0;
  const done = d.tickets.filter((t) =>
    ["FULFILLED", "CANCELLED", "EXPIRED", "CLOSED", "RETURNED"].includes(t.status),
  );
  const bought = done.filter((t) => t.picked > 0);
  return (
    <>
      <h2>Кто купил</h2>
      <Row name="Первая покупка" value={c.first} />
      <Row name="Уже покупали раньше" value={c.returning} />
      <Row name="Два чека и более за период" value={c.repeat} />
      <Row name="Чеков на покупателя" value={c.people ? (c.purchases / c.people).toFixed(2) : "—"} />
      <Row
        name="Вещей в чеке"
        value={d.totals.checks ? (d.totals.count / d.totals.checks).toFixed(2) : "—"}
      />
      <p>Покупателей узнаём по заявкам. Вещи в чеке включают и продажи без брони.</p>
      <h2>Заявки за период</h2>
      <Fold name="Все заявки" value={d.orders} sub={"Уникальных авторов · " + d.buyers}>
        <Trial rows={d.tickets} />
      </Fold>
      <Fold
        name="Выкупили хотя бы одну вещь"
        value={pct(bought.length, done.length)}
        sub={bought.length + " из " + done.length + " завершённых"}
      >
        <Trial rows={bought} />
      </Fold>
      <p>
        Для заявок, созданных в выбранные даты, показываем известный сейчас результат. Возвраты учитываются
        отдельно.
      </p>
      <Fold name="Когда оформляют" value={d.orders}>
        <Ranking rows={count(d.tickets, (t) => week[new Date(t.day).getUTCDay()])} />
        <h3>Часы по Минску</h3>
        <Ranking rows={count(d.tickets, (t) => t.hour + ":00 – " + t.hour + ":59")} />
      </Fold>
      <h2>Визиты и оформление</h2>
      <Row
        name="Завершили оформление"
        value={pct(d.finished, started)}
        sub={d.finished + " из " + started + " начатых"}
      />
      <Row name="Начали без подтверждения" value={started - d.finished} />
      {Object.entries({
        shop_opened: "Открыли магазин",
        product_viewed: "Посмотрели вещь",
        selection_added: "Добавили в корзину",
        checkout_started: "Начали оформление",
        order_submitted: "Отправили заявку",
        search_no_results: "Поиск без результатов",
      }).map(([key, v]) => (
        <Row key={key} name={v} value={d.steps[key] ?? 0} />
      ))}
      <p>
        Только визиты с согласием. Действие учитывается один раз во вкладке. Шаги можно пропускать. История за
        последние 45 дней.
      </p>
    </>
  );
}

function Ads({ m }: { m: Model }) {
  const { d } = m,
    { settings } = useApp();
  const names = new Map([...Object.entries(sources), ...d.campaigns.map((c) => [c.code, c.name] as const)]);
  const bot = settings?.botUsername;
  const tracked = d.tickets.filter((t) => t.source);
  const all = Array.from(new Set([...d.traffic.map((v) => v.source), ...tracked.map((t) => t.source!)]));
  return (
    <>
      <h2>Откуда пришли</h2>
      <p>Визиты с согласием за последние 45 дней. Сравните долю визитов с заявкой по каждой ссылке.</p>
      <List
        rows={all}
        render={(key) => {
          const v = d.traffic.find((r) => r.source === key);
          const tickets = tracked.filter((t) => t.source === key),
            bought = tickets.filter((t) => t.picked);
          return (
            <Fold
              key={key}
              name={names.get(key) ?? "Другая ссылка"}
              value={pct(v?.sent ?? 0, v?.visits ?? 0)}
              sub={(v?.visits ?? 0) + " визитов · " + (v?.sent ?? 0) + " с заявкой"}
            >
              <Row name="Создано заявок" value={tickets.length} />
              <Row name="С покупкой на сегодня" value={bought.length} />
              <Trial rows={tickets} />
            </Fold>
          );
        }}
      />
      <p>
        Источник сохраняется в заявке с согласия. Без данных об источнике · {d.orders - tracked.length}{" "}
        заявок. В одной вкладке может быть несколько заявок.
      </p>
      <h2>Ссылки для публикаций</h2>
      {bot ? (
        <>
          <Edit
            create={(f) => ({ kind: "campaign", name: f.get("name") })}
            reload={m.reload}
            label="Создать ссылку"
          >
            <label>
              Название кампании
              <input name="name" required maxLength={60} placeholder="Например, вечерний пост 15.12" />
            </label>
          </Edit>
          <List
            rows={[...names].filter(([k]) => k !== "unmarked").reverse()}
            render={([code, name]) => (
              <Row
                key={code}
                name={name}
                value={
                  <Copy
                    value={"https://t.me/" + bot.replace(/^@/, "") + "?startapp=src_" + code}
                    label="Копировать"
                  />
                }
              />
            )}
          />
        </>
      ) : (
        <p>Для ссылок нужен BOT_USERNAME в настройках сервера.</p>
      )}
    </>
  );
}

function Work({ d }: { d: Report }) {
  const { go } = useApp();
  const verified = d.tickets.filter((t) => t.processing !== null);
  const expired = d.tickets.filter((t) => t.expired);
  const tried = d.tickets.filter((t) => t.fitting > 0);
  const fitting = tried.reduce((a, t) => a + t.fitting, 0),
    picked = tried.reduce((a, t) => a + t.picked, 0);
  return (
    <>
      <h2>Сроки и примерки</h2>
      <Fold name="Просрочено сейчас" value={d.overdue.length}>
        <List
          rows={d.overdue}
          render={(t) => (
            <button className="ar-link" key={t.id} onClick={() => go("/staff/orders/" + t.id)}>
              Открыть № {t.number} ↗
            </button>
          )}
        />
      </Fold>
      <Fold
        name="До проверки наличия"
        sub={"Среднее по заявкам периода · " + verified.length}
        value={
          verified.length
            ? Math.round(verified.reduce((a, t) => a + t.processing!, 0) / verified.length) + " мин"
            : "—"
        }
      >
        <Trial rows={[...verified].sort((a, b) => b.processing! - a.processing!)} />
      </Fold>
      <Row name="Проверено за период" value={d.verifiedOrders} />
      <Fold
        name="Не забрали бронь"
        value={expired.length}
        sub={"Из примерок и истекших броней · " + pct(expired.length, expired.length + tried.length)}
      >
        <Trial rows={expired} />
      </Fold>
      <Fold
        name="Выкуп после примерки"
        value={pct(picked, fitting)}
        sub={picked + " из " + fitting + " вещей"}
      >
        <Trial rows={tried} />
      </Fold>
      <h2>Итоги заявок</h2>
      <p>По дате создания. Видны причины, которые подтверждены действиями в системе.</p>
      {Object.entries(channels)
        .filter(([k]) => k !== "COUNTER")
        .map(([key, name]) => {
          const rows = d.tickets.filter((t) => t.method === key);
          return (
            <Fold
              key={key}
              name={name}
              value={rows.length}
              sub={
                "С выдачей · " +
                rows.filter((t) => t.picked).length +
                "　Возврат отправления · " +
                rows.filter((t) => t.status === "RETURNED" && !t.picked).length
              }
            >
              <Trial rows={rows} />
            </Fold>
          );
        })}
      <List
        rows={groupByLabel(
          d.tickets.filter((t) => t.outcome),
          (t) => t.outcome!,
        )}
        render={([k, v]) => (
          <Fold key={k} name={k} value={v.length}>
            <Trial rows={v} />
          </Fold>
        )}
      />
      <Row name="Приняли от покупателей и почты" value={d.receivedReturnItems + " шт."} />
      <h2>Команда</h2>
      <List
        rows={d.staff}
        render={(s, i) => (
          <Fold key={i} name={s.name} value={s.checks + s.pickups + s.counter + s.shipped + " действий"}>
            <Row name="Проверки" value={s.checks} />
            <Row name="Примерки" value={s.pickups} />
            <Row name="Чеки без брони" value={s.counter} />
            <Row name="Отправки" value={s.shipped} />
          </Fold>
        )}
      />
    </>
  );
}

function ReportActions({ d }: { d: Report }) {
  const [visible, show] = useState(false);
  const [busy, set] = useState(false),
    { toast } = useApp();
  return (
    <>
      <button className="ar-link" aria-haspopup="dialog" onClick={() => show(true)}>
        Ещё <Icon name="down" size={16} />
      </button>
      {visible && (
        <Sheet title="Действия с отчётом" onClose={() => show(false)}>
          <p>
            За период с {d.firstDay.split("-").reverse().join(".")} по{" "}
            {d.lastDay.split("-").reverse().join(".")}
          </p>
          <div className="menu-list">
            <button
              disabled={busy}
              onClick={async () => {
                set(true);
                try {
                  const { workbook } = await import("./analytics-export");
                  await workbook(d).toFile("Лучок " + d.firstDay + " — " + d.lastDay + ".xlsx");
                  show(false);
                } catch {
                  toast("Не удалось выгрузить Excel. Попробуйте открыть в браузере.");
                } finally {
                  set(false);
                }
              }}
            >
              <Icon name="orders" />
              {busy ? "Готовим файл…" : "Скачать Excel"}
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}

function View({ query, tab, open }: { query: string; tab: number; open: (i: number) => void }) {
  const { data: d, loading, error, reload } = useLoad<Report>("/owner/analytics?details=1&" + query);
  const index = useMemo(() => new Map(d?.products.map((p) => [p.id, p])), [d]);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!d) return <Loading />;
  const m = { d, index, reload };
  return (
    <div aria-busy={loading}>
      <div className="ar-info">
        <small>
          {d.days > 1 &&
            short(d.firstDay) +
              (d.firstDay.slice(0, 4) === d.lastDay.slice(0, 4) ? "" : "." + d.firstDay.slice(0, 4)) +
              " – "}
          {short(d.lastDay)}.{d.lastDay.slice(0, 4)} · Минск
        </small>
        <ReportActions d={d} />
      </div>
      <div className="ar-tabs" role="group" aria-label="Раздел аналитики">
        {tabs.map((label, i) => (
          <button key={label} aria-pressed={tab === i} onClick={() => open(i)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 0 ? (
        <Overview m={m} open={open} />
      ) : tab === 1 ? (
        <Inventory m={m} />
      ) : tab === 2 ? (
        <Customers d={d} />
      ) : tab === 3 ? (
        <Ads m={m} />
      ) : (
        <Work d={d} />
      )}
      <section className="ar-prefs">
        <Fold name="Сводка в Telegram" value={d.digest ? "Вкл." : "Выкл."}>
          <p>По понедельникам с 9 утра по Минску. Только вашему аккаунту владельца.</p>
          {!d.canNotify && <p>Для доставки откройте диалог с ботом и разрешите уведомления.</p>}
          <Edit
            reload={reload}
            create={() => ({ kind: "digest", enabled: !d.digest })}
            label={d.digest ? "Отключить сводку" : "Получать по понедельникам"}
          />
        </Fold>
        <button className="ar-link" onClick={reload} disabled={loading}>
          {loading ? "Обновляем…" : "Обновить данные"}
        </button>
      </section>
    </div>
  );
}

export default function OwnerAnalytics() {
  const { go, path } = useApp();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Minsk" }).format(new Date());
  const [tab, open] = useState(0);
  const [query, set] = useState(path.endsWith("/30") ? "days=30" : "days=7"),
    [custom, show] = useState(false);
  const [error, fail] = useState("");
  return (
    <main className="page narrow ar">
      <div className="ar-head">
        <h1>Аналитика</h1>
        <button className="ar-link" onClick={() => go("/owner")}>
          Управление
        </button>
      </div>
      <div className="ar-period">
        {["Сегодня", "7 дней", "30 дней", "Даты"].map((label, i) => {
          const key = "days=" + [1, 7, 30][i];
          return (
            <button
              key={label}
              aria-pressed={i === 3 ? custom || query.startsWith("from") : !custom && query === key}
              onClick={() => {
                show(i === 3 && !custom);
                if (i !== 3) set(key);
                fail("");
              }}
            >
              {label}
            </button>
          );
        })}
      </div>
      {custom && (
        <form
          className="ar-edit"
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            const a = String(form.get("a")),
              b = String(form.get("b"));
            if (a > b || Date.parse(b) - Date.parse(a) > 365 * 86400000) {
              fail("Выберите от 1 до 366 дней");
              return;
            }
            set("from=" + a + "&to=" + b);
            show(false);
          }}
        >
          <label>
            С<input name="a" type="date" min="2000-01-01" max={today} required />
          </label>
          <label>
            По
            <input name="b" type="date" min="2000-01-01" max={today} required />
          </label>
          {error && <p role="alert">{error}</p>}
          <button>Применить</button>
        </form>
      )}
      <View key={query} query={query} tab={tab} open={open} />
    </main>
  );
}
