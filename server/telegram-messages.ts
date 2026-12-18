import { unavailableMessage } from "../shared/packing.js";
import { launchUrl, telegramUsername } from "../shared/telegram-launch.js";

export const botProfile = {
  name: "Лучок",
  short_description: "Магазин вещей в Минске. Выбирайте вещи, бронируйте на примерку или оформляйте доставку.",
  description: "Выбирайте одежду и аксессуары в «Лучке». Забронируйте вещи, чтобы примерить их в магазине, или оформите доставку в отделение почты. Здесь будем сообщать об изменениях ваших заявок, если вы включите уведомления.",
};
export const botCommands = [
  { command: "start", description: "Открыть меню магазина" },
  { command: "orders", description: "Мои заявки" },
  { command: "support", description: "Написать магазину" },
  { command: "notifications", description: "Уведомления в Telegram" },
  { command: "find", description: "Найти вещь" },
  { command: "searches", description: "Мои поиски" },
  { command: "help", description: "Помощь" },
] as const;

type Button = { text: string } & ({ web_app: { url: string } } | { url: string } | { callback_data:string });
export type TelegramMessage = {
  text: string;
  parse_mode?: "HTML";
  reply_markup: { inline_keyboard: Button[][] };
  photo_file_id?: string;
};
export type ReplyKind = "WELCOME_FIRST" | "WELCOME_RETURN" | "HELP" | "ORDERS" | "SUPPORT" | "NOTIFICATIONS" | "AUTO";
export type EventContext = {
  variant?: string;
  deadline?: string | Date;
  shipmentId?: string;
  returnId?: string;
  eventInstance?: string;
  businessKey?: string;
};
type OrderMessage = EventContext & {
  type: string;
  orderId: string;
  number: string;
  method: string;
};
type Destination = "catalog" | "orders" | "order" | "pickup" | "changes" | "tracking" | "return" | "support" | "about" | "events";
const buttonText: Record<Destination, string> = {
  catalog: "Открыть магазин", orders: "Мои заявки", order: "Моя заявка",
  pickup: "Как забрать", changes: "Проверить изменения", tracking: "Отследить посылку",
  return: "Моя заявка", support: "Написать магазину", about: "О магазине и условиях покупки",
  events: "Уведомления в Telegram",
};
const addresslessSupport = "Контакт магазина пока не указан. Адрес и график работы есть в магазине.";
const minsk = "Europe/Minsk";

