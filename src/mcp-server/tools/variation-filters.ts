/**
 * @fileoverview Variation-only filters and guidance for empty matches.
 * @module mcp-server/tools/variation-filters
 */

import type { OverlapFeature } from '@/services/ensembl/types.js';

const normalize = (value: string) => value.trim().toLowerCase().replaceAll('_', ' ');

/** Match whole labels, leaving the spelling and order of the returned data intact. */
export function bySignificance(features: OverlapFeature[], labels: string[]) {
  const wanted = new Set(labels.map(normalize));
  const observed = new Set<string>();
  let matched = false;
  const rows = features.filter((row) => {
    if (row.featureType !== 'variation') return true;
    for (const value of row.clinicalSignificance ?? []) {
      if (wanted.has(normalize(value))) {
        matched = true;
        return true;
      }
      if (!matched) observed.add(value);
    }
    return false;
  });
  if (matched) return { rows, notice: undefined };
  const evidence = observed.size
    ? `Values reported on candidate variations: ${[...observed].sort().join(', ')}.`
    : 'Ensembl supplied no clinical significance values for these variations.';
  return {
    rows,
    notice: `No variation matched clinical_significance. ${evidence}`,
  };
}

/** Levenshtein distance for short ontology names. Longer inputs cannot be near matches. */
function distance(input: string, term: string): number {
  if (Math.abs(input.length - term.length) > 2) return 3;
  const row = Array.from({ length: term.length + 1 }, (_, i) => i);
  let left = term.length;
  for (let i = 0; i < input.length; i++) {
    let diagonal = i;
    left = i + 1;
    for (const [j, above] of row.entries()) {
      if (j === 0) continue;
      left = Math.min(above + 1, left + 1, diagonal + Number(input[i] !== term[j - 1]));
      row[j] = left;
      diagonal = above;
    }
  }
  return left;
}

/** Ensembl also accepts synonyms and parent terms absent from its published list. */
export function consequenceMiss(value: string, terms: string[] | undefined): string {
  const miss =
    'Ensembl returned no variation for this consequence. Remove consequence to check all variations.';
  if (!terms) return `${miss} Consequence names could not be checked.`;
  const input = value.toLowerCase();
  if (terms.some((term) => term.toLowerCase() === input)) return miss;
  const close = terms.filter((term) => {
    const candidate = term.toLowerCase();
    return candidate.startsWith(`${input}_`) || distance(input, candidate) <= 2;
  });
  const hint = close.length ? ` Similar names: ${close.sort().join(', ')}.` : '';
  return `${miss} The term is absent from Ensembl's list, which can omit synonyms and broader terms.${hint}`;
}
