/**
 * logger.ts
 * ---------
 * Tiny leveled logger. Honors LOG_LEVEL (error < warn < info < debug).
 * Anything at or above the configured level prints; the rest is silenced.
 */

import { config } from "./config";

const LEVELS = ["error", "warn", "info", "debug"] as const;
type Level = (typeof LEVELS)[number];

const activeLevel: Level = (LEVELS as readonly string[]).includes(config.logLevel)
  ? (config.logLevel as Level)
  : "info";

const activeIndex = LEVELS.indexOf(activeLevel);

function shouldLog(level: Level): boolean {
  return LEVELS.indexOf(level) <= activeIndex;
}

function timestamp(): string {
  // Local ISO-ish timestamp for readability in logs.
  return new Date().toISOString();
}

function emit(level: Level, args: unknown[]): void {
  if (!shouldLog(level)) return;
  const prefix = `[${timestamp()}] [${level.toUpperCase()}]`;
  // Route errors/warns to stderr, everything else to stdout.
  if (level === "error" || level === "warn") {
    console.error(prefix, ...args);
  } else {
    console.log(prefix, ...args);
  }
}

export const logger = {
  error: (...args: unknown[]) => emit("error", args),
  warn: (...args: unknown[]) => emit("warn", args),
  info: (...args: unknown[]) => emit("info", args),
  debug: (...args: unknown[]) => emit("debug", args),
};
