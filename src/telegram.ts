/**
 * telegram.ts
 * -----------
 * The Telegraf bot: init, the command menu (§7) with admin auth, and the alert
 * sender (formatting + inline keyboard + a throttled outbound queue so a burst
 * of matches can't get us rate-limited).
 *
 * All commands are admin-only (TELEGRAM_ADMIN_IDS, or the chat owner if blank) —
 * anyone can find a public bot, so unauthenticated commands must not change state.
 */

import { Telegraf, Markup } from "telegraf";
import { config } from "./config";
import { logger } from "./logger";
import { SettingsStore } from "./settings";
import { SeenMintStore } from "./store";
import { AlertPayload, MintAlert, LiquidityAlert } from "./types";

export interface BotDeps {
  settings: SettingsStore;
  seenStore: SeenMintStore;
  startedAt: number;
  /** Called when /mint flips — index wires this to start/stop the Phase 1 stream. */
  onPhase1Change: (enabled: boolean) => void;
  /** Called when /liquidity flips — index wires this to start/stop Phase 2. */
  onPhase2Change: (enabled: boolean) => void;
  /** Called when /token2022 flips — index wires this to start/stop Phase 3. */
  onPhase3Change: (enabled: boolean) => void;
  /** Live WSS connection state for /status. */
  getStreamState: () => { phase1: boolean; phase2: boolean; phase3: boolean };
}

