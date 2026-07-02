/**
 * config.ts
 * ---------
 * Loads environment variables (via dotenv) and exposes IMMUTABLE infrastructure
 * config: API keys, tokens, file paths, admin IDs, endpoint constants.
 *
 * It also carries the SEED DEFAULTS for the runtime settings store (keywords +
 * phase toggles). Those seeds are only used the very first time the bot runs —
 * after that, the settings file on disk is the source of truth (see settings.ts).
 *
 * If any REQUIRED env var is missing we throw immediately at startup with a
 * clear message, so the process never limps along half-configured.
 */

import * as dotenv from "dotenv";
import * as path from "path";

dotenv.config();

/** Read a required env var or throw a clear startup error. */
function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    throw new Error(
      `Missing required environment variable: ${name}. ` +
        `Copy .env.example to .env and fill it in.`
    );
  }
  return value.trim();
}

/** Read an optional env var, falling back to a default. */
function optional(name: string, fallback = ""): string {
  const value = process.env[name];
  return value !== undefined && value.trim() !== "" ? value.trim() : fallback;
}

/** Parse a boolean-ish env string ("true"/"1"/"yes"). */
function parseBool(value: string, fallback: boolean): boolean {
  if (value === "") return fallback;
  return ["true", "1", "yes", "on"].includes(value.toLowerCase());
}

/** Parse a comma-separated list into a trimmed, non-empty array. */
function parseList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const HELIUS_API_KEY = required("HELIUS_API_KEY");

// ---- On-chain program constants (§9) ------------------------------------
export const METAPLEX_TOKEN_METADATA_PROGRAM_ID =
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
export const TOKEN_PROGRAM_ID =
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

// Well-known quote-token mints (the "not the launched token" side of a pool).
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

export const config = {
  // ---- Required infra ----
  heliusApiKey: HELIUS_API_KEY,
  telegramBotToken: required("TELEGRAM_BOT_TOKEN"),
  telegramChatId: required("TELEGRAM_CHAT_ID"),

  // ---- Access control ----
  // Admin user IDs allowed to run commands. If empty, we fall back to the
  // TELEGRAM_CHAT_ID owner (handled in telegram.ts).
  telegramAdminIds: parseList(optional("TELEGRAM_ADMIN_IDS")),

  // ---- Endpoints (derived from the API key) ----
  heliusWss: `wss://atlas-mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`,
  heliusRpc: `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`,

  // ---- File paths for the JSON stores ----
  seenStorePath: path.resolve(optional("SEEN_STORE_PATH", "./seen-mints.json")),
  settingsStorePath: path.resolve(
    optional("SETTINGS_STORE_PATH", "./settings.json")
  ),
  championStorePath: path.resolve(
    optional("CHAMPION_STORE_PATH", "./champions.json")
  ),

  // ---- Buttons / referral ----
  bloomRefUrl: optional(
    "BLOOM_REF_URL",
    "https://t.me/BloomSolana_bot?start=ref_YOUR_REF_CODE"
  ),

  // ---- Guardrails ----
  // Close a stream if idle for this many minutes. 0/blank = never auto-close.
  idleDisconnectMinutes: parseInt(optional("IDLE_DISCONNECT_MINUTES", "0"), 10) || 0,

  // Quote mints for Phase 2 pool parsing.
  quoteMints:
    parseList(optional("QUOTE_MINTS")).length > 0
      ? parseList(optional("QUOTE_MINTS"))
      : [WSOL_MINT, USDC_MINT, USDT_MINT],

  // Phase 2 DEX programs to DISABLE (comma-separated, case-insensitive substring
  // of the program name — e.g. "orca" disables "Orca Whirlpool"). Blank = all on.
  phase2DisabledPrograms: parseList(optional("PHASE2_DISABLED_PROGRAMS")).map((s) =>
    s.toLowerCase()
  ),

  logLevel: optional("LOG_LEVEL", "info"),

  // ---- Debug pool-creation feed (Phase 2) ----
  // A raw, unenriched feed of EVERY detected pool creation (matches AND
  // non-matches), sent to a SEPARATE Telegram bot/chat so it doesn't pollute the
  // main alert chat. Send-only (no polling), so it can safely reuse a bot token
  // that another project is already running. Only active while Phase 2 streams.
  debugFeed: {
    enabled: parseBool(optional("POOL_DEBUG_FEED", "false"), false),
    botToken: optional("DEBUG_FEED_BOT_TOKEN"),
    chatId: optional("DEBUG_FEED_CHAT_ID"),
  },

  // Token-2022 mint watcher (Phase 3): optional accountExclude list of
  // high-traffic mints to shed transfer noise and save streaming credits.
  token2022ExcludeMints: parseList(optional("TOKEN2022_EXCLUDE_MINTS")),

  // ---- SEED DEFAULTS for the settings store (first-run only) ----
  seed: {
    keywords: parseList(optional("MATCH_KEYWORDS", "prom")).map((k) =>
      k.toLowerCase()
    ),
    phase1Enabled: parseBool(optional("PHASE1_ENABLED", "true"), true),
    phase2Enabled: parseBool(optional("PHASE2_ENABLED", "false"), false),
    phase3Enabled: parseBool(optional("PHASE3_ENABLED", "false"), false),
  },
};

export type Config = typeof config;
