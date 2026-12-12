import { searchDialog } from "./search-dialog.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { encrypt } from "./crypto.js";
import { channelPost, enqueuePost } from "./telegram-source.js";
import type { ReplyKind } from "./telegram-messages.js";
import { telegramUsername } from "../shared/telegram-launch.js";

const telegramId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sender = z.object({ id: telegramId, is_bot: z.boolean().optional() });
const chat = z.object({ id: z.number().int(), type: z.string() });
export const telegramUpdate = z.object({
  callback_query:z.object({id:z.string().max(200),from:sender,data:z.string().max(64).optional(),message:z.object({chat}).optional()}).optional(),
  channel_post: channelPost.optional(),
  update_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  message: z.object({
    chat, from: sender.optional(), text: z.string().optional(),
    contact: z.object({ user_id: telegramId.optional(), phone_number: z.string().max(64) }).optional(),
    write_access_allowed: z.object({}).optional(),
    sticker: z.unknown().optional(), photo: z.unknown().optional(),
    voice: z.unknown().optional(), document: z.unknown().optional(),
  }).optional(),
  my_chat_member: z.object({
    chat, from: sender,
    new_chat_member: z.object({ user: sender, status: z.string() }),
  }).optional(),
});
const replies = new Map<string, ReplyKind>([
  ["help", "HELP"], ["orders", "ORDERS"], ["support", "SUPPORT"], ["notifications", "NOTIFICATIONS"],
]);

async function channel(c: PoolClient, userId: number, updateId: number, state: "available" | "blocked") {
  await c.query(
    `INSERT INTO users(telegram_id,bot_channel,bot_channel_update_id,bot_channel_observed_at) VALUES($1,$3,$2,clock_timestamp())
     ON CONFLICT(telegram_id) DO UPDATE SET bot_channel=excluded.bot_channel,bot_channel_update_id=excluded.bot_channel_update_id,
       bot_channel_observed_at=excluded.bot_channel_observed_at
     WHERE users.bot_channel_update_id IS NULL OR users.bot_channel_update_id < excluded.bot_channel_update_id
       OR users.bot_channel_observed_at < clock_timestamp()-interval '7 days'`,
    [userId, updateId, state],
  );
}

export async function acceptTelegramUpdate(c: PoolClient, update: z.infer<typeof telegramUpdate>) {
  if (update.channel_post) {
    await enqueuePost(c, update.channel_post);
    return null;
  }
  const inserted = await c.query(
    "INSERT INTO telegram_updates(update_id) VALUES($1) ON CONFLICT DO NOTHING RETURNING update_id",
    [update.update_id],
  );
  if (!inserted.rowCount) return null;
  const membership = update.my_chat_member;
  if (membership) {
    const member = membership.new_chat_member;
    if (
      membership.chat.type === "private" && membership.chat.id === membership.from.id && !membership.from.is_bot &&
      String(member.user.id) === config.botToken.split(":")[0] &&
      ["member", "kicked"].includes(member.status)
    ) await channel(c, membership.chat.id, update.update_id, member.status === "kicked" ? "blocked" : "available");
    return null;
  }
  const callback=update.callback_query;
  if(callback) {
    const from=callback.from;
    if(from.is_bot || callback.message?.chat.type!=="private" || callback.message.chat.id!==from.id || !callback.data) return null;
    const user=(await c.query("SELECT id,bot_channel FROM users WHERE telegram_id=$1 FOR UPDATE",[from.id])).rows[0];
    if(!user || user.bot_channel!=="available") return null;
    return searchDialog(c,user.id,update.update_id,"",callback.data);
  }
  const message = update.message;
  const from = message?.from;
  if (!message || !from || from.is_bot || message.chat.type !== "private" || message.chat.id !== from.id)
    return null;
  if (message.contact) {
    if (message.contact.user_id === from.id && message.contact.phone_number) await c.query(
      "UPDATE users SET contact_phone_enc=$2,contact_phone_at=clock_timestamp() WHERE telegram_id=$1",
      [from.id, encrypt(message.contact.phone_number)],
    );
    return null;
  }
  if (message.write_access_allowed) {
    await channel(c, from.id, update.update_id, "available");
    return null;
  }
  if (!(message.text || message.sticker || message.photo || message.voice || message.document)) return null;
  const match = /^\/([a-z]+)(?:@([\w]+))?(?=\s|$)/i.exec(message.text ?? "");
  const command = match?.[1]?.toLowerCase();
  if (match?.[2] && match[2].toLowerCase() !== telegramUsername(config.botUsername)?.toLowerCase()) return null;
  const isStart = command === "start";
  const reply = replies.get(command ?? "");
  // An incoming conversation confirms reachability, independently of subscription.
  await channel(c, from.id, update.update_id, "available");
  const user = (await c.query(
    "SELECT id,bot_started_at FROM users WHERE telegram_id=$1 FOR UPDATE", [from.id],
  )).rows[0];
  if(message.text && (!command || ["find","searches"].includes(command))) {
    const response=await searchDialog(c,user.id,update.update_id,command?"/"+command:message.text.trim());
    if(response) return response;
  } else if(command) await c.query("DELETE FROM search_dialogs WHERE user_id=$1",[user.id]);
  const kind: ReplyKind = isStart ? user.bot_started_at ? "WELCOME_RETURN" : "WELCOME_FIRST" : reply ?? "AUTO";
  // The user row is locked above. Accept at most one command per window, without
  // extending the window on repeats. The update ID, cooldown and reply commit together.
  const accepted = isStart ? await c.query(
    `UPDATE users SET bot_started_at=coalesce(bot_started_at,clock_timestamp()),bot_last_start_at=clock_timestamp()
     WHERE id=$1 AND (bot_last_start_at IS NULL OR bot_last_start_at <= clock_timestamp()-interval '30 seconds')`, [user.id],
  ) : reply ? await c.query(
    `INSERT INTO telegram_command_cooldowns(user_id,command,accepted_at) VALUES($1,$2,clock_timestamp())
     ON CONFLICT(user_id,command) DO UPDATE SET accepted_at=excluded.accepted_at
     WHERE telegram_command_cooldowns.accepted_at <= excluded.accepted_at-interval '30 seconds'`, [user.id, command],
  ) : await c.query(
    `UPDATE users SET bot_last_auto_reply_at=clock_timestamp()
     WHERE id=$1 AND (bot_last_auto_reply_at IS NULL OR bot_last_auto_reply_at <= clock_timestamp()-interval '10 minutes')`, [user.id],
  );
  if (!accepted.rowCount) return null;

  const replyId = randomUUID();
  await c.query(
    `INSERT INTO outbox_events(id,entity_id,entity_version,event_type,recipient_id,message,payload,business_key)
     VALUES($1,$2,1,$3,$2,'',$4,$5)`,
    [replyId, user.id, `BOT_REPLY_${kind}`, { templateVersion: 1 }, `telegram-update:${update.update_id}`],
  );
  return replyId;
}
