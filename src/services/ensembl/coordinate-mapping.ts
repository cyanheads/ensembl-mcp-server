/**
 * @fileoverview Resolve molecule lengths and map spliced coordinates to genomic pieces.
 * @module services/ensembl/coordinate-mapping
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { type EnsemblService, unversioned } from './ensembl-service.js';
import { RETRY_HINT } from './error-patterns.js';

const lookup = z.object({
  id: z.string().min(1),
  object_type: z.string().min(1),
  Parent: z.string().nullish(),
  length: z.int().positive().nullish(),
});

const span = z.object({ start: z.int(), end: z.int() });
const mapped = span.extend({
  gap: z.literal(0),
  seq_region_name: z.string().min(1),
  assembly_name: z.string().min(1),
  strand: z.literal([1, -1]),
});
const gap = span.extend({ gap: z.literal(1) });
const row = z.discriminatedUnion('gap', [mapped, gap]);
const translationResponse = z.object({ mappings: z.array(row) });
const nucleotideResponse = z.object({
  mappings: z.array(z.object({ original: span, mapped: row })),
});

function incomplete(detail: string) {
  return serviceUnavailable(`Ensembl returned incomplete coordinate data (${detail}).`, {
    reason: 'incomplete_mapping',
    recovery: { hint: RETRY_HINT },
  });
}

async function resolveMolecule(
  service: EnsemblService,
  id: string,
  type: 'cdna' | 'cds' | 'protein',
  ctx: Context,
) {
  const read = async (name: string) => {
    const result = lookup.safeParse(
      await service.request(`/lookup/id/${encodeURIComponent(unversioned(name))}`, ctx),
    );
    if (!result.success) throw incomplete('stable ID lookup');
    return result.data;
  };
  let record = await read(id);
  if (record.object_type === 'Translation' && type !== 'protein') {
    if (!record.Parent) throw incomplete('missing parent transcript');
    record = await read(record.Parent);
    if (record.object_type !== 'Transcript') throw incomplete('unexpected translation parent');
  }
  if (record.object_type !== 'Transcript' && record.object_type !== 'Translation') {
    throw validationError(
      `${id} identifies a ${record.object_type}. Mapping requires a transcript or translation ID.`,
      { reason: 'type_mismatch' },
    );
  }
  if ((type === 'cdna' || record.object_type === 'Translation') && record.length) {
    return { id: record.id, length: record.length };
  }
  /**
   * A transcript's protein sequence names its translation. A CDS can include a stop
   * codon or partial codon, so its length cannot be inferred from residue count.
   */
  const sequence = await service
    .getSequenceById(record.id, type, {}, ctx)
    .catch((error: unknown) => {
      if (
        !ctx.signal.aborted &&
        type !== 'cdna' &&
        error instanceof McpError &&
        error.code === JsonRpcErrorCode.ValidationError &&
        error.message.startsWith('No sequences returned')
      ) {
        throw validationError(
          `Ensembl has no ${type} sequence for ${record.id}. Use cdna for a noncoding transcript.`,
          { reason: 'type_mismatch' },
          { cause: error },
        );
      }
      throw error;
    });
  if (!sequence.length) throw incomplete('empty sequence');
  return { id: sequence.id, length: sequence.length };
}

/** Count source positions outside the union, even when alignments overlap or repeat. */
export function uncoveredBases(
  start: number,
  end: number,
  pieces: ReadonlyArray<{ sourceStart: number; sourceEnd: number }>,
) {
  let coveredThrough = start - 1;
  let uncovered = end - start + 1;
  for (const piece of pieces.toSorted((a, b) => a.sourceStart - b.sourceStart)) {
    const last = Math.min(end, piece.sourceEnd);
    uncovered -= Math.max(0, last - Math.max(coveredThrough, piece.sourceStart - 1));
    coveredThrough = Math.max(coveredThrough, last);
  }
  return uncovered;
}

/** Validate the submitted interval before Ensembl can silently map past the molecule. */
export async function mapMolecule(
  service: EnsemblService,
  id: string,
  type: 'cdna' | 'cds' | 'protein',
  start: number,
  end: number,
  ctx: Context,
) {
  const molecule = await resolveMolecule(service, id, type, ctx);
  if (end > molecule.length)
    throw validationError(
      `Requested ${type} span ${start}–${end} exceeds ${molecule.id} length ${molecule.length} ${type === 'protein' ? 'residues' : 'bases'}.`,
      { reason: 'out_of_range' },
    );
  const protein = type === 'protein';
  const path = `/map/${protein ? 'translation' : type}/${encodeURIComponent(unversioned(molecule.id))}/${start}..${end}${protein ? '' : '?include_original_region=1'}`;
  const result = (protein ? translationResponse : nucleotideResponse).safeParse(
    await service.request(path, ctx),
  );
  if (!result.success) throw incomplete('map response');
  const mappings = [];
  const gaps = [];
  const originals = [];
  for (const piece of result.data.mappings) {
    const target = 'mapped' in piece ? piece.mapped : piece;
    if (target.gap === 1) {
      gaps.push({ start: target.start, end: target.end });
      continue;
    }
    if (target.start < 1 || target.end < target.start) throw incomplete('genomic interval');
    const source =
      'original' in piece
        ? { sourceStart: piece.original.start, sourceEnd: piece.original.end }
        : undefined;
    if (source) originals.push(source);
    mappings.push({
      chromosome: target.seq_region_name,
      assemblyName: target.assembly_name,
      start: target.start,
      end: target.end,
      strand: target.strand,
      ...source,
    });
  }
  return {
    molecule: { id: molecule.id, coordinateType: type, start, end, length: molecule.length },
    mappings,
    ...(gaps.length && { gaps }),
    ...(!protein && { unmappedBases: uncoveredBases(start, end, originals) }),
  };
}