/** Escape text for Telegram HTML parse mode. */
function esc(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const ON = "🟢 ON";
const OFF = "🔴 OFF";

export class TelegramBot {
  readonly bot: Telegraf;
  private readonly deps: BotDeps;
  private readonly adminIds: Set<string>;

  // Outbound throttle queue (~1 msg/sec per chat; we use 1.2s to be safe).
  private queue: Array<() => Promise<void>> = [];
  private draining = false;

  constructor(deps: BotDeps) {
    this.deps = deps;
    this.bot = new Telegraf(config.telegramBotToken);

    // Admin allow-list; fall back to the chat owner if none configured.
    const ids =
      config.telegramAdminIds.length > 0
        ? config.telegramAdminIds
        : [config.telegramChatId];
    this.adminIds = new Set(ids.map((x) => String(x)));

    this.registerAuth();
    this.registerCommands();
  }

  // ---- Access control ----
  private registerAuth(): void {
    this.bot.use(async (ctx, next) => {
      const fromId = ctx.from?.id !== undefined ? String(ctx.from.id) : "";
      if (!this.adminIds.has(fromId)) {
        logger.debug(`Ignoring command from non-admin ${fromId}`);
        // Politely deny (only fires on actual messages).
        if (ctx.updateType === "message") {
          try {
            await ctx.reply("⛔ Not authorized.");
          } catch {
            /* ignore */
          }
        }
        return; // do NOT call next() — blocks all handlers
      }
      return next();
    });
  }

  // ---- Commands (§7) ----
  private registerCommands(): void {
    const s = this.deps.settings;

    this.bot.start(async (ctx) => {
      await ctx.replyWithHTML(
        `👋 <b>Hide&amp;Seek</b> — Solana keyword mint/liquidity alerts.\n\n` +
          this.stateSummary() +
          `\n\nUse /help to see all commands.`
      );
    });

    this.bot.help(async (ctx) => {
      await ctx.replyWithHTML(
        `<b>Commands</b>\n` +
          `/start — welcome + current state\n` +
          `/add &lt;word&gt; — add a keyword to watch (e.g. <code>/add prom</code>)\n` +
          `/delete &lt;word&gt; — remove a keyword (e.g. <code>/delete prom</code>)\n` +
          `/mint — toggle new-mint alerts (Phase 1)\n` +
          `/liquidity — toggle liquidity-live alerts (Phase 2)\n` +
          `/token2022 — toggle Token-2022 mint alerts (Phase 3, heavy)\n` +
          `/status — show what's on/off + keywords\n` +
          `/help — this message`
      );
    });

    this.bot.command("add", async (ctx) => {
      const word = this.arg(ctx.message.text);
      if (!word) {
        await ctx.reply("Usage: /add <word>  e.g.  /add prom");
        return;
      }
      const list = s.addKeyword(word);
      await ctx.replyWithHTML(
        `✅ Added <code>${esc(word.toLowerCase())}</code>.\nKeywords: ${this.kwList(
          list
        )}`
      );
    });

    this.bot.command("delete", async (ctx) => {
      const word = this.arg(ctx.message.text);
      if (!word) {
        await ctx.reply("Usage: /delete <word>  e.g.  /delete prom");
        return;
      }
      const list = s.removeKeyword(word);
      await ctx.replyWithHTML(
        `🗑️ Removed <code>${esc(word.toLowerCase())}</code>.\nKeywords: ${this.kwList(
          list
        )}`
      );
    });

    this.bot.command("mint", async (ctx) => {
      const enabled = s.togglePhase1();
      this.deps.onPhase1Change(enabled);
      await ctx.replyWithHTML(
        `Mint alerts (Phase 1): ${enabled ? ON : OFF}` + this.burnHint()
      );
    });

    this.bot.command("liquidity", async (ctx) => {
      const enabled = s.togglePhase2();
      this.deps.onPhase2Change(enabled);
      await ctx.replyWithHTML(
        `Liquidity alerts (Phase 2): ${enabled ? ON : OFF}` + this.burnHint()
      );
    });

    this.bot.command("token2022", async (ctx) => {
      const enabled = s.togglePhase3();
      this.deps.onPhase3Change(enabled);
      await ctx.replyWithHTML(
        `Token-2022 mint alerts (Phase 3): ${enabled ? ON : OFF}` +
          (enabled
            ? `\n⚠️ Heaviest firehose in the project — run during launch windows to save credits.`
            : "") +
          this.burnHint()
      );
    });

    this.bot.command("status", async (ctx) => {
      await ctx.replyWithHTML(this.stateSummary());
    });
  }

  /** Human-readable current state, used by /start and /status. */
  private stateSummary(): string {
    const s = this.deps.settings;
    const streams = this.deps.getStreamState();
    const uptimeSec = Math.floor((Date.now() - this.deps.startedAt) / 1000);

    const activeCount = [
      s.isPhase1Enabled(),
      s.isPhase2Enabled(),
      s.isPhase3Enabled(),
    ].filter(Boolean).length;

    return (
      `<b>Status</b>\n` +
      `Mint alerts (Phase 1): ${s.isPhase1Enabled() ? ON : OFF}\n` +
      `Liquidity alerts (Phase 2): ${s.isPhase2Enabled() ? ON : OFF}\n` +
      `Token-2022 mints (Phase 3): ${s.isPhase3Enabled() ? ON : OFF}\n` +
      `Keywords: ${this.kwList(s.getKeywords())}\n` +
      `WSS — P1: ${streams.phase1 ? "🟢" : "⚪"}, ` +
      `P2: ${streams.phase2 ? "🟢" : "⚪"}, ` +
      `P3: ${streams.phase3 ? "🟢" : "⚪"}\n` +
      `Seen mints: ${this.deps.seenStore.size}\n` +
      `Uptime: ${formatUptime(uptimeSec)}` +
      (activeCount >= 2
        ? `\n⚠️ ${activeCount} streams ON = ${activeCount} firehoses (~${activeCount}× streaming credits).`
        : "")
    );
  }

  private burnHint(): string {
    const s = this.deps.settings;
    const activeCount = [
      s.isPhase1Enabled(),
      s.isPhase2Enabled(),
      s.isPhase3Enabled(),
    ].filter(Boolean).length;
    if (activeCount === 0) return `\n💤 All streams OFF — no credit burn (paused).`;
    if (activeCount >= 2) {
      return `\n⚠️ ${activeCount} streams now ON — ~${activeCount}× the streaming-credit burn.`;
    }
    return "";
  }

  private kwList(list: string[]): string {
    return list.length ? list.map((k) => `<code>${esc(k)}</code>`).join(", ") : "(none)";
  }

  /** Extract the single argument after a command (everything after the word). */
  private arg(text: string): string {
    const parts = (text || "").trim().split(/\s+/);
    return parts.slice(1).join(" ").trim();
  }

  // ---- Startup / shutdown ----
  async launch(): Promise<void> {
    // Register the "/" menu with descriptions (§7).
    await this.bot.telegram.setMyCommands([
      { command: "start", description: "Welcome + open menu" },
      { command: "add", description: "Add a keyword to watch" },
      { command: "delete", description: "Remove a keyword" },
      { command: "mint", description: "Toggle new-mint alerts (Phase 1)" },
      { command: "liquidity", description: "Toggle liquidity-live alerts (Phase 2)" },
      { command: "token2022", description: "Toggle Token-2022 mint alerts (Phase 3, heavy)" },
      { command: "status", description: "Show what's on/off + keywords" },
      { command: "help", description: "List all commands" },
    ]);

    // Telegraf's launch() resolves only when the bot stops, so we don't await it.
    this.bot.launch();
    logger.info("Telegram bot launched");
  }

  stop(reason: string): void {
    try {
      this.bot.stop(reason);
    } catch {
      /* ignore */
    }
  }

  // ---- Alerts ----
  /** Public entry: format + enqueue an alert. */
  sendAlert(payload: AlertPayload): void {
    const { text, keyboard } =
      payload.kind === "mint"
        ? this.formatMintAlert(payload)
        : this.formatLiquidityAlert(payload);

    this.enqueue(async () => {
      await this.bot.telegram.sendMessage(config.telegramChatId, text, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...keyboard,
      });
    });
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue.push(task);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      try {
        await task();
      } catch (err) {
        logger.warn("Failed to send Telegram alert", err);
      }
      // ~1 msg/sec per chat; space to 1.2s to stay comfortably under the limit.
      await sleep(1200);
    }
    this.draining = false;
  }

  // ---- Formatting ----
  private formatMintAlert(a: MintAlert) {
    const supplyLine =
      a.supply && a.supply.uiSupply
        ? `💰 <b>Supply:</b> ${formatNumber(a.supply.uiSupply)}`
        : `💰 <b>Supply:</b> unknown`;

    const authorityLine =
      a.updateAuthority && a.updateAuthority !== a.deployer
        ? `\n🛠️ <b>Update authority:</b> <a href="https://solscan.io/account/${a.updateAuthority}">${a.updateAuthority}</a>`
        : "";

    const viaPart = a.via ? ` (via ${esc(a.via)})` : "";
    const kwPart = a.matchedKeyword
      ? ` (kw: <code>${esc(a.matchedKeyword)}</code>${
          a.matchedField === "address" ? " — matched CA" : ""
        })`
      : "";
    const text =
      `🚨 <b>New token minted</b>${viaPart}${kwPart}\n\n` +
      `🏷️ <b>${esc(a.name || "?")}</b> — <code>${esc(a.symbol || "?")}</code>\n` +
      `🪙 <b>Mint:</b> <a href="https://solscan.io/token/${a.mint}">${a.mint}</a>\n` +
      `👤 <b>Deployer:</b> <a href="https://solscan.io/account/${a.deployer}">${a.deployer}</a>` +
      authorityLine +
      `\n${supplyLine}\n` +
      `💧 <b>Liquidity:</b> no pool detected yet`;

    // Phase 1 buttons: NO swap buttons yet (pool unknown).
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.url("📊 Dexscreener", `https://dexscreener.com/solana/${a.mint}`),
        Markup.button.url("🔎 Solscan", `https://solscan.io/token/${a.mint}`),
      ],
      [
        Markup.button.url("⚡ Axiom", `https://axiom.trade/t/${a.mint}?chain=sol`),
        // Bloom: referral link from .env. Making it token-specific needs Bloom's
        // deep-link format confirmed — using the generic ref link for now.
        Markup.button.url("🌸 Bloom", config.bloomRefUrl),
      ],
    ]);

    return { text, keyboard };
  }

  private formatLiquidityAlert(a: LiquidityAlert) {
    const followUp = a.wasMintAlerted
      ? `🔁 <b>Liquidity now live</b> for <b>${esc(
          a.name || a.symbol || "token"
        )}</b> — you were alerted at mint.\n\n`
      : "";

    const caseLine =
      a.event === "first"
        ? `🟢 <b>New pool</b> — ${usd(a.liquidityUsd)} (first, now tradeable)`
        : `📈 <b>New pool</b> — ${usd(a.liquidityUsd)}`;

    const liqLine =
      a.liquidityUsd !== null
        ? `💧 <b>Liquidity:</b> ${usd(a.liquidityUsd)}`
        : `💧 <b>Liquidity:</b> unknown (not indexed yet)`;

    const text =
      followUp +
      `${caseLine}${a.matchedKeyword ? ` (kw: <code>${esc(a.matchedKeyword)}</code>)` : ""}\n\n` +
      `🏷️ <b>${esc(a.name || "?")}</b> — <code>${esc(a.symbol || "?")}</code>\n` +
      `🪙 <b>Mint:</b> <a href="https://solscan.io/token/${a.mint}">${a.mint}</a>\n` +
      (a.poolAddress
        ? `🏊 <b>Pool:</b> <a href="https://solscan.io/account/${a.poolAddress}">${a.poolAddress}</a> (${esc(a.programName)})\n`
        : `🏊 <b>Pool:</b> ${esc(a.programName)}\n`) +
      (a.deployer
        ? `👤 <b>Deployer:</b> <a href="https://solscan.io/account/${a.deployer}">${a.deployer}</a>\n`
        : "") +
      liqLine;

    // Phase 2 buttons: now render swap links too.
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.url("📊 Dexscreener", `https://dexscreener.com/solana/${a.mint}`),
        Markup.button.url("🔎 Solscan", `https://solscan.io/token/${a.mint}`),
      ],
      [
        Markup.button.url(
          "🌀 Raydium",
          `https://raydium.io/swap/?outputMint=${a.mint}&inputMint=sol`
        ),
        Markup.button.url(
          "☄️ Meteora",
          `https://www.meteora.ag/?token=${a.mint}`
        ),
      ],
      [
        Markup.button.url("⚡ Axiom", `https://axiom.trade/t/${a.mint}?chain=sol`),
        Markup.button.url("🌸 Bloom", config.bloomRefUrl),
      ],
    ]);

    return { text, keyboard };
  }
}

// ---- small helpers ----
function formatNumber(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Abbreviated USD: 500 -> $500, 25000 -> $25k, 1_200_000 -> $1.2m, 3e9 -> $3b. */
function usd(n: number | null | undefined): string {
  if (n === null || n === undefined) return "unknown";
  const abs = Math.abs(n);
  const trim = (x: number) => (Math.round(x * 10) / 10).toString(); // 1dp, strip .0
  if (abs >= 1e9) return `$${trim(n / 1e9)}b`;
  if (abs >= 1e6) return `$${trim(n / 1e6)}m`;
  if (abs >= 1e3) return `$${trim(n / 1e3)}k`;
  return `$${Math.round(n)}`;
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}h ${m}m ${s}s`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
