// Unified user notification router: Telegram primary → Email fallback.
//
// Every user-facing communication (approvals, 3DS nudges, vault lifecycle
// alerts, and unenrolled mutation notices) flows through this helper so users
// without Telegram still receive email alerts instead of silent drops.

import type { AccountRecord } from "./in-memory-account-store.js";
import type { EmailForwarder } from "./email-forwarder.js";
import { sendTelegramMessage } from "./telegram.js";

export type TelegramSender = (chatId: string, text: string) => Promise<boolean>;

export interface UserNotificationInput {
  account: Pick<AccountRecord, "email" | "telegram_chat_id">;
  telegramText: string;
  emailSubject: string;
  emailText?: string;
}

export interface UserNotificationResult {
  sent: boolean;
  channel: "telegram" | "email" | null;
  telegramAttempted: boolean;
  error?: string;
}

export async function notifyAccountUser(
  input: UserNotificationInput,
  deps: {
    emailForwarder?: EmailForwarder;
    telegramSender?: TelegramSender;
  } = {},
): Promise<UserNotificationResult> {
  const sendTelegram = deps.telegramSender ?? sendTelegramMessage;
  let telegramAttempted = false;

  if (input.account.telegram_chat_id !== null && input.account.telegram_chat_id.length > 0) {
    telegramAttempted = true;
    const telegramOk = await sendTelegram(
      input.account.telegram_chat_id,
      input.telegramText,
    ).catch(() => false);
    if (telegramOk) {
      return { sent: true, channel: "telegram", telegramAttempted: true };
    }
  }

  if (deps.emailForwarder !== undefined && input.account.email.length > 0) {
    const emailResult = await deps.emailForwarder
      .sendDirect({
        to: input.account.email,
        subject: input.emailSubject,
        text: input.emailText ?? input.telegramText,
      })
      .catch((err) => ({
        success: false,
        error: err instanceof Error ? err.message : "email_send_failed",
      }));
    if (emailResult.success) {
      return { sent: true, channel: "email", telegramAttempted };
    }
    return {
      sent: false,
      channel: telegramAttempted ? "telegram" : "email",
      telegramAttempted,
      ...(emailResult.error !== undefined ? { error: emailResult.error } : {}),
    };
  }

  return {
    sent: false,
    channel: telegramAttempted ? "telegram" : null,
    telegramAttempted,
    error: telegramAttempted ? "telegram_send_failed" : "no_channel_configured",
  };
}
