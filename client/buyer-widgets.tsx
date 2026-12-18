import { useState } from "react";
import { useApp } from "./context";
import { Button, Copy, Sheet, Textarea } from "./ui";
import { openTelegramDraft, tg } from "./telegram";

export function ShopQuestion({ initial, onClose }: { initial: string; onClose: () => void }) {
  const { settings, demo, go } = useApp();
  const [message, setMessage] = useState(initial);
  const contact = !demo && settings?.telegramUsername;
  return <Sheet title="Связаться с магазином" onClose={onClose}>
    <div className="form-stack">
      <Textarea label="Ваш вопрос" value={message} onChange={setMessage} maxLength={1000} />
      <p className="muted">Можно изменить текст. Сообщение отправите сами в чате.</p>
      {contact ? <Button disabled={!message.trim()} onClick={() => openTelegramDraft(contact, message)}>Открыть чат в Telegram</Button>
        : <Button secondary onClick={() => go("/support")}>Контакты магазина</Button>}
      {message.trim() && <Copy label="Скопировать вопрос" value={message} />}
    </div>
  </Sheet>;
}

export function Defect({ item, expanded = false }: { item: { hasDefect?: boolean; defectDescription?: string }; expanded?: boolean }) {
  return item.hasDefect ? <details className="defect-notice" open={expanded || undefined}><summary>Есть дефект</summary><p className="pre-wrap">{item.defectDescription}</p></details> : null;
}

export function MapLink({ address }: { address?: string }) {
  if (!address?.trim()) return null;
  const url = `https://yandex.by/maps/?text=${encodeURIComponent(address)}`;
  return <a className="text-link map-link" href={url} target="_blank" rel="noopener noreferrer" onClick={e => { if (tg()?.openLink) { e.preventDefault(); tg()?.openLink?.(url); } }}>Как добраться ↗</a>;
}
