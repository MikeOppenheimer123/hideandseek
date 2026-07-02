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
 * Case-insensitive substring match of any keyword against a token's name,
 * symbol, OR mint address. The address check catches VANITY contract addresses
 * (e.g. a "prom"-prefixed mint like promViso3…) at the earliest moment — before
 * name/symbol metadata even exists. Reports which field hit, so the alert can
 * say "matched CA" vs "matched name".
 */
export function matchToken(
  fields: { name?: string; symbol?: string; address?: string },
  keywords: string[]
): { matched: boolean; keyword?: string; field?: "name" | "symbol" | "address" } {
  const name = (fields.name || "").toLowerCase();
  const symbol = (fields.symbol || "").toLowerCase();
  const address = (fields.address || "").toLowerCase();

  for (const raw of keywords) {
    const kw = raw.toLowerCase();
    if (kw === "") continue;
    if (name.includes(kw)) return { matched: true, keyword: raw, field: "name" };
    if (symbol.includes(kw)) return { matched: true, keyword: raw, field: "symbol" };
    if (address.includes(kw)) return { matched: true, keyword: raw, field: "address" };
  }
  return { matched: false };
}

/**
 * Backwards-compatible name/symbol matcher (no address). Delegates to matchToken.
 */
export function matchKeyword(
  name: string,
  symbol: string,
  keywords: string[]
): { matched: boolean; keyword?: string } {
  const r = matchToken({ name, symbol }, keywords);
  return { matched: r.matched, keyword: r.keyword };
}

/** Convenience boolean-only wrapper. */
export function matches(
  name: string,
  symbol: string,
  keywords: string[]
): boolean {
  return matchKeyword(name, symbol, keywords).matched;
}
