/**
 * token2022.ts
 * ------------
 * Phase 3: catch Token-2022 token launches AT MINT TIME — the blind spot Phase 1
 * (Metaplex) can't see, because Token-2022 tokens store metadata inside the mint
 * (via the metadata extension) and create no Metaplex account.
 *
 * Why this matters: it gives the CONTRACT ADDRESS early (often minutes before
 * liquidity), so you can be pre-loaded when the pool drops instead of reacting.
 *
 * Two detection paths (both cheap — in-stream, no RPC):
 *   1. initializeMint / initializeMint2  (jsonParsed decodes these for free):
 *      gives the mint address + decimals at the earliest possible moment.
 *      We keyword-match on the MINT ADDRESS — this nails VANITY launches like
 *      promViso3… the instant they mint, before any name/symbol exists.
 *   2. SPL token-metadata-interface `Initialize` (raw borsh): carries the
 *      name/symbol when they're written. Lets us also match non-vanity tokens
 *      by name. Best-effort — some launchers write metadata via other routes.
 *
 * NOTE: watching the whole Token-2022 program is the heaviest firehose in the
 * project (transfers dominate its traffic). It's gated behind the /token2022
 * toggle and supports an accountExclude list (TOKEN2022_EXCLUDE_MINTS) to shed
 * high-traffic noise. Run it during launch windows, not blindly 24/7.
 */

import { TOKEN_2022_PROGRAM_ID } from "./config";
import { logger } from "./logger";
import { base58Decode } from "./base58";

export interface Token2022Event {
  mint: string;
  name?: string;
  symbol?: string;
  decimals?: number;
  feePayer: string;
  signature?: string;
}

// SPL token-metadata-interface `Initialize` discriminator = sha256(
// "spl_token_metadata_interface:initialize_account")[0..8]. (Verified computed.)
const METADATA_INIT_DISCRIMINATOR = Buffer.from([
  210, 225, 30, 162, 88, 184, 77, 141,
]);

/** Read a borsh string (u32 LE len + utf8), stripping null padding. */
function readBorshString(
  buf: Buffer,
  offset: number
): { value: string; offset: number } {
  const len = buf.readUInt32LE(offset);
  offset += 4;
  const bytes = buf.subarray(offset, offset + len);
  offset += len;
  return { value: bytes.toString("utf8").replace(/\0/g, "").trim(), offset };
}

/**
 * Decode Token-2022 mint-creation signals from one transactionNotification.
 * Returns one event per new mint found (deduped by mint within the tx).
 */
export function decodeToken2022Events(result: any): Token2022Event[] {
  const byMint = new Map<string, Token2022Event>();

  const tx = result?.transaction;
  const message = tx?.transaction?.message;
  const meta = tx?.meta;
  if (!message) return [];

  const accountKeys: any[] = message.accountKeys || [];
  const feePayer =
    typeof accountKeys[0] === "string"
      ? accountKeys[0]
      : accountKeys[0]?.pubkey || "";

  const signature: string | undefined =
    result?.signature ||
    (Array.isArray(tx?.transaction?.signatures)
      ? tx.transaction.signatures[0]
      : undefined);

  // Flatten top-level + inner instructions.
  const topLevel: any[] = message.instructions || [];
  const inner: any[] = [];
  for (const group of meta?.innerInstructions || []) {
    for (const ix of group.instructions || []) inner.push(ix);
  }

  const upsert = (mint: string, patch: Partial<Token2022Event>) => {
    if (!mint) return;
    const existing = byMint.get(mint) || { mint, feePayer, signature };
    byMint.set(mint, { ...existing, ...patch });
  };

  for (const ix of [...topLevel, ...inner]) {
    try {
      if (ix.programId !== TOKEN_2022_PROGRAM_ID) continue;

      // Path 1: jsonParsed decodes initializeMint / initializeMint2 for free.
      const parsedType = ix.parsed?.type;
      if (parsedType === "initializeMint" || parsedType === "initializeMint2") {
        const info = ix.parsed?.info || {};
        upsert(info.mint, {
          decimals:
            info.decimals !== undefined ? Number(info.decimals) : undefined,
        });
        continue;
      }

      // Path 2: raw metadata-interface Initialize (carries name/symbol).
      if (ix.data) {
        const buf = base58Decode(ix.data);
        if (
          buf.length >= 8 &&
          buf.subarray(0, 8).equals(METADATA_INIT_DISCRIMINATOR)
        ) {
          let cursor = 8;
          const nameRes = readBorshString(buf, cursor);
          cursor = nameRes.offset;
          const symbolRes = readBorshString(buf, cursor);
          // Accounts for Initialize: [metadata, updateAuthority, mint, mintAuthority]
          const accounts: string[] = ix.accounts || [];
          const mint = accounts[2] || "";
          upsert(mint, { name: nameRes.value, symbol: symbolRes.value });
        }
      }
    } catch (err) {
      logger.debug("token2022: failed to inspect an instruction", err);
    }
  }

  return Array.from(byMint.values());
}
