/**
 * helius.ts
 * ---------
 * Everything that talks to Helius:
 *
 *  (a) HeliusStream — a reusable Enhanced-WebSocket `transactionSubscribe`
 *      client with heartbeat pings, auto-reconnect w/ backoff, and an optional
 *      idle-disconnect credit guardrail. Phase 1 and Phase 2 each create one.
 *
 *  (b) decodeMetadataEvents() — borsh-decodes CreateMetadataAccountV3 (and V2)
 *      instructions from BOTH top-level and inner (CPI) instructions, so we
 *      still catch launches routed through a Squads multisig / other program.
 *      Returns { mint, name, symbol, uri, feePayer, updateAuthority } per event.
 *
 *  (c) getMintSupply() — called ONLY after a keyword match, to fetch
 *      decimals + supply for the alert (the 21,000,000 confirmation signal).
 */

import WebSocket from "ws";
import { Connection, PublicKey } from "@solana/web3.js";
import { config, METAPLEX_TOKEN_METADATA_PROGRAM_ID } from "./config";
import { logger } from "./logger";
import { base58Decode } from "./base58";

// ---------------------------------------------------------------------------
// (a) HeliusStream — generic transactionSubscribe client
// ---------------------------------------------------------------------------

export interface StreamOptions {
  /** Human label for logs, e.g. "phase1" / "phase2". */
  name: string;
  /** Program IDs to include in the subscription's accountInclude filter. */
  accountInclude: string[];
  /**
   * Optional accountExclude list (credit-efficiency lever): drop any tx that
   * touches one of these accounts. Use to shed high-traffic noise (e.g. big
   * Token-2022 mints whose transfers you don't care about) — new-token
   * creations won't reference them, so they still come through.
   */
  accountExclude?: string[];
  /** Called with the raw `params.result` object of each transactionNotification. */
  onTransaction: (result: any) => void;
}

export class HeliusStream {
  private ws: WebSocket | null = null;
  private readonly opts: StreamOptions;

  private heartbeat: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  private stopped = true; // true when intentionally stopped (don't reconnect)
  private connected = false;
  private reconnectAttempts = 0;
  private lastMessageAt = 0;

  constructor(opts: StreamOptions) {
    this.opts = opts;
  }

  /** True when the socket is open and subscribed. */
  isConnected(): boolean {
    return this.connected;
  }

  /** Open the stream and keep it alive. Idempotent. */
  start(): void {
    if (!this.stopped) return; // already running
    this.stopped = false;
    this.connect();
  }