export function minskDeadline(value: string | Date | undefined, now = new Date()) {
  if (!value) return null;
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return null;
  const year = new Intl.DateTimeFormat("ru", { timeZone: minsk, year: "numeric" });
  const date = new Intl.DateTimeFormat("ru", {
    timeZone: minsk, day: "numeric", month: "long",
    ...(year.format(at) !== year.format(now) ? { year: "numeric" } : {}),
  });
  const time = new Intl.DateTimeFormat("ru", { timeZone: minsk, hour: "2-digit", minute: "2-digit" });
  return `${date.format(at).replace(/\s*г\.$/, "")}, ${time.format(at)}`;
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
const methodName: Record<string, string> = { PICKUP: "Самовывоз", BELPOST: "Белпочта", EUROPOST: "Европочта" };
const carrierName: Record<string, string> = { BELPOST: "Белпочтой", EUROPOST: "Европочтой" };
const issueSummary = new Map(Object.entries({
  VERIFY_OVERDUE: "Просрочена проверка заявки.",
  DISPATCH_OVERDUE: "Просрочена передача посылки перевозчику.",
  HANDOVER_STALE: "Нужно завершить выдачу или уточнить её результат.",
  TRACKING_STALE: "Нужно проверить актуальный статус посылки.",
  COUNTER_STALE: "Нужно уточнить результат операции на кассе.",
  QUALITY_CHECK: "Требуется проверка вещи.",
  CHANGE_REQUEST: "Покупатель запросил изменение или отмену заявки.",
  WORKER_LAG: "Планировщик работал с задержкой.",
  CARRIER_PROBLEM: "Нужно уточнить проблему с доставкой.",
}));

export function telegramMessages(origin: string, bot: string, contact?: string) {
  const support = telegramUsername(contact);
  const hasSupport = Boolean(support && telegramUsername(bot) && support.toLowerCase() !== telegramUsername(bot)?.toLowerCase());
  const web = (text: string, target: string): Button => ({ text, web_app: { url: launchUrl(origin, target) } });
  const button = (name: Destination, id?: string): Button => {
    if (name === "support" && hasSupport) return { text: buttonText.support, url: `https://t.me/${support}` };
    return web(buttonText[name], id ? `${name}_${id}` : name);
  };
  const find = [{text:"Найти вещь",callback_data:"find"},{text:"Мои поиски",callback_data:"list"}];
  const hint = "\n\nНе нашли нужную вещь? Включите отслеживание, и мы пришлём фото и цену, когда она появится.";
  const welcomeMenu: Button[][] = [
    [web("🛍 Магазин", "catalog"), { text: "🔔 Отслеживать", callback_data: "find" }],
    [web("📍 Где мы", "about"), { ...button("support"), text: "💬 Написать нам" }],
  ];
  const menu = [[button("catalog")], [button("orders"), button("support")],find];
  const message = (text: string, inline_keyboard: Button[][]): TelegramMessage => ({ text, reply_markup: { inline_keyboard } });
  return {
    reply(kind: ReplyKind, photo?: string): TelegramMessage {
      switch (kind) {
        case "WELCOME_FIRST":
        case "WELCOME_RETURN": {
          const photo_file_id = photo || new URL("/luchok-welcome.jpg", origin).href;
          if (kind === "WELCOME_RETURN") {
            return {
              ...message("С возвращением в «Лучок» 🧡" + hint, [
                ...welcomeMenu, [button("orders"), { text: "Мои поиски", callback_data: "list" }],
              ]),
              photo_file_id,
            };
          }
          return {
            ...message([
              "<b>Привет из «Лучка» 🧡</b>",
              "Мы — секонд-хенд в Минске. У большинства вещей один экземпляр. Если их несколько, остаток указан в карточке.",
              "Бронируйте вещи бесплатно и примеряйте в магазине. По Беларуси отправляем почтой.",
              "<b>Не нашли то, что искали?</b>",
              "Расскажите нам, какая вещь вам нужна, и включите отслеживание.",
              "Как только она появится в магазине, мы пришлём вам уведомление с фотографией и ценой. Это бесплатно!",
            ].join("\n\n"), welcomeMenu),
            parse_mode: "HTML",
            photo_file_id,
          };
        }
        case "HELP":
          return hasSupport
            ? message("Вы можете открыть магазин, посмотреть свои заявки или написать нам. Бот присылает уведомления, а на вопросы отвечает сотрудник магазина."+hint, menu)
            : message(`Вы можете открыть магазин и посмотреть свои заявки. Бот присылает уведомления.\n\n${addresslessSupport}`+hint, [[button("catalog")], [button("orders"), button("about")],find]);
        case "ORDERS": return message("Все ваши заявки находятся в магазине.", [[button("orders")]]);
        case "SUPPORT":
          return hasSupport
            ? message("Напишите магазину. Если вопрос по заявке, укажите её номер.", [[button("support")]])
            : message(addresslessSupport, [[button("about")]]);
        case "NOTIFICATIONS": return message("Уведомления о заявках можно включить или выключить в магазине.", [[button("events")]]);
        case "AUTO":
          return message(hasSupport
            ? "Здесь приходят уведомления по заявкам. Чтобы задать вопрос, напишите магазину."
            : `Здесь приходят уведомления по заявкам.\n\n${addresslessSupport}`, [[button(hasSupport ? "support" : "about")], [button("catalog")]]);
      }
    },
    ownerOrder(id: string, number: string, count: number, method: string) {
      if (!/^\d+$/.test(number) || count < 1 || !Object.hasOwn(methodName, method)) return null;
      return { ...message(`<b>Новая заявка №${number}</b>\n\nВещей: ${count}\nПолучение: ${methodName[method]}`, [[web("Открыть заявку", `staff_order_${id}`)]]), parse_mode: "HTML" as const };
    },
    ownerIssue(kind: string) {
      if (kind === "NOTIFICATION_FAILED") return null;
      return { ...message(`<b>Требуется внимание</b>\n\n${issueSummary.get(kind) ?? "Есть задача, требующая проверки в панели управления."}`, [[web("Открыть проблемы", "staff_issues")]]), parse_mode: "HTML" as const };
    },
    order({ type, orderId, number, method, variant, deadline }: OrderMessage): TelegramMessage | null {
      if (!/^\d+$/.test(number)) return null;
      const date = minskDeadline(deadline);
      const card = (title: string, body: string, ...targets: Destination[]): TelegramMessage => ({
        ...message(`<b>${escapeHtml(title)}</b>\nЗаявка №${number}\n\n${escapeHtml(body)}`,
          targets.map(target => [button(target, ["order", "pickup", "changes", "tracking", "return"].includes(target) ? orderId : undefined)])),
        parse_mode: "HTML",
      });
      if (type.startsWith("PICKUP_REMINDER")) return date ? card("Напоминание о брони", `Забрать вещи можно до ${date}.`, "pickup") : null;
      switch (type) {
        case "ORDER_CREATED": return card("Заявка получена", "Получили вашу заявку. Проверяем наличие вещей.", "order");
        case "VERIFY_OVERDUE": return card("Проверка задерживается", "Нужно немного больше времени, чтобы проверить вещи. Сообщим, когда закончим.", "order");
        case "READY": return date ? card("Вещи готовы к выдаче", `Вещи можно забрать до ${date}. В магазине можно их примерить.`, "pickup") : null;
        case "PREPARING": return card("Ожидает отправки", "Вещи проверены. Готовим посылку к отправке.", "order");
        case "CHANGE_PROPOSED":
          if (!date) return card("Предложены изменения", "Проверьте изменения в заявке и укажите своё решение.", "changes");
          return variant === "missing"
            ? card("Не все вещи найдены", `Не все вещи из вашей заявки удалось найти. Проверьте изменения и ответьте до ${date}.`, "changes")
            : card("Предложены изменения", `Магазин предложил изменения по вашей заявке. Проверьте их и ответьте до ${date}.`, "changes");
        case "CHANGE_RESOLVED":
          if (variant === "approved") return card("Изменения приняты", "Внесли изменения в вашу заявку.", "order");
          if (variant === "cancel_denied") return card("Заявка остаётся активной", "Магазин рассмотрел запрос. Отмена не подтверждена.", "order", "support");
          if (variant === "denied") return card("Не удалось внести изменения", "Запрошенные изменения не внесены. Если остались вопросы, напишите магазину.", "order", "support");
          return card("Запрос рассмотрен", "Результат доступен в заявке. Если остались вопросы, напишите магазину.", "order");
        case "CANCEL_REQUESTED": return card("Запрос на отмену получен", "Передали запрос сотруднику. Пока отмена не подтверждена, заявка остаётся активной.", "order");
        case "CANCELLED":
          if (variant === "unavailable") return card("Вещей нет в наличии", unavailableMessage(number), "catalog");
          if (variant === "buyer_partial") return null;
          return variant === "full"
            ? card("Заявка отменена", "Ваша заявка отменена.", "catalog")
            : card("Состав заявки изменён", variant === "staff_partial" ? "Часть вещей убрана из заявки. Проверьте актуальный состав." : "Проверьте актуальный состав.", "order");
        case "ORDER_EXPIRED":
          if (variant === "checking") return card("Заявка отменена", "Не успели проверить вещи в установленный срок. Заявка отменена.", "catalog");
          if (variant === "proposal") return card("Заявка отменена", "Срок ответа на предложенные изменения истёк. Заявка отменена.", "catalog");
          if (variant === "pickup") return card("Срок брони истёк", "Срок, до которого можно было забрать вещи, истёк. Бронь больше не действует.", "catalog");
          return card("Срок заявки истёк", "Заявка больше не действует.", "catalog");
        case "CALENDAR_CHANGED":
          if (!date) return null;
          if (variant === "pickup") return card("Срок брони изменён", `Забрать вещи можно до ${date}.`, "pickup");
          if (variant === "dispatch") return card("Срок отправки изменён", `Планируем передать посылку перевозчику до ${date}.`, "order");
          return null;
        case "HANDED_OVER": return variant === "accepted" ? card("Вещи получены", "Спасибо за покупку в «Лучке».", "catalog") : null;
        case "SHIPMENT_ACCEPTED": return card("Посылка отправлена", `Передали посылку ${carrierName[method] ?? "перевозчику"}.`, "tracking", "order");
        case "AT_OFFICE": return card("Посылка в отделении", "Посылка прибыла в отделение. Срок получения уточните у перевозчика.", "tracking");
        case "DELIVERED":
          if (variant === "partial") return card("Посылка получена частично", "Часть вещей получена, остальные возвращаются в магазин.", "order");
          if (variant === "returning") return card("Посылка возвращается", "Посылка возвращается в магазин.", "order");
          return variant === "received" ? card("Посылка получена", "Спасибо за покупку в «Лучке».", "catalog") : null;
        case "CARRIER_PROBLEM": return card("Проблема с доставкой", "Уточняем информацию у перевозчика.", "order", "support");
        case "SHIPMENT_CORRECTED": return card("Уточнение по отправке", "Посылка ещё не передана перевозчику. Сообщим, когда её отправим.", "order");
        case "RETURN_OPENED": return card("Запрос на возврат получен", "Рассмотрим запрос и уточним дальнейшие действия.", "return");
        case "RETURN_REQUESTED": return card("Запрошен возврат посылки", "Запросили возврат у перевозчика. Посылка пока у него.", "return");
        case "RETURN_IN_TRANSIT": return card("Посылка возвращается", "Посылка возвращается в магазин.", "return");
        case "RETURN_RECEIVED": {
          const body = variant === "inspected" ? "Получили и осмотрели возвращённые вещи." :
            variant === "carrier" ? "Получили возвращённые вещи. Проверяем их состояние." :
              variant === "buyer" ? "Получили вещи для рассмотрения вашего возврата." : "Получили возвращённые вещи.";
          return card("Возврат получен", body, "return");
        }
        case "RETURN_RESOLVED": return card("Возврат рассмотрен", "Приняли решение по вашему возврату. Напишите магазину, чтобы уточнить детали.", "support", "return");
        default: return null;
      }
    },
  };
}
