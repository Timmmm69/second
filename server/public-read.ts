import { setImmediate } from "node:timers/promises";
import type { PoolClient } from "pg";
import { pool } from "./db.js";

async function acquireForRead() {
  // Without contention, give requests in the same turn a chance to join.
  // Under load, take one place in the queue now and group until checkout.
  if (!pool.waitingCount) await setImmediate();
  return pool.waitingCount ? pool.connect() : undefined;
}

// Only for public handlers whose result is independent of the request.
// Close the group before starting SQL so a later request cannot join a
// snapshot taken before a commit. Never retain a result or an error.
export function coalescePublicReads<T>(read: (db: PoolClient | typeof pool) => Promise<T>) {
  let scheduled: Promise<T> | undefined;
  async function run() {
    let client;
    try {
      client = await acquireForRead();
    } finally {
      scheduled = undefined;
    }
    if (!client) return read(pool);

    // A socket failure rejects the query and also emits an error on the
    // checked-out client. Discard the connection when returning it.
    let disconnected = false;
    const onError = () => { disconnected = true; };
    client.on("error", onError);
    try {
      return await read(client);
    } finally {
      client.off("error", onError);
      client.release(disconnected);
    }
  }
  return () => scheduled ??= run();
}
