/**
 * index.ts
 * --------
 * Entry point. Wires everything together:
 *   - load config + the three stores (seen mints, settings, champions)
 *   - start the Telegram bot + command handlers
 *   - create the Phase 1 (metadata) and Phase 2 (pool) Helius streams
 *   - open each stream only if its toggle is ON (credit guardrail)
 *   - on each event: dedupe -> match live keywords -> (only on match) enrich -> alert
 *   - graceful shutdown on SIGINT/SIGTERM
 *
 * Dev: run with `--simulate` (or `npm run simulate`) to push one fake matching
 * metadata event through the match -> supply -> alert path and confirm Telegram
 * formatting + buttons render, without waiting for a real launch.
 */

import { config, METAPLEX_TOKEN_METADATA_PROGRAM_ID, WSOL_MINT } from "./config";
import { logger } from "./logger";
import { SeenMintStore, ChampionStore } from "./store";
import { SettingsStore } from "./settings";
import {
  HeliusStream,
  decodeMetadataEvents,
  getMintSupply,
} from "./helius";
import { matchKeyword } from "./matcher";
import { poolProgramIds, evaluatePoolCreation, decideChampion, PoolCreation } from "./phase2";
import { DebugFeed } from "./debugfeed";
import { TelegramBot } from "./telegram";
import { MintAlert, LiquidityAlert } from "./types";
import * as os from "os";
import * as path from "path";

