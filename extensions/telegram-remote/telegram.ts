/**
 * Telegram transport for the telegram-remote extension.
 *
 * Thin grammY wrapper: owns the Bot instance, long polling, forum-topic
 * management, chunk-safe HTML delivery, and inline-keyboard questions.
 * Zero pi imports; the bridge (index.ts) maps sessions onto topics.
 */

import { Bot, GrammyError, HttpError, InlineKeyboard } from "grammy";
import { splitHtml } from "./markdown.ts";

export type TelegramMessage = {
  messageId: number;
  chatId: number;
  chatType: string;
  topicId: number;
  fromUserId: number;
  text?: string;
  isMedia: boolean;
};

export type TelegramCallback = {
  chatId: number;
  messageId: number;
  fromUserId: number;
  data: string;
};

export type AskButton = {
  label: string;
  data: string;
};

export type AskOptions = {
  timeoutMs: number;
  /** Return false to ignore a tap (e.g. non-allowlisted user) and keep waiting. */
  accept?: (callback: TelegramCallback) => boolean;
};

/** How an ask ended: a button answer, "timeout", or undefined (never sent / cancelled). */
export type TelegramAskOutcome = TelegramCallback | "timeout" | undefined;

/** Cancellable inline-keyboard question (first answer wins across sides). */
export type TelegramAsk = {
  /** Settles exactly once with the outcome. */
  result: Promise<TelegramAskOutcome>;
  /** Dismiss the question and strip its buttons (the TUI side answered). */
  cancel: (noteHtml?: string) => void;
};

export type SendOptions = {
  noLinkPreview?: boolean;
  replyToMessageId?: number;
};

/** Retry profile override; defaults are tuned for transient network loss. */
export type RetryOptions = {
  /** Attempts beyond the first for API-level (GrammyError) failures. */
  apiRetries?: number;
  /** Attempts beyond the first for network-level (HttpError) failures. */
  networkRetries?: number;
  /** Delay of the first retry; linear for API errors, doubling for network. */
  baseMs?: number;
  /** Cap for the doubling network backoff. */
  maxMs?: number;
};

export type TransportOptions = {
  botToken: string;
  chatId: number | string;
  /** Delivery and poll failures land here for a TUI notify; never throws. */
  onError?: (error: Error) => void;
  /** Retry timings; tests shrink the delays. */
  retry?: RetryOptions;
};

/** Another process is long-polling getUpdates for this bot token. */
export class PollConflictError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`another poller owns this bot token (${detail})`);
    this.name = "PollConflictError";
  }
}

const MAX_MESSAGE_CHARS = 4096;
const SEND_RETRIES = 2;
const RETRY_BASE_MS = 500;
// Network-level failures (HttpError) never got a response from Telegram,
// so retrying harder is safe - at worst a notification duplicates - and
// rides out DNS/VPN/host-wake blips with capped exponential backoff while
// API errors keep the short linear backoff.
const NETWORK_RETRIES = 5;
const NETWORK_RETRY_MAX_MS = 8000;
// Bounds a black-holed fetch (stale socket after a host wake) so the
// network retries above kick in instead of hanging on grammy's 500s
// default; must stay above grammy's 30s getUpdates long poll.
const API_TIMEOUT_SECONDS = 90;
const TOPIC_NAME_LIMIT = 128;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPollConflict(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    (err.error_code === 409 ||
      /terminated by other (long polling|getUpdates request)/i.test(
        err.description ?? "",
      ))
  );
}

