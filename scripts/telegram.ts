import { pathToFileURL } from "node:url";
import { botCommands, botProfile } from "../server/telegram-messages.js";
import { telegramUsername } from "../shared/telegram-launch.js";

const updates = ["message", "my_chat_member", "channel_post", "callback_query"];

/** Plain invocation is an offline preview. Inspection uses read-only Bot API methods. */
export async function configureTelegram(
  argv = process.argv.slice(2),
  env = process.env,
) {
  const origin = env.APP_ORIGIN?.replace(/\/$/, "");
  if (!origin || !origin.startsWith("https://"))
    throw new Error("APP_ORIGIN должен быть вашим HTTPS-доменом.");
  const parsed = new URL(origin);
  if (
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  )
    throw new Error("APP_ORIGIN должен содержать только HTTPS origin.");
  const webhookUrl = origin + "/api/telegram/webhook";
  const apply = argv.includes("--apply");
  const inspect = argv.includes("--inspect");
  if (apply && inspect) throw new Error("Выберите один режим: --inspect или --apply.");
  const confirm = argv.indexOf("--confirm-origin");
  const menu = { type: "web_app", text: "Открыть магазин", web_app: { url: origin } };
  const profile: [string, unknown][] = [
    ["setMyName", { name: botProfile.name }],
    ["setMyShortDescription", { short_description: botProfile.short_description }],
    ["setMyDescription", { description: botProfile.description }],
    ["setMyCommands", { commands: botCommands }],
  ];
  if (!apply && !inspect) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          networkRequests: 0,
          planned: [
            {
              method: "setWebhook",
              url: webhookUrl,
              allowed_updates: updates,
            },
            { method: "setChatMenuButton", ...menu },
            ...profile.map(([method, body]) => ({ method, body })),
          ],
        },
        null,
        2,
      ),
    );
    return;
  }
  if (apply && (confirm < 0 || argv[confirm + 1] !== origin))
    throw new Error(
      "Для изменения рабочего бота подтвердите точный домен: --apply --confirm-origin " +
        origin,
    );
  if (
    !env.BOT_TOKEN || !telegramUsername(env.BOT_USERNAME) ||
    apply && !/^[A-Za-z0-9_-]{32,256}$/.test(env.WEBHOOK_SECRET ?? "")
  )
    throw new Error(
      "Нужны BOT_TOKEN и BOT_USERNAME. Для применения также нужен WEBHOOK_SECRET из защищённой конфигурации.",
    );
  const requests: [string, unknown][] = [
    [
      "setWebhook",
      {
        url: webhookUrl,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: updates,
        drop_pending_updates: false,
      },
    ],
    ["setChatMenuButton", { menu_button: menu }],
    ...profile,
  ];
  const call = async (method: string, body: unknown = {}) => {
    let response: Response;
    try {
      response = await fetch(
        `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        },
      );
    } catch {
      throw new Error(
        method +
          ": запрос не завершён. Сверьте фактические настройки бота; не повторяйте вслепую.",
      );
    }
    const result = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error_code?: number;
      result?: Record<string, any>;
    } | null;
    if (!response.ok || !result?.ok)
      throw new Error(
        `${method}: Telegram отклонил запрос (${result?.error_code ?? response.status}). Секреты и ответ Telegram не выводятся.`,
      );
    return result.result;
  };
  const identity = await call("getMe");
  if (identity?.username?.toLowerCase() !== telegramUsername(env.BOT_USERNAME)?.toLowerCase())
    throw new Error("BOT_USERNAME не совпадает с ботом, которому выдан BOT_TOKEN.");
  if (inspect) {
    const currentMenu = await call("getChatMenuButton");
    const webhook = await call("getWebhookInfo");
    const urlOrigin = (url: string | undefined) => {
      try { return url ? new URL(url).origin : null; } catch { return null; }
    };
    console.log(JSON.stringify({
      bot: identity?.username,
      hasMainWebApp: identity?.has_main_web_app ?? null,
      expectedOrigin: origin,
      menuOrigin: urlOrigin(currentMenu?.web_app?.url),
      webhookOrigin: urlOrigin(webhook?.url),
      webhookMatches: webhook?.url === webhookUrl,
      pendingUpdates: webhook?.pending_update_count,
      lastErrorAt: webhook?.last_error_date,
    }, null, 2));
    return;
  }
  for (const [method, body] of requests) {
    await call(method, body);
    console.log(method + ": подтверждено Telegram.");
  }
  console.log(
    "Webhook, меню, профиль и команды применены. Main Mini App задайте отдельно в BotFather.",
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  configureTelegram().catch((error) => {
    console.error(
      error instanceof Error
        ? error.message
        : "Настройка Telegram не завершена.",
    );
    process.exitCode = 1;
  });
