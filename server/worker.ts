import { tick } from "./jobs.js";
import { exportShopEvents } from "./shop-analytics.js";
import { pool } from "./db.js";
import { importBatch } from "./telegram-import.js";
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
    const enabled = await tick();
    if (enabled && !stopping && !importing) {
      importing = importBatch(() => stopping)
        .catch(() => console.error(JSON.stringify({ event: "telegram_import_deferred" })))
        .finally(() => { importing = undefined; });
    }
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
await importing;
await pool.end();
