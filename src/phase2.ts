/**
 * phase2.ts
 * ---------
 * "Liquidity is live" detection. Works EXACTLY like Phase 1, just on a
 * different event: a broad scan of new pool CREATIONS across the DEX programs,
 * keyword-matched by ticker. No CA needed, no targeted-poll mode.
 *
 * Pipeline for each pool-program transaction:
 *   1. Confirm a pool-CREATION instruction is present (not an add/swap) by
 *      matching the program's create discriminator. This is what stops later
 *      LPs into an existing pool from triggering us.
 *   2. Extract the token mints from the tx's post-token-balances (robust across
 *      programs), and treat the non-quote side as the launched token.
 *   3. Enrich name/symbol (Dexscreener/DAS) and run the SAME matcher.
 *   4. Alert decision (persisted champion per mint):
 *        - first pool ever   -> ALWAYS alert, record champion.
 *        - later pool         -> alert only if its live USD liquidity beats the
 *                                champion's live USD liquidity (both measured
 *                                now). If it wins, it becomes the new champion.
 *   5. Cross-reference the Phase 1 seen-store for the "you were alerted at mint"
 *      follow-up prefix.
 *
 * NOTE ON PROGRAM IDS / INSTRUCTIONS: all 5 program IDs and all create-
 * instruction discriminators/tags below are VERIFIED (see the block above the
 * POOL_PROGRAMS registry for how). Pool addresses are resolved via Dexscreener's
 * authoritative pair address rather than a guessed account index.
 */

import { config } from "./config";
import { logger } from "./logger";
import { SeenMintStore, ChampionStore } from "./store";
import { matchKeyword } from "./matcher";
import { getTokenMeta } from "./meta";
import { getLargestPair, getPoolUsdLiquidity } from "./liquidity";
import { LiquidityAlert } from "./types";

interface PoolProgram {
  name: string;
  programId: string;
  /** Returns true if this instruction's data is a pool-CREATION instruction. */
  isCreate: (data: Buffer) => boolean;
  /** Best-effort index of the pool/pair account in the ix accounts (or null). */
  poolAccountIndex: number | null;
}

/**
 * VERIFIED constants (checked July 2026).
 *
 * All program IDs confirmed on Solscan/official repos. All Anchor discriminators
 * below are the first 8 bytes of sha256("global:<snake_name>") — the instruction
 * NAMES were read from each program's on-chain source (`lib.rs`), and the
 * discriminator method itself was cross-checked against ground-truth values
 * embedded in the Meteora DLMM IDL and the Orca generated Rust client (exact
 * matches). Raydium AMM v4 is pre-Anchor, so it uses a 1-byte enum tag instead
 * (Initialize2 = tag 1, confirmed from instruction.rs `unpack`).
 *
 * We match MULTIPLE create-instruction variants per program (permissioned /
 * customizable / v2 / Token-2022) so alt launch routes aren't missed.
 *
 * Pool ADDRESS is intentionally resolved via Dexscreener (authoritative pair
 * address) rather than a guessed account index, so `poolAccountIndex` is null
 * everywhere — the account layouts were not independently verified and a wrong
 * index would link the wrong account.
 */

/** Build an isCreate() that matches any of the given 8-byte discriminators. */
function anchorCreate(discriminators: number[][]): (data: Buffer) => boolean {
  const set = discriminators.map((d) => Buffer.from(d));
  return (data: Buffer) =>
    data.length >= 8 && set.some((d) => data.subarray(0, 8).equals(d));
}

const POOL_PROGRAMS: PoolProgram[] = [
  {
    name: "Raydium AMM v4",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // confirmed
    // Pre-Anchor: 1-byte enum tag. Initialize2 = tag 1 (confirmed in unpack()).
    isCreate: (data) => data.length >= 1 && data[0] === 1,
    poolAccountIndex: null,
  },
  {
    name: "Orca Whirlpool",
    programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", // confirmed
    // initialize_pool + initialize_pool_v2 (Token-2022). Discriminators match
    // the Orca generated Rust client exactly.
    isCreate: anchorCreate([
      [95, 180, 10, 172, 84, 174, 232, 40], // initialize_pool
      [207, 45, 87, 242, 27, 63, 204, 67], // initialize_pool_v2
    ]),
    poolAccountIndex: null,
  },
  {
    name: "Raydium CPMM",
    programId: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", // confirmed (was wrong before)
    // initialize + initialize_with_permission (names from cp-swap lib.rs).
    isCreate: anchorCreate([
      [175, 175, 109, 31, 13, 152, 155, 237], // initialize
      [63, 55, 254, 65, 49, 178, 89, 121], // initialize_with_permission
    ]),
    poolAccountIndex: null,
  },
  {
    name: "Raydium CLMM",
    programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", // confirmed
    // create_pool + create_customizable_pool (names from clmm lib.rs).
    isCreate: anchorCreate([
      [233, 146, 209, 142, 207, 104, 64, 188], // create_pool
      [43, 68, 212, 167, 89, 47, 164, 1], // create_customizable_pool
    ]),
    poolAccountIndex: null,
  },
  {
    name: "Meteora DLMM",
    programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", // confirmed
    // All 4 permissionless lb-pair create variants (discriminators from DLMM IDL).
    isCreate: anchorCreate([
      [45, 154, 237, 210, 221, 15, 166, 92], // initialize_lb_pair
      [73, 59, 36, 120, 237, 83, 108, 198], // initialize_lb_pair2
      [46, 39, 41, 135, 111, 183, 200, 64], // initialize_customizable_permissionless_lb_pair
      [243, 73, 129, 126, 51, 19, 241, 107], // ..._lb_pair2
    ]),
    poolAccountIndex: null,
  },
];

