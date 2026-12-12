import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import { assert, AppError } from "./errors.js";
import { audit } from "./inventory.js";
import { maxPhotoBytes, maxPhotoPixels, maxPhotos } from "./media.js";
import { rm } from "node:fs/promises";
import path from "node:path";

export async function botCall(method: "getChat" | "getChatMember" | "getFile", body: object) {
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000), redirect: "error",
    });
    const data = await response.json();
    if (response.ok && data.ok && data.result) return data.result;
  } catch { /* Never propagate an error containing the token or request URL. */ }
  throw new AppError(422, "TELEGRAM_ACCESS", "Не удалось проверить доступ. Проверьте канал, права бота и повторите попытку.");
}

async function verifyChannel(input: string, telegramId: string) {
  const bot = Number(config.botToken.split(":")[0]);
  assert(bot, 422, "BOT", "Сначала настройте бота магазина");
  const channel = await botCall("getChat", { chat_id: input.startsWith("@") ? input : Number(input) });
  assert(channel.type === "channel" && Number.isSafeInteger(channel.id) && channel.id < 0,
    422, "CHANNEL", "Укажите канал Telegram");
  const member = (user_id: number) => botCall("getChatMember", { chat_id: channel.id, user_id });
  const access = await member(bot);
  assert(access.status === "administrator" && !access.can_post_messages && !access.can_edit_messages,
    422, "BOT_ACCESS", "Добавьте бота администратором без прав публикации и редактирования");
  const owner = await member(Number(telegramId));
  assert(owner.status === "creator" || (owner.status === "administrator" && owner.can_post_messages),
    403, "CHANNEL_ACCESS", "Подключить канал может его владелец или администратор с правом публикации");
  return { id: channel.id as number, title: String(channel.title ?? channel.id) };
}

export type PhotoResult = { id: string; checksum: string; width: number; height: number; mime: string };
export type Part = {
  message: number; text: string; file?: string; unique?: string; result?: PhotoResult;
};
export async function removePhoto(id: string) {
  if (z.uuid().safeParse(id).success)
    await rm(path.join(config.mediaDir, id), { recursive: true, force: true });
}

const columns = 'generation,chat_id AS "chatId",title';
export function registerTelegramSource(app: FastifyInstance) {
  app.get("/owner/telegram-channel", async () =>
    (await pool.query("SELECT " + columns + " FROM telegram_source")).rows[0]);
  app.put("/owner/telegram-channel", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async req => {
    const { channel, generation } = z.object({
      channel: z.string().trim().regex(/^(@[a-zA-Z0-9_]{4,32}|-\d{1,16})$/).nullable(),
      generation: z.uuid(),
    }).strict().parse(req.body);
    const next = channel ? await verifyChannel(channel, req.actor.telegramId) : null;
    const { source, discarded } = await tx(async c => {
      const current = (await c.query("SELECT " + columns + " FROM telegram_source FOR UPDATE")).rows[0];
      assert(current.generation === generation, 409, "SOURCE_CHANGED", "Канал уже изменён. Обновите страницу");
      if (current.chatId === (next ? String(next.id) : null)) return { source: current, discarded: [] };
      const source = (await c.query(
        `UPDATE telegram_source SET chat_id=$1,title=$2,owner_id=$3,
          generation=gen_random_uuid(),connected_at=clock_timestamp() RETURNING ${columns}`,
        [next?.id, next?.title, next && req.actor.id],
      )).rows[0];
      const pending = (await c.query(
        "SELECT jsonb_path_query_array(parts,'$[*].result.id') AS ids FROM telegram_imports WHERE state='pending' FOR UPDATE",
      )).rows;
      await c.query("UPDATE telegram_imports SET state='cancelled',parts='[]',lease=NULL WHERE state='pending'");
      await audit(c, req.actor.id, next ? "CHANNEL_CONNECT" : "CHANNEL_DISCONNECT", "TELEGRAM", source.generation);
      return { source, discarded: pending.flatMap(row => row.ids as string[]) };
    });
    for (const id of discarded) await removePhoto(id).catch(() => {}); // orphan sweep is the fallback
    return source;
  });
}

export const channelPost = z.object({
  chat: z.object({ id: z.number().int(), type: z.string(), username: z.string().optional() }),
  message_id: z.number().int(), date: z.number().int(), media_group_id: z.string().max(128).optional(),
  text: z.string().optional(), caption: z.string().optional(),
  photo: z.array(z.object({
    file_id: z.string(), file_unique_id: z.string(), width: z.number(), height: z.number(), file_size: z.number().optional(),
  })).optional(),
});

export async function enqueuePost(c: PoolClient, post: z.infer<typeof channelPost>) {
  if (post.chat.type !== "channel" || post.message_id <= 0 || (!post.text && !post.photo && !post.media_group_id)) return;
  const source = (await c.query(
    "SELECT generation FROM telegram_source WHERE chat_id=$1 AND floor(extract(epoch FROM connected_at)) <= $2 FOR SHARE",
    [post.chat.id, post.date],
  )).rows[0];
  if (!source) return;
  const album = post.media_group_id;
  const photo = post.photo?.filter(p => p.width * p.height <= maxPhotoPixels && (p.file_size ?? 0) <= maxPhotoBytes)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const part: Part = {
    message: post.message_id, text: (post.caption ?? post.text ?? "").replaceAll("\0", "").slice(0, 4096),
    file: photo?.file_id, unique: photo?.file_unique_id,
  };
  await c.query(
    `INSERT INTO telegram_imports AS j(chat_id,source_key,generation,message_id,username,parts,incomplete,due_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+$8::interval)
     ON CONFLICT(chat_id,source_key) DO UPDATE SET
       parts=CASE WHEN jsonb_array_length(j.parts)<$9 THEN j.parts||excluded.parts ELSE j.parts END,
       incomplete=j.incomplete OR excluded.incomplete OR jsonb_array_length(j.parts)>=$9,
       message_id=least(j.message_id,excluded.message_id),
       due_at=least(j.created_at+interval '15 seconds',excluded.due_at)
     WHERE j.generation=excluded.generation AND j.state='pending' AND j.attempts=0
       AND NOT j.parts @> jsonb_build_array(jsonb_build_object('message',excluded.message_id))`,
    [post.chat.id, album ? "album:" + album : "post:" + post.message_id, source.generation, post.message_id,
      post.chat.username, JSON.stringify([part]), Boolean((post.photo || album) && !photo),
      album ? "4 seconds" : "0 seconds", maxPhotos],
  );
}
