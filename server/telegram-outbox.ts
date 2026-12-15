import { alertMessage } from "./search-delivery.js";
import type { TelegramMessage } from "./telegram-messages.js";
import type { PoolClient } from "pg";
import { atLocal, hoursFor, localDate, type Calendar } from "./calendar.js";
import { config } from "./config.js";
import { telegramMessages, type EventContext, type ReplyKind } from "./telegram-messages.js";
import { launchPath } from "../shared/telegram-launch.js";

export type OutgoingEvent = {
  id: string;
  entity_id: string;
  entity_version: number;
  event_type: string;
  recipient_id: string;
  recipient_role: string;
  telegram_id: string;
  allow_bot: boolean;
  bot_channel: string;
  bot_channel_update_id: string | null;
  created_at: Date;
  attempts: number;
  payload: EventContext & { templateVersion?: number; orderId?: string };
};

export function pickupReminderDue(deadline: Date, at: Date, calendar: Calendar) {
  const day = localDate(at);
  if (day !== localDate(deadline) || deadline.getTime() - at.getTime() < 7_200_000) return false;
  const hours = hoursFor(day, calendar);
  return !!hours && at >= atLocal(day, hours[0] < "09:00" ? "09:00" : hours[0]) && at < atLocal(day, "21:00");
}

const replyKinds: ReadonlySet<string> = new Set<ReplyKind>([
  "WELCOME_FIRST", "WELCOME_RETURN", "HELP", "ORDERS", "SUPPORT", "NOTIFICATIONS", "AUTO",
]);
const hidden = new Set(["CHANGE_ACCEPTED", "CHANGE_REQUESTED", "SHIPMENT_REGISTERED", "IN_TRANSIT", "DISPATCH_OVERDUE", "TRACKING_STALE", "HANDOVER"]);
const terminal = new Set(["CANCELLED", "EXPIRED", "FULFILLED", "RETURNED", "CLOSED"]);
const orderTypes = new Set([
  "ORDER_CREATED", "VERIFY_OVERDUE", "READY", "PREPARING", "CHANGE_PROPOSED", "CHANGE_RESOLVED",
  "CANCEL_REQUESTED", "CANCELLED", "ORDER_EXPIRED", "CALENDAR_CHANGED", "HANDED_OVER",
  "SHIPMENT_ACCEPTED", "AT_OFFICE", "CARRIER_PROBLEM", "SHIPMENT_CORRECTED",
  "DELIVERED", "RETURN_REQUESTED", "RETURN_IN_TRANSIT", "RETURN_OPENED", "RETURN_RECEIVED", "RETURN_RESOLVED",
]);

