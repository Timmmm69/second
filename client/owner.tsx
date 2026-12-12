import { useEffect, useState } from "react";
import { api, command } from "./api";
import { useApp } from "./context";
import { defaultBuyerGuide } from "../shared/buyer-guide";
import { useMutation } from "./mutations";
import {
  Button,
  Copy,
  Empty,
  ErrorBox,
  Field,
  Select,
  Icon,
  Loading,
  Summary,
  Textarea,
  useLoad,
} from "./ui";
import {
  date,
  methodNames,
  money,
  type Category,
  type Carrier,
  type Settings,
  type User,
} from "./types";
interface AuditEvent {
  id: string;
  actorId?: string;
  command: string;
  entityId?: string;
  createdAt: string;
  before?: unknown;
  after?: unknown;
  details?: unknown;
}
interface Operation {
  id: string;
  type?: string;
  eventType?: string;
  kind?: string;
  state?: string;
  message?: string;
  status?: string;
  attempts?: number;
  lastError?: string;
  nextAttemptAt?: string;
  createdAt?: string;
}
export default function Owner() {
  const { path, go, demo } = useApp();
  const requestedTab = path.split("/")[2] || "settings";
  const tab = demo && requestedTab === "analytics" ? "settings" : requestedTab;
  return (
    <div className="page narrow owner-page">
      <h1>Управление</h1>
      <p className="muted">Настройки магазина и доступы владельца</p>
      <div className="chips">
        {[
          ["settings", "Магазин"],
          ...(!demo ? [["analytics", "Аналитика"]] : []),
          ["categories", "Категории"],
          ["staff", "Сотрудники"],
          ["audit", "История действий"],
          ["operations", "Состояние системы"],
        ].map(([key, label]) => (
          <button
            key={key}
            className={tab === key ? "selected" : ""}
            onClick={() => go(key === "settings" ? "/owner" : `/owner/${key}`)}
            aria-current={tab === key ? "page" : undefined}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="workspace-intro"><Icon name={{settings:"pin",analytics:"orders",categories:"bag",staff:"person",audit:"orders",operations:"settings"}[tab] || "settings"} /><div><h2>{{settings:"Настройки магазина",analytics:"Аналитика",categories:"Структура каталога",staff:"Команда магазина",audit:"История действий",operations:"Состояние сервисов"}[tab]}</h2><p>{{settings:"Проверяйте изменения перед сохранением. Утверждение документов выполняется отдельно.",analytics:"Обращения покупателей и результаты выдачи. Даты по Минску.",categories:"Категории используются в каталоге и редакторе вещей.",staff:"Приглашайте сотрудников по проверенному Telegram ID и управляйте доступом.",audit:"Найдите действие по сотруднику, объекту или дате.",operations:"Проверьте диск, уведомления и открытые проблемы."}[tab]}</p></div></div>
      {tab === "settings" ? (
        <StoreSettings />
      ) : tab === "analytics" ? (
        <OwnerAnalytics />
      ) : tab === "categories" ? (
        <CategorySettings />
      ) : tab === "staff" ? (
        <StaffAccess />
      ) : tab === "audit" ? (
        <Audit />
      ) : (
        <Operations />
      )}
    </div>
  );
}
type TelegramSource = { chatId: string | null; title: string | null; generation: string };
function TelegramChannel() {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const path = "/owner/telegram-channel";
  const { data, setData, loading, error, reload } = useLoad<TelegramSource>(open ? path : null);
  async function change(channel: string | null) {
    if (busy || !data) return;
    setBusy(true);
    setFailure(null);
    try {
      setData(await command<TelegramSource>(path, { channel, generation: data.generation }, "PUT"));
      setInput("");
    } catch (e) { setFailure(e); }
    finally { setBusy(false); }
  }
  return <section>
    <details className="document" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>Telegram-канал</summary>
      <div className="form-stack">
        <p className="small-text">Новые посты об одной вещи попадут в «Вещи → Черновики». Публикация остаётся за сотрудником.</p>
        {loading && <Loading />}
        <ErrorBox error={failure || error} retry={() => { setFailure(null); reload(); }} />
        {data && (data.chatId ? <>
          <p role="status">Доступ проверен · {data.title} ({data.chatId})</p>
          <p className="small-text">После отключения готовые черновики сохранятся. Незавершённый импорт остановится.</p>
          <Button secondary disabled={busy} onClick={() => void change(null)}>Отключить канал</Button>
        </> : <>
          <p>Добавьте бота магазина в администраторы канала. Оставьте минимум прав, отключите публикацию и редактирование. Вы должны владеть каналом или иметь право публиковать посты.</p>
          <Field label="Имя или ID канала" placeholder="@channel или -100…" value={input}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void change(input.trim()); } }}
            onChange={e => setInput(e.target.value)} />
          <Button secondary disabled={busy || !input.trim()} onClick={() => void change(input.trim())}>
            {busy ? "Проверяем доступ…" : "Подключить канал"}
          </Button>
        </>)}
      </div>
    </details>
  </section>;
}
interface OwnerReport {
  searches?:{active:number;popular:string[];sent:number;opened:number;requests:number};
  days: 7 | 30;
  steps: Record<string, number>;
  sources: Record<string, number>;
  firstDay: string;
  lastDay: string;
  orders: number;
  buyers: number;
  pickupOrders: number;
  belpostOrders: number;
  europostOrders: number;
  verifiedOrders: number;
  pickupItems: number;
  deliveredItems: number;
  handedOverMinor: number;
  receivedReturnItems: number;
}

