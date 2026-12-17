import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  cadence,
  clean,
  defaultFrequency,
  describe,
  fields,
  parseSearch,
  problem,
  type Criteria,
  type SavedSearch,
} from "../shared/search.js";
import { launchUrl } from "../shared/telegram-launch.js";
import { config } from "./config.js";
import { changeSearch, currentMatches, listSearches } from "./searches.js";
import type { TelegramMessage } from "./telegram-messages.js";
import { AppError } from "./errors.js";

type Draft = {
  q: Criteria;
  id?: string;
  version?: number;
  frequency?: SavedSearch["frequency"];
  mode?: "change" | "write";
};
const button = (text: string, callback_data: string) => ({ text, callback_data });
const menu = [button("Найти вещь", "find"), button("Мои поиски", "list")];
const name = (s: SavedSearch) => (s.item_id ? "Освобождение · " + s.title : describe(s.criteria));
const status = (s: SavedSearch) =>
  (s.active ? "Включён" : "На паузе") + " · " + (s.item_id ? "Один раз" : cadence(s.frequency));
const stale = "Эта кнопка устарела. Откройте актуальный список поисков.";

export async function searchDialog(c: PoolClient, user: string, update: number, text = "", data = "") {
  const id = randomUUID();
  const send = async (
    text: string,
    inline_keyboard: TelegramMessage["reply_markup"]["inline_keyboard"] = [menu],
    criteria?: Criteria,
  ) => {
    const reply = { text: text.slice(0, 4050), reply_markup: { inline_keyboard } };
    await c.query(
      "INSERT INTO outbox_events(id,entity_id,entity_version,event_type,recipient_id,message,payload,business_key) VALUES($1,$1,1,'SEARCH_REPLY',$2,'',$3,$4)",
      [id, user, { reply, criteria }, "telegram-update:" + update],
    );
    return id;
  };
  const reset = () => c.query("DELETE FROM search_dialogs WHERE user_id=$1", [user]);
  async function remember(draft: Draft) {
    const nonce = randomUUID();
    await c.query(
      "INSERT INTO search_dialogs(user_id,nonce,draft) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET nonce=$2,draft=$3,expires_at=excluded.expires_at",
      [user, nonce, draft],
    );
    return nonce;
  }
  async function preview(draft: Draft) {
    const q = draft.q;
    const error = problem(q);
    if (error) {
      await remember({ ...draft, mode: "write" });
      return send(error + ". Напишите запрос заново. " + describe(q));
    }
    const count = (await currentMatches(c, q)).length;
    const nonce = await remember({ ...draft, mode: undefined });
    const keyboard: TelegramMessage["reply_markup"]["inline_keyboard"] = [];
    if (count)
      keyboard.push([
        { text: "Посмотреть · " + count, web_app: { url: launchUrl(config.origin, "notice_" + id) } },
      ]);
    keyboard.push(
      [button(draft.id ? "Сохранить изменения" : count ? "Сообщать о новых" : "Да, сообщить", "save:" + nonce)],
      [button("Изменить поиск", "edit:" + nonce)],
    );
    const line = count ? "Сейчас в каталоге — " + count + "." : "Пока таких вещей нет.";
    return send(
      describe(q) +
        "\n" +
        line +
        "\n\nПрислать сюда фото и цену, когда появится подходящая вещь? Это бесплатно 🧡\n" +
        cadence(draft.frequency ?? defaultFrequency(q)),
      keyboard,
      q,
    );
  }
  const [op, key, version] = data.split(":");
  if (op === "find" || text === "/find") {
    await remember({ q: {}, mode: "write" });
    return send(
      "Какую вещь будем отслеживать?\n\nНапишите, например, «бежевый тренч 52» или «синие водолазки». " +
      "Проверим, что есть в магазине, и предложим включить уведомления о новых поступлениях.",
    );
  }
  if (op === "list" || text === "/searches" || op === "end") {
    await reset();
    let all = await listSearches(c, user);
    if (op === "end") {
      const row = (
        await c.query(
          "SELECT payload FROM outbox_events WHERE recipient_id=$1 AND id::text=$2 AND event_type='SEARCH_ALERT' AND state='SENT'",
          [user, key],
        )
      ).rows[0];
      if (!row) return send(stale);
      all = all.filter((s) => row.payload.searches?.includes(s.id));
    }
    const offset = op === "list" && /^\d+$/.test(key) ? Number(key) : 0;
    const page = all.slice(offset, offset + 6);
    const buttons = page.map((s, i) => [
      button(i + 1 + ". " + name(s).slice(0, 44), "show:" + s.id + ":" + s.version),
    ]);
    if (all.length > offset + 6) buttons.push([button("Ещё", "list:" + (offset + 6))]);
    return send(
      !page.length
        ? "Здесь пока нет поисков."
        : (op === "end" ? "Какой поиск завершить?" : "Мои поиски") +
            "\n\n" +
            page.map((s, i) => i + 1 + ". " + name(s) + "\n" + status(s)).join("\n\n"),
      [...buttons, menu],
    );
  }
  if (["show", "modify", "pause", "resume", "delete", "freq"].includes(op)) {
    const s = (await listSearches(c, user)).find((s) => s.id === key && s.version === Number(version));
    if (!s) return send(stale);
    if (op === "modify" && !s.item_id)
      return preview({ q: s.criteria, id: s.id, version: s.version, frequency: s.frequency });
    if (op === "show") {
      const suffix = ":" + s.id + ":" + s.version;
      return send(name(s) + "\n" + status(s), [
        ...(s.item_id
          ? []
          : [
              [button("Изменить поиск", "modify" + suffix)],
              [button(s.frequency === "daily" ? "При появлении" : "Подборка в 18:00", "freq" + suffix)],
            ]),
        [
          button(s.active ? "Пауза" : "Возобновить", (s.active ? "pause" : "resume") + suffix),
          button("Удалить", "delete" + suffix),
        ],
        menu,
      ]);
    }
    try {
      const result = await changeSearch(
        c,
        user,
        {
          version: s.version,
          ...(op === "freq"
            ? { frequency: s.frequency === "instant" ? "daily" : "instant" }
            : { active: op === "resume" }),
        },
        s.id,
        op === "delete",
      );
      return send(op === "delete" ? "Поиск удалён." : name(s) + "\n" + status({ ...s, ...result.search }));
    } catch (e) {
      if (e instanceof AppError) return send(e.message);
      throw e;
    }
  }
  const dialog = (await c.query("SELECT * FROM search_dialogs WHERE user_id=$1 AND expires_at>now()", [user]))
    .rows[0];
  const draft: Draft = dialog?.draft ?? { q: {} };
  if (data) {
    if (!dialog || dialog.nonce !== key) return send(stale);
    if (op === "save" && !draft.mode) {
      await reset();
      try {
        const result = await changeSearch(
          c,
          user,
          { criteria: draft.q, version: draft.version, frequency: draft.frequency ?? defaultFrequency(draft.q) },
          draft.id,
        );
        return send(
          result.duplicate
            ? "Такой поиск уже есть. " + name(result.search) + "\n" + status(result.search)
            : "Готово! " +
                describe(draft.q) +
                "\n" +
                status(result.search) +
                ". Напишу сюда. Отключить можно в «Моих поисках».",
        );
      } catch (e) {
        if (e instanceof AppError) return send(e.message);
        throw e;
      }
    }
    if (op === "edit") {
      const nonce = await remember({ ...draft, mode: "change" });
      const buttons = Object.keys(draft.q).map((k) => [
        button("Убрать · " + fields[k], "drop:" + nonce + ":" + k),
      ]);
      if (/^\d+$/.test(draft.q.sizeLabel?.join()))
        buttons.unshift([
          button("Обхват талии", "waistCircumference:" + nonce),
          button("Ширина по талии", "waist:" + nonce),
        ]);
      return send(
        describe(draft.q) +
          "\nНапишите изменение, например «размер 48» или «чёрный». Остальные условия сохранятся.",
        [...buttons, [button("Переписать фразу", "rewrite:" + nonce)]],
      );
    }
    if (op === "rewrite") {
      await remember({ q: {}, id: draft.id, version: draft.version, mode: "write" });
      return send("Напишите новый запрос.");
    }
    if (draft.mode === "change") {
      if (op === "drop" && Object.hasOwn(fields, version)) delete draft.q[version];
      else if (["waist", "waistCircumference"].includes(op) && draft.q.sizeLabel) {
        draft.q[op] = draft.q.sizeLabel;
        delete draft.q.sizeLabel;
      } else return send(stale);
      return preview(draft);
    }
    return send(stale);
  }
  if (
    !text ||
    text.length > 220 ||
    /(?:\d[ ()+.-]*){9,}|@/.test(text) ||
    text.startsWith("/") ||
    /\?|заказ|заявк|брон|поддерж|адрес|достав|оплат|когда|сколько|работае|возврат|жалоб|телефон|помоги|здравств|спасибо|добрый|почему|можно ли|подскажите|почт|график|статус|магазин|где |как |есть ли|привет|написать|верните|брак|отмен|деньги|покупк|вопрос|можно |оформ|забер|забра|доступн|резерв|нарекан|отлож|отправ|скидк/i.test(
      text,
    )
  )
    return null;
  const q = parseSearch(text);
  const sku = /^[a-zа-я]+-\d[\w-]*$/i.test(text);
  if (!draft.mode && !sku && (!Object.keys(q).some((k) => k !== "text") || /^\d{3,}$/.test(text.trim())))
    return null;
  return preview(draft.mode ? { ...draft, q: clean({ ...draft.q, ...q }) } : { q });
}
