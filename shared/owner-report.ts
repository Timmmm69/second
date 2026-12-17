export const channels = {
  PICKUP: "С примеркой",
  COUNTER: "Без брони",
  BELPOST: "Белпочта",
  EUROPOST: "Европочта",
};
export const sources: Record<string, string> = {
  unmarked: "Без метки",
  telegram_new_arrivals: "Telegram · новинки",
  telegram_minsk_mir: "Telegram · Минск Мир",
  instagram_profile: "Instagram",
  shop_qr: "QR в магазине",
};
export interface Sale {
  operation: string;
  hour: number;
  item: string;
  method: keyof typeof channels;
  day: string;
  price: number | null;
  actual: number | null;
  amount: number | null;
  cost: number | null;
  source: string | null;
  returned: string | null;
}
export interface Product {
  id: string;
  title: string;
  sku: string;
  category: string;
  size: string;
  brand: string;
  batch: string | null;
  cost: number | null;
  photo: string | null;
  price: number;
  available: boolean;
  quantity?: number | null;
  published: string | null;
  requests: number;
  views: number;
  adds: number;
}
export interface Ticket {
  id: string;
  number: string;
  method: keyof typeof channels;
  day: string;
  hour: number;
  status: string;
  processing: number | null;
  source: string | null;
  outcome: string | null;
  picked: number;
  fitting: number;
  expired: boolean;
}
export type Expense = { id: string; day: string; label: string; amount: number };
export type Campaign = { code: string; name: string };
export interface Financials {
  count: number;
  value: number;
  checks: number;
  missing: number;
  unknownCosts: number;
  confirmed: number;
  refunds: number;
  expenses: number;
  profit: number | null;
  average: number | null;
}
export interface Report {
  days: number;
  firstDay: string;
  lastDay: string;
  today: string;
  digest: boolean;
  canNotify: boolean;
  sales: Sale[];
  refunds: Sale[];
  products: Product[];
  tickets: Ticket[];
  expenses: Expense[];
  totals: Financials;
  previous: Financials;
  previousOrders: number;
  customers: { first: number; returning: number; repeat: number; purchases: number; people: number };
  staff: { name: string; checks: number; pickups: number; counter: number; shipped: number }[];
  overdue: { id: string; number: string }[];
  sources: Record<string, number>;
  steps: Record<string, number>;
  finished: number;
  batches: { label: string; sold: number; total: number; available: number }[];
  campaigns: Campaign[];
  traffic: { source: string; visits: number; sent: number }[];
  searches: {
    active: number;
    popular: string[];
    sent: number;
    opened: number;
    requests: number;
    demand: { label: string; people: number }[];
  };
  pickupItems: number;
  deliveredItems: number;
  receivedReturnItems: number;
  verifiedOrders: number;
  buyers: number;
  orders: number;
  handedOverMinor: number;
}

export function financials(sales: Sale[], refunds: Sale[], expenses: Expense[]): Financials {
  const checks = new Set(sales.map((s) => s.operation)).size;
  const sum = (rows: Sale[]) => rows.reduce((n, s) => n + (s.amount ?? 0), 0);
  const costs = (rows: Sale[]) => rows.reduce((n, s) => n + (s.cost ?? 0), 0);
  const all = [...sales, ...refunds];
  const missing = all.filter((s) => s.amount === null).length;
  const unknownCosts = all.filter((s) => s.cost === null).length;
  const paid = expenses.reduce((n, e) => n + e.amount, 0);
  const value = sum(sales);
  return {
    count: sales.length,
    value,
    checks,
    missing,
    unknownCosts,
    confirmed: sales.filter((s) => s.actual !== null).length,
    refunds: sum(refunds),
    expenses: paid,
    average: checks && !sales.some((s) => s.amount === null) ? Math.round(value / checks) : null,
    profit: unknownCosts || missing ? null : value - sum(refunds) - costs(sales) + costs(refunds) - paid,
  };
}

export function groupByLabel<T>(rows: T[], name: (r: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = name(row) || "Не указано";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}
export function ageAt(p: Product, day: string) {
  return p.published && p.published <= day
    ? Math.round((Date.parse(day) - Date.parse(p.published)) / 86400000)
    : null;
}