// Apply the PHASE2_DISABLED_PROGRAMS filter (e.g. "orca" turns off Orca Whirlpool).
const ACTIVE_PROGRAMS = POOL_PROGRAMS.filter(
  (p) =>
    !config.phase2DisabledPrograms.some((d) => p.name.toLowerCase().includes(d))
);
const DISABLED_PROGRAMS = POOL_PROGRAMS.filter((p) => !ACTIVE_PROGRAMS.includes(p));
if (DISABLED_PROGRAMS.length) {
  logger.info(
    `Phase 2: disabled program(s): ${DISABLED_PROGRAMS.map((p) => p.name).join(", ")}`
  );
}

const PROGRAM_BY_ID = new Map(ACTIVE_PROGRAMS.map((p) => [p.programId, p]));

/** Program IDs to subscribe to (Phase 2 accountInclude) — active programs only. */
export function poolProgramIds(): string[] {
  return ACTIVE_PROGRAMS.map((p) => p.programId);
}

export interface PoolCreation {
  programName: string;
  poolAddress: string; // may be "" if we couldn't determine it from the ix
  mints: string[]; // all token mints seen in the tx
  launched: string[]; // mints that aren't known quote tokens (the launched side)
  feePayer: string;
  signature: string; // tx signature (for a Solscan link in the debug feed)
}

// Base58 not needed here — instruction data for these programs still arrives as
// Base58, so we decode it the same way Phase 1 does.
import { base58Decode } from "./base58";

/** Detect the FIRST pool-creation instruction in a tx, or null. */
export function detectPoolCreation(result: any): PoolCreation | null {
  const tx = result?.transaction;
  const message = tx?.transaction?.message;
  const meta = tx?.meta;
  if (!message) return null;

  const accountKeys: any[] = message.accountKeys || [];
  const feePayer =
    typeof accountKeys[0] === "string"
      ? accountKeys[0]
      : accountKeys[0]?.pubkey || "";

  const signature: string =
    result?.signature ||
    (Array.isArray(tx?.transaction?.signatures) ? tx.transaction.signatures[0] : "") ||
    "";

  // Flatten top-level + inner instructions.
  const topLevel: any[] = message.instructions || [];
  const inner: any[] = [];
  for (const group of meta?.innerInstructions || []) {
    for (const ix of group.instructions || []) inner.push(ix);
  }

  for (const ix of [...topLevel, ...inner]) {
    try {
      const program = PROGRAM_BY_ID.get(ix.programId);
      if (!program) continue;
      if (!ix.data) continue;

      const data = base58Decode(ix.data);
      if (!program.isCreate(data)) continue;

      // Found a creation instruction. Gather mints from token balances (robust
      // across programs) and the best-effort pool address from ix accounts.
      const mints = collectMints(meta);
      let poolAddress = "";
      if (program.poolAccountIndex !== null && ix.accounts) {
        poolAddress = ix.accounts[program.poolAccountIndex] || "";
      }

      return {
        programName: program.name,
        poolAddress,
        mints,
        launched: launchedMints(mints),
        feePayer,
        signature,
      };
    } catch (err) {
      logger.debug("phase2: failed to inspect an instruction", err);
    }
  }
  return null;
}

/** Unique token mints referenced by a tx (from post/pre token balances). */
function collectMints(meta: any): string[] {
  const set = new Set<string>();
  for (const b of meta?.postTokenBalances || []) {
    if (b?.mint) set.add(b.mint);
  }
  for (const b of meta?.preTokenBalances || []) {
    if (b?.mint) set.add(b.mint);
  }
  return Array.from(set);
}

