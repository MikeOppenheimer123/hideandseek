/**
 * debugfeed.ts
 * ------------
 * A lightweight, SEND-ONLY Telegram feed for raw Phase 2 pool-creation detections
 * (every pool created, matches AND non-matches — no keyword filter, no enrichment).
 *
 * Deliberately independent of the main Telegraf bot in telegram.ts:
 *   - It only calls the Bot API `sendMessage` endpoint via fetch. It NEVER polls
 *     (no getUpdates / launch), so it can safely reuse a bot token that another
 *     project (e.g. the Robinhood tracker) is already running — no 409 conflict.
 *   - Throttled to ~1 msg/sec and capped queue so a burst can't flood Telegram
 *     or grow memory unbounded.
 *
 * If disabled or misconfigured, send() is a no-op.
 */

import { logger } from "./logger";

const MAX_QUEUE = 200; // drop oldest beyond this to bound memory on a burst

export class DebugFeed {
  private readonly enabled: boolean;
  private readonly botToken: string;
  private readonly chatId: string;
  private queue: string[] = [];
  private draining = false;
  private dropped = 0;

  constructor(opts: { enabled: boolean; botToken: string; chatId: string }) {
    this.botToken = opts.botToken;
    this.chatId = opts.chatId;
    // Only truly enabled if we also have a token + chat to send to.
    this.enabled = opts.enabled && !!opts.botToken && !!opts.chatId;

    if (opts.enabled && !this.enabled) {
      logger.warn(
        "POOL_DEBUG_FEED is on but DEBUG_FEED_BOT_TOKEN / DEBUG_FEED_CHAT_ID " +
          "is missing — debug feed disabled."
      );
    } else if (this.enabled) {
      logger.info(`Debug pool-creation feed enabled -> chat ${this.chatId}`);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Enqueue an HTML message for the debug feed (no-op if disabled). */
  send(html: string): void {
    if (!this.enabled) return;
    if (this.queue.length >= MAX_QUEUE) {
      this.queue.shift();
      this.dropped += 1;
      if (this.dropped % 50 === 1) {
        logger.warn(`Debug feed queue full — dropped ${this.dropped} message(s).`);
      }
    }
    this.queue.push(html);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    while (this.queue.length > 0) {
      const text = this.queue.shift()!;
      try {
        await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: this.chatId,
            text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          }),
        });
      } catch (err) {
        logger.debug("debug feed send failed", err);
      }
      await sleep(1100); // ~1 msg/sec
    }
    this.draining = false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