async function main(): Promise<void> {
  const startedAt = Date.now();
  logger.info("Starting Hide&Seek…");

  // ---- Stores ----
  const seenStore = new SeenMintStore(config.seenStorePath);
  const settings = new SettingsStore(config.settingsStorePath);
  const championStore = new ChampionStore(config.championStorePath);

  // ---- Debug pool-creation feed (separate bot/chat; send-only) ----
  const debugFeed = new DebugFeed({
    enabled: config.debugFeed.enabled,
    botToken: config.debugFeed.botToken,
    chatId: config.debugFeed.chatId,
  });

  // ---- Phase 1 stream: Metaplex Token Metadata program ----
  const phase1Stream = new HeliusStream({
    name: "phase1",
    accountInclude: [METAPLEX_TOKEN_METADATA_PROGRAM_ID],
    onTransaction: (result) => {
      handlePhase1(result).catch((err) =>
        logger.debug("phase1 handler error", err)
      );
    },
  });

  // ---- Phase 2 stream: DEX pool programs ----
  const phase2Stream = new HeliusStream({
    name: "phase2",
    accountInclude: poolProgramIds(),
    onTransaction: (result) => {
      handlePhase2(result).catch((err) =>
        logger.debug("phase2 handler error", err)
      );
    },
  });

  // ---- Telegram bot ----
  const bot = new TelegramBot({
    settings,
    seenStore,
    startedAt,
    onPhase1Change: (enabled) => (enabled ? phase1Stream.start() : phase1Stream.stop()),
    onPhase2Change: (enabled) => (enabled ? phase2Stream.start() : phase2Stream.stop()),
    getStreamState: () => ({
      phase1: phase1Stream.isConnected(),
      phase2: phase2Stream.isConnected(),
    }),
  });

  // ---- Event handlers ----

  /** Phase 1: metadata-creation -> dedupe -> match -> enrich -> alert -> record. */
  async function handlePhase1(result: any): Promise<void> {
    const events = decodeMetadataEvents(result);
    for (const ev of events) {
      // Dedupe BEFORE enrich (so we never spend DAS calls on seen mints).
      if (seenStore.has(ev.mint)) continue;

      // Match FIRST (name came free in the event) — non-matches cost 0 lookups.
      const { matched, keyword } = matchKeyword(
        ev.name,
        ev.symbol,
        settings.getKeywords()
      );
      if (!matched) {
        logger.debug(`no match: ${ev.symbol} / ${ev.name} (${ev.mint})`);
        continue;
      }

      logger.info(`MATCH (mint): ${ev.symbol} / ${ev.name} — ${ev.mint}`);

      // Enrich only on a match: fetch decimals + supply.
      const supply = await getMintSupply(ev.mint);

      const alert: MintAlert = {
        kind: "mint",
        name: ev.name,
        symbol: ev.symbol,
        mint: ev.mint,
        deployer: ev.feePayer,
        updateAuthority: ev.updateAuthority,
        matchedKeyword: keyword,
        supply: supply
          ? { uiSupply: supply.uiSupply, decimals: supply.decimals }
          : null,
      };
      bot.sendAlert(alert);

      // Record only after alerting, so a crash before alert doesn't hide a retry.
      seenStore.add(ev.mint);
    }
  }

  /** Phase 2: pool-creation -> match -> champion decision -> alert. */
  async function handlePhase2(result: any): Promise<void> {
    const alert = await evaluatePoolCreation(result, {
      seenStore,
      championStore,
      keywords: () => settings.getKeywords(),
      onPoolDetected: (c) => debugFeed.send(formatDebugLine(c)),
    });
    if (alert) {
      logger.info(
        `MATCH (liquidity/${alert.event}): ${alert.symbol} — ${alert.mint}`
      );
      bot.sendAlert(alert);
    }
  }

  // ---- Launch ----
  await bot.launch();

  // Phase-2 simulate: exercise the champion decision logic + Phase 2 alert
  // formatting through three scenarios, then exit.
  if (process.argv.includes("--simulate-phase2")) {
    await runPhase2Simulation(bot, debugFeed);
    return;
  }

  // Phase-1 simulate: fire one fake matching event, then exit after queue drains.
  if (process.argv.includes("--simulate") || process.env.SIMULATE === "true") {
    await runSimulation(bot);
    return;
  }

  // Startup credit warning + open streams per current toggles.
  logger.warn(
    "This bot consumes Helius streaming credits continuously while a stream " +
      "is connected. Set a usage/autoscaling alert in the Helius dashboard and " +
      "prefer running during the launch window rather than blindly 24/7."
  );

  if (settings.isPhase1Enabled()) phase1Stream.start();
  if (settings.isPhase2Enabled()) phase2Stream.start();

  if (settings.isPhase1Enabled() && settings.isPhase2Enabled()) {
    logger.warn(
      "Both Phase 1 AND Phase 2 streams are ON — two firehoses running at once " +
        "(~double the streaming-credit burn)."
    );
  }
  if (!settings.isPhase1Enabled() && !settings.isPhase2Enabled()) {
    logger.info("Both phases OFF — no streams connected (paused, no credit burn).");
  }

  logger.info("Hide&Seek is listening.");

  // ---- Graceful shutdown ----
  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}, shutting down…`);
    phase1Stream.stop();
    phase2Stream.stop();
    bot.stop(signal);
    process.exit(0);
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

/**
 * Dev-only: push a fake matching metadata event through the enrich -> alert path.
 * Uses the wSOL mint so getMintSupply returns real data and the buttons resolve.
 */
async function runSimulation(bot: TelegramBot): Promise<void> {
  logger.info("SIMULATE mode: sending one fake matching alert…");

  const fakeMint = WSOL_MINT; // real mint so supply/links resolve
  const supply = await getMintSupply(fakeMint);

  const alert: MintAlert = {
    kind: "mint",
    name: "Promethium Test",
    symbol: "PROM",
    mint: fakeMint,
    deployer: "11111111111111111111111111111111",
    updateAuthority: "11111111111111111111111111111111",
    matchedKeyword: "prom",
    supply: supply
      ? { uiSupply: supply.uiSupply, decimals: supply.decimals }
      : { uiSupply: 21_000_000, decimals: 9 },
  };
  bot.sendAlert(alert);

  // Give the throttle queue time to flush the message, then exit.
  await new Promise((r) => setTimeout(r, 3000));
  logger.info("SIMULATE done. Check your Telegram chat for the alert.");
  bot.stop("simulate-done");
  process.exit(0);
}

/**
 * Dev-only: exercise the REAL Phase 2 champion decision logic (decideChampion)
 * through three sequential pool events for one token, and send the resulting
 * alerts to Telegram. Uses a throwaway champion store so it never touches the
 * real champions.json. No network needed — USD sizes are injected.
 *
 * Scenarios:
 *   1. First pool ever ($5k)          -> ALERT ("first")
 *   2. Later, smaller pool ($2k)      -> SILENT (doesn't beat champion)
 *   3. Later, bigger pool ($25k)      -> ALERT ("largest", was $5k now $25k)
 */
async function runPhase2Simulation(bot: TelegramBot, debugFeed: DebugFeed): Promise<void> {
  logger.info("SIMULATE PHASE 2: exercising champion decision logic…");

  // Also fire a sample line at the debug feed so we can confirm delivery to the
  // separate (Robinhood) chat end-to-end.
  debugFeed.send(
    formatDebugLine({
      programName: "Raydium AMM v4 (simulated)",
      poolAddress: "PooL3333333333333333333333333333333333333333",
      mints: ["DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"],
      launched: ["DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"],
      feePayer: "11111111111111111111111111111111",
      signature: "SIMULATED",
    })
  );
  if (debugFeed.isEnabled()) {
    logger.info("  sent a sample line to the debug feed.");
  }

  // Throwaway store in the OS temp dir so we don't pollute the real one.
  const tmpChampionPath = path.join(os.tmpdir(), `hns-sim-champions-${process.pid}.json`);
  const champions = new ChampionStore(tmpChampionPath);

  // A real mint so the buttons/links resolve (BONK).
  const mint = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const name = "Prometheus Coin";
  const symbol = "PROM";
  const deployer = "11111111111111111111111111111111";

  const scenarios: Array<{ label: string; pool: string; usd: number }> = [
    { label: "first pool ($5k)", pool: "PooL1111111111111111111111111111111111111111", usd: 5_000 },
    { label: "smaller later pool ($2k)", pool: "PooL2222222222222222222222222222222222222222", usd: 2_000 },
    { label: "bigger later pool ($25k)", pool: "PooL3333333333333333333333333333333333333333", usd: 25_000 },
  ];

  for (const sc of scenarios) {
    // The caller measures the champion's live USD; here we read the last stored
    // value to simulate "measured live at compare time".
    const existing = champions.get(mint);
    const championUsdLive = existing ? existing.championUsdAtAlert : null;

    const decision = decideChampion(champions, mint, sc.pool, sc.usd, championUsdLive);

    if (!decision.shouldAlert) {
      logger.info(`  ${sc.label}: SILENT (did not beat champion $${championUsdLive})`);
      continue;
    }

    logger.info(`  ${sc.label}: ALERT (${decision.event})`);
    const alert: LiquidityAlert = {
      kind: "liquidity",
      name,
      symbol,
      mint,
      deployer,
      matchedKeyword: "prom",
      poolAddress: sc.pool,
      programName: "Raydium AMM v4 (simulated)",
      liquidityUsd: sc.usd,
      event: decision.event,
      previousUsd: decision.event === "largest" ? decision.previousUsd : undefined,
      wasMintAlerted: false,
    };
    bot.sendAlert(alert);
  }

  // Let the throttle queue flush (2 alerts * 1.2s + margin), then clean up + exit.
  await new Promise((r) => setTimeout(r, 5000));
  try {
    require("fs").unlinkSync(tmpChampionPath);
  } catch {
    /* ignore */
  }
  logger.info("SIMULATE PHASE 2 done. You should have received 2 alerts (first + largest).");
  bot.stop("simulate-phase2-done");
  process.exit(0);
}

/** Format a raw pool-creation detection for the debug feed (no enrichment). */
function formatDebugLine(c: PoolCreation): string {
  const launched = c.launched.length ? c.launched : c.mints;
  const mintLinks = launched
    .map((m) => `<a href="https://solscan.io/token/${m}">${m}</a>`)
    .join("\n");
  const poolPart = c.poolAddress
    ? `\n🏊 <b>Pool:</b> <a href="https://solscan.io/account/${c.poolAddress}">${c.poolAddress}</a>`
    : "";
  const txPart = c.signature
    ? `\n🔗 <a href="https://solscan.io/tx/${c.signature}">tx</a>`
    : "";
  return (
    `🌊 <b>Pool created</b> — ${c.programName}\n` +
    `🪙 <b>Mint(s):</b>\n${mintLinks || "?"}${poolPart}${txPart}`
  );
}

main().catch((err) => {
  logger.error("Fatal error on startup:", err);
  process.exit(1);
});
