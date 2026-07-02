/**
 * meta.ts
 * -------
 * Token name/symbol lookup for Phase 2. Unlike Phase 1 (where name/symbol arrive
 * FREE in the metadata-creation event), Phase 2 sees a pool creation and must
 * look the token up. Runs only on pool-creation candidates, so cost is fine.
 *
 * Primary: DAS getAsset (content.metadata + token_info.symbol). Falls back to
 * Dexscreener's baseToken name/symbol if DAS hasn't indexed the token yet.
 */

import { config } from "./config";
import { logger } from "./logger";
import { getLargestPair } from "./liquidity";

export interface TokenMeta {
  name: string;
  symbol: string;
}

export async function getTokenMeta(mint: string): Promise<TokenMeta | null> {
  // --- Primary: DAS getAsset ---
  try {
    const res = await fetch(config.heliusRpc, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "getAsset",
        method: "getAsset",
        params: { id: mint, displayOptions: { showFungible: true } },
      }),
    });
    const json: any = await res.json();
    const meta = json?.result?.content?.metadata;
    const tokenInfo = json?.result?.token_info;
    const name = meta?.name ?? "";
    const symbol = meta?.symbol ?? tokenInfo?.symbol ?? "";
    if (name || symbol) {
      return { name: String(name).trim(), symbol: String(symbol).trim() };
    }
  } catch (err) {
    logger.debug(`getTokenMeta: getAsset failed for ${mint}`, err);
  }

  // --- Fallback: Dexscreener base token ---
  try {
    const pair = await getLargestPair(mint);
    if (pair && (pair.baseName || pair.baseSymbol)) {
      return { name: pair.baseName, symbol: pair.baseSymbol };
    }
  } catch (err) {
    logger.debug(`getTokenMeta: dexscreener fallback failed for ${mint}`, err);
  }

  return null;
}
