import { useState } from "react";
import { useApp } from "./context";
import { Button, Copy, Field } from "./ui";
import { storeHours } from "../shared/store-hours";
import { openTelegram } from "./telegram";

export default function Support() {
  const { settings, go, demo } = useApp();
  const hours = settings?.calendar && storeHours(settings.calendar);
  const [orderNumber, setOrderNumber] = useState("");
  return (
    <div className="page narrow">
      <h1>Связаться с магазином</h1>
      <p className="lead">Поможем с вещами, получением и возвратом.</p>
      <section className="detail-section">
        <h2>Переписка в Telegram</h2>
        {settings?.telegramUsername && !demo ? (
          <>
            <p>Откроется личный чат с магазином. Если вопрос по заявке, укажите её номер.</p>
            <p className="muted">
              @{settings.telegramUsername.replace(/^@/, "")}
            </p>
            <Button onClick={() => openTelegram(settings.telegramUsername)}>
              Открыть чат магазина
            </Button>
          </>
        ) : (
          <>
            <p>Контакт магазина пока не указан.</p>
            {settings?.address && <p>{settings.address}</p>}
            {hours && <p>{hours.schedule} · {hours.status}</p>}
            <Button secondary onClick={() => go("/about")}>О магазине и условиях покупки</Button>
          </>
        )}
      </section>
      {!demo && <Field
        label="Номер обращения, если есть"
        value={orderNumber}
        onChange={(e) => setOrderNumber(e.target.value)}
      />
      }
      {orderNumber && <Copy value={orderNumber} label="Скопировать номер" />}
      {!demo && settings?.phone && settings.phoneIsTest === false && settings.phone.replace(/\D/g, "") !== "375337777777" && (
        <a className="button secondary" href={`tel:${settings.phone}`}>
          Позвонить {settings.phone}
        </a>
      )}
      <section className="detail-section">
        <h2>Возврат товара</h2>
        <p>
          Свяжитесь с магазином для согласования передачи вещи и рассмотрения
          требования. Правила и предусмотренные способы официального обращения
          указаны в документах продавца.
        </p>
        <Button ghost onClick={() => go("/about")}>
          Открыть документы магазина
        </Button>
      </section>
    </div>
  );
}
