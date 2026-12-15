import writeXlsxFile from "write-excel-file/browser";
import { channels, sources, type Report } from "../shared/owner-report";

type Field = string | number | null;
function sheet(name: string, headings: string[], rows: Field[][]) {
  return {
    sheet: name,
    stickyRowsCount: 1,
    columns: headings.map((h) => ({ width: Math.max(18, h.length + 3) })),
    data: [
      headings.map((value) => ({ value, fontWeight: "bold" as const, backgroundColor: "#FFE4EA" })),
      ...rows.map((row) =>
        row.map((value) =>
          value === null
            ? null
            : typeof value === "number"
              ? { type: Number, value }
              : { type: String, value },
        ),
      ),
    ],
  };
}
export function workbook(d: Report) {
  const products = new Map(d.products.map((p) => [p.id, p]));
  const money = (n: number | null) => (n === null ? null : n / 100);
  const source = (id: string | null) =>
    !id ? "Нет данных" : (sources[id] ?? d.campaigns.find((c) => c.code === id)?.name ?? "Другая");
  return writeXlsxFile([
    sheet(
      "Обзор",
      ["Показатель", "Значение"],
      [
        ["С", d.firstDay],
        ["По", d.lastDay],
        ["Продано вещей", d.totals.count],
        ["Чеков", d.totals.checks],
        ["Сумма известных цен, BYN", money(d.totals.value)],
        ["По чеку подтверждено вещей", d.totals.confirmed],
        ["Нет цены, строк", d.totals.missing],
        ["Средний чек, BYN", money(d.totals.average)],
        ["Возврат после продажи, BYN", money(d.totals.refunds)],
        ["Расходы, BYN", money(d.totals.expenses)],
        ["Расчётная прибыль, BYN", money(d.totals.profit)],
        ["Заявок", d.orders],
        ["Покупателей впервые", d.customers.first],
        ["Вернулись за покупкой", d.customers.returning],
        ["Визиты с согласием", d.steps.shop_opened ?? 0],
      ],
    ),
    sheet(
      "Продажи",
      [
        "Дата",
        "Канал",
        "Артикул",
        "Вещь",
        "Цена, BYN",
        "По чеку, BYN",
        "Закупка, BYN",
        "Источник",
        "Операция",
      ],
      d.sales.map((s) => [
        s.day,
        channels[s.method],
        products.get(s.item)?.sku ?? "",
        products.get(s.item)?.title ?? "",
        money(s.amount),
        money(s.actual),
        money(s.cost),
        source(s.source),
        s.operation,
      ]),
    ),
    sheet(
      "Возвраты после продажи",
      ["Дата", "Артикул", "Цена, BYN", "Операция"],
      d.refunds.map((s) => [s.returned, products.get(s.item)?.sku ?? "", money(s.amount), s.operation]),
    ),
    sheet(
      "Ассортимент",
      [
        "Артикул",
        "Название",
        "Категория",
        "Бренд",
        "Размер",
        "Партия",
        "Публикация",
        "Доступна сейчас",
        "Просмотры",
        "Корзины",
        "Заявки",
        "Цена, BYN",
        "Закупка, BYN",
      ],
      d.products.map((p) => [
        p.sku,
        p.title,
        p.category,
        p.brand,
        p.size,
        p.batch,
        p.published,
        p.available ? "Да" : "Нет",
        p.views,
        p.adds,
        p.requests,
        money(p.price),
        money(p.cost),
      ]),
    ),
    sheet(
      "Завозы сейчас",
      ["Завоз", "Вещей", "Продано", "Доступно"],
      d.batches.map((b) => [b.label, b.total, b.sold, b.available]),
    ),
    sheet(
      "Заявки",
      ["Номер", "Дата", "Час", "Способ", "Статус", "Итог", "Выдано", "Минут до проверки", "Источник"],
      d.tickets.map((t) => [
        t.number,
        t.day,
        t.hour,
        channels[t.method],
        t.status,
        t.outcome,
        t.picked,
        t.processing,
        source(t.source),
      ]),
    ),
    sheet(
      "Спрос сейчас",
      ["Поиск без совпадений", "Покупателей"],
      d.searches.demand.map((g) => [g.label, g.people]),
    ),
    sheet(
      "Источники",
      ["Канал", "Визиты", "Визиты с заявкой"],
      d.traffic.map((t) => [source(t.source), t.visits, t.sent]),
    ),
    sheet(
      "Расходы",
      ["Дата", "Статья", "BYN"],
      d.expenses.map((e) => [e.day, e.label, e.amount / 100]),
    ),
    sheet(
      "Команда",
      ["Сотрудник", "Проверки", "Примерки", "Чеки без брони", "Отправки"],
      d.staff.map((s) => [s.name, s.checks, s.pickups, s.counter, s.shipped]),
    ),
  ]);
}
