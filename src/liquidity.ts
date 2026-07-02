/**
 * liquidity.ts
 * ------------
 * USD-liquidity + metadata lookups for Phase 2. These run ONLY on rare keyword
 * matches (never on the firehose), so rate limits / cost are a non-issue — but
 * we still handle "not indexed yet" gracefully (very new pools lag).
 *
 * PREFERRED source: the Dexscreener API, which returns pool liquidity ALREADY
 * denominated in USD — no price fetch/convert needed, and it gives us the pool
 * (pair) address too. Fallback: a live SOL/USDC price feed for on-chain reserve
 * math (kept minimal; Dexscreener covers the common case).
 */

import { logger } from "./logger";

const DEX_BASE = "https://api.dexscreener.com/latest/dex";

export interface DexPair {
  pairAddress: string;
  dexId: string;
  liquidityUsd: number;
  baseMint: string;
  baseSymbol: string;
  baseName: string;
  quoteSymbol: string;
}

/** Small typed fetch helper with a timeout. */
async function getJson(url: string, timeoutMs = 8000): Promise<any | null> {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    logger.debug(`fetch failed: ${url}`, err);
    return null;
  }
}

function toPair(p: any): DexPair {
  return {
    pairAddress: p?.pairAddress ?? "",
    dexId: p?.dexId ?? "",
    liquidityUsd: Number(p?.liquidity?.usd ?? 0),
    baseMint: p?.baseToken?.address ?? "",
    baseSymbol: p?.baseToken?.symbol ?? "",
    baseName: p?.baseToken?.name ?? "",
    quoteSymbol: p?.quoteToken?.symbol ?? "",
  };
}

/** All Solana pairs Dexscreener knows for a token mint. */
export async function getTokenPairs(mint: string): Promise<DexPair[]> {
  const json = await getJson(`${DEX_BASE}/tokens/${mint}`);
  const pairs: any[] = json?.pairs || [];
  return pairs
    .filter((p) => p?.chainId === "solana")
    .map(toPair)
    .filter((p) => p.pairAddress);
}

/** A single pair by its address (used to re-measure the champion live). */
export async function getPairByAddress(
  pairAddress: string
): Promise<DexPair | null> {
  const json = await getJson(`${DEX_BASE}/pairs/solana/${pairAddress}`);
  const pairs: any[] = json?.pairs || (json?.pair ? [json.pair] : []);
  if (!pairs.length) return null;
  return toPair(pairs[0]);
}

/** The largest-liquidity pair for a mint, or null if none indexed yet. */
export async function getLargestPair(mint: string): Promise<DexPair | null> {
  const pairs = await getTokenPairs(mint);
  if (!pairs.length) return null;
  return pairs.reduce((best, p) => (p.liquidityUsd > best.liquidityUsd ? p : best));
}

/**
 * Live USD liquidity for a specific pool address, retrying briefly since a
 * brand-new pool may not be indexed yet. Returns null if still unknown — the
 * caller should then DEFAULT TO ALERTING rather than dropping (§12.4).
 */
export async function getPoolUsdLiquidity(
  pairAddress: string,
  retries = 3,
  delayMs = 2500
): Promise<number | null> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const pair = await getPairByAddress(pairAddress);
    if (pair && pair.liquidityUsd > 0) return pair.liquidityUsd;
    if (attempt < retries) await sleep(delayMs);
  }
  return null;
}

/** Live SOL/USD price (fallback path for on-chain reserve math). */
export async function getSolPriceUsd(): Promise<number | null> {
  const json = await getJson(
    `${DEX_BASE}/tokens/So11111111111111111111111111111111111111112`
  );
  const p = (json?.pairs || []).find((x: any) => x?.priceUsd);
  return p ? Number(p.priceUsd) : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
