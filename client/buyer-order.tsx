import "./buyer-order.css";
import { useEffect, useRef, useState } from "react";
import { ApiError, command } from "./api";
import { useApp } from "./context";
import { summaryLines } from "./buyer-order-data";
import { Defect, MapLink, ShopQuestion } from "./buyer-widgets";
import { Button, Copy, Empty, ErrorBox, Field, Loading, Photo, Sheet, Summary, useLoad } from "./ui";
import { date, itemCount, methodNames, money, statusNames, type Draft, type Order } from "./types";
import { StoreDocuments } from "./buyer-documents";
import { MiniPhotos } from "./buyer-cart";
import { productSize } from "../shared/catalog-attributes.js";
import { defaultBuyerGuide } from "../shared/buyer-guide";
import { BotNotifications } from "./bot-notifications";
import { mainMiniAppUrl } from "../shared/telegram-launch.js";
import { storeHours } from "../shared/store-hours";

const draftDefault: Draft = {
  method: "PICKUP",
  phone: "",
  fullName: "",
  city: "",
  office: "",
  officeAddress: "",
  postalCode: "",
  comment: "",
};

export default function OrderPage({ id, section, justCreated, onInventoryChange }: {
  id: string; section: string | null; justCreated: boolean; onInventoryChange: () => void;
}) {
  const { settings, go, toast } = useApp();
  const [returnsOpen, setReturnsOpen] = useState(false);
  const {
    data: order,
    setData,
    error,
    loading,
    reload,
  } = useLoad<Order>(`/orders/${id}`);
  const [actionError, setActionError] = useState<unknown>(null),
    [busy, setBusy] = useState(false),
    [asking, setAsking] = useState(false),
    [cancel, setCancel] = useState(false),
    [confirmCancel, setConfirmCancel] = useState(false),
    [actionVersion, setActionVersion] = useState(0),
    [decline, setDecline] = useState(false),
    [expanded, setExpanded] = useState(false),
    [edit, setEdit] = useState(false),
    [code, setCode] = useState(false),
    [chosen, setChosen] = useState<string[]>([]),
    [recipient, setRecipient] = useState<Draft>(draftDefault);
  const positioned = useRef(false);
  const actionAlert = useRef<HTMLDivElement>(null);
  const editing = cancel || confirmCancel || edit || decline;
  const actionsLocked = busy || loading || Boolean(error);
  useEffect(() => {
    if (order?.status !== "READY_FOR_PICKUP") setCode(false);
  }, [order?.status]);
  const closeChanges = () => {
    setCancel(false);
    setConfirmCancel(false);
    setEdit(false);
    setDecline(false);
    setChosen([]);
  };
  useEffect(() => {
    if (!editing || !order || order.version === actionVersion || busy) return;
    closeChanges();
    setActionError(new Error("Заявка изменилась. Проверьте её ещё раз перед изменением."));
  }, [editing, order, actionVersion, busy]);
  useEffect(() => {
    if (actionError && !editing) actionAlert.current?.scrollIntoView({ block: "center" });
  }, [actionError, editing]);
  const orderLoaded = Boolean(order);
  useEffect(() => {
    if (!orderLoaded || !section || positioned.current) return;
    const target = document.getElementById(`order-${section}`);
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      target.scrollIntoView({ block: "start" });
      positioned.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [orderLoaded, section]);
  useEffect(() => {
    const update = () => {
      if (document.visibilityState === "visible") reload();
    };
    document.addEventListener("visibilitychange", update);
    const timer = setInterval(update, 15000);
    return () => {
      document.removeEventListener("visibilitychange", update);
      clearInterval(timer);
    };
  }, [reload]);
  const act = async (path: string, body: unknown, method = "POST") => {
    if (actionsLocked || (editing && actionVersion !== order?.version)) return;
    setBusy(true);
    setActionError(null);
    try {
      const updated = await command<Order>(path, body, method);
      onInventoryChange();
      setData(updated);
      closeChanges();
      toast("Изменения сохранены");
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        closeChanges();
        setActionError(new ApiError(409, { message: e.message + " Проверьте заявку ещё раз." }));
        reload();
      } else setActionError(e);
    } finally {
      setBusy(false);
    }
  };
  if (loading && !order) return <Loading label="Открываем заявку…" />;
  if (!order) {
    const status = error instanceof ApiError ? error.status : undefined;
    const shop = mainMiniAppUrl(settings?.botUsername);
    if ([400, 403, 404, 422].includes(status ?? 0)) return <div className="page">
      <Empty title="Заявка недоступна" action={<Button onClick={() => go("/orders")}>Мои заявки</Button>}>
        Откройте список своих заявок.
      </Empty>
    </div>;
    const message = status === 401 ? "Не удалось войти через Telegram. Откройте магазин ещё раз." :
      status === 0 ? "Нет соединения. Попробуйте ещё раз." : "Магазин временно недоступен. Попробуйте чуть позже.";
    return <div className="page"><Empty title={message} action={
      status === 401 && shop ? <a className="button" href={shop}>Открыть магазин</a> :
        <Button onClick={status === 401 ? () => location.reload() : reload}>Повторить</Button>
    } /></div>;
  }
  const cancellable = order.lines.filter(line => line.outcome === "RESERVED");
  const remaining = cancellable.filter(line => !chosen.includes(line.id)).reduce((sum, line) => sum + line.priceMinor, 0);
  const canCancel = cancellable.length > 0 && !order.cancelRequested && !(order.status === "AWAITING_CUSTOMER" && order.proposal?.packed) && [
    "CHECKING",
    "AWAITING_CUSTOMER",
    "READY_FOR_PICKUP",
    "PREPARING",
    "DISPATCH_READY",
  ].includes(order.status);
  const canEdit =
    !order.cancelRequested && order.method !== "PICKUP" &&
    ["CHECKING", "PREPARING", "DISPATCH_READY"].includes(order.status);
  const summary = summaryLines(order.lines);
  const contact = order.recipient;
  const address = [contact?.city, contact?.office, contact?.officeAddress].filter(Boolean).join(", ");
  const hasRecipient = contact?.phone || contact?.fullName || address || contact?.postalCode;
  const carrierProblem = order.shipment?.status === "LOST_OR_DAMAGED";
  const request = typeof order.cancelRequested === "object" ? order.cancelRequested : null;
  const needsApproval = order.status === "PREPARING" || order.status === "DISPATCH_READY";
  const hours = order.method === "PICKUP" && settings?.calendar ? storeHours(settings.calendar) : null;
  const next: Record<string, string> = {
    CHECKING: "Получили вашу заявку. Проверяем наличие вещей.",
    HANDOVER: "Сотрудник оформляет выдачу. Дождитесь подтверждения.",
    READY_FOR_PICKUP:
      "Приходите в магазин и покажите сотруднику номер и код выдачи.",
    PREPARING: "Вещи проверены. Готовим посылку к отправке.",
    DISPATCH_READY:
      "Номер отслеживания получен. Посылка ещё в магазине. Сообщим, когда передадим её перевозчику.",
    IN_FULFILLMENT: "Следите за посылкой на официальном сайте перевозчика.",
    RETURNED: "Посылка вернулась в магазин. Подробности уточняйте у сотрудника.",
    CANCELLED: "Заявка отменена. Вы можете выбрать другие вещи.",
    AWAITING_CUSTOMER:
      "Магазин предложил изменение. Ознакомьтесь и примите решение до указанного срока.",
    EXPIRED: "Срок заявки истёк.",
    RETURNING:
      "Дождитесь возвращения посылки в магазин. Статус обновит сотрудник.",
    FULFILLED: "Получение отмечено. Если возник вопрос, свяжитесь с магазином.",
  };
  return (
    <div className="page narrow order-page">
      <div className="order-heading">
        <h1>{order.method === "PICKUP" ? "Бронь" : "Заявка"} №{order.number}</h1>
        <Copy compact value={String(order.number)} label="Скопировать номер обращения" />
      </div>
      <p className="muted order-meta">
        {methodNames[order.method]} · {date(order.createdAt)}
      </p>
      <section className="order-status order-target" id={order.status === "READY_FOR_PICKUP" ? "order-pickup" : undefined}>
        <h2>{statusNames[order.status] || order.status}</h2>
        {order.status === "READY_FOR_PICKUP" && (
          <strong>Храним до {date(order.pickupDeadline)}</strong>
        )}
        {order.status === "CHECKING" && (
          <strong>Проверим до {date(order.verifyBy)}</strong>
        )}
        {order.status === "PREPARING" && order.dispatchDeadline && (
          <strong>Сдача почте до {date(order.dispatchDeadline)}</strong>
        )}
        <p>{order.unavailableMessage || (carrierProblem ? "Перевозчик сообщил о проблеме с посылкой." : next[order.status]) || "За подробностями обратитесь в магазин."}</p>
        {order.unavailableMessage && <Button secondary onClick={() => go("/catalog")}>В каталог</Button>}
        {order.status === "READY_FOR_PICKUP" && order.pickupCode && <Button onClick={() => setCode(true)}>Показать код</Button>}
        {order.method === "PICKUP" && order.status === "READY_FOR_PICKUP" && (
          <div className="order-pickup">
            <h3>Как забрать</h3>
            {order.recipient?.phone && <details><summary>Телефон для связи</summary>{order.recipient.phone}</details>}
            <p>{settings?.address || "Адрес укажет магазин"}</p>
            {hours && <p className="muted">{hours.schedule} · {hours.status}</p>}
            {hours?.exceptions.slice(0, 2).map(({ day, label, hours }) => <p className="muted small-text" key={day}>{label}: {hours}</p>)}
            <MapLink address={settings?.address} />
            <button className="text-link" onClick={() => go("/about")}>Подробный график</button>
          </div>
        )}
        {order.status==="FULFILLED" && import.meta.env.VITE_PUBLIC_DEMO!=="1" && <Button secondary onClick={()=>go("/searches")}>Нашли вещь? Завершить поиск</Button>}
      </section>
      {justCreated && <BotNotifications firstOrderId={id} />}
      <div ref={actionAlert}><ErrorBox error={error || actionError} retry={() => { setActionError(null); reload(); }} /></div>
      {!order.cancelRequested && order.changeDecision && <div className="notice">
        <strong>{order.changeDecision === "approved" ? "Магазин одобрил последний запрос" : "Магазин отклонил последний запрос"}</strong>
        {order.changeDecision === "denied" && <Button secondary onClick={() => setAsking(true)}>Написать магазину</Button>}
      </div>}
      {order.cancelRequested && (
        <div className="notice">
          <strong>{request?.type === "RECIPIENT" ? "Запрос на изменение получателя" : request?.type === "CANCEL" ? "Запрос на отмену" : "Запрос передан сотруднику"}</strong>
          <p>{request?.type === "RECIPIENT" ? "До решения магазина действуют прежние данные." : "До решения магазина вещи остаются за вами."}</p>
          {request?.lineIds?.length ? (
            <details><summary>Посмотреть запрос</summary>
              {order.lines.filter(l => request.lineIds?.includes(l.id)).map(l => <p key={l.id}>{l.title}</p>)}
            </details>
          ) : null}
          {request?.recipient && <details><summary>Запрошенные данные</summary>
            <p>{["fullName", "phone", "city", "office", "officeAddress", "postalCode"].map(key => request.recipient?.[key]).filter(Boolean).join(", ")}</p>
          </details>}
        </div>
      )}
      {order.proposal && order.status === "AWAITING_CUSTOMER" && (
        <section className="notice order-target" id="order-changes">
          <h2>Магазин предлагает изменение</h2>
          <p className="pre-wrap">{order.proposal.message}</p>
          <p>Ответьте до {date(order.proposal.respondBy)}</p>
          <details className="order-proposal-lines">
            <summary>Посмотреть предложенный состав</summary>
            {order.lines.filter(l => order.proposal?.lineIds.includes(l.id)).map(l => <p key={l.id}>{l.title} · {money(l.priceMinor)}</p>)}
            <Summary label="Стоимость предложенного состава">{money(order.lines.filter(l => order.proposal?.lineIds.includes(l.id)).reduce((sum, l) => sum + l.priceMinor, 0))}</Summary>
          </details>
          <div className="button-stack">
            <Button
              disabled={actionsLocked}
              onClick={() =>
                act(`/orders/${id}/proposal-response`, {
                  version: order.version,
                  accept: true,
                })
              }
            >
              Принять изменение
            </Button>
            <Button
              secondary
              disabled={actionsLocked}
              onClick={() => {
                setActionError(null);
                setActionVersion(order.version);
                setDecline(true);
              }}
            >
              Не согласен, отменить
            </Button>
          </div>
        </section>
      )}
      {decline && order.status === "AWAITING_CUSTOMER" && order.proposal && (
        <Sheet title="Отменить всю заявку?" onClose={() => setDecline(false)}>
          <p>Вы отказываетесь от всех вещей в заявке №{order.number}.</p>
          <ErrorBox error={actionError} />
          <Button disabled={actionsLocked} onClick={() => act(`/orders/${id}/proposal-response`, {
            version: actionVersion, accept: false,
          })}>Отменить всю заявку</Button>
          <Button secondary disabled={busy} onClick={() => setDecline(false)}>Вернуться к предложению</Button>
        </Sheet>
      )}
      {section === "changes" && order.status !== "EXPIRED" && (!order.proposal || order.status !== "AWAITING_CUSTOMER") && (
        <p className="muted">Изменения уже рассмотрены</p>
      )}
      {!(order.method === "PICKUP" && order.status === "READY_FOR_PICKUP") && <section className="detail-section order-target" id={order.method === "PICKUP" ? "order-pickup" : undefined}>
        <h2>{order.method === "PICKUP" ? "Как забрать" : "Получение"}</h2>
        {order.method === "PICKUP" ? (
          <>
            <p>{settings?.address || "Адрес укажет магазин"}</p>
            {hours && <p>{hours.schedule} · {hours.status}</p>}
            {hours?.exceptions.slice(0, 2).map(({ day, label, hours }) => (
              <p className="small-text" key={day}>{label}: {hours}</p>
            ))}
            <p className="muted">
              <MapLink address={settings?.address} />
            </p>
            <button className="text-link" onClick={() => go("/about")}>Подробный график</button>
            {contact?.phone && <details><summary>Телефон для связи</summary>{contact.phone}</details>}
          </>
        ) : hasRecipient ? (
          <details>
            <summary>Данные получателя</summary>
            {contact?.fullName && <p>{contact.fullName}</p>}
            {contact?.phone && <p>{contact.phone}</p>}
            {address && <p>{address}</p>}
            {contact?.postalCode && <p>Индекс {contact.postalCode}</p>}
          </details>
        ) : (
          <p>{methodNames[order.method]}</p>
        )}
      </section>}
      {order.shipment && (
        <section className="detail-section order-target" id="order-tracking">
          <h2>Посылка</h2>
          <p className={carrierProblem ? "field-error" : undefined}>
            <strong>
              {statusNames[order.shipment.status] || order.shipment.status}
            </strong>
          </p>
          {carrierProblem && <Button onClick={() => setAsking(true)}>Написать магазину</Button>}
          {order.shipment.tracking && <Summary label="Трек">{order.shipment.tracking}</Summary>}
          <p className="small-text">
            Обновлено {date(order.shipment.updatedAt)} · {order.shipment.source}
          </p>
          {order.shipment.trackingUrl ? <a
            className="button secondary"
            href={order.shipment.trackingUrl}
            target="_blank"
            rel="noreferrer"
          >
            Отследить посылку ↗
          </a> : <p>Номер отслеживания пока недоступен.</p>}
        </section>
      )}
      {section === "tracking" && !order.shipment && <p className="muted">Номер отслеживания пока недоступен.</p>}
      {Boolean(order.returnCases?.length) && (
        <section className="detail-section order-target" id="order-return">
          <h2>Возврат и рассмотрение</h2>
          {order.returnCases?.map((ret) => (
            <div className="notice" key={ret.id}>
              <strong>
                {{
                  OPEN: "Возврат зарегистрирован",
                  RECEIVED: "Вещи приняты на осмотр",
                  CLOSED: "Решение принято",
                  REJECTED: "Рассмотрение завершено",
                }[ret.status] ||
                  statusNames[ret.status] ||
                  ret.status}
              </strong>
              <p className="small-text">
                Обращение о возврате от {date(ret.createdAt)}
              </p>
              {ret.receivedAt && (
                <p className="small-text">
                  Вещи приняты {date(ret.receivedAt)}
                </p>
              )}
              {ret.closedAt && (
                <p className="small-text">Решение от {date(ret.closedAt)}</p>
              )}
              {ret.decision && <p>{ret.decision}</p>}
              <p className="muted">
                История исходного получения сохранена. Подробности и дальнейшие
                действия уточняйте в магазине.
              </p>
            </div>
          ))}
        </section>
      )}
      <section className="detail-section">
        <div className="order-composition-heading">
          <h2>Состав</h2>
          <strong>{itemCount(summary.length)} · {money(order.totalMinor)}</strong>
        </div>
        {order.lines.length > 3 && !expanded ? <MiniPhotos items={summary} /> : <div className="item-list">
          {order.lines.map((line) => (
            <div className="item-row" key={line.id}>
              <Photo media={line.media?.[0]} alt={line.title} />
              <div>
                <strong>{line.title}</strong>
                <Defect item={line} />
                <p className="muted">
                  {[productSize(line.attributes), line.sku].filter(Boolean).join(" · ")}
                </p>
                <strong>{money(line.priceMinor)}</strong>
                <p className="small-text">
                  {statusNames[line.outcome] || line.outcome}
                </p>
              </div>
            </div>
          ))}
        </div>}
        {order.lines.length > 3 && <button aria-expanded={expanded} className="text-link order-expand" type="button" onClick={() => setExpanded(v => !v)}>{expanded ? "Свернуть состав" : `Показать все вещи · ${order.lines.length}`}</button>}
      </section>
      <Summary label={order.proposal?.packed && order.status === "AWAITING_CUSTOMER" ? "До изменения состава" : "Стоимость вещей"}>{money(order.totalMinor)}</Summary>
      <details className="document">
        <summary>Условия этой заявки</summary>
        <p className="pre-wrap">{order.ruleSnapshot?.buyerGuide?.[order.method === "PICKUP" ? "pickup" : "shipping"] ||
          "Состав и условия зафиксированы при оформлении. Подробности уточняйте в магазине по номеру обращения."}</p>
        {order.ruleSnapshot?.documents && order.ruleSnapshot.documentStatus === "APPROVED" &&
          <p className="pre-wrap">{order.ruleSnapshot.documents[order.method === "PICKUP" ? "reservation" : "shipping"]}</p>}
      </details>
      <p className="muted">
        {order.method === "PICKUP"
          ? "Бронь бесплатна · расчёт в магазине"
          : order.ruleSnapshot?.buyerGuide?.shipping || defaultBuyerGuide.shipping}
      </p>
      <div className="button-stack section-space">
        {canEdit && (
          <Button
            secondary
            disabled={actionsLocked}
            onClick={() => {
              setActionVersion(order.version);
              setActionError(null);
              setRecipient({
                ...draftDefault,
                ...order.recipient,
                method: order.method,
              });
              setEdit(true);
            }}
          >
            Изменить данные получателя
          </Button>
        )}
        {canCancel && (
          <Button
            secondary
            disabled={actionsLocked}
            onClick={() => {
              setChosen([]);
              setActionVersion(order.version);
              setActionError(null);
              if (cancellable.length === 1) {
                setChosen([cancellable[0].id]);
                setConfirmCancel(true);
              } else setCancel(true);
            }}
          >
            Изменить или отменить заявку
          </Button>
        )}
        <Button secondary onClick={() => setAsking(true)}>
          Связаться с магазином
        </Button>
        <Button ghost onClick={() => setReturnsOpen(true)}>
          Правила возврата товаров
        </Button>
      </div>
      {returnsOpen && <Sheet title="Правила возврата товаров" onClose={() => setReturnsOpen(false)}>
        <StoreDocuments openReturns />
      </Sheet>}
      {asking && <ShopQuestion onClose={() => setAsking(false)}
        initial={`Здравствуйте! У меня вопрос по заявке №${order.number}: `} />}
      {code && order.status === "READY_FOR_PICKUP" && order.pickupCode && (
        <Sheet title="Код выдачи" onClose={() => setCode(false)}>
          <div className="pickup-code">{order.pickupCode}</div>
          <p>
            Покажите код сотруднику магазина. Он относится только к обращению №
            {order.number} и погасится после выдачи.
          </p>
        </Sheet>
      )}
      {cancel && canCancel && (
        <Sheet title="Какие вещи убрать?" onClose={() => setCancel(false)}>
          <p>
            {needsApproval
              ? "Посылка готовится. Запрос проверит сотрудник до сдачи перевозчику."
              : "Выберите вещи, от которых хотите отказаться."}
          </p>
          {cancellable.map((line) => (
            <label className="check-row order-choice" key={line.id}>
              <input
                type="checkbox"
                checked={chosen.includes(line.id)}
                onChange={(e) =>
                  setChosen((v) =>
                    e.target.checked
                      ? [...v, line.id]
                      : v.filter((id) => id !== line.id),
                  )
                }
              />
              <Photo media={line.media?.[0]} alt={line.title} />
              <span>
                {line.title}
                <small>{money(line.priceMinor)}</small>
              </span>
            </label>
          ))}
          <Summary label={needsApproval ? "После одобрения останется на сумму" : "Останется вещей на сумму"}>
            {money(remaining)}
          </Summary>
          <Button disabled={!chosen.length} onClick={() => { setCancel(false); setConfirmCancel(true); }}>Продолжить</Button>
        </Sheet>
      )}
      {confirmCancel && canCancel && (
        <Sheet title={cancellable.every(l => chosen.includes(l.id)) ? "Отменить всю заявку?" : "Убрать выбранные вещи?"} onClose={() => setConfirmCancel(false)}>
          <p>{needsApproval
            ? "До решения магазина вещи остаются за вами."
            : "Вернуть снятые вещи в эту заявку уже не получится."}</p>
          <Summary label={needsApproval ? "После одобрения останется на сумму" : "Останется вещей на сумму"}>{money(remaining)}</Summary>
          <ErrorBox error={actionError} />
          <Button disabled={actionsLocked || !chosen.length || chosen.some(id => !cancellable.some(line => line.id === id))}
            onClick={() => act(`/orders/${id}/cancel`, { version: actionVersion, lineIds: chosen })}>
            {busy ? "Сохраняем…" : needsApproval ? "Запросить отмену" : "Подтвердить отказ"}
          </Button>
          <Button secondary onClick={() => setConfirmCancel(false)}>Оставить как есть</Button>
        </Sheet>
      )}
      {edit && canEdit && (
        <Sheet title="Данные получателя" onClose={() => setEdit(false)}>
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              act(
                `/orders/${id}/recipient`,
                { ...recipient, version: actionVersion },
                "PATCH",
              );
            }}
          >
            <Field
              label="Фамилия, имя, отчество"
              required
              value={recipient.fullName}
              onChange={(e) =>
                setRecipient((v) => ({ ...v, fullName: e.target.value }))
              }
            />
            <Field
              label="Телефон"
              type="tel"
              required
              value={recipient.phone}
              onChange={(e) =>
                setRecipient((v) => ({ ...v, phone: e.target.value }))
              }
            />
            <Field
              label="Населённый пункт"
              required
              value={recipient.city}
              onChange={(e) =>
                setRecipient((v) => ({ ...v, city: e.target.value }))
              }
            />
            <Field
              label={order.method === "EUROPOST" ? "Предпочтительное отделение, если известно" : "Отделение или его адрес"}
              required={order.method === "BELPOST" && !recipient.officeAddress}
              value={recipient.office}
              onChange={(e) =>
                setRecipient((v) => ({ ...v, office: e.target.value }))
              }
            />
            {(order.method === "EUROPOST" || recipient.officeAddress) && <Field label="Адрес пункта выдачи, если известен" value={recipient.officeAddress || ""} onChange={e => setRecipient(v => ({...v, officeAddress:e.target.value}))} />}
            {order.method === "BELPOST" && <Field
              label="Индекс"
              inputMode="numeric"
              pattern="[0-9]{6}"
              value={recipient.postalCode}
              onChange={(e) =>
                setRecipient((v) => ({ ...v, postalCode: e.target.value }))
              }
            />}
            {order.status !== "CHECKING" && (
              <p>Изменение проверит сотрудник до передачи посылки.</p>
            )}
            <ErrorBox error={actionError} />
            <Button type="submit" disabled={actionsLocked}>
              Сохранить изменения
            </Button>
          </form>
        </Sheet>
      )}
    </div>
  );
}