  /** Close the stream and stop reconnecting. Idempotent. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.cleanupTimers();
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.connected = false;
    logger.info(`[${this.opts.name}] stream stopped`);
  }

  private connect(): void {
    if (this.stopped) return;
    logger.info(`[${this.opts.name}] connecting to Helius Enhanced WSS…`);

    const ws = new WebSocket(config.heliusWss);
    this.ws = ws;

    ws.on("open", () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.lastMessageAt = Date.now();
      logger.info(`[${this.opts.name}] WSS open — subscribing`);
      this.subscribe();
      this.startHeartbeat();
      this.resetIdleTimer();
    });

    ws.on("message", (raw: WebSocket.RawData) => {
      this.lastMessageAt = Date.now();
      this.resetIdleTimer();
      this.handleMessage(raw);
    });

    ws.on("close", (code) => {
      this.connected = false;
      logger.warn(`[${this.opts.name}] WSS closed (code ${code})`);
      this.scheduleReconnect();
    });

    ws.on("error", (err) => {
      logger.warn(`[${this.opts.name}] WSS error: ${(err as Error).message}`);
      // 'close' fires after 'error'; reconnect is handled there.
    });

    // Respond to server pings to keep the connection healthy.
    ws.on("ping", () => {
      try {
        ws.pong();
      } catch {
        /* ignore */
      }
    });
  }

  private subscribe(): void {
    const filter: Record<string, unknown> = {
      failed: false,
      accountInclude: this.opts.accountInclude,
    };
    if (this.opts.accountExclude && this.opts.accountExclude.length > 0) {
      filter.accountExclude = this.opts.accountExclude;
    }
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "transactionSubscribe",
      params: [
        filter,
        {
          commitment: "confirmed",
          encoding: "jsonParsed",
          transactionDetails: "full",
          maxSupportedTransactionVersion: 0,
        },
      ],
    };
    this.ws?.send(JSON.stringify(request));
  }

  private handleMessage(raw: WebSocket.RawData): void {
    // Wrap EVERYTHING — never crash the process on an unexpected shape (§8).
    try {
      const msg = JSON.parse(raw.toString());

      // Subscription confirmation: { id, result: <subId> }
      if (msg.id === 1 && typeof msg.result === "number") {
        logger.info(`[${this.opts.name}] subscribed (sub id ${msg.result})`);
        return;
      }

      if (msg.method === "transactionNotification" && msg.params?.result) {
        this.opts.onTransaction(msg.params.result);
      }
    } catch (err) {
      logger.debug(`[${this.opts.name}] failed to handle message`, err);
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    // Helius drops idle sockets after ~5 min; ping every 30s.
    this.heartbeat = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.ping();
        } catch {
          /* ignore */
        }
      }
    }, 30_000);
  }

  private resetIdleTimer(): void {
    if (config.idleDisconnectMinutes <= 0) return; // guardrail disabled
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      logger.warn(
        `[${this.opts.name}] idle for ${config.idleDisconnectMinutes} min — ` +
          `closing stream to save streaming credits (guardrail).`
      );
      this.stop();
    }, config.idleDisconnectMinutes * 60_000);
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.clearHeartbeat();
    this.reconnectAttempts += 1;
    // Exponential backoff capped at 30s.
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30_000);
    logger.info(
      `[${this.opts.name}] reconnecting in ${Math.round(delay / 1000)}s ` +
        `(attempt ${this.reconnectAttempts})`
    );
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private cleanupTimers(): void {
    this.clearHeartbeat();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// (b) Metadata decoding
// ---------------------------------------------------------------------------

export interface MetadataEvent {
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  feePayer: string;
  updateAuthority: string;
  signature?: string;
}

// Metaplex Token Metadata instruction discriminators (first byte of ix data).
const IX_CREATE_METADATA_V3 = 33;
const IX_CREATE_METADATA_V2 = 16;

/**
 * Read a borsh string (u32 LE length prefix + UTF-8 bytes) and strip trailing
 * null padding (§13.1). Returns the value and the new offset.
 */
function readBorshString(
  buf: Buffer,
  offset: number
): { value: string; offset: number } {
  const len = buf.readUInt32LE(offset);
  offset += 4;
  const bytes = buf.subarray(offset, offset + len);
  offset += len;
  const value = bytes.toString("utf8").replace(/\0/g, "").trim();
  return { value, offset };
}

/**
 * Walk one transactionNotification result, decode every metadata-creation
 * instruction found at the top level OR in inner instructions (CPIs), and
 * return the resulting events.
 *
 * Non-metadata instructions and parse misses are skipped silently (debug log).
 */
export function decodeMetadataEvents(result: any): MetadataEvent[] {
  const events: MetadataEvent[] = [];

  const tx = result?.transaction;
  const message = tx?.transaction?.message;
  const meta = tx?.meta;
  if (!message) return events;

  // accountKeys: [{ pubkey, signer, writable, source }, ...] — fee payer is [0].
  const accountKeys: any[] = message.accountKeys || [];
  const feePayer =
    typeof accountKeys[0] === "string"
      ? accountKeys[0]
      : accountKeys[0]?.pubkey || "";

  const signature: string | undefined =
    result?.signature || (Array.isArray(tx?.transaction?.signatures)
      ? tx.transaction.signatures[0]
      : undefined);

  // Gather top-level + inner instructions into one flat list.
  const topLevel: any[] = message.instructions || [];
  const inner: any[] = [];
  for (const group of meta?.innerInstructions || []) {
    for (const ix of group.instructions || []) inner.push(ix);
  }

  for (const ix of [...topLevel, ...inner]) {
    try {
      const programId = ix.programId;
      if (programId !== METAPLEX_TOKEN_METADATA_PROGRAM_ID) continue;

      // jsonParsed does NOT decode Metaplex — data arrives as a Base58 string.
      const dataB58: string | undefined = ix.data;
      if (!dataB58) continue;

      const buf = base58Decode(dataB58);
      if (buf.length < 1) continue;

      const discriminator = buf[0];
      if (
        discriminator !== IX_CREATE_METADATA_V3 &&
        discriminator !== IX_CREATE_METADATA_V2
      ) {
        // Not a create-metadata instruction (updates, verifies, etc.) — skip.
        continue;
      }

      // DataV2 begins right after the 1-byte discriminator: name, symbol, uri.
      let cursor = 1;
      const nameRes = readBorshString(buf, cursor);
      cursor = nameRes.offset;
      const symbolRes = readBorshString(buf, cursor);
      cursor = symbolRes.offset;
      const uriRes = readBorshString(buf, cursor);

      // Account layout for CreateMetadataAccountV3:
      //   [0] metadata, [1] mint, [2] mintAuthority, [3] payer,
      //   [4] updateAuthority, [5] systemProgram, [6] rent(optional)
      const accounts: string[] = ix.accounts || [];
      const mint = accounts[1];
      const updateAuthority = accounts[4] || feePayer;

      if (!mint) {
        logger.debug("metadata ix had no mint account; skipping");
        continue;
      }

      events.push({
        mint,
        name: nameRes.value,
        symbol: symbolRes.value,
        uri: uriRes.value,
        feePayer,
        updateAuthority,
        signature,
      });
    } catch (err) {
      logger.debug("failed to decode a metadata instruction", err);
    }
  }

  return events;
}

// ---------------------------------------------------------------------------
// (c) Supply enrichment (only run on a keyword match)
// ---------------------------------------------------------------------------

export interface MintSupply {
  decimals: number;
  rawSupply: string; // integer string
  uiSupply: number; // rawSupply / 10^decimals
}

// A single shared Connection for the fallback path.
let sharedConnection: Connection | null = null;
function getConnection(): Connection {
  if (!sharedConnection) {
    sharedConnection = new Connection(config.heliusRpc, "confirmed");
  }
  return sharedConnection;
}

/**
 * Fetch decimals + supply for a matched mint.
 * Primary path: DAS getAsset (showFungible). Fallback: parse the mint account.
 * Returns null if both fail (alert can still send with "supply unknown").
 */
export async function getMintSupply(mint: string): Promise<MintSupply | null> {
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
    const info = json?.result?.token_info;
    if (info && info.supply !== undefined && info.decimals !== undefined) {
      const decimals = Number(info.decimals);
      const rawSupply = String(info.supply);
      return {
        decimals,
        rawSupply,
        uiSupply: Number(rawSupply) / 10 ** decimals,
      };
    }
  } catch (err) {
    logger.debug(`getAsset failed for ${mint}; trying mint account`, err);
  }

  // --- Fallback: parse the mint account directly ---
  try {
    const info = await getConnection().getParsedAccountInfo(new PublicKey(mint));
    const parsed: any = (info.value?.data as any)?.parsed;
    const mintInfo = parsed?.info;
    if (mintInfo && mintInfo.decimals !== undefined) {
      const decimals = Number(mintInfo.decimals);
      const rawSupply = String(mintInfo.supply ?? "0");
      return {
        decimals,
        rawSupply,
        uiSupply: Number(rawSupply) / 10 ** decimals,
      };
    }
  } catch (err) {
    logger.debug(`mint account parse failed for ${mint}`, err);
  }

  return null;
}
