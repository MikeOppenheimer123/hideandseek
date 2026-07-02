/**
 * store.ts
 * --------
 * Tiny hand-rolled JSON file stores (NO lowdb — its v7 is ESM-only and would
 * force the whole project to ESM; the brief forbids it).
 *
 * Two stores live here:
 *   1. SeenMintStore   — a Set<string> of mint addresses we've already alerted
 *                        on (dedupe, so restarts don't re-alert).
 *   2. ChampionStore   — Phase 2 per-mint record of the largest pool we've
 *                        alerted on (mint -> { championPoolAddress, championUsdAtAlert }).
 *
 * Both load on start and persist atomically on every write (write to a temp
 * file, then rename — so a crash mid-write can't corrupt the real file).
 */

import * as fs from "fs";
import * as path from "path";
import { logger } from "./logger";

/** Atomically write JSON: temp file first, then rename over the target. */
function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Unique-ish temp name in the same dir (rename is only atomic within a fs).
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

/** Read+parse JSON, or return `fallback` if the file is missing/corrupt. */
function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    logger.warn(`Failed to read/parse ${filePath}; using fallback.`, err);
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// SeenMintStore — dedupe set of mints we've already alerted on.
// ---------------------------------------------------------------------------
export class SeenMintStore {
  private readonly filePath: string;
  private readonly seen: Set<string>;

  constructor(filePath: string) {
    this.filePath = filePath;
    const arr = readJson<string[]>(filePath, []);
    this.seen = new Set(Array.isArray(arr) ? arr : []);
    logger.info(`Loaded ${this.seen.size} seen mint(s) from ${filePath}`);
  }

  has(mint: string): boolean {
    return this.seen.has(mint);
  }

  add(mint: string): void {
    if (this.seen.has(mint)) return;
    this.seen.add(mint);
    this.persist();
  }

  get size(): number {
    return this.seen.size;
  }

  private persist(): void {
    atomicWriteJson(this.filePath, Array.from(this.seen));
  }
}

// ---------------------------------------------------------------------------
// ChampionStore — Phase 2 largest-pool tracking, per mint.
// ---------------------------------------------------------------------------
export interface ChampionRecord {
  championPoolAddress: string;
  championUsdAtAlert: number;
}

export class ChampionStore {
  private readonly filePath: string;
  private readonly map: Map<string, ChampionRecord>;

  constructor(filePath: string) {
    this.filePath = filePath;
    const obj = readJson<Record<string, ChampionRecord>>(filePath, {});
    this.map = new Map(Object.entries(obj || {}));
    logger.info(`Loaded ${this.map.size} champion record(s) from ${filePath}`);
  }

  /** Returns the champion record for a mint, or undefined if we've never alerted. */
  get(mint: string): ChampionRecord | undefined {
    return this.map.get(mint);
  }

  /** True if we've never alerted on any pool for this mint. */
  hasNone(mint: string): boolean {
    return !this.map.has(mint);
  }

  /** Record/overwrite the champion pool for a mint. */
  set(mint: string, record: ChampionRecord): void {
    this.map.set(mint, record);
    this.persist();
  }

  private persist(): void {
    atomicWriteJson(this.filePath, Object.fromEntries(this.map));
  }
}

// Exported so settings.ts can reuse the exact same atomic-write helper.
export { atomicWriteJson, readJson };
