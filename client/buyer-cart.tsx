import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, ApiError, command, operationKey, readLocal, saveLocal } from "./api";
import { useApp } from "./context";
import { consentedSource } from "./shop-analytics";
import { Button, Empty, ErrorBox, Field, Icon, Loading, Photo, Sheet, Textarea } from "./ui";
import { Defect, MapLink } from "./buyer-widgets";
import { itemCount, methodNames, money, type Draft, type Item, type Order } from "./types";
import { checkoutMethods, recipientErrors, shippingCostNotice } from "../shared/checkout.js";
import { getDraftSession } from "./checkout-draft";
import { storeHours } from "../shared/store-hours";
import { productSize } from "../shared/catalog-attributes.js";
import { tapFeedback, tg } from "./telegram";
import { invalidateCatalog } from "./buyer-cache";
import { Unavailable } from "./searches";
import { StoreDocuments } from "./buyer-documents";

type CheckoutOperation = {
  key: string;
  items: { id: string; version: number }[];
  settingsVersion: number;
};

type RecipientProfile = { version: number; enabled: boolean; recipient: Partial<Draft> | null };
const contactLabels = {
  phone: "Телефон", fullName: "Получатель", city: "Город", office: "Отделение",
  officeAddress: "Адрес отделения", postalCode: "Индекс",
};
const contactFields = Object.keys(contactLabels) as (keyof typeof contactLabels)[];

export function MiniPhotos({ items }: { items: Pick<Item, "media" | "title">[] }) {
  return <span className="mini-strip" aria-hidden="true">
    {items.slice(0, 4).map((item, index) =>
      <Photo key={index} media={item.media?.[0]} alt="" maxWidth={160} />)}
    {items.length > 4 && <b>+{items.length - 4}</b>}
  </span>;
}

function CartEntry({ item, large, remove, disabled, alternatives }: {
  item: Item; large?: boolean; remove?: () => void; disabled?: boolean; alternatives?: () => void;
}) {
  const { go, categories } = useApp();
  const open = () => go("/items/" + item.id);
  const photo = <Photo media={item.media[0]} alt="" maxWidth={320} />;
  const size = productSize(item.attributes);
  return <div className={`cart-entry${large ? " large" : ""}`}>
    {remove ? <button className="cart-photo" aria-label={`Открыть ${item.title}`} onClick={open}>{photo}</button>
      : <span className="cart-photo">{photo}</span>}
    <div className="cart-info">
      {remove ? <button className="cart-title" onClick={open}>{item.title}</button> : <strong>{item.title}</strong>}
      <p className="muted">{[size ? "Размер " + size : categories.find(c => c.id === item.category)?.name, item.sku].filter(Boolean).join(" · ")}</p>
      {item.available ? <>
        <strong className="cart-price">{money(item.priceMinor)}</strong>
        <Defect item={item} />
      </> : <>
        <p className="field-error">{item.temporarilyBusy ? "Временно занята" : "Сейчас недоступно"}</p>
        <button className="text-link" onClick={alternatives}>{item.temporarilyBusy ? "Подождать или найти похожие" : "Похожие вещи"}</button>
      </>}
    </div>
    {remove && <button className="cart-remove" disabled={disabled} aria-label={`Убрать ${item.title}`} onClick={remove}><Icon name="close" /></button>}
  </div>;
}

export function Cart() {
  const [revision, setRevision] = useState(0);
  return <Checkout key={revision} reset={() => setRevision(value => value + 1)} />;
}