export async function outboxMessage(c: PoolClient, row: OutgoingEvent) {
  const type = row.event_type;
  const payload = row.payload ?? {};
  const reminder = type.startsWith("PICKUP_REMINDER_");
  const reply = type.startsWith("BOT_REPLY_");
  const owner = ["OWNER_ISSUE", "OWNER_ORDER_REQUEST", "SHIPMENT_REQUEST"].includes(type);
  let orderId: string | null = null;
  const skip = (reason: string) => ({ reason, orderId, message: null });
  if (payload.templateVersion !== undefined && payload.templateVersion !== 1) return skip("UNKNOWN_TEMPLATE_VERSION");
  if (hidden.has(type) || payload.variant === "buyer_partial" || type === "CALENDAR_CHANGED" && payload.variant === "checking")
    return skip("APP_ONLY");
  if (row.bot_channel === "blocked") return skip("BOT_BLOCKED");
  if(type==="SEARCH_REPLY" || type==="SEARCH_ALERT") {
    if(row.bot_channel!=="available") return skip("BOT_BLOCKED");
    const message=type==="SEARCH_REPLY" ? (payload as {reply?:TelegramMessage}).reply : await alertMessage(c,row);
    return message?{message,orderId}:skip("SEARCH_CHANGED");
  }
  if (!reply && !row.allow_bot) return skip("CONTACT_PERMISSION_MISSING");
  if(type==="SHOP_WEEK") {
    if(row.recipient_role!=="OWNER" || row.bot_channel!=="available" ||
      !(await c.query("SELECT 1 FROM shop_digest WHERE owner_id=$1",[row.recipient_id])).rowCount)
      return skip("DIGEST_DISABLED");
    const text=(payload as {text?:string}).text;
    if(!text || localDate(new Date())!==localDate(row.created_at)) return skip("DIGEST_EXPIRED");
    return {message:{text,reply_markup:{inline_keyboard:[]}} as TelegramMessage,orderId};
  }
  if (owner && row.recipient_role !== "OWNER") return skip("STAFF_ACCESS_REVOKED");
  if (!reply && !owner && !reminder && !orderTypes.has(type)) return skip("UNKNOWN_EVENT");
  const settings = (await c.query("SELECT value FROM store_settings WHERE id=true")).rows[0]?.value;
  const messages = telegramMessages(config.origin, config.botUsername, settings?.telegramUsername);
  if (reply) {
    const kind = type.slice("BOT_REPLY_".length);
    if (row.entity_id !== row.recipient_id || !replyKinds.has(kind)) return skip("UNKNOWN_REPLY");
    return { message: messages.reply(kind as ReplyKind, config.botWelcomePhoto), orderId };
  }
  if (type === "OWNER_ISSUE") {
    const issue = (await c.query("SELECT order_id,kind,state FROM operation_issues WHERE id=$1", [row.entity_id])).rows[0];
    if (!issue || issue.state !== "OPEN") return skip("STALE_ISSUE");
    orderId = issue.order_id;
    const message = messages.ownerIssue(issue.kind);
    return message ? { message, orderId } : skip("APP_ONLY");
  }
  const order = (await c.query(
    `SELECT id,number,user_id,method,status,version,verify_by,cancel_by,ready_at,pickup_deadline,
       dispatch_deadline,proposal->>'respondBy' AS respond_by,cancel_requested->>'type' AS request_type,
       cancel_requested->>'requestedAt' AS request_at,
       clock_timestamp() AS at FROM orders WHERE id=$1`, [row.entity_id],
  )).rows[0];
  if (!order || !owner && order.user_id !== row.recipient_id) return skip("ORDER_UNAVAILABLE");
  orderId = order.id;
  if (owner) {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`telegram-owner-order:${order.id}:${row.recipient_id}`]);
    const duplicate = await c.query(
      `SELECT 1 FROM outbox_events WHERE entity_id=$1 AND recipient_id=$2 AND id<>$3
       AND event_type IN ('OWNER_ORDER_REQUEST','SHIPMENT_REQUEST')
       AND (state='SENT' OR state='PROCESSING' AND locked_until>clock_timestamp()) LIMIT 1`,
      [order.id, row.recipient_id, row.id],
    );
    if (duplicate.rowCount) return skip("OWNER_ORDER_ALREADY_SENT");
    const count = (await c.query("SELECT count(*)::int AS count FROM order_lines WHERE order_id=$1", [order.id])).rows[0].count;
    const message = messages.ownerOrder(order.id, order.number, count, order.method);
    return message ? { message, orderId } : skip("MISSING_FACT");
  }
  const { at, status } = order;
  const dispatch = status === "PREPARING" || status === "DISPATCH_READY";
  const checking = status === "CHECKING" && order.cancel_by > at;
  const pickup = status === "READY_FOR_PICKUP" && order.pickup_deadline > at;
  const sameDeadline = (current: Date | string | null) =>
    Boolean(current && (!payload.deadline || new Date(current).getTime() === new Date(payload.deadline).getTime()));
  const stale = () => skip("STALE_EVENT");
  let variant = payload.variant;
  let deadline = payload.deadline;
  let method = order.method;
  if (reminder) {
    if (!pickup || !sameDeadline(order.pickup_deadline) || !settings?.calendar ||
      !pickupReminderDue(order.pickup_deadline, at, settings.calendar) ||
      localDate(row.created_at) !== localDate(order.pickup_deadline)
    ) return skip("STALE_REMINDER");
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`telegram-reminder:${order.id}`]);
    const sent = await c.query(
      `SELECT 1 FROM outbox_events WHERE entity_id=$1 AND recipient_id=$2
       AND event_type LIKE 'PICKUP\\_REMINDER\\_%' AND created_at>=$3 AND id<>$4
       AND (state='SENT' OR state='PROCESSING' AND locked_until>clock_timestamp()) LIMIT 1`,
      [order.id, row.recipient_id, order.ready_at ?? row.created_at, row.id],
    );
    if (sent.rowCount) return skip("REMINDER_ALREADY_SENT");
    deadline = order.pickup_deadline;
  }
  switch (type) {
    case "ORDER_CREATED":
      if (!checking) return stale();
      break;
    case "VERIFY_OVERDUE":
      if (!checking || order.verify_by > at || !sameDeadline(order.verify_by)) return stale();
      break;
    case "READY":
      if (!pickup || !sameDeadline(order.pickup_deadline) ||
        payload.templateVersion && order.ready_at && row.created_at < order.ready_at) return skip("STALE_INVITATION");
      deadline = order.pickup_deadline;
      break;
    case "PREPARING":
      if (!dispatch) return stale();
      break;
    case "CHANGE_PROPOSED":
      if (status !== "AWAITING_CUSTOMER" || !sameDeadline(order.respond_by) ||
        new Date(order.respond_by) <= at) return stale();
      if ((await c.query(
        "SELECT 1 FROM outbox_events WHERE entity_id=$1 AND event_type='CHANGE_PROPOSED' AND entity_version>$2 LIMIT 1",
        [order.id, row.entity_version],
      )).rowCount) return stale();
      deadline = order.respond_by;
      break;
    case "CANCEL_REQUESTED":
      if (order.request_type !== "CANCEL" || terminal.has(status) ||
        (payload.eventInstance && order.request_at !== payload.eventInstance)) return stale();
      break;
    case "CHANGE_RESOLVED":
      if (terminal.has(status) || order.request_type) return stale();
      break;
    case "CANCELLED":
      if (status === "CANCELLED" && !variant) variant = "full";
      if ((variant === "full" || variant === "unavailable") ? status !== "CANCELLED" : terminal.has(status)) return stale();
      break;
    case "ORDER_EXPIRED":
      if (status !== "EXPIRED") return stale();
      break;
    case "CALENDAR_CHANGED":
      if (variant === "pickup" ? !pickup || !sameDeadline(order.pickup_deadline) :
        variant === "dispatch" ? !dispatch || !sameDeadline(order.dispatch_deadline) : true) return stale();
      break;
    case "HANDED_OVER":
      if (order.method !== "PICKUP" || status !== "FULFILLED") return stale();
      variant ??= "accepted";
      break;
  }
  if (["SHIPMENT_ACCEPTED", "AT_OFFICE", "CARRIER_PROBLEM", "SHIPMENT_CORRECTED", "DELIVERED", "RETURN_REQUESTED", "RETURN_IN_TRANSIT"].includes(type)) {
    const shipment = (await c.query(
      `SELECT id,carrier,status,accepted_at FROM shipments WHERE order_id=$1 AND status<>'CANCELLED'
       ORDER BY created_at DESC LIMIT 1`, [order.id],
    )).rows[0];
    if (!shipment || payload.shipmentId && payload.shipmentId !== shipment.id) return stale();
    method = shipment.carrier;
    const state = shipment.status;
    const applicable = new Map([
      ["SHIPMENT_ACCEPTED", ["ACCEPTED", "IN_TRANSIT"]], ["AT_OFFICE", ["AT_OFFICE"]],
      ["CARRIER_PROBLEM", ["LOST_OR_DAMAGED"]], ["SHIPMENT_CORRECTED", ["REGISTERED"]],
      ["DELIVERED", variant === "partial" || variant === "returning" ? ["RETURN_IN_TRANSIT"] : ["DELIVERED"]],
      ["RETURN_REQUESTED", ["RETURN_REQUESTED"]], ["RETURN_IN_TRANSIT", ["RETURN_IN_TRANSIT"]],
    ]);
    if (!applicable.get(type)?.includes(state)) return stale();
    if (type === "SHIPMENT_ACCEPTED" && (!shipment.accepted_at || payload.templateVersion && shipment.accepted_at > row.created_at)) return stale();
    if (type === "SHIPMENT_CORRECTED") {
      const wasSent = await c.query(
        `SELECT state,last_error FROM outbox_events WHERE entity_id=$1 AND event_type='SHIPMENT_ACCEPTED'
         AND entity_version<$2 AND (payload->>'shipmentId' IS NULL OR payload->>'shipmentId'=$3)
         ORDER BY entity_version DESC LIMIT 1`,
        [order.id, row.entity_version, shipment.id],
      );
      const acceptance = wasSent.rows[0];
      if (!acceptance || !["SENT", "PROCESSING"].includes(acceptance.state) && acceptance.last_error !== "ACCEPTANCE_UNCERTAIN")
        return skip("ACCEPTANCE_NOT_SENT");
    }
  }
  if (["RETURN_OPENED", "RETURN_RECEIVED", "RETURN_RESOLVED"].includes(type)) {
    if (payload.returnId && !launchPath(`return_${payload.returnId}`)) return skip("INVALID_RETURN_ID");
    const returned = (await c.query(
      `SELECT status,received_at,closed_at FROM return_cases WHERE order_id=$1 AND ($2::uuid IS NULL OR id=$2)
       ORDER BY created_at DESC LIMIT 1`, [order.id, payload.returnId ?? null],
    )).rows[0];
    if (!returned || type === "RETURN_OPENED" && (returned.status !== "OPEN" || !payload.returnId) ||
      type === "RETURN_RECEIVED" && !returned.received_at ||
      type === "RETURN_RESOLVED" && (!returned.closed_at || !payload.returnId)) return stale();
  }
  const message = messages.order({ type, orderId: order.id, number: order.number, method, variant, deadline });
  return message ? { message, orderId } : skip("NO_CONFIRMED_TEMPLATE");
}
