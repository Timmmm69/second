import { setImmediate } from "node:timers/promises";

// Only for public handlers whose result is independent of the request.
// Close the group before starting SQL so a later request cannot join a
// snapshot taken before a commit. Never retain a result or an error.
export function coalescePublicReads<T>(read: () => Promise<T>) {
  let scheduled: Promise<T> | undefined;
  return () => {
    scheduled ??= setImmediate().then(() => {
      scheduled = undefined;
      return read();
    });
    return scheduled;
  };
}
