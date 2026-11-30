import { useState } from "react";
import { ApiError, api, command } from "./api";
import { useApp } from "./context";
import { openTelegram, tg } from "./telegram";
import { Button, useLoad } from "./ui";

type Preference = {
  allowBot: boolean;
  channel: "unknown" | "available" | "blocked";
  decided: boolean;
  firstOrderId: string | null;
  botUsername: string | null;
};
const endpoint = "/me/contact-preference";
const blocked = "Уведомления недоступны. Разблокируйте бота в Telegram и включите их снова.";
const unsupported = "Откройте чат с ботом и нажмите «Старт», чтобы он мог присылать сообщения. Затем вернитесь к настройкам уведомлений.";

export function BotNotifications({ firstOrderId }: { firstOrderId?: string }) {
  const { user, toast } = useApp();
  const { data, setData, reload, error } = useLoad<Preference>(user ? endpoint : null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [showChat, setShowChat] = useState(false);
  const prompt = Boolean(firstOrderId);
  if (prompt && (!data || data.decided || data.allowBot || data.firstOrderId !== firstOrderId)) return null;
  const save = async (body: { allowBot: boolean } | { dismiss: true }) => {
    await command(endpoint, body, "PATCH");
    if (data) setData({
      ...data, decided: true, allowBot: "allowBot" in body ? body.allowBot : data.allowBot,
      channel: "allowBot" in body && body.allowBot ? "available" : data.channel,
    });
    reload();
  };
  const enable = async () => {
    if (!data) return;
    setBusy(true);
    setFeedback("");
    setShowChat(false);
    try {
      let nativeGrant = false;
      const channel = data.channel === "available" ? data.channel : (await api<Preference>(endpoint)).channel;
      if (channel !== "available") {
        const app = tg();
        if (channel === "blocked") {
          setFeedback(blocked);
          setShowChat(true);
          reload();
          return;
        }
        if (!app?.requestWriteAccess || app.isVersionAtLeast?.("6.9") === false) {
          setFeedback(unsupported);
          setShowChat(true);
          return;
        }
        nativeGrant = await new Promise<boolean>((resolve, reject) => {
          try { app.requestWriteAccess?.(resolve); } catch (e) { reject(e); }
        });
        if (!nativeGrant) {
          if (prompt) await save({ dismiss: true });
          toast("Статусы заявок доступны в магазине.");
          return;
        }
      }
      for (let attempt = 0; ; attempt++) {
        try {
          await save({ allowBot: true });
          break;
        } catch (e) {
          // The webhook can arrive shortly after the native callback.
          if (!nativeGrant || attempt >= 5 || !(e instanceof ApiError) || e.code !== "BOT_ACCESS_PENDING") throw e;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      toast("Уведомления включены.");
    } catch (e) {
      const unavailable = e instanceof ApiError && e.code === "BOT_BLOCKED";
      setFeedback(unavailable ? blocked : "Не удалось сохранить настройки. Попробуйте ещё раз.");
      setShowChat(unavailable);
      reload();
    } finally {
      setBusy(false);
    }
  };
  const disable = async (dismiss: boolean) => {
    setBusy(true);
    setFeedback("");
    try {
      await save(dismiss ? { dismiss: true } : { allowBot: false });
      if (!dismiss) toast("Уведомления выключены. Статусы заявок доступны в магазине.");
    } catch {
      setFeedback("Не удалось сохранить настройки. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  };
  if (!user) return null;
  return (
    <section className={prompt ? "notice" : "detail-section"}>
      {prompt && <h2>Уведомления в Telegram</h2>}
      <p>{prompt
        ? "Сообщим, когда вещи будут готовы к выдаче или посылка будет отправлена."
        : "Сообщаем только об изменениях ваших заявок. Без рекламных рассылок."}</p>
      {!prompt && data && <p><strong>{data.channel === "blocked" ? "Недоступны в Telegram" : data.allowBot ? "Включены" : "Выключены"}</strong></p>}
      {data?.channel === "blocked" && !feedback && <p>{blocked}</p>}
      {feedback && <p role="status">{feedback}</p>}
      {Boolean(error) && <p role="alert">Не удалось загрузить настройки уведомлений.</p>}
      <div className="button-stack">
        {data?.allowBot && data.channel !== "blocked" ? (
          <Button secondary disabled={busy} onClick={() => void disable(false)}>Выключить уведомления</Button>
        ) : (
          <Button secondary disabled={busy || !data} onClick={() => void enable()}>Включить уведомления</Button>
        )}
        {(showChat || data?.channel === "blocked") && data?.botUsername && (
          <Button secondary disabled={busy} onClick={() => openTelegram(data.botUsername!)}>Открыть чат с ботом</Button>
        )}
        {data?.allowBot && data.channel === "blocked" && (
          <Button ghost disabled={busy} onClick={() => void disable(false)}>Выключить уведомления</Button>
        )}
        {prompt && <Button ghost disabled={busy} onClick={() => void disable(true)}>Не сейчас</Button>}
        {Boolean(error) && <Button secondary onClick={reload}>Повторить</Button>}
      </div>
    </section>
  );
}