/** Pick the launched-token mints (everything that isn't a known quote mint). */
function launchedMints(mints: string[]): string[] {
  const quotes = new Set(config.quoteMints);
  const launched = mints.filter((m) => !quotes.has(m));
  // token-token pool (no quote side) — return all, caller matches either (§13.6)
  return launched.length > 0 ? launched : mints;
}

export interface Phase2Deps {
  seenStore: SeenMintStore;
  championStore: ChampionStore;
  keywords: () => string[];
  /** Optional: called for EVERY detected pool creation (matches + non-matches). */
  onPoolDetected?: (creation: PoolCreation) => void;
}

/**
 * Evaluate a pool-creation tx and return an alert payload if we should alert,
 * else null. Enrichment + USD measurement happen here (only on matches).
 */
export async function evaluatePoolCreation(
  result: any,
  deps: Phase2Deps
): Promise<LiquidityAlert | null> {
  const creation = detectPoolCreation(result);
  if (!creation) return null;

  // Raw debug feed: report EVERY detected pool creation, before any keyword
  // filtering or enrichment (cheap — no network).
  deps.onPoolDetected?.(creation);

  const candidates = creation.launched;

  for (const mint of candidates) {
    // Enrich name/symbol so we can keyword-match (same as Phase 1's matcher).
    const meta = await getTokenMeta(mint);
    if (!meta) continue;

    const { matched, keyword } = matchKeyword(
      meta.name,
      meta.symbol,
      deps.keywords()
    );
    if (!matched) continue;

    // Resolve the pool address + its live USD liquidity. Prefer the address we
    // parsed from the ix; otherwise use Dexscreener's largest indexed pair.
    let poolAddress = creation.poolAddress;
    let liquidityUsd: number | null = null;

    if (poolAddress) {
      liquidityUsd = await getPoolUsdLiquidity(poolAddress);
    }
    if (!poolAddress || liquidityUsd === null) {
      const largest = await getLargestPair(mint);
      if (largest) {
        poolAddress = poolAddress || largest.pairAddress;
        if (liquidityUsd === null) liquidityUsd = largest.liquidityUsd;
      }
    }

    const wasMintAlerted = deps.seenStore.has(mint);

    // Measure the current champion's liquidity LIVE (a pool's USD size drifts as
    // the token moves, so we never compare against a frozen/remembered size).
    const existing = deps.championStore.get(mint);
    const championUsdLive = existing
      ? (await getPoolUsdLiquidity(existing.championPoolAddress, 1, 1500)) ??
        existing.championUsdAtAlert
      : null;

    const decision = decideChampion(
      deps.championStore,
      mint,
      poolAddress,
      liquidityUsd,
      championUsdLive
    );

    if (!decision.shouldAlert) {
      logger.debug(
        `phase2: pool for ${mint} ($${liquidityUsd}) did not beat champion ` +
          `($${championUsdLive}); staying silent`
      );
      continue;
    }

    return {
      kind: "liquidity",
      name: meta.name,
      symbol: meta.symbol,
      mint,
      deployer: creation.feePayer,
      matchedKeyword: keyword,
      poolAddress,
      programName: creation.programName,
      liquidityUsd,
      event: decision.event,
      previousUsd: decision.event === "largest" ? decision.previousUsd : undefined,
      wasMintAlerted,
    };
  }

  return null;
}

export type ChampionDecision =
  | { shouldAlert: true; event: "first" }
  | { shouldAlert: true; event: "largest"; previousUsd: number }
  | { shouldAlert: false };

/**
 * The core alert decision (§12.4), extracted as a pure-ish function so it can be
 * unit-tested / simulated without a live pool. Mutates the champion store when
 * it decides to alert (records/promotes the champion).
 *
 *   - No champion yet  -> first pool ever -> ALWAYS alert, record champion.
 *   - Later pool       -> alert only if newUsd beats the champion's live USD.
 *                         If newUsd is null (couldn't measure) -> default to
 *                         alerting rather than dropping.
 *
 * `championUsdLive` is passed in (measured by the caller) so this stays testable.
 */
export function decideChampion(
  championStore: ChampionStore,
  mint: string,
  poolAddress: string,
  newUsd: number | null,
  championUsdLive: number | null
): ChampionDecision {
  const champion = championStore.get(mint);

  if (!champion) {
    championStore.set(mint, {
      championPoolAddress: poolAddress,
      championUsdAtAlert: newUsd ?? 0,
    });
    return { shouldAlert: true, event: "first" };
  }

  const prevUsd = championUsdLive ?? champion.championUsdAtAlert;
  const beats = newUsd === null || newUsd > prevUsd;
  if (!beats) return { shouldAlert: false };

  championStore.set(mint, {
    championPoolAddress: poolAddress,
    championUsdAtAlert: newUsd ?? prevUsd,
  });
  return { shouldAlert: true, event: "largest", previousUsd: prevUsd };
}
