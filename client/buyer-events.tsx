import { useState } from "react";
import { command } from "./api";
import { useApp } from "./context";
import { Button, Empty, ErrorBox, Icon, Loading, useLoad } from "./ui";
import { date, statusNames, type Event } from "./types";
import { BotNotifications } from "./bot-notifications";

export default function Events() {
  const { user, go, toast, refreshEvents } = useApp();
  const { data, error, loading, reload } = useLoad<{ events: Event[] }>(
    user ? "/me/events" : null,
  );
  const [actionError, setError] = useState<unknown>(null);
  return (
    <div className="page narrow">
      <h1>Уведомления в Telegram</h1>
      <BotNotifications />
      <ErrorBox error={error || actionError} retry={reload} />
      {loading ? (
        <Loading />
      ) : !data?.events.length ? (
        <Empty title="Пока нет новых событий">
          После оформления здесь появятся изменения статусов.
        </Empty>
      ) : (
        <div className="event-list">
          {data.events.map((event) => (
            <button
              key={event.id}
              className={`event-row ${!event.readAt ? "unread" : ""}`}
              onClick={() => {
                command(`/me/events/${event.id}/read`)
                  .then(() => {
                    refreshEvents();
                    reload();
                    if (event.orderId) go(`/orders/${event.orderId}`);
                  })
                  .catch(setError);
              }}
            >
              <span>
                <strong>
                  {event.message || statusNames[event.type] || event.type}
                </strong>
                <small>{date(event.createdAt)}</small>
              </span>
              <Icon name="next" size={18} />
            </button>
          ))}
        </div>
      )}
      {user && (
        <>
          <section className="detail-section">
            <h2>Мои данные</h2>
            <p>
              Запрос на удаление рассмотрит владелец с учётом незавершённых
              обращений и необходимых сроков хранения.
            </p>
            <Button
              secondary
              onClick={() => {
                if (
                  window.confirm(
                    "Отправить запрос на удаление ваших персональных данных?",
                  )
                )
                  command("/me/deletion-request")
                    .then(() => toast("Запрос на удаление передан владельцу"))
                    .catch(setError);
              }}
            >
              Запросить удаление данных
            </Button>
          </section>
        </>
      )}
    </div>
  );
}
