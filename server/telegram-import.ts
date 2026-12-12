import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { pool, tx } from "./db.js";
import { config } from "./config.js";
import { AppError } from "./errors.js";
import { createDraft, draftInput } from "./catalog.js";
import { maxPhotoBytes, processPhoto, widths } from "./media.js";
import { botCall, removePhoto, type Part, type PhotoResult } from "./telegram-source.js";
import { parseCaption } from "./telegram-caption.js";

type Job = { id: string; lease: string; attempts: number; generation: string; parts: Part[]; incomplete: boolean };
const maxAttempts = 3;
const owned = "id=$1 AND lease=$2 AND state='pending'";

async function download(file: string) {
  const info = await botCall("getFile", { file_id: file });
  if (!/^[\w-]+\/[\w-]+\.[\w]+$/.test(info.file_path) || info.file_size > maxPhotoBytes) return;
  const response = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${info.file_path}`, {
    signal: AbortSignal.timeout(12000), redirect: "error",
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("PHOTO_DOWNLOAD");
  }
  if (Number(response.headers.get("content-length")) > maxPhotoBytes) {
    await response.body.cancel();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxPhotoBytes) return;
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
  return Buffer.concat(chunks, size);
}

async function prepare(job: Job, part: Part, ready: PhotoResult[]) {
  const bytes = await download(part.file!);
  if (!bytes) { job.incomplete = true; return; }
  const checksum = createHash("sha256").update(bytes).digest("hex");
  if (ready.some(p => p.checksum === checksum)) return;
  const id = randomUUID();
  try {
    const meta = await processPhoto(bytes, path.join(config.mediaDir, id));
    part.result = { id, checksum, ...meta };
    // Save each completed photo before starting the next. A retry can reuse the variants.
    const saved = await pool.query(
      `UPDATE telegram_imports SET parts=$3, due_at=clock_timestamp()+interval '2 minutes' WHERE ${owned}`,
      [job.id, job.lease, JSON.stringify(job.parts)],
    );
    if (!saved.rowCount) throw new Error("LEASE_LOST");
    ready.push(part.result);
  } catch (e) {
    delete part.result;
    await removePhoto(id);
    throw e;
  }
}

async function discard(job: Job, state: "failed" | "skipped") {
  const result = await pool.query(
    `UPDATE telegram_imports SET state=$3,parts='[]',lease=NULL WHERE ${owned}`,
    [job.id, job.lease, state],
  );
  if (result.rowCount) for (const part of job.parts) if (part.result) await removePhoto(part.result.id);
}

async function run(job: Job, stopping: () => boolean) {
  if (job.attempts > maxAttempts) return discard(job, "failed");
  const parts = job.parts.sort((a, b) => a.message - b.message);
  const text = [...new Set(parts.map(p => p.text.trim()).filter(Boolean))].join("\n");
  const categories = (await pool.query("SELECT id,name FROM categories WHERE NOT archived")).rows;
  const draft = parseCaption(text, parts.some(p => p.file) || job.incomplete, categories);
  if (!draft) return discard(job, "skipped");
  const input = draftInput.parse(draft);
  const ready: PhotoResult[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!part.file || !part.unique || seen.has(part.unique)) continue;
    seen.add(part.unique);
    if (part.result) { ready.push(part.result); continue; }
    if (stopping()) throw new Error("STOPPING");
    if (!(await pool.query(
      `UPDATE telegram_imports SET due_at=clock_timestamp()+interval '2 minutes' WHERE ${owned}`,
      [job.id, job.lease],
    )).rowCount) return;
    try {
      await prepare(job, part, ready);
    } catch (e) {
      if (job.attempts < maxAttempts && !(e instanceof AppError && e.code.startsWith("IMAGE") && e.status === 422)) throw e;
      job.incomplete = true;
    }
  }
  await tx(async c => {
    // Same lock order as disconnect. The draft and source tombstone commit together.
    const source = (await c.query(
      "SELECT owner_id FROM telegram_source WHERE generation=$1 AND chat_id IS NOT NULL FOR SHARE", [job.generation],
    )).rows[0];
    if (!source || !(await c.query(`SELECT 1 FROM telegram_imports WHERE ${owned} FOR UPDATE`, [job.id, job.lease])).rowCount) return;
    const item = await createDraft(c, source.owner_id, input);
    for (const [position, photo] of ready.entries()) {
      const variants = Object.fromEntries(widths.map(w => [w, `/media/${photo.id}/${w}`]));
      await c.query(
        `INSERT INTO media_assets(id,item_id,original_key,checksum,mime,width,height,variants,position)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [photo.id, item.id, photo.id + "/original.webp", photo.checksum, photo.mime, photo.width, photo.height, variants, position],
      );
    }
    await c.query(
      "UPDATE telegram_imports SET state='done',item_id=$2,parts='[]',lease=NULL,incomplete=$3 WHERE id=$1",
      [job.id, item.id, job.incomplete],
    );
  });
}

// A separate bounded lane in the existing worker. No connection is held during fetch or Sharp.
export async function importBatch(stopping = () => false) {
  for (let i = 0; i < 3 && !stopping(); i++) {
    const job = (await pool.query<Job>(
      `UPDATE telegram_imports SET lease=gen_random_uuid(),attempts=attempts+1,due_at=clock_timestamp()+interval '2 minutes'
       WHERE id=(SELECT id FROM telegram_imports WHERE state='pending' AND due_at<=clock_timestamp()
         ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING id,lease,attempts,generation,parts,incomplete`,
    )).rows[0];
    if (!job) return;
    try {
      await run(job, stopping);
    } catch {
      if (job.attempts >= maxAttempts && !stopping()) await discard(job, "failed");
      else await pool.query(
        `UPDATE telegram_imports SET lease=NULL,due_at=clock_timestamp()+interval '30 seconds',
          attempts=attempts-$3 WHERE ${owned}`,
        [job.id, job.lease, stopping() ? 1 : 0],
      );
    }
  }
}
