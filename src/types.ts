/**
 * types.ts
 * --------
 * Shared alert payload shapes, kept in their own file to avoid circular imports
 * between phase2.ts and telegram.ts.
 */

/** Phase 1 alert — a token was just minted (metadata created). */
export interface MintAlert {
  kind: "mint";
  name: string;
  symbol: string;
  mint: string;
  deployer: string; // fee payer of the tx
  updateAuthority: string; // metadata controller (if different)
  matchedKeyword?: string;
  matchedField?: "name" | "symbol" | "address"; // why it matched
  via?: string; // detection source, e.g. "Token-2022" (blank = classic Metaplex)
  supply?: {
    uiSupply: number;
    decimals: number;
  } | null;
}

/** Phase 2 alert — liquidity/a pool is now live for a token. */
export interface LiquidityAlert {
  kind: "liquidity";
  name: string;
  symbol: string;
  mint: string;
  deployer?: string;
  matchedKeyword?: string;
  poolAddress: string;
  programName: string;
  liquidityUsd: number | null; // null = couldn't measure (defaulted to alert)
  event: "first" | "largest"; // first pool ever vs. new all-time-largest
  previousUsd?: number; // for "largest" case
  wasMintAlerted: boolean; // was this mint already Phase 1-alerted?
}

export type AlertPayload = MintAlert | LiquidityAlert;
