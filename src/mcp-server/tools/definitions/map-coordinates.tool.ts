/**
 * @fileoverview Map genomic intervals between assemblies or locate a molecule on the genome.
 * @module mcp-server/tools/definitions/map-coordinates
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { mapMolecule, uncoveredBases } from '@/services/ensembl/coordinate-mapping.js';
import { getEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { RETRY_HINT, UNKNOWN_SPECIES } from '@/services/ensembl/error-patterns.js';
import { normalizePunctuation } from '../normalize-punctuation.js';
import {
  ASSEMBLY_NAMES,
  isMitochondrionAlias,
  isReversed,
  mitochondrionMessage,
  mitochondrionRecovery,
  parseRegion,
  resolveAssembly,
} from '../region-grammar.js';

const name = z.string().trim().min(1);
const assembly = name.max(100);
const moleculeType = z.enum(['cdna', 'cds', 'protein']);
const position = z.int().positive();
const orientation = z.literal([1, -1]);
const interval = z.object({
  start: position.describe('First position, 1-based.'),
  end: position.describe('Last position, inclusive.'),
});

/** Forward genomic coordinates with strand composed independently for each piece. */
export const ensemblMapCoordinates = tool('ensembl_map_coordinates', {
  title: 'Map Coordinates',
  description:
    'Map a genomic region between assemblies with species, region, optional from_assembly and required to_assembly. Alternatively, locate a span on the genome with id, coordinate_type, start and end. Coordinates are 1-based and inclusive. Returns every aligned piece in source order, including codons split across exons. An empty list means Ensembl returned no alignment.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    species: name
      .optional()
      .describe(
        'Species for a bare region, e.g. homo_sapiens. A species prefix in region takes precedence.',
      ),
    region: name
      .optional()
      .describe(
        'Genomic interval [species:]chr:start-end[:strand], e.g. 1:177400-177500:-1. Two dots may replace the dash. Strand defaults to 1.',
      ),
    from_assembly: assembly
      .optional()
      .describe(`Source assembly, defaulting to the species reference. ${ASSEMBLY_NAMES}`),
    to_assembly: assembly
      .optional()
      .describe(
        'Target assembly for region, e.g. GRCh37. Same spellings and mitochondrial restrictions as from_assembly.',
      ),
    id: name
      .optional()
      .describe(
        'Transcript or translation stable ID, e.g. ENST00000269305 or ENSP00000269305. Version suffixes on Ensembl IDs are ignored.',
      ),
    coordinate_type: moleculeType
      .optional()
      .describe(
        'cdna for spliced bases including UTRs, cds for coding bases, protein for amino acid residues. Noncoding transcripts support cdna only.',
      ),
    start: position.optional().describe('First base or residue on the molecule, 1-based.'),
    end: position.optional().describe('Last base or residue on the molecule, inclusive.'),
  }),
  output: z.object({
    region: interval
      .extend({
        chromosome: z.string().describe('Source chromosome or sequence region.'),
        strand: orientation.describe('Input strand.'),
        species: z.string().describe('Species used for mapping.'),
        fromAssembly: z.string().describe('Resolved source assembly.'),
        toAssembly: z.string().describe('Resolved target assembly.'),
      })
      .optional()
      .describe('Genomic interval supplied for assembly mapping.'),
    molecule: interval
      .extend({
        id: z.string().describe('Resolved transcript or translation ID used for mapping.'),
        coordinateType: moleculeType.describe('Molecule coordinate system.'),
        length: position.describe('Full molecule length in bases or protein residues.'),
      })
      .optional()
      .describe('Source molecule and requested span.'),
    mappings: z
      .array(
        interval
          .extend({
            chromosome: z.string().describe('Target chromosome or sequence region.'),
            assemblyName: z.string().describe('Target assembly.'),
            strand: orientation.describe('Orientation of this piece on the target.'),
            sourceStart: position
              .optional()
              .describe('First source base for this piece, absent for protein.'),
            sourceEnd: position
              .optional()
              .describe('Last source base for this piece, absent for protein.'),
          })
          .describe('One contiguous alignment.'),
      )
      .describe('Aligned genomic pieces in source order.'),
    unmappedBases: z
      .int()
      .nonnegative()
      .optional()
      .describe('Requested bases outside the union of aligned source spans. Omitted for protein.'),
    gaps: z
      .array(
        z
          .object({
            start: z.int().describe('First reported offset.'),
            end: z.int().describe('Last reported offset.'),
          })
          .describe('One gap in the alignment.'),
      )
      .optional()
      .describe(
        'Raw Ensembl gap offsets. These can refer to transcript bases even on protein requests.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Assembly normalization, gap interpretation or lack of alignment.'),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },
  errors: [
    {
      reason: 'invalid_input',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Missing or mixed mapping arguments.',
      recovery:
        'Supply only species, region, from_assembly (optional) and to_assembly, or only id, coordinate_type, start and end.',
    },
    {
      reason: 'invalid_region',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The region is invalid or the chromosome cannot be resolved.',
      recovery:
        'Use [species:]chr:start-end[:strand] with positive ordered coordinates and a chromosome on the source assembly.',
    },
    {
      reason: 'invalid_assembly',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An assembly name or mitochondrial alias is incompatible with the species or chromosome.',
      recovery:
        'Use an assembly Ensembl lists for this species and explicit mitochondrial coordinates on that build.',
    },
    {
      reason: 'invalid_species',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Ensembl rejected the species.',
      recovery: 'Use ensembl_list_species with nameContains to find the Ensembl species name.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Ensembl did not recognize the stable ID.',
      recovery: 'Use ensembl_lookup_gene to find a current transcript ID.',
    },
    {
      reason: 'out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The molecule interval is reversed or exceeds the sequence length.',
      recovery: 'Supply start at or below end and both within the molecule length.',
    },
    {
      reason: 'type_mismatch',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The ID is incompatible with this molecule type.',
      recovery: 'Use a transcript or translation ID. Use cdna for noncoding transcripts.',
    },
    {
      reason: 'incomplete_mapping',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Ensembl omitted required lookup or mapping data.',
      recovery: RETRY_HINT,
    },
    {
      reason: 'assembly_check_failed',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Ensembl could not complete the assembly check.',
      recovery: RETRY_HINT,
    },
  ],
  async handler(input, ctx) {
    ctx.signal.throwIfAborted();
    const service = getEnsemblService();
    const {
      id,
      start,
      end,
      coordinate_type: type,
      region,
      from_assembly: from,
      to_assembly: to,
    } = input;
    if (id || type || start !== undefined || end !== undefined) {
      if (!id || !type || !start || !end || region || from || to || input.species)
        throw ctx.fail(
          'invalid_input',
          'Molecule mapping requires id, coordinate_type, start and end together and no region arguments.',
        );
      if (start > end) throw ctx.fail('out_of_range', `Start ${start} exceeds end ${end}.`);
      const result = await mapMolecule(service, id, type, start, end, ctx).catch((err: unknown) => {
        if (
          !ctx.signal.aborted &&
          err instanceof McpError &&
          err.code === JsonRpcErrorCode.NotFound
        )
          throw ctx.fail('not_found', err.message);
        throw err;
      });
      const notices = [];
      if (!result.mappings.length) notices.push('Ensembl returned no alignment for this span.');
      if (result.gaps)
        notices.push(
          'Gap offsets are raw Ensembl values and may refer to transcript bases even for protein input.',
        );
      if (notices.length) ctx.enrich({ notice: notices.join(' ') });
      return result;
    }
    if (!region || !to)
      throw ctx.fail('invalid_input', 'Assembly mapping requires region and to_assembly.');
    const parsed = parseRegion(normalizePunctuation(region));
    if (
      !parsed ||
      isReversed(parsed) ||
      parsed.start === '0' ||
      !Number.isSafeInteger(Number(parsed.end))
    )
      throw ctx.fail(
        'invalid_region',
        'Expected a 1-based genomic region with ordered, safe integer coordinates.',
      );
    const species = parsed.species ?? input.species;
    if (!species)
      throw ctx.fail('invalid_input', 'Provide species or prefix the region with species:');
    const { chromosome } = parsed;
    const names = await service.getAssemblyNames(species, ctx).catch((err: unknown) => {
      if (!ctx.signal.aborted && err instanceof McpError && UNKNOWN_SPECIES.test(err.message))
        throw ctx.fail('invalid_species', err.message);
      throw err;
    });
    const source = resolveAssembly(from ?? names.defaultName, names, species, chromosome);
    const target = resolveAssembly(to, names, species, chromosome);
    if (source.kind === 'invalid') throw ctx.fail('invalid_assembly', source.message);
    if (target.kind === 'invalid') throw ctx.fail('invalid_assembly', target.message);
    if (isMitochondrionAlias(chromosome)) {
      const version = source.kind === 'other' ? source.name : undefined;
      const check = await service.checkMitochondrionAlias(species, chromosome, ctx, version);
      if (!check.resolves)
        throw ctx.fail(
          'invalid_region',
          mitochondrionMessage(parsed.region, chromosome, species, check.mitochondrion, version),
          mitochondrionRecovery(check.mitochondrion),
        );
    }
    const strand = parsed.region.endsWith(':-1') ? -1 : 1;
    const first = Number(parsed.start);
    const last = Number(parsed.end);
    const pieces = await service
      .mapRegion(species, source.name, parsed, target.name, ctx)
      .catch((err: unknown) => {
        if (
          !ctx.signal.aborted &&
          err instanceof McpError &&
          err.message.startsWith("'No slice found for ")
        )
          throw ctx.fail('invalid_region', err.message);
        throw err;
      });
    const mappings = pieces
      .map(({ original, mapped }) => {
        const checked = resolveAssembly(to, names, species, mapped.chromosome);
        if (checked.kind === 'invalid') throw ctx.fail('invalid_assembly', checked.message);
        return {
          ...mapped,
          strand: strand === mapped.strand ? (1 as const) : (-1 as const),
          assemblyName: target.name,
          sourceStart: original.start,
          sourceEnd: original.end,
        };
      })
      .sort((a, b) => a.sourceStart - b.sourceStart);
    const notices = [source.notice, target.notice].filter(Boolean);
    if (!mappings.length) notices.push('Ensembl returned no alignment for this region.');
    if (notices.length) ctx.enrich({ notice: notices.join(' ') });
    return {
      region: {
        species,
        chromosome,
        start: first,
        end: last,
        strand,
        fromAssembly: source.name,
        toAssembly: target.name,
      } as const,
      mappings,
      unmappedBases: uncoveredBases(first, last, mappings),
    };
  },
  format: ({ region, molecule, mappings, unmappedBases, gaps }) => {
    const lines = [];
    if (region)
      lines.push(
        `${region.species} ${region.fromAssembly} ${region.chromosome}:${region.start}-${region.end}:${region.strand} → ${region.toAssembly}`,
      );
    if (molecule)
      lines.push(
        `${molecule.id} ${molecule.coordinateType} ${molecule.start}-${molecule.end} of ${molecule.length} ${molecule.coordinateType === 'protein' ? 'residues' : 'bases'}`,
      );
    for (const m of mappings) {
      const prefix = m.sourceStart === undefined ? '' : `${m.sourceStart}-${m.sourceEnd} → `;
      lines.push(`${prefix}${m.assemblyName} ${m.chromosome}:${m.start}-${m.end}:${m.strand}`);
    }
    if (unmappedBases !== undefined) lines.push(`Unmapped bases: ${unmappedBases}`);
    for (const gap of gaps ?? []) lines.push(`Gap offsets: ${gap.start}-${gap.end}`);
    return [{ type: 'text', text: lines.map((line) => escapeMarkdownInline(line)).join('\n\n') }];
  },
});
