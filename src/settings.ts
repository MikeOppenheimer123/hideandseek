/**
 * settings.ts
 * -----------
 * The RUNTIME settings store — the live source of truth for keywords and the
 * two phase toggles. Held in memory, persisted atomically on every change.
 *
 * Seeding rule (§7 — the "remember last state" requirement):
 *   - First run (no settings file): seed from .env defaults (config.seed), write it.
 *   - Every run after: the FILE wins; .env is ignored for these values. This is
 *     what makes /add, /mint, etc. survive restarts.
 *   - To re-seed from .env, delete the settings file and restart.
 *
 * The subscriber and matcher read this live object, so changes apply instantly.
 */

import { config } from "./config";
import { logger } from "./logger";
import { atomicWriteJson, readJson } from "./store";
import * as fs from "fs";

export interface SettingsData {
  keywords: string[]; // lowercased, de-duplicated
  phase1Enabled: boolean; // Metaplex mint watching
  phase2Enabled: boolean; // liquidity watching
  phase3Enabled: boolean; // Token-2022 mint watching (heavier firehose)
}

export class SettingsStore {
  private readonly filePath: string;
  private data: SettingsData;

  constructor(filePath: string) {
    this.filePath = filePath;

    if (fs.existsSync(filePath)) {
      // File wins on every subsequent run.
      const loaded = readJson<Partial<SettingsData>>(filePath, {});
      this.data = {
        keywords: normalizeKeywords(loaded.keywords ?? config.seed.keywords),
        phase1Enabled:
          typeof loaded.phase1Enabled === "boolean"
            ? loaded.phase1Enabled
            : config.seed.phase1Enabled,
        phase2Enabled:
          typeof loaded.phase2Enabled === "boolean"
            ? loaded.phase2Enabled
            : config.seed.phase2Enabled,
        phase3Enabled:
          typeof loaded.phase3Enabled === "boolean"
            ? loaded.phase3Enabled
            : config.seed.phase3Enabled,
      };
      logger.info(`Loaded settings from ${filePath}`);
    } else {
      // First run — seed from .env and persist immediately.
      this.data = {
        keywords: normalizeKeywords(config.seed.keywords),
        phase1Enabled: config.seed.phase1Enabled,
        phase2Enabled: config.seed.phase2Enabled,
        phase3Enabled: config.seed.phase3Enabled,
      };
      this.persist();
      logger.info(`Seeded new settings file at ${filePath} from .env defaults`);
    }
  }

  // ---- Getters (return copies so callers can't mutate internal state) ----
  getKeywords(): string[] {
    return [...this.data.keywords];
  }

  isPhase1Enabled(): boolean {
    return this.data.phase1Enabled;
  }

  isPhase2Enabled(): boolean {
    return this.data.phase2Enabled;
  }

  isPhase3Enabled(): boolean {
    return this.data.phase3Enabled;
  }

  snapshot(): SettingsData {
    return {
      keywords: [...this.data.keywords],
      phase1Enabled: this.data.phase1Enabled,
      phase2Enabled: this.data.phase2Enabled,
      phase3Enabled: this.data.phase3Enabled,
    };
  }

  // ---- Mutations (each updates memory AND persists atomically) ----

  /** Add a keyword (lowercased, de-duplicated). Returns the updated list. */
  addKeyword(word: string): string[] {
    const kw = word.trim().toLowerCase();
    if (kw && !this.data.keywords.includes(kw)) {
      this.data.keywords.push(kw);
      this.persist();
    }
    return this.getKeywords();
  }

  /** Remove a keyword. Returns the updated list. */
  removeKeyword(word: string): string[] {
    const kw = word.trim().toLowerCase();
    const before = this.data.keywords.length;
    this.data.keywords = this.data.keywords.filter((k) => k !== kw);
    if (this.data.keywords.length !== before) this.persist();
    return this.getKeywords();
  }

  /** Flip Phase 1 (mint alerts). Returns the new state. */
  togglePhase1(): boolean {
    this.data.phase1Enabled = !this.data.phase1Enabled;
    this.persist();
    return this.data.phase1Enabled;
  }

  /** Flip Phase 2 (liquidity alerts). Returns the new state. */
  togglePhase2(): boolean {
    this.data.phase2Enabled = !this.data.phase2Enabled;
    this.persist();
    return this.data.phase2Enabled;
  }

  /** Flip Phase 3 (Token-2022 mint alerts). Returns the new state. */
  togglePhase3(): boolean {
    this.data.phase3Enabled = !this.data.phase3Enabled;
    this.persist();
    return this.data.phase3Enabled;
  }

  private persist(): void {
    atomicWriteJson(this.filePath, this.data);
  }
}

/** Lowercase + de-duplicate a keyword list. */
function normalizeKeywords(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list || []) {
    const kw = String(raw).trim().toLowerCase();
    if (kw && !seen.has(kw)) {
      seen.add(kw);
      out.push(kw);
    }
  }
  return out;
}
