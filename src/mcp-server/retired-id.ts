/**
 * @fileoverview How the stable-ID tools and resources word a miss for an ID Ensembl retired:
 * the archive's record the service attaches to its not-found error, as message, recovery, and
 * error data.
 * @module mcp-server/retired-id
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { RetiredId } from '@/services/ensembl/types.js';

/** The archive's record on a not-found error from a stable-ID lookup, when Ensembl retired the ID. */
export function retiredIdOf(err: unknown): RetiredId | undefined {
  if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) return;
  // The service sets `data.retired` from a parsed archive record, never from caller input.
  return err.data?.retired as RetiredId | undefined;
}

/** `ENSG00000241860 (score 0.99)`, for each replacement in Ensembl's order. */
function listReplacements({ possibleReplacements }: RetiredId): string {
  return possibleReplacements.map(({ id, score }) => `${id} (score ${score})`).join(', ');
}

/** States what the archive records for `id`, the ID as the caller submitted it. */
export function retiredIdMessage(id: string, retired: RetiredId): string {
  const { lastRelease, latest, possibleReplacements } = retired;
  const replacements =
    possibleReplacements.length === 0
      ? 'Ensembl records no replacement.'
      : `Possible replacement${possibleReplacements.length > 1 ? 's' : ''}: ${listReplacements(retired)}.`;
  return `${id} is retired: last seen in Ensembl release ${lastRelease} as ${latest}. ${replacements}`;
}

/**
 * Where a tool or resource sends a stable ID of an object type it does not take (the next step
 * its `wrong_object_type` answer gives for that type), or undefined for a type it takes.
 */
export type ReadElsewhere = (id: string, objectType: string) => string | undefined;

/**
 * The next step for a retired ID: a retry with its replacements, or a symbol lookup when it has
 * none. A replacement has the retired ID's object type, so where the caller's surface does not
 * take that type (`readElsewhere` answers a route), the replacement is routed there instead;
 * several replacements share one route, written with `{id}` for the chosen one.
 */
export function retiredIdRecovery(retired: RetiredId, readElsewhere?: ReadElsewhere): string {
  const [only, ...more] = retired.possibleReplacements;
  if (!only) {
    return 'Ensembl records no replacement for this ID. Look the gene up by symbol with ensembl_lookup_gene to find its current stable ID, if it still has one.';
  }
  const route = readElsewhere?.(more.length === 0 ? only.id : '{id}', retired.objectType);
  if (route) {
    const proposal =
      more.length === 0
        ? `${only.id} in its place; confirm it is the intended feature.`
        : `${listReplacements(retired)} in its place; a higher score is a closer match, so confirm which is the intended feature.`;
    return `Ensembl's archive records this ID as object_type ${retired.objectType}, and its ID mapping proposes ${proposal} ${route}`;
  }
  return more.length === 0
    ? `Retry with ${only.id}, the replacement Ensembl's ID mapping proposes, after confirming it is the intended feature.`
    : `Retry with one of the replacements Ensembl's ID mapping proposes (${listReplacements(retired)}), after confirming which is the intended feature; a higher score is a closer match.`;
}

/** Error data for a retired ID's `not_found`: the archive's record and its recovery hint. */
export function retiredIdData(
  retired: RetiredId,
  readElsewhere?: ReadElsewhere,
): {
  retired: RetiredId;
  recovery: { hint: string };
} {
  return { retired, recovery: { hint: retiredIdRecovery(retired, readElsewhere) } };
}
