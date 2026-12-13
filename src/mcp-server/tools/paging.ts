/**
 * @fileoverview Offset paging and capped-limit helpers shared by tools that slice one ordered result set.
 * @module mcp-server/tools/paging
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';

/**
 * Most rows one capped page returns. Ensembl serves overlap and xref sets with no
 * upstream paging, so the cap is the measured ~1 MB-per-surface point: 5,000 BRCA2
 * variation rows render 0.77 MB of structuredContent and 0.74 MB of content[], and
 * 5,000 TP53 xref rows peak at 0.84 MB of structuredContent and 0.30 MB of content[].
 */
export const PAGE_CAP = 5000;

const clampedCounter = createCounter(
  'ensembl.count_input.clamped',
  'Count inputs clamped to their per-call cap',
  '{calls}',
);

/**
 * Schema for a `max_results` input capped at `PAGE_CAP` under `ENSEMBL_CLAMP_LIMITS`.
 * `noun` is the plural item name used in the field description (e.g. `features`, `cross-references`).
 */
export function cappedMaxResultsSchema(noun: string) {
  return z
    .number()
    .min(0)
    .check((payload) => {
      if (!Number.isInteger(payload.value)) {
        payload.issues.push({ code: 'invalid_type', expected: 'int', input: payload.value });
      } else if (payload.value > PAGE_CAP && !getServerConfig().clampLimits) {
        payload.issues.push({
          code: 'too_big',
          origin: 'number',
          maximum: PAGE_CAP,
          inclusive: true,
          input: payload.value,
        });
      }
    })
    .default(25)
    .describe(
      `Number of ${noun} to return, counted from offset. Default 25; 0 returns 5,000 and says so. A value above 5,000 is clamped to 5,000 with a notice, or rejected where the server is set to reject it. totalCount always reports the full number found.`,
    )
    .meta({
      /**
       * `.int()` would advertise and enforce Number.MAX_SAFE_INTEGER, so the integer
       * type is declared here. A getter, so every emission reads the switch: the
       * cap is advertised as the maximum only while values above it are rejected.
       */
      type: 'integer',
      get maximum() {
        return getServerConfig().clampLimits ? undefined : PAGE_CAP;
      },
    });
}

/**
 * Applies `PAGE_CAP` to a requested `max_results` (treating 0 as "as many as one page holds").
 * Logs once, increments `ensembl.count_input.clamped`, and returns the notice fragment when clamped.
 */
export function applyPageCap(
  requested: number,
  toolName: string,
  noun: string,
  log: Context['log'],
): { limit: number; clampNotice?: string } {
  const limit = requested === 0 || requested > PAGE_CAP ? PAGE_CAP : requested;
  if (limit === requested) return { limit };
  log.info('Clamped max_results to the page cap', { requested, applied: limit });
  clampedCounter.add(1, { [ATTR_MCP_TOOL_NAME]: toolName });
  return {
    limit,
    clampNotice: `Requested max_results ${requested}; applied ${limit}, the most ${noun} one page returns.`,
  };
}

/** One page of an ordered list, and the offset of the page after it (absent on the last page). */
export function pageOf<T>(items: readonly T[], offset: number, limit: number) {
  const page = items.slice(offset, offset + limit);
  const end = offset + page.length;
  return { page, nextOffset: end < items.length ? end : undefined };
}

/** Notice for an offset at or past the end of a non-empty result set; `noun` is the plural item name. */
export function pastEndNotice(noun: string, offset: number, total: number): string {
  return `No ${noun} returned: offset ${offset} is at or past the end of the ${total} matching ${noun}. Request an offset below ${total}, or omit offset for the first page.`;
}
