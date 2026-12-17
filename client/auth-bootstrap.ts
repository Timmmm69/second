/**
 * One Telegram initData is authenticated once per mounted app. Reusing the
 * pending result also survives StrictMode effect replay and late SDK readiness.
 * Ordinary browser session reads remain independent and server-authoritative.
 */
export function createAuthBootstrap<T>(
  telegramLogin: (initData: string) => Promise<{ user: T | null; dev: boolean }>,
  readSession: () => Promise<{ user: T | null; dev: boolean }>,
) {
  let last: { initData: string; result: Promise<{ user: T | null; dev: boolean }> } | null = null;
  let pendingSession: Promise<{ user: T | null; dev: boolean }> | null = null;
  return (initData: string | undefined) => {
    if (!initData) {
      pendingSession ??= readSession().finally(() => { pendingSession = null; });
      return pendingSession;
    }
    if (!last || last.initData !== initData) {
      const result = telegramLogin(initData).catch((error) => {
        // Only transient failures can be retried with the same signed launch.
        if (last?.result === result && retryableLogin(error)) last = null;
        throw error;
      });
      last = { initData, result };
    }
    return last.result;
  };
}

export function retryableLogin(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === 0 || status === 429 || (status !== undefined && status >= 500);
}
