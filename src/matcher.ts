/**
 * matcher.ts
 * ----------
 * The keyword test. Callers ALWAYS pass the CURRENT keyword list (read live
 * from the settings store) so that /add and /delete take effect immediately
 * with no restart.
 *
 * Rule (§1): case-insensitive SUBSTRING match against name OR symbol.
 * Keyword "prom" must catch PROM, Promise, Prom King, Promethium, etc.
 */

/**
 * Returns true if any keyword is a case-insensitive substring of the token's
 * name or symbol. Returns the matched keyword too, so alerts can (later) show
 * which keyword hit (§14 — structured for, not required now).
 */
export function matchKeyword(
  name: string,
  symbol: string,
  keywords: string[]
): { matched: boolean; keyword?: string } {
  const haystackName = (name || "").toLowerCase();
  const haystackSymbol = (symbol || "").toLowerCase();

  for (const raw of keywords) {
    const kw = raw.toLowerCase();
    if (kw === "") continue;
    if (haystackName.includes(kw) || haystackSymbol.includes(kw)) {
      return { matched: true, keyword: raw };
    }
  }
  return { matched: false };
}

/** Convenience boolean-only wrapper. */
export function matches(
  name: string,
  symbol: string,
  keywords: string[]
): boolean {
  return matchKeyword(name, symbol, keywords).matched;
}
