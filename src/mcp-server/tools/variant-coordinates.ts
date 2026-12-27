/**
 * @fileoverview Translate explicit forward alleles to VEP intervals after validating their reference.
 * @module mcp-server/tools/variant-coordinates
 */
import { type Context, type TypedFail, z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { EnsemblService } from '@/services/ensembl/ensembl-service.js';
import { RETRY_HINT } from '@/services/ensembl/error-patterns.js';
import { parseEnsemblCoordDesc } from './region-grammar.js';

const DNA = /^[ACGT]*$/i;
const VERSIONED = /^[a-z]+_?\d+\.\d+$/i;
const ACCESSION = /^(?:[a-z]+_|[a-z]+\d{5}|[a-z]+\d+\.)/i;

type ExplicitVariant = {
  kind: 'valid';
  chr: string;
  start: number;
  end: number;
  strand: '1';
  allele: string;
  reference: string | number;
  spdi: boolean;
};

/** SPDI uses a zero-based interbase offset. A bare chromosome always uses a one-based position. */
export function parseVariantCoordinates(
  variant: string,
): ExplicitVariant | { kind: 'invalid'; detail: string } | undefined {
  const colon = variant.includes(':');
  const fields = variant.split(colon ? ':' : '-', 5);
  const [name = '', position = '', deleted = '', inserted = ''] = fields;
  if (colon && (/^[cgpnmr]\./i.test(position) || fields.length < 3)) return;
  if (
    !colon &&
    (fields.length === 1 || (fields.length < 4 && !/^(?:chr)?(?:\d+|[XYM]|MT)$/i.test(name)))
  )
    return;
  const invalid = {
    kind: 'invalid',
    detail:
      'Use chr-pos-ref-alt or chr:pos:ref:alt with one-based coordinates and A/C/G/T bases, or zero-based SPDI on a versioned chromosome accession.',
  } as const;
  if (
    fields.length !== 4 ||
    !/^[\w.]+$/.test(name) ||
    !/^\d+$/.test(position) ||
    !DNA.test(inserted)
  )
    return invalid;
  const accession = ACCESSION.test(name) || ACCESSION.test(name.replace(/^chr/i, ''));
  const spdi = colon && VERSIONED.test(name) && !/^chr/i.test(name);
  if (accession && !spdi) return invalid;
  if (!spdi && (!deleted || !inserted)) return invalid;
  const reference = spdi && /^\d+$/.test(deleted) ? Number(deleted) : deleted.toUpperCase();
  if (typeof reference === 'string' && !DNA.test(deleted)) return invalid;
  const length = typeof reference === 'string' ? reference.length : reference;
  const allele = inserted.toUpperCase();
  const start = Number(position) + (spdi ? 1 : 0);
  const end = start - 1 + length;
  if (
    start < 1 ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    length > 10_000_000 ||
    end < 1 ||
    (length === 0 && !allele)
  )
    return invalid;
  if (reference === allele) return { kind: 'invalid', detail: 'REF and ALT are identical.' };
  return {
    kind: 'valid',
    chr: spdi ? name.toUpperCase() : name,
    start,
    end,
    strand: '1',
    allele,
    reference,
    spdi,
  };
}

const chromosome = z.object({
  assembly_name: z.string().min(1),
  is_chromosome: z.number(),
  length: z.int().positive(),
  synonyms: z.array(z.object({ name: z.string() })),
});

function unavailable() {
  return serviceUnavailable(
    'Ensembl did not provide enough reference information to verify this variant.',
    { reason: 'assembly_check_failed', recovery: { hint: RETRY_HINT } },
  );
}

/** A slice alone can resolve an old assembly or a prefix of a different accession. */
export async function verifyVariantCoordinates(
  service: EnsemblService,
  ctx: Context & { fail: TypedFail<'invalid_notation' | 'not_found'> },
  species: string,
  region: ExplicitVariant,
  assembly: string | undefined,
) {
  const { chr, start, end, reference, allele, spdi } = region;
  const expected = assembly ?? (await service.getDefaultAssemblyName(species, ctx));
  if (spdi) {
    const record = chromosome.safeParse(
      await service.request(
        `/info/assembly/${encodeURIComponent(species)}/${encodeURIComponent(chr)}?synonyms=1`,
        ctx,
        { check: 'alias' },
      ),
    );
    if (!record.success) throw unavailable();
    const row = record.data;
    if (
      row.assembly_name !== expected ||
      row.is_chromosome !== 1 ||
      !row.synonyms.some((s) => s.name.toUpperCase() === chr)
    ) {
      throw ctx.fail(
        'invalid_notation',
        `${chr} is not an exact chromosome accession on ${expected} for ${species}.`,
      );
    }
    if (end > row.length)
      throw ctx.fail(
        'not_found',
        `${chr}:${end} is beyond the end of the chromosome on ${expected}.`,
      );
  }
  // Empty deletions still need the preceding anchor to identify the canonical chromosome.
  const left = Math.min(start, end);
  const sequence = await service.getSequenceByRegion(
    species,
    `${chr}:${left}..${end}:1`,
    assembly ? { assembly } : {},
    ctx,
  );
  const desc = parseEnsemblCoordDesc(sequence.id);
  if (
    !desc ||
    desc.assemblyName !== expected ||
    desc.start !== left ||
    desc.end !== end ||
    desc.strand !== 1 ||
    sequence.seq.length !== end - left + 1
  )
    throw unavailable();
  const ref = start > end ? '' : sequence.seq.toUpperCase();
  if (!DNA.test(ref)) throw unavailable();
  if (typeof reference === 'string' && reference !== ref)
    throw ctx.fail(
      'invalid_notation',
      `Submitted REF ${reference} differs from the forward reference ${ref} at ${chr}:${start}-${end} on ${expected}.`,
    );
  if (ref === allele) throw ctx.fail('invalid_notation', 'REF and ALT are identical.');
  let prefix = 0;
  const common = Math.min(ref.length, allele.length);
  while (prefix < common && ref[prefix] === allele[prefix]) prefix++;
  let suffix = 0;
  while (suffix < common - prefix && ref.at(-1 - suffix) === allele.at(-1 - suffix)) suffix++;
  if (end - suffix === 0 || !Number.isSafeInteger(start + prefix))
    throw ctx.fail(
      'invalid_notation',
      'VEP requires an insertion after an existing base and within safe coordinate bounds.',
    );
  return {
    chr: desc.name,
    start: start + prefix,
    end: end - suffix,
    allele: allele.slice(prefix, allele.length - suffix) || '-',
  };
}