type PendingAsk = {
  datas: Set<string>;
  accept?: (callback: TelegramCallback) => boolean;
  resolve: (outcome: TelegramAskOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * getForumTopic is a Bot API 9 method; the @grammyjs/types version pinned
 * by grammy predates it, so the raw payload-style call is typed locally.
 */
type ForumTopicInfo = {
  message_thread_id: number;
  name: string;
};

type GetForumTopicFn = (
  payload: { chat_id: number | string; message_thread_id: number },
  signal?: AbortSignal,
) => Promise<ForumTopicInfo>;

export type MessageHandler = (message: TelegramMessage) => void;
export type CallbackHandler = (callback: TelegramCallback) => void;

export class TelegramTransport {
  private readonly bot: Bot;
  private readonly options: TransportOptions;
  private readonly retry: Required<RetryOptions>;
  private onMessage?: MessageHandler;
  private onCallback?: CallbackHandler;
  private polling?: Promise<void>;
  private readonly pendingAsks = new Map<number, PendingAsk>();

  constructor(options: TransportOptions) {
    this.options = options;
    this.retry = {
      apiRetries: options.retry?.apiRetries ?? SEND_RETRIES,
      networkRetries: options.retry?.networkRetries ?? NETWORK_RETRIES,
      baseMs: options.retry?.baseMs ?? RETRY_BASE_MS,
      maxMs: options.retry?.maxMs ?? NETWORK_RETRY_MAX_MS,
    };
    this.bot = new Bot(options.botToken, {
      client: { timeoutSeconds: API_TIMEOUT_SECONDS },
    });
    this.bot.on("message", (ctx) => {
      const media =
        !ctx.message.text ||
        !!(ctx.message.photo ||
          ctx.message.document ||
          ctx.message.voice ||
          ctx.message.video_note ||
          ctx.message.sticker ||
          ctx.message.audio ||
          ctx.message.video);
      this.onMessage?.({
        messageId: ctx.message.message_id,
        chatId: ctx.chat.id,
        chatType: ctx.chat.type,
        topicId: ctx.message.message_thread_id ?? 0,
        fromUserId: ctx.message.from?.id ?? 0,
        text: ctx.message.text ?? ctx.message.caption ?? undefined,
        isMedia: media,
      });
    });
    this.bot.on("callback_query", (ctx) => {
      const callback: TelegramCallback = {
        chatId: ctx.chat?.id ?? 0,
        messageId: ctx.callbackQuery.message?.message_id ?? 0,
        fromUserId: ctx.callbackQuery.from.id,
        data: ctx.callbackQuery.data ?? "",
      };
      void ctx.answerCallbackQuery().catch(() => {});
      const pending = this.pendingAsks.get(callback.messageId);
      if (
        pending &&
        pending.datas.has(callback.data) &&
        (!pending.accept || pending.accept(callback))
      ) {
        this.finishAsk(callback.messageId, callback);
      } else {
        this.onCallback?.(callback);
      }
    });
  }

  isRunning(): boolean {
    return this.bot.isRunning();
  }

  async start(
    onMessage: MessageHandler,
    onCallback?: CallbackHandler,
  ): Promise<void> {
    this.onMessage = onMessage;
    this.onCallback = onCallback;
    if (this.bot.isRunning()) return;
    try {
      // Ownership pre-flight: a competing getUpdates holder gets an
      // immediate 409, instead of the silent update loss a second loop
      // would cause. deleteWebhook first so a stale webhook cannot
      // masquerade as a conflict.
      await this.bot.api.deleteWebhook({ drop_pending_updates: false });
      await this.bot.api.getUpdates({ timeout: 0, limit: 1 });
    } catch (err) {
      if (isPollConflict(err)) throw new PollConflictError(err);
      throw err instanceof Error ? err : new Error(String(err));
    }
    this.polling = this.bot
      .start({ allowed_updates: ["message", "callback_query"] })
      .then(
        () => undefined,
        (err) => {
          if (isPollConflict(err)) {
            this.report(new PollConflictError(err));
          } else {
            this.report(err instanceof Error ? err : new Error(String(err)));
          }
        },
      );
  }

  /** Idempotent: stops polling and settles pending asks. */
  async stop(): Promise<void> {
    try {
      await this.bot.stop();
    } catch {
      // stop() confirms the update offset with one last getUpdates, which
      // 409s when a competitor already took over; not our problem then.
    }
    await this.polling?.catch(() => {});
    this.polling = undefined;
    for (const messageId of [...this.pendingAsks.keys()]) {
      this.finishAsk(messageId, undefined);
    }
  }

  async sendToTopic(
    topicId: number,
    html: string,
    opts?: SendOptions,
  ): Promise<void> {
    try {
      const chunks = splitHtml(html, MAX_MESSAGE_CHARS);
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        await this.withRetry(() =>
          this.bot.api.sendMessage(this.options.chatId, chunk, {
            message_thread_id: topicId,
            parse_mode: "HTML",
            reply_parameters:
              i === 0 && opts?.replyToMessageId
                ? {
                    message_id: opts.replyToMessageId,
                    allow_sending_without_reply: true,
                  }
                : undefined,
            link_preview_options: opts?.noLinkPreview
              ? { is_disabled: true }
              : undefined,
          }),
        );
      }
    } catch (err) {
      this.report(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Sends an inline-keyboard question and returns a cancellable handle.
   * The result settles with the tapped callback, "timeout", or undefined
   * when the message could not be sent or the ask was cancelled.
   */
  askInTopic(
    topicId: number,
    html: string,
    buttons: AskButton[],
    opts: AskOptions,
  ): TelegramAsk {
    const keyboard = new InlineKeyboard();
    for (const button of buttons) keyboard.text(button.label, button.data);

    let settled = false;
    let messageId: number | undefined;
    let cancelled: { noteHtml?: string } | undefined;
    let resolveResult: ((outcome: TelegramAskOutcome) => void) | undefined;

    const result = new Promise<TelegramAskOutcome>((resolve) => {
      resolveResult = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      void (async () => {
        let sent: { message_id: number };
        try {
          sent = await this.withRetry(() =>
            this.bot.api.sendMessage(this.options.chatId, html, {
              message_thread_id: topicId,
              parse_mode: "HTML",
              reply_markup: keyboard,
            }),
          );
        } catch (err) {
          this.report(err instanceof Error ? err : new Error(String(err)));
          resolveResult?.(undefined);
          return;
        }
        messageId = sent.message_id;
        if (cancelled) {
          // Cancelled while the send was still in flight.
          this.stripAskButtons(sent.message_id);
          if (cancelled.noteHtml) {
            this.appendAskNote(sent.message_id, html, cancelled.noteHtml);
          }
          resolveResult?.(undefined);
          return;
        }
        const timer = setTimeout(
          () => this.finishAsk(sent.message_id, "timeout"),
          opts.timeoutMs,
        );
        this.pendingAsks.set(sent.message_id, {
          datas: new Set(buttons.map((b) => b.data)),
          accept: opts.accept,
          resolve: (outcome) => resolveResult?.(outcome),
          timer,
        });
      })();
    });

    return {
      result,
      cancel: (noteHtml?: string) => {
        if (settled || cancelled) return;
        cancelled = { noteHtml };
        if (messageId !== undefined) {
          this.finishAsk(messageId, undefined);
          if (noteHtml) this.appendAskNote(messageId, html, noteHtml);
        }
        // else: the in-flight send above observes `cancelled` and settles.
      },
    };
  }

  async createTopic(label: string): Promise<number> {
    const topic = await this.withRetry(() =>
      this.bot.api.createForumTopic(
        this.options.chatId,
        label.slice(0, TOPIC_NAME_LIMIT),
      ),
    );
    return topic.message_thread_id;
  }

  async deleteTopic(topicId: number): Promise<void> {
    await this.withRetry(() =>
      this.bot.api.deleteForumTopic(this.options.chatId, topicId),
    );
  }

  async topicExists(topicId: number): Promise<boolean> {
    const raw = this.bot.api.raw as unknown as {
      getForumTopic: GetForumTopicFn;
    };
    try {
      await raw.getForumTopic({
        chat_id: this.options.chatId,
        message_thread_id: topicId,
      });
      return true;
    } catch (err) {
      // Only "thread not found" means no; network/API errors must not
      // look like a missing topic or the bridge would create a duplicate.
      if (err instanceof GrammyError && /not found/i.test(err.description ?? "")) {
        return false;
      }
      throw err;
    }
  }

  private finishAsk(
    messageId: number,
    outcome: TelegramAskOutcome,
  ): void {
    const pending = this.pendingAsks.get(messageId);
    if (!pending) return;
    this.pendingAsks.delete(messageId);
    clearTimeout(pending.timer);
    pending.resolve(outcome);
    this.stripAskButtons(messageId);
  }

  private stripAskButtons(messageId: number): void {
    void this.bot.api
      .editMessageReplyMarkup(this.options.chatId, messageId, {
        reply_markup: undefined,
      })
      .catch(() => {});
  }

  private appendAskNote(
    messageId: number,
    html: string,
    noteHtml: string,
  ): void {
    void this.bot.api
      .editMessageText(this.options.chatId, messageId, `${html}\n${noteHtml}`, {
        parse_mode: "HTML",
      })
      .catch(() => {});
  }

  /**
   * Retries network-level failures (HttpError: DNS, connection resets,
   * timeouts) far harder than API errors: Telegram was never reached, so
   * a retry cannot trip over a server-side rejection.
   */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    let failed = 0;
    for (;;) {
      if (failed > 0) await sleep(this.retryDelayMs(lastError, failed));
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        const max =
          err instanceof HttpError
            ? this.retry.networkRetries
            : this.retry.apiRetries;
        if (failed >= max) throw err;
        failed++;
      }
    }
  }

  private retryDelayMs(err: unknown, retry: number): number {
    if (err instanceof HttpError) {
      return Math.min(this.retry.baseMs * 2 ** (retry - 1), this.retry.maxMs);
    }
    return this.retry.baseMs * retry;
  }

  private report(error: Error): void {
    this.options.onError?.(error);
  }
}
