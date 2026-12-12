// Telegram Bot API client — payment approvals and vault lifecycle alerts.
//
// Missing configuration, transport failure, and a three-second abort return
// false; callers decide whether delivery failure fails their operation.
// Injectable fetch matches the fetchFn
// pattern used elsewhere (npm-downloads.ts) so tests don't hit the network.

export async function sendTelegramMessage(
  chatId: string,
  text: string,
  fetchFn: typeof globalThis.fetch = fetch,
): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (token === undefined || token.length === 0) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        // Disable server-side link previews so Telegram never pre-fetches or
        // records approval / human-takeover relay URLs.
        disable_web_page_preview: true,
      }),
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

const TELEGRAM_TEXT_LIMIT = 4096;

export function telegramApprovalPrompt(
  heading: string,
  requester: string,
  url: string,
  { context = "", reason = "" }: { context?: string; reason?: string } = {},
): string {
  const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
  const truncate = (value: string, max: number) =>
    value.length <= max ? value : `${value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
  const budget = TELEGRAM_TEXT_LIMIT - url.length - 2;
  const title = truncate(oneLine(heading), Math.floor(budget / 2));
  const by = truncate(`By ${oneLine(requester)}`, Math.floor(budget / 4));
  const contextLine = context ? `${truncate(oneLine(context), budget - title.length - by.length - 3)} · ` : "";
  const reasonLine = reason ? ` — "${oneLine(reason)}"` : "";
  return `${title}\n${truncate(contextLine + by + reasonLine, budget - title.length)}\n${url}`;
}
