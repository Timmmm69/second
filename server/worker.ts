import { queueDigest } from "./analytics-digest.js";
import { scheduleSearches } from "./search-delivery.js";
import { tick,processOutbox } from "./jobs.js";
import { exportShopEvents } from "./shop-analytics.js";
import { pool,tx } from "./db.js";
import { importBatch } from "./telegram-import.js";
let searching: Promise<void> | undefined;
let importing: Promise<void> | undefined;
let stopping = false,
  waitTimer: ReturnType<typeof setTimeout> | undefined,
  releaseWait: (() => void) | undefined;
function stop() {
  stopping = true;
  if (waitTimer) clearTimeout(waitTimer);
  releaseWait?.();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
while (!stopping) {
  try {
    const enabled = await tick({separateSearches:true});
    if(!stopping && !searching) {
      searching=tx(c=>scheduleSearches(c))
        .then(()=>processOutbox(undefined,undefined,undefined,"alerts"))
        .catch(()=>console.error(JSON.stringify({event:"search_delivery_deferred"})))
        .finally(()=>{ searching=undefined; });
    }
    if (enabled && !stopping && !importing) {
      importing = importBatch(() => stopping)
        .catch(() => console.error(JSON.stringify({ event: "telegram_import_deferred" })))
        .finally(() => { importing = undefined; });
    }
    await tx(c=>queueDigest(c)).catch(()=>console.error(JSON.stringify({event:"weekly_digest_deferred"})));
    await exportShopEvents().catch(() => console.error(JSON.stringify({ event: "analytics_export_deferred" })));
  } catch (e) {
    process.stderr.write(
      JSON.stringify({
        level: "error",
        event: "worker_failed",
        code: (e as any).code ?? "INTERNAL",
      }) + "\n",
    );
  }
  if (!stopping)
    await new Promise<void>((resolve) => {
      releaseWait = resolve;
      waitTimer = setTimeout(resolve, 30000);
    });
  releaseWait = undefined;
  waitTimer = undefined;
}
await searching;
await importing;
await pool.end();