function Checkout({ reset }: { reset: () => void }) {
  const { user, settings, selection, selectionIds, setSelection, refreshSelection, refreshSettings, go, toast, offline, demo, track, authenticated, path } = useApp();
  const account = user?.id || "anonymous";
  const operationStorage = `${account}:checkout-operation`;
  const leaseStorage = `${account}:checkout-lease`;
  const session = useMemo(() => getDraftSession(account, api), [account]);
  const draftState = useSyncExternalStore(session.subscribe, session.snapshot);
  const { draft, loaded } = draftState;
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState<RecipientProfile>();
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState<CheckoutOperation | string | null>(() => readLocal(operationStorage, null));
  const [expanded, setExpanded] = useState(() => Boolean(history.state?.cartExpanded));
  const [undo, setUndo] = useState<{ id: string; index: number }[]>();
  const [checking, setChecking] = useState(true);
  const [readError, setReadError] = useState<unknown>();
  const [review, setReview] = useState(false);
  const [reviewVersion, setReviewVersion] = useState<number>();
  const [rules, setRules] = useState(false);
  const [alternatives, setAlternatives] = useState<Item>();
  const [savedCarrier, setSavedCarrier] = useState(draft.method);
  const submitting = useRef(false);
  const contactVersion = useRef(0);
  const releasingLease = useRef<string | null>(null);
  const restored = useRef(false);
  const check = async () => {
    setChecking(true);
    setReadError(null);
    try { await refreshSelection(); }
    catch (e) { setReadError(e); }
    finally { setChecking(false); }
  };
  useEffect(() => {
    void check();
    return () => { contactVersion.current++; };
  }, [refreshSelection]);
  useLayoutEffect(() => {
    if (checking || restored.current || (!loaded && user && selectionIds.length)) return;
    restored.current = true;
    if (path.startsWith("/checkout")) form.current?.scrollIntoView({ behavior: "instant" });
    else if (history.state?.returnY) window.scrollTo({ top: history.state.returnY, behavior: "instant" });
  }, [checking, loaded, user, selectionIds.length, path]);
  const change = async (ids: string[], remember = true) => {
    if (busy || pending || checking || readError) return;
    setBusy(true);
    setError(null);
    try {
      await setSelection(ids);
      setUndo(remember ? selectionIds.map((id, index) => ({ id, index })).filter(entry => !ids.includes(entry.id)) : undefined);
    } catch (e) { setError(e); }
    finally { setBusy(false); }
  };
  const restore = () => {
    const ids = [...selectionIds];
    for (const entry of undo ?? []) if (!ids.includes(entry.id)) ids.splice(entry.index, 0, entry.id);
    void change(ids, false);
  };
  const form = useRef<HTMLFormElement>(null);
  const errorArea = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || readError) errorArea.current?.scrollIntoView({ block: "center" });
  }, [error, readError]);

  useEffect(() => {
    if (!user && !demo) return;
    session.load().catch(setError);
    const oldLease = readLocal<{ id: string } | null>(leaseStorage, null);
    const oldOperation = readLocal<CheckoutOperation | string | null>(operationStorage, null);
    if (oldLease && !oldOperation && releasingLease.current !== oldLease.id) {
      releasingLease.current = oldLease.id;
      api(`/checkout/leases/${oldLease.id}`, { method: "DELETE" })
        .then(() => saveLocal(leaseStorage, null))
        .catch(setError).finally(() => { releasingLease.current = null; });
    }
    return () => { session.flush().catch(() => {}); };
  }, [user?.id, demo, session, leaseStorage, operationStorage]);

  useEffect(() => {
    const flush = () => session.flush().catch(() => {});
    const onVisibilityChange = () => { if (document.hidden) flush(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flush);
    };
  }, [session]);

  const set = (key: keyof Draft, value: string) => {
    if (key === "phone") contactVersion.current++;
    session.update({ [key]: value });
    setError(null);
  };
  const methods = checkoutMethods.filter(method => method === "PICKUP" || settings?.carriers[method]?.enabled);
  const method = methods.includes(draft.method) ? draft.method : "PICKUP";
  const fieldErrors = {
    ...(error instanceof ApiError ? error.fieldErrors : {}),
    ...(attempted ? recipientErrors(method, draft) : {}),
  };
  const unavailable = selectionIds.length !== selection.length || selection.some(item => !item.available);

  const available = selection.filter(item => item.available);
  const lost = selection.filter(item => !item.available);
  const missing = selectionIds.length - selection.length;
  const total = money(available.reduce((sum, item) => sum + item.priceMinor, 0));
  const pickup = method === "PICKUP";
  const quick = pickup && available.length === 1;
  const locked = Boolean(pending || busy || draftState.clearing || checking || readError);
  const draftError = error || draftState.error;
  const needsReload = draftError instanceof ApiError && ["DRAFT_CLOSED", "DRAFT_STALE", "PROFILE_CHANGED", "RECIPIENT_CHANGED"].includes(draftError.code);
  const checkoutReady = Boolean(!checking && !readError && user && loaded && settings?.acceptingOrders && selection.length && !unavailable && !offline);
  useEffect(() => { if (checkoutReady) track("checkout_started"); }, [checkoutReady, track]);
  const recordPending = (operation: CheckoutOperation | string | null) => {
    saveLocal(operationStorage, operation);
    setPending(operation);
  };
  const complete = (order: Order) => {
    if (!order?.id) throw new Error("Не удалось получить подтверждение сохранения заявки");
    track("order_submitted");
    invalidateCatalog();
    recordPending(null);
    saveLocal(leaseStorage, null);
    session.finish();
    tapFeedback("success");
    refreshSelection().catch(() => {});
    go(`/orders/${order.id}?created=1`);
  };
  const findResult = async (key: string) => {
    const response = await api<Order | { result: Order }>(`/operations/${key}`);
    return "result" in response ? response.result : response;
  };
  const recover = async () => {
    if (!pending || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      complete(await findResult(typeof pending === "string" ? pending : pending.key));
    } catch (e) {
      setError(e);
      if (typeof pending === "string" && e instanceof ApiError && e.status === 404) {
        const oldLease = readLocal<{ id: string } | null>(leaseStorage, null);
        try {
          if (oldLease) await api(`/checkout/leases/${oldLease.id}`, { method: "DELETE" });
          saveLocal(leaseStorage, null);
          recordPending(null);
          setError(null);
          await refreshSelection();
        } catch (releaseError) { setError(releaseError); }
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const submit = async (retry?: CheckoutOperation, confirmed = false) => {
    if (submitting.current || offline) return;
    if (!retry && (locked || needsReload || !loaded || !settings?.acceptingOrders || !selection.length || unavailable)) return;
    setAttempted(true);
    contactVersion.current++;
    const current = session.snapshot().draft;
    const selectedMethod = retry ? current.method : method;
    if (Object.keys(recipientErrors(selectedMethod, current)).length) {
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    if (confirmed && reviewVersion !== settings?.version) return;
    if (!retry && !quick && !confirmed) {
      setReviewVersion(settings?.version);
      setReview(true);
      return;
    }
    setReview(false);
    const operation = retry ?? {
      key: operationKey(),
      items: selection.map(({ id, version }) => ({ id, version })),
      settingsVersion: settings!.version,
    };
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      if (current.method !== selectedMethod) session.update({ method: selectedMethod });
      await session.flush();
      recordPending(operation);
      const { key, ...snapshot } = operation;
      try {
        const order = await command<Order>("/orders", {
          ...session.snapshot().draft, ...session.orderMetadata(), ...snapshot, termsAccepted: true, consentedSource: consentedSource(),
        }, "POST", key);
        complete(order);
      } catch (e) {
        const paused = e instanceof ApiError && ["STORE_CLOSED", "LAUNCH_SETTINGS"].includes(e.code);
        const uncertain = !(e instanceof ApiError) || e.status === 0 ||
          (e.status >= 500 && !paused) || e.code === "IDEMPOTENCY_MISMATCH";
        if (uncertain) {
          try { complete(await findResult(key)); }
          catch { setError(e); }
        } else {
          recordPending(null);
          setError(e);
          if (paused || ["RULES_CHANGED", "DELIVERY_DISABLED"].includes(e.code)) await refreshSettings().catch(() => {});
          if (["ITEM_CHANGED", "ITEM_NOT_FOUND", "AVAILABILITY_CONFLICT"].includes(e.code))
            await refreshSelection().catch(() => {});
        }
      }
    } catch (e) {
      setError(e);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const switchMethod = (next: Draft["method"]) => {
    if (method === next) return;
    if (next !== "PICKUP") setSavedCarrier(next);
    else setSavedCarrier(method);
    session.update({ method: next, office: "", officeAddress: "", postalCode: "" });
    setError(null);
  };
  const carriers = methods.filter(m => m !== "PICKUP");
  const defects = available.filter(item => item.hasDefect).length;
  const collapse = available.length > 3;
  const setFold = (open: boolean) => {
    setExpanded(open);
    history.replaceState({ ...history.state, cartExpanded: open }, "");
  };
  const sum = <div className="cart-sum"><span>{itemCount(available.length)}{!pickup && " · без доставки"}</span><strong>{total}</strong></div>;
  const terms = <p className="cart-terms">Отправляя заявку, вы принимаете{" "}
    <button type="button" onClick={() => setRules(true)}>правила магазина и условия обработки данных</button>.
  </p>;
  const more = <button className="text-link cart-more" onClick={() => go("/catalog")}>Продолжить выбирать</button>;
  const reloadContacts = async () => {
    if (!(draftError instanceof ApiError) || draftError.code !== "PROFILE_CHANGED") {
      session.finish();
      reset();
      return;
    }
    setBusy(true);
    try {
      const latest = await api<RecipientProfile>("/me/recipient-profile");
      if (latest.enabled && latest.recipient) setProfile(latest);
      else { session.finish(); reset(); }
    } catch {
      toast("Не удалось загрузить контакты. Попробуйте ещё раз.");
    } finally { setBusy(false); }
  };
  const applyContacts = async (useSaved: boolean) => {
    if (!profile || busy) return;
    setBusy(true);
    session.finish();
    const fresh = getDraftSession(account, api);
    try {
      await fresh.load();
      if (fresh.snapshot().recipientVersion !== profile.version) {
        toast("Контакты снова изменились. Проверьте форму.");
        return;
      }
      const patch: Partial<Draft> = {};
      if (useSaved) for (const key of contactFields) {
        if (key === "phone" || !pickup) {
          const sameCarrier = !profile.recipient?.method || profile.recipient.method === method;
          patch[key] = !sameCarrier && ["office", "officeAddress", "postalCode"].includes(key)
            ? "" : profile.recipient?.[key] || "";
        }
      }
      fresh.update({ ...draft, ...patch });
    } catch {
      toast("Не удалось обновить форму. Проверьте соединение.");
    } finally { reset(); }
  };
  const canEdit = Boolean((user || demo) && loaded && !pending);
  const guest = !user && !demo;
  return <div className="page narrow cart-page">
    <h1>Корзина</h1>
    <div ref={errorArea}>
      <ErrorBox error={readError} retry={check} />
      <ErrorBox error={draftError} />
      {needsReload && <Button disabled={busy} secondary onClick={reloadContacts}>Загрузить актуальные данные</Button>}
      {draftState.status === "failed" && !needsReload && <Button secondary onClick={() => {
        setError(null);
        (loaded ? session.flush() : session.load()).catch(setError);
      }}>{loaded ? "Повторить сохранение" : "Загрузить черновик"}</Button>}
    </div>
    {pending && <section className="notice">
      <h2>Проверка результата заявки</h2>
      <p>Подтверждение не пришло. Проверьте, сохранилась ли заявка.</p>
      <div className="button-stack">
        <Button onClick={recover} disabled={busy || offline}>Проверить результат</Button>
        {typeof pending !== "string" && <Button secondary onClick={() => submit(pending)} disabled={busy || offline || !loaded}>Повторить отправку</Button>}
      </div>
    </section>}
    {undo && !pending && <div role="status" className="cart-undo">Убрано из корзины
      <button className="text-link" disabled={locked} onClick={restore}>Вернуть</button>
    </div>}
    {!selectionIds.length ? checking ? <Loading /> : !pending && !readError &&
      <Empty title="Здесь будут ваши находки" action={<Button onClick={() => go("/catalog")}>Посмотреть каталог</Button>}>
        Добавляйте понравившиеся вещи, чтобы оформить их вместе.
      </Empty> : <>
      {unavailable && <section className="cart-loss">
        <strong>Недоступно · {lost.length + missing}</strong>
        <p>{!missing && <>Вычли {money(lost.reduce((sum, item) => sum + item.priceMinor, 0))}. </>}
          {available.length ? `Осталось ${itemCount(available.length)} на ${total}.` : "Пока нет доступных вещей."}</p>
        {lost.map(item => <CartEntry key={item.id} item={item} disabled={locked}
          remove={() => change(selectionIds.filter(id => id !== item.id))} alternatives={() => setAlternatives(item)} />)}
        {missing > 0 && <p>Снято с продажи · {missing}</p>}
        <button className="text-link" disabled={locked} onClick={() => change(available.map(item => item.id))}>Убрать недоступные</button>
      </section>}
      {collapse && <>
        <button className="cart-fold" aria-expanded={expanded} onClick={() => setFold(!expanded)}>
          <MiniPhotos items={available} />
          <strong>{expanded ? "Свернуть состав" : "Показать все " + itemCount(available.length)}</strong><Icon name="down" />
        </button>
        {!expanded && defects > 0 && <button className="text-link" onClick={() => setFold(true)}>Есть дефекты · {defects} ›</button>}
      </>}
      {(!collapse || expanded) && available.map(item => <CartEntry key={item.id} item={item}
        large={selectionIds.length === 1} disabled={locked} remove={() => change(selectionIds.filter(id => id !== item.id))} />)}
      {available.length > 0 && !pending && <>
        {!settings?.acceptingOrders && <p className="notice" role="status">Магазин пока не принимает заявки. Вещи остаются в корзине.</p>}
        {guest ? <p>Для оформления откройте магазин через Telegram. Корзина гостя хранится отдельно на этом устройстве.</p>
          : !loaded && !draftError ? <Loading /> : null}
        {canEdit && <form ref={form} className="cart-form" noValidate onSubmit={event => {
          event.preventDefault();
          if (!unavailable) void submit();
        }}>
          <fieldset className="checkout-fields" disabled={locked || needsReload}>
            <legend className="sr-only">Способ получения и контакты</legend>
            {carriers.length > 0 ? <div className="cart-tabs">
              <button type="button" aria-pressed={pickup} onClick={() => switchMethod("PICKUP")}>Примерка</button>
              <button type="button" aria-pressed={!pickup} onClick={() => switchMethod(!pickup ? method :
                savedCarrier !== "PICKUP" && carriers.includes(savedCarrier) ? savedCarrier : carriers[0])}>Доставка</button>
            </div> : <h2>Бесплатная бронь с примеркой</h2>}
            {pickup ? <div className="cart-pickup">
              <Icon name="pin" /><div>
                <h3>{settings?.address || "Адрес уточняется"}</h3>
                {settings?.calendar && <p>{storeHours(settings.calendar).schedule}</p>}
                <p>Приходите после подтверждения. Оплата после примерки.</p>
                <MapLink address={settings?.address} />
              </div>
            </div> : <>
              <div className="cart-carriers">
                {carriers.map(option => <button type="button" key={option} aria-pressed={method === option}
                  onClick={() => switchMethod(option)}>{methodNames[option]}</button>)}
              </div>
              <div className="cart-shipping">
                <p>{settings?.carriers[method]?.terms}</p>
                <p>{shippingCostNotice}. Отправку оформляет сотрудник.</p>
                <button type="button" className="text-link" onClick={() => setRules(true)}>Как устроена доставка</button>
              </div>
            </>}
          <Field label="Телефон для связи" placeholder="+375 (__) ___-__-__" type="tel" autoComplete="tel" value={draft.phone}
            required maxLength={22} onChange={e => set("phone", e.target.value)} error={fieldErrors.phone} />
          {!demo && tg()?.isVersionAtLeast?.("6.9") !== false && tg()?.requestContact && <button type="button" className="text-link cart-contact" onClick={() => {
            const attempt = ++contactVersion.current;
            const phone = session.snapshot().draft.phone;
            try { tg()?.requestContact?.(async (success) => {
              if (!success || attempt !== contactVersion.current) return;
              try {
                const saved = await api<Partial<Draft>>("/me/contact");
                if (attempt !== contactVersion.current) return;
                if (!submitting.current && saved.phone && session.snapshot().draft.phone === phone) set("phone", saved.phone);
                else toast("Контакт передан. При необходимости введите номер вручную.");
              } catch (e) { setError(e); }
            }); } catch { toast("Введите номер вручную. В этой версии Telegram передача контакта недоступна."); }
          }}><Icon name="send" size={17} />Взять из Telegram</button>}
            <label className="check-row"><input type="checkbox" checked={Boolean(draftState.saveRecipient)}
              onChange={e => session.setSaveRecipient(e.target.checked)} /><span>Сохранить данные на следующий раз</span></label>
            {(draftState.recipientVersion > 0 || Boolean(draft.phone || draft.fullName || draft.city || draft.comment || draft.office)) && <button type="button" className="text-link"
              onClick={() => { contactVersion.current++; session.clear().then(() => toast("Данные получателя и черновик очищены")).catch(setError); }}>Очистить сохранённые данные</button>}
          {method !== "PICKUP" && <>
            <Field label="Фамилия и имя получателя" autoComplete="name" required maxLength={200}
              value={draft.fullName} error={fieldErrors.fullName} onChange={e => set("fullName", e.target.value)} />
            <Field label="Населённый пункт" required maxLength={150}
              value={draft.city} error={fieldErrors.city} onChange={e => set("city", e.target.value)} />
            <Field label={method === "EUROPOST" ? "Предпочтительное отделение, если известно" : "Отделение или его адрес"}
              required={method === "BELPOST"} maxLength={350} value={[draft.office, draft.officeAddress].filter(Boolean).join(", ")}
              error={fieldErrors.office} onChange={e => { session.update({ office: e.target.value, officeAddress: "" }); setError(null); }} />
            {method === "BELPOST" && <Field label="Индекс отделения, если известен" inputMode="numeric"
              maxLength={6} value={draft.postalCode} error={fieldErrors.postalCode} onChange={e => set("postalCode", e.target.value)} />}
          </>}
          <details className="cart-comment" open={Boolean(draft.comment) || undefined}>
            <summary>Комментарий магазину</summary>
            <Textarea label="Комментарий, необязательно" maxLength={1000}
            value={draft.comment} onChange={value => set("comment", value)} />
          </details>
          </fieldset>
        </form>}
        <div className="cart-dock">
          {quick && !unavailable && canEdit ? terms : sum}
          {unavailable ? <Button disabled={locked || offline} onClick={() => change(available.map(item => item.id))}>
            Продолжить · {itemCount(available.length)}
          </Button> : <Button disabled={locked || needsReload || offline || !settings?.acceptingOrders || (!guest && !canEdit)}
            onClick={() => { if (!guest || authenticated()) void submit(); }}>
            {busy ? "Подождите…" : guest ? "Перейти к оформлению" : quick ? "Забронировать · " + total :
              pickup ? "Проверить бронь" : "Проверить заявку"}
          </Button>}
        </div>
      </>}
      <div className="cart-tools">{more}
        <button className="text-link" disabled={locked || offline} onClick={() => {
          setUndo(undefined); void check(); refreshSettings().catch(setError);
        }}>Проверить наличие</button>
      </div>
    </>}
    {review && <Sheet title={pickup ? "Проверьте бронь" : "Проверьте заявку"} onClose={() => setReview(false)}>
      <div className="cart-review">
        {reviewVersion !== settings?.version && <p role="alert">Условия изменились. Вернитесь к выбору способа получения.</p>}
        <h3>{pickup ? "Примерка" : methodNames[method]}</h3>
        <p>{pickup ? settings?.address : [draft.fullName, draft.city, draft.office, draft.officeAddress, draft.postalCode].filter(Boolean).join(", ")}</p>
        <p>{draft.phone}</p>
        {draft.comment && <p className="pre-wrap">{draft.comment}</p>}
        {!pickup && <p className="muted">{shippingCostNotice}.</p>}
        {available.map(item => <CartEntry key={item.id} item={item} />)}
        {sum}{terms}
        <Button disabled={locked || offline || unavailable || !settings?.acceptingOrders || reviewVersion !== settings.version} onClick={() => submit(undefined, true)}>
          {pickup ? "Забронировать" : "Отправить заявку"} · {total}
        </Button>
        <Button ghost onClick={() => setReview(false)}>Изменить</Button>
      </div>
    </Sheet>}
    {profile && <Sheet title="Проверьте контакты" onClose={() => setProfile(undefined)}>
      <p>Сохранённые данные изменились на другом устройстве. Выберите данные для этой заявки.</p>
      {contactFields.filter(key => (!pickup || key === "phone") && (draft[key] || profile.recipient?.[key])).map(key =>
        <p key={key}><strong>{contactLabels[key]}</strong><br />
          В форме: {draft[key] || "не указано"}<br />Сохранено: {profile.recipient?.[key] || "не указано"}
        </p>)}
      {!pickup && profile.recipient?.method && profile.recipient.method !== method &&
        <p>Служба доставки отличается. Укажите отделение заново, если выберете сохранённые данные.</p>}
      <Button disabled={busy} onClick={() => applyContacts(true)}>Использовать сохранённые</Button>
      <Button disabled={busy} secondary onClick={() => applyContacts(false)}>Оставить введённые</Button>
    </Sheet>}
    {rules && <Sheet title="Правила магазина" onClose={() => setRules(false)}>
      <StoreDocuments carrier={method} />
    </Sheet>}
    {alternatives && <Sheet title={alternatives.title} onClose={() => setAlternatives(undefined)}>
      <Unavailable item={alternatives} />
    </Sheet>}
  </div>;
}
