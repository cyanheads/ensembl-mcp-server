/**
 * @fileoverview Punctuation accepted in pasted Ensembl queries.
 * @module mcp-server/tools/normalize-punctuation
 */

/** Preserve letters and digits, including those compatibility normalization would rewrite. */
export function normalizePunctuation(value: string): string {
  return value.replace(/[‐-―−﹣－]/gu, '-').replace(/[‘’]/gu, "'");
}

/** Only variants interpret an arrow as a substitution. */
export function normalizeVariant(value: string): string {
  return normalizePunctuation(value).replace(/[→＞]/gu, '>');
}

/** Reject unsupported characters before either direct or synonym lookup. */
export function parseSymbol(
  value: string,
): { symbol: string } | { error: string; recovery: string } {
  const symbol = normalizePunctuation(value);
  const unsupported = /\P{ASCII}/u.exec(symbol);
  if (unsupported) {
    return {
      error: `Gene symbol "${value}" contains the non-ASCII character "${unsupported[0]}".`,
      recovery: 'Use the Latin spelling of the symbol, such as TNF-alpha or PPARgamma.',
    };
  }
  return { symbol };
}
