/**
 * @fileoverview Report where non-padding Ns on an older assembly align.
 * @module mcp-server/tools/unknown-bases
 */

import type { EnsemblCoordDesc } from '@/mcp-server/tools/region-grammar.js';
import type { MappedSegment } from '@/services/ensembl/types.js';

/** Read the map once in forward coordinates, even for a reverse-strand window. */
export async function unknownBasesNotice(
  seq: string,
  desc: EnsemblCoordDesc,
  start: number,
  end: number,
  target: string,
  readMap: () => Promise<MappedSegment[] | undefined>,
): Promise<string | undefined> {
  const unknown = (pos: number) => {
    const base = seq[desc.strand === -1 ? desc.end - pos : pos - desc.start];
    return base === 'N' || base === 'n';
  };
  let count = 0;
  for (let pos = start; pos <= end; pos++) {
    if (unknown(pos)) count++;
  }
  if (!count) return;
  const summary = `Ensembl returned ${count.toLocaleString('en-US')} unknown ${count === 1 ? 'base' : 'bases'} (N) on ${desc.assemblyName}. The cause is unknown.`;
  const segments = await readMap();
  const unavailable = `${summary} Alignment to ${target} could not be checked.`;
  if (!segments) return unavailable;
  const pieces = segments.toSorted((a, b) => a.original.start - b.original.start);
  const aligned: string[] = [];
  const unaligned: string[] = [];
  let cursor = start;
  function report(until: number, segment?: MappedSegment) {
    while (cursor <= until) {
      if (!unknown(cursor)) {
        cursor++;
        continue;
      }
      const from = cursor++;
      while (cursor <= until && unknown(cursor)) cursor++;
      const span = `${desc.name}:${from}-${cursor - 1}`;
      if (!segment) {
        unaligned.push(span);
        continue;
      }
      const { original, mapped } = segment;
      const offset = mapped.strand === 1 ? from - original.start : original.end - (cursor - 1);
      const first = mapped.start + offset;
      const suffix = mapped.strand === desc.strand ? '' : ':-1';
      aligned.push(
        `${span} to ${mapped.chromosome}:${first}-${first + cursor - from - 1}${suffix}`,
      );
    }
  }
  for (const piece of pieces) {
    const { original, mapped } = piece;
    if (
      original.start < cursor ||
      original.end > end ||
      original.end < original.start ||
      original.end - original.start !== mapped.end - mapped.start
    )
      return unavailable;
    report(original.start - 1);
    report(original.end, piece);
  }
  report(end);
  const notices = [summary];
  if (aligned.length)
    notices.push(
      `These N positions align to ${target}: ${aligned.join(', ')}. Request the ${target} intervals without assembly.`,
    );
  if (unaligned.length)
    notices.push(`These N positions do not align to ${target}: ${unaligned.join(', ')}.`);
  return notices.join(' ');
}