const visitSteps = [
  ["shop_opened", "Открыли магазин"],
  ["product_viewed", "Посмотрели карточку"],
  ["selection_added", "Добавили вещь в подборку"],
  ["checkout_started", "Начали оформление"],
  ["order_submitted", "Получили подтверждение создания заявки"],
  ["search_no_results", "Столкнулись с пустой выдачей поиска"],
] as const;
const sourceNames: Record<string, string> = {
  unmarked: "Без метки",
  telegram_new_arrivals: "Telegram · новые поступления",
  telegram_minsk_mir: "Telegram · Минск Мир",
  instagram_profile: "Профиль Instagram",
  shop_qr: "QR-код магазина",
};
function OwnerAnalytics() {
  const [days, setDays] = useState<7 | 30>(7);
  const { data, error, loading, reload } = useLoad<OwnerReport>(
    `/owner/analytics?days=${days}`,
  );
  return <section aria-label="Аналитика магазина">
    <div className="chips" aria-label="Период отчёта">
      {([7, 30] as const).map((value) => (
        <button key={value} aria-pressed={days === value}
          className={days === value ? "selected" : ""}
          onClick={() => setDays(value)}>
          {value} дней
        </button>
      ))}
    </div>
    <ErrorBox error={error} retry={reload} />
    {loading ? <Loading /> : !error && data?.days === days && <>
      <p className="small-text">{data.firstDay.split("-").reverse().join(".")} – {data.lastDay.split("-").reverse().join(".")}</p>
      <section className="detail-section">
        {data.searches && <>
          <h3>Мои поиски · {data.searches.active} активных</h3>
          <p>Сейчас без совпадений — {data.searches.popular.join(", ")||"нет данных"}</p>
          <p>Сообщений — {data.searches.sent} · Переходов — {data.searches.opened} · Заявок — {data.searches.requests}</p>
          <p className="small-text">Переходы с согласия покупателя. Заявки на вещи из сообщения в течение суток после перехода.</p>
        </>}
        <h3>Новые заявки · {data.orders}</h3>
        <Summary label="Уникальных покупателей с заявкой">{data.buyers}</Summary>
        <Summary label="Бронь с примеркой">{data.pickupOrders}</Summary>
        <Summary label="Белпочта">{data.belpostOrders}</Summary>
        <Summary label="Европочта">{data.europostOrders}</Summary>
      </section>
      <section className="detail-section">
        <h3>Результаты за период</h3>
        <Summary label="Заявок с подтверждённым наличием">{data.verifiedOrders}</Summary>
        <Summary label="Вещей выдано в магазине">{data.pickupItems}</Summary>
        <Summary label="Вещей вручено почтой">{data.deliveredItems}</Summary>
        <Summary label="Стоимость выданных вещей">{money(data.handedOverMinor)}</Summary>
        <Summary label="Вещей принято обратно">{data.receivedReturnItems}</Summary>
        <p className="small-text">Выдачи учтены по дате получения покупателем и ценам в заявке. Оплата проходит отдельно. Возвраты включают вещи, которые магазин получил от покупателя или перевозчика.</p>
      </section>
      <section className="detail-section">
        <h3>Визиты по действиям</h3>
        <p className="small-text">Только посетители, разрешившие статистику. Одно действие учитывается один раз за визит во вкладке. Шаги можно проходить в разном порядке.</p>
        {visitSteps.map(([event, label]) =>
          <Summary key={event} label={label}>{data.steps[event] ?? 0}</Summary>)}
      </section>
      {Object.keys(data.sources).length > 0 && <section className="detail-section">
        <h3>Откуда открыли магазин</h3>
        {Object.entries(data.sources).sort((a, b) => b[1] - a[1]).map(([source, visits]) =>
          <Summary key={source} label={sourceNames[source] ?? "Другой источник"}>{visits}</Summary>)}
      </section>}
    </>}
  </section>;
}
function StoreSettings() {
  const { toast, refreshSettings, go, demo } = useApp();
  const { data, error, loading, reload } = useLoad<Settings>("/owner/settings");
  const [form, setForm] = useState<Settings | null>(null),
    [busy, setBusy] = useState(false),
    [saveError, setSaveError] = useState<unknown>(null),
    [exceptionDate, setExceptionDate] = useState(""),
    [exceptionClosed, setExceptionClosed] = useState(true),
    [exceptionOpen, setExceptionOpen] = useState("10:00"),
    [exceptionClose, setExceptionClose] = useState("20:00");
  useEffect(() => {
    if (data) setForm(structuredClone(data));
  }, [data]);
  if (loading && !form) return <Loading />;
  if (!form) return <ErrorBox error={error} retry={reload} />;
  const set = (key: keyof Settings, value: unknown) =>
    setForm((v) => (v ? { ...v, [key]: value } : v));
  const carrier = (key: "BELPOST" | "EUROPOST", patch: Partial<Carrier>) =>
    setForm((v) =>
      v
        ? {
            ...v,
            carriers: {
              ...v.carriers,
              [key]: { ...v.carriers[key], ...patch },
            },
          }
        : v,
    );
  const save = async () => {
    setBusy(true);
    setSaveError(null);
    try {
      const response = await command<Settings>(
        "/owner/settings",
        form,
        "PATCH",
      );
      setForm(structuredClone(response));
      await refreshSettings();
      toast("Настройки сохранены. Ранее обещанные сроки не будут сокращены.");
    } catch (e) {
      setSaveError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="form-stack"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <ErrorBox error={error || saveError} />
      <Button secondary onClick={() => go("/about")}>Посмотреть страницу магазина</Button>
      {!demo && <TelegramChannel />}
      {demo && <p className="small-text">Контакты поддержки в демо не публикуются. Редактируйте описание, график и покупательские условия, затем сохраните изменения.</p>}
      <section>
        <h2>Магазин и продавец</h2>
        <div className="form-stack">
          <Field
            label="Название магазина"
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
            required
          />
          <Field
            label="Адрес магазина"
            value={form.address}
            onChange={(e) => set("address", e.target.value)}
          />
          <Field
            label="Телефон магазина"
            type="tel"
            value={form.phone}
            onChange={(e) => set("phone", e.target.value)}
          />
          <label className="checkbox-row"><input type="checkbox" checked={form.phoneIsTest ?? true} onChange={e => set("phoneIsTest", e.target.checked)} />Телефон тестовый</label>
          <Textarea label="О магазине" value={form.about || ""} onChange={v => set("about", v)} />
          <Field
            label="Аккаунт поддержки в Telegram (не бот)"
            value={form.telegramUsername}
            placeholder="username без @"
            onChange={(e) => set("telegramUsername", e.target.value)}
          />
          <Textarea
            label="Реквизиты и сведения о продавце"
            value={form.seller}
            onChange={(v) => set("seller", v)}
            hint="Укажите фактические данные и предусмотренные официальные способы подачи обращений."
          />
        </div>
      </section>
      <section className="detail-section">
        <h2>Часы работы</h2>
        <p className="small-text">
          Europe/Minsk. Изменение календаря может только увеличить уже обещанные
          сроки из-за закрытия магазина.
        </p>
        {[
          "Понедельник",
          "Вторник",
          "Среда",
          "Четверг",
          "Пятница",
          "Суббота",
          "Воскресенье",
        ].map((day, index) => {
          const key = String((index + 1) % 7),
            value = form.calendar.week[key];
          return (
            <div className="calendar-row" key={day}>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={Boolean(value)}
                  onChange={(e) =>
                    set("calendar", {
                      ...form.calendar,
                      week: {
                        ...form.calendar.week,
                        [key]: e.target.checked ? ["10:00", "20:00"] : null,
                      },
                    })
                  }
                />
                <span>{day}</span>
              </label>
              {value && (
                <div className="form-pair">
                  <Field
                    label={`Открытие, ${day}`}
                    type="time"
                    value={value[0]}
                    onChange={(e) =>
                      set("calendar", {
                        ...form.calendar,
                        week: {
                          ...form.calendar.week,
                          [key]: [e.target.value, value[1]],
                        },
                      })
                    }
                  />
                  <Field
                    label={`Закрытие, ${day}`}
                    type="time"
                    value={value[1]}
                    onChange={(e) =>
                      set("calendar", {
                        ...form.calendar,
                        week: {
                          ...form.calendar.week,
                          [key]: [value[0], e.target.value],
                        },
                      })
                    }
                  />
                </div>
              )}
            </div>
          );
        })}
        <h3>Особый график работы</h3>
        {Object.entries(form.calendar.exceptions)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([day, hours]) => (
            <div className="summary-row" key={day}>
              <span>
                {day}: {hours ? `${hours[0]}–${hours[1]}` : "закрыт"}
              </span>
              <button
                type="button"
                className="icon-button"
                aria-label={`Удалить исключение ${day}`}
                onClick={() => {
                  const exceptions = { ...form.calendar.exceptions };
                  delete exceptions[day];
                  set("calendar", { ...form.calendar, exceptions });
                }}
              >
                <Icon name="close" size={18} />
              </button>
            </div>
          ))}
        <Field
          label="Дата исключения"
          type="date"
          value={exceptionDate}
          onChange={(e) => setExceptionDate(e.target.value)}
        />
        <label className="check-row">
          <input
            type="checkbox"
            checked={exceptionClosed}
            onChange={(e) => setExceptionClosed(e.target.checked)}
          />
          <span>Магазин закрыт весь день</span>
        </label>
        {!exceptionClosed && (
          <div className="form-pair">
            <Field
              label="Открытие"
              type="time"
              value={exceptionOpen}
              onChange={(e) => setExceptionOpen(e.target.value)}
            />
            <Field
              label="Закрытие"
              type="time"
              value={exceptionClose}
              onChange={(e) => setExceptionClose(e.target.value)}
            />
          </div>
        )}
        <Button
          secondary
          disabled={!exceptionDate}
          onClick={() => {
            set("calendar", {
              ...form.calendar,
              exceptions: {
                ...form.calendar.exceptions,
                [exceptionDate]: exceptionClosed
                  ? null
                  : [exceptionOpen, exceptionClose],
              },
            });
            setExceptionDate("");
          }}
        >
          Добавить особый день
        </Button>
      </section>
      <section className="detail-section">
        <h2>Тексты для покупателей</h2>
        <p className="muted">Эти тексты показываются в корзине, оформлении и разделе о магазине. Изменение условий закрывает новые оформления до проверки и повторного утверждения.</p>
        {(Object.keys(defaultBuyerGuide) as (keyof typeof defaultBuyerGuide)[]).map(key => <details className="document" key={key}><summary>{{selection:"Что сохраняет корзина",pickupSummary:"Подпись к брони",pickup:"Бронь и примерка",shippingSummary:"Подпись к доставке",shipping:"Доставка и расчёты",dispatch:"Срок и передача посылки",cancellation:"Отмена",returns:"Возвраты и обращения",privacy:"Данные для получения"}[key]}</summary><Textarea label="Текст для покупателя" rows={key.endsWith("Summary") ? 2 : 5} value={form.buyerGuide?.[key] || defaultBuyerGuide[key]} onChange={value => { set("buyerGuide", {...defaultBuyerGuide,...form.buyerGuide,[key]:value}); set("documentStatus","DRAFT"); set("acceptingOrders",false); }} /></details>)}
      </section>
      <section className="detail-section">
        <h2>Условия получения и документы</h2>
        <Select
          label="Статус документов"
          value={form.documentStatus || "DRAFT"}
          onValueChange={(value) => {
            set("documentStatus", value);
            if (value === "DRAFT") set("acceptingOrders", false);
          }}
          options={[
            { value: "DRAFT", label: "Черновик — не утверждено для публикации" },
            { value: "APPROVED", label: "Проверено и утверждено владельцем для публикации" },
          ]}
        />
        <p className="small-text">Изменённый текст сначала сохраните как черновик. После проверки утвердите отдельным сохранением.</p>
        <p>
          Не публикуйте непроверенные правовые тексты. Бронь и подача заявки
          бесплатны; условия возврата указываются в документах магазина.
        </p>
        {(["reservation", "shipping", "returns", "privacy"] as const).map(
          (key) => (
            <Textarea
              key={key}
              label={
                {
                  reservation: "Бронь и самовывоз",
                  shipping: "Почтовая отправка",
                  returns: "Возвраты товаров",
                  privacy: "Персональные данные",
                }[key]
              }
              value={form.documents[key]}
              onChange={(value) =>
                { set("documents", { ...form.documents, [key]: value }); set("documentStatus", "DRAFT"); set("acceptingOrders", false); }
              }
              rows={6}
            />
          ),
        )}
      </section>
      <section className="detail-section">
        <h2>Способы доставки</h2>
        <p className="small-text">
          Включите способы, которыми магазин готов отправлять вещи вручную после проверки заявки.
        </p>
        {(["BELPOST", "EUROPOST"] as const).map((key) => (
          <section className="carrier-settings" key={key}>
            <h3>{methodNames[key]}</h3>
            <label className="check-row">
              <input
                type="checkbox"
                checked={form.carriers[key]?.enabled || false}
                onChange={(e) => carrier(key, { enabled: e.target.checked })}
              />
              <span>Доступна покупателям</span>
            </label>
            <Textarea
              label="Условия для покупателя, если известны"
              value={form.carriers[key]?.terms || ""}
              onChange={(value) => carrier(key, { terms: value })}
            />
          </section>
        ))}
      </section>
      <section className="detail-section">
        <h2>Приём заявок</h2>
        <label className="check-row">
          <input
            type="checkbox"
            checked={form.acceptingOrders}
            onChange={(e) => set("acceptingOrders", e.target.checked)}
          />
          <span>Принимать новые заявки</span>
        </label>
        <p className="small-text">
          Выключение не отменяет действующие обязательства. Перед запуском
          должны быть заполнены фактические сведения и проверены условия.
        </p>
      </section>
      <div className="bottom-action">
        <Button type="submit" disabled={busy}>
          {busy ? "Сохраняем…" : "Сохранить настройки"}
        </Button>
      </div>
    </form>
  );
}
function CategorySettings() {
  const { refreshCategories, toast } = useApp();
  const { data, error, loading, reload } = useLoad<Category[]>("/owner/categories");
  const blank = { name: "", sortOrder: 100, archived: false };
  const [form, setForm] = useState<Category | typeof blank>(blank);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mutation = useMutation();
  const [saveError, setError] = useState<unknown>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await mutation.run<Category>(editing ? `/owner/categories/${editing}` : "/owner/categories",
        { name: form.name, sortOrder: form.sortOrder,
          archived: form.archived, ...(editing && "version" in form ? { version: form.version } : {}) },
        editing ? "PATCH" : "POST");
      if (!result) return;
      setEditing(null);
      setForm(blank);
      reload();
      await refreshCategories();
      toast("Категория сохранена");
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return <div className="form-stack">
    <p>Категории можно добавлять без разработчика. Меньшее число порядка — выше в списке. Архивировать можно только категорию без вещей: сначала перенесите их в другую.</p>
    <ErrorBox error={error || saveError || mutation.error} retry={reload} />
    {mutation.recovery}
    {loading ? <Loading /> : <section className="detail-section">
      <h2>Категории магазина</h2>
      {data?.map(c => <div className="summary-row" key={c.id}>
        <span>{c.name}{c.archived ? " · в архиве" : ""} <small>· порядок {c.sortOrder}</small></span>
        <Button secondary disabled={busy} onClick={() => { setEditing(c.id); setForm(structuredClone(c)); setError(null); }}>Изменить {c.name}</Button>
      </div>)}
    </section>}
    <form className="form-stack" onSubmit={e => { e.preventDefault(); save(); }}>
      <h2>{editing ? "Редактировать категорию" : "Новая категория"}</h2>
      <Field label="Название категории" value={form.name} required maxLength={100}
        placeholder="Например, Одежда для собак" onChange={e => setForm(v => ({...v,name:e.target.value}))} />
      <Field label="Порядок отображения" type="number" min="0" max="1000000" required
        value={form.sortOrder} onChange={e => setForm(v => ({...v,sortOrder:Number(e.target.value)}))} />
      <label className="check-row"><input type="checkbox" checked={form.archived}
        onChange={e => setForm(v => ({...v,archived:e.target.checked}))} /><span>В архиве</span></label>
      <Button type="submit" disabled={busy || !form.name.trim()}>{busy ? "Сохраняем…" : "Сохранить категорию"}</Button>
      {editing && <Button secondary disabled={busy} onClick={() => {setEditing(null);setForm(blank);setError(null);}}>Отменить редактирование</Button>}
    </form>
  </div>;
}
function StaffAccess() {
  const { toast, user } = useApp();
  const { data, error, loading, reload } = useLoad<{ staff: User[] }>(
    "/owner/staff",
  );
  const [id, setId] = useState(""),
    [busy, setBusy] = useState(false),
    [invite, setInvite] = useState<{ token: string; expiresAt: string } | null>(
      null,
    ),
    [actionError, setError] = useState<unknown>(null);
  const inviteAction = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await command<{ token: string; expiresAt: string }>(
        "/owner/staff/invites",
        { telegramId: id, role: "STAFF" },
        "POST",
      );
      setInvite(result);
      toast("Приглашение создано для указанного аккаунта");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <ErrorBox error={error || actionError} retry={reload} />
      {loading ? (
        <Loading />
      ) : (
        <section className="detail-section">
          <h2>Сотрудники с доступом</h2>
          {data?.staff.map((staff) => (
            <div className="staff-access-row" key={staff.id}>
              <div>
                <strong>Telegram ID {staff.telegramId}</strong>
                <p className="muted">
                  {staff.role === "OWNER" ? "Владелец" : "Сотрудник"}
                </p>
              </div>
              {staff.id !== user?.id && staff.role !== "OWNER" && (
                <Button
                  secondary
                  danger
                  disabled={busy}
                  onClick={async () => {
                    if (
                      !confirm(
                        "Отозвать доступ? Следующая служебная команда этого сотрудника будет запрещена.",
                      )
                    )
                      return;
                    setBusy(true);
                    try {
                      await api(`/owner/staff/${staff.id}`, {
                        method: "DELETE",
                      });
                      reload();
                      toast("Доступ отозван");
                    } catch (e) {
                      setError(e);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Отозвать доступ
                </Button>
              )}
            </div>
          ))}
        </section>
      )}
      <section className="detail-section">
        <h2>Пригласить сотрудника</h2>
        <p>
          Сотрудник сможет вести вещи, цены, брони, выдачу и отправки.
          Управление доступами остаётся у владельца.
        </p>
        <Field
          label="Подтверждённый Telegram ID"
          inputMode="numeric"
          value={id}
          onChange={(e) => setId(e.target.value)}
        />
        <Button disabled={busy || !/^\d+$/.test(id)} onClick={inviteAction}>
          Создать приглашение
        </Button>
        {invite && (
          <div className="notice">
            <h3>Приглашение готово</h3>
            <p>
              Передайте код лично указанному сотруднику. Действует до{" "}
              {date(invite.expiresAt)}.
            </p>
            <p className="invite-token">{invite.token}</p>
            <Copy value={invite.token} label="Скопировать код приглашения" />
          </div>
        )}
      </section>
    </div>
  );
}
function Audit() {
  const [actor, setActor] = useState(""),
    [entity, setEntity] = useState(""),
    [from, setFrom] = useState("");
  const { data, error, loading, reload } = useLoad<{ events: AuditEvent[] }>(
    `/owner/audit?${new URLSearchParams(Object.entries({ actor, entity, from }).filter(([, value]) => Boolean(value))).toString()}`,
  );
  return (
    <div>
      <div className="form-stack">
        <Field
          label="ID сотрудника"
          value={actor}
          onChange={(e) => setActor(e.target.value)}
        />
        <Field
          label="ID объекта"
          value={entity}
          onChange={(e) => setEntity(e.target.value)}
        />
        <Field
          label="Начиная с даты"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
      </div>
      <ErrorBox error={error} retry={reload} />
      {loading ? (
        <Loading />
      ) : !data?.events.length ? (
        <Empty title="Действий пока нет">
          Критические команды записываются сервером автоматически.
        </Empty>
      ) : (
        <div className="audit-list">
          {data.events.map((event) => (
            <details key={event.id} className="document">
              <summary>
                {date(event.createdAt)} · {event.command}
              </summary>
              <p className="small-text">
                Сотрудник {event.actorId || "система"} · объект{" "}
                {event.entityId || "—"}
              </p>
              <pre>
                {JSON.stringify(
                  event.details || { before: event.before, after: event.after },
                  null,
                  2,
                )}
              </pre>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
function Operations() {
  const { data, error, loading, reload } = useLoad<{
    outbox: Operation[];
    issues: Operation[];
    disk?: { availableBytes?: number; totalBytes?: number; freeBytes?: number };
    worker?: unknown;
  }>("/owner/operations");
  return (
    <div>
      <div className="section-heading">
        <h2>Состояние системы</h2>
        <button className="icon-button" aria-label="Обновить" onClick={reload}>
          <Icon name="refresh" />
        </button>
      </div>
      <ErrorBox error={error} retry={reload} />
      {loading ? (
        <Loading />
      ) : (
        data && (
          <>
            <section className="detail-section">
              <h3>Хранилище данных</h3>
              <Summary label="Свободно">
                {typeof (data.disk?.availableBytes ?? data.disk?.freeBytes) ===
                "number"
                  ? `${(((data.disk?.availableBytes ?? data.disk?.freeBytes) || 0) / 1024 ** 3).toFixed(1)} ГБ`
                  : "Сведения недоступны"}
              </Summary>
              <p className="small-text">
                Каталог, база и фотографии находятся на одном постоянном диске.
                После потери этого диска без копии восстановление данных не
                гарантируется.
              </p>
            </section>
            <section className="detail-section">
              <h3>Сервисные уведомления</h3>
              {!data.outbox?.length ? (
                <p className="muted">Задержанных уведомлений нет.</p>
              ) : (
                data.outbox.map((op) => (
                  <div className="operation-row" key={op.id}>
                    <strong>{op.type || op.eventType || op.id}</strong>
                    <p>
                      {op.status || op.state} · попыток {op.attempts || 0}
                    </p>
                    {op.lastError && <p>{op.lastError}</p>}
                    <small>Следующая попытка: {date(op.nextAttemptAt)}</small>
                  </div>
                ))
              )}
            </section>
            <section className="detail-section">
              <h3>Требуют внимания</h3>
              {!data.issues?.length ? (
                <p className="muted">Открытых проблем нет.</p>
              ) : (
                data.issues.map((op) => (
                  <p key={op.id}>
                    {op.message || op.kind || op.type} · {op.status || op.state}
                  </p>
                ))
              )}
            </section>
          </>
        )
      )}
    </div>
  );
}
