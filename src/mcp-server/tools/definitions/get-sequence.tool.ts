/**
 * @fileoverview Tool to fetch DNA, cDNA, CDS, or protein sequences for Ensembl IDs or genomic regions.
 * @module mcp-server/tools/definitions/get-sequence
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { retiredIdData, retiredIdMessage, retiredIdOf } from '@/mcp-server/retired-id.js';
import { normalizePunctuation } from '@/mcp-server/tools/normalize-punctuation.js';
import {
  ASSEMBLY_NAMES,
  clippedRegionNotice,
  compareDigitStrings,
  flankPaddingNotice,
  isMitochondrionAlias,
  isReversed,
  isZeroEnd,
  mentionsInOrder,
  mitochondrionMessage,
  mitochondrionRecovery,
  type ParsedRegion,
  parseEnsemblCoordDesc,
  parseRegion,
  resolveAssembly,
  reversedMessage,
  zeroEndMessage,
} from '@/mcp-server/tools/region-grammar.js';
import { renderHeading } from '@/mcp-server/tools/render-heading.js';
import { unknownBasesNotice } from '@/mcp-server/tools/unknown-bases.js';
import { getEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { RETRY_HINT, UNKNOWN_SPECIES } from '@/services/ensembl/error-patterns.js';
import type { IdSequenceOptions, SequenceRecord } from '@/services/ensembl/types.js';

const SEQUENCE_TYPES = ['genomic', 'cdna', 'cds', 'protein'] as const;

const MASK_MODES = ['soft', 'hard', 'features'] as const;

export const ensemblGetSequence = tool('ensembl_get_sequence', {
  title: 'Get Sequence',
  description:
    'Fetch the DNA, cDNA, CDS, or protein sequence for a gene, transcript, protein, or genomic region. ' +
    'Returns a window of the sequence — the first 10,000 characters by default — with its stable ID, ' +
    'molecule type, and full length. When more follows the window, truncated is true and nextOffset is the ' +
    'offset to request next; walking nextOffset reconstructs the whole sequence, and max_length 0 returns ' +
    'everything from offset to the end. The type parameter selects which sequence is fetched: genomic ' +
    '(default, includes introns), cdna (spliced transcript), cds (coding sequence only), protein. ' +
    'For region mode, set id to a region — either species:chr:start-end ' +
    '(e.g. homo_sapiens:13:32315086-32400268) or a bare chr:start-end with species set ' +
    '(e.g. id 13:32315086-32400268, species homo_sapiens), spanning at most 10,000,000 bases; ' +
    'a :-1 suffix (13:32315086-32315100:-1) returns the reverse-strand sequence. ' +
    'For region coordinates on an older assembly, set assembly (e.g. GRCh37 or hg19). ' +
    'Regions return genomic DNA only. mask marks what Ensembl annotates in the sequence: soft lowercases repeats and hard turns them to N in genomic sequence, and features lowercases the introns (genomic) or UTRs (cdna) of a transcript so its exon and coding boundaries show. ' +
    'Protein sequences require a transcript or protein stable ID ' +
    '(ENST…/ENSP…), not a gene ID — use ' +
    'ensembl_lookup_gene and its canonicalTranscript field first; expand_transcripts=true also supplies transcript biotypes and MANE Select accessions.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    id: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Ensembl stable ID (ENSG…, ENST…, ENSP…, ENSE…) or a genomic region for region mode — an id ' +
          'containing a colon is a region. A version suffix on a stable ID (ENST00000380152.8) is ' +
          'dropped before the request; the resolved version is returned in version when Ensembl supplies one. ' +
          'Regions accept pasted dashes, minus signs and curly apostrophes. Use species:chr:start-end ' +
          '(e.g. homo_sapiens:13:32315086-32400268) or a bare chr:start-end ' +
          '(e.g. 13:32315086-32400268) when the species field is set. Coordinates are 1-based whole ' +
          'numbers (end at least 1); start..end works as well as start-end, and a :1 or :-1 suffix picks the ' +
          'strand (13:32315086-32315100:-1 returns the reverse complement). A region needs start ' +
          'at or below end, within the sequence region, and spans at most 10,000,000 bases. ' +
          'Name chromosomes as Ensembl does (13, X, MT; chr13 also works); the mitochondrion is MT ' +
          'in vertebrates, mitochondrion_genome in Drosophila, and MtDNA in C. elegans. M and chrM ' +
          'are accepted only where Ensembl resolves them to the mitochondrion (Drosophila, for ' +
          'one); elsewhere they fail as invalid_region naming the mitochondrion of the species.',
      ),
    type: z
      .enum(SEQUENCE_TYPES)
      .default('genomic')
      .describe(
        'Sequence type to retrieve. ' +
          'genomic: full genomic DNA including introns (default). ' +
          'cdna: spliced transcript sequence (requires ENST… ID; also accepted on ENSE… exons). ' +
          'cds: coding sequence only, no UTRs (requires ENST… ID with coding transcript). ' +
          'protein: amino acid sequence (requires ENST… or ENSP… ID). ' +
          'Region ids are genomic-only — request cdna, cds, or protein from a transcript or protein stable ID. ' +
          'A protein ID (ENSP…) serves only its protein; a non-coding transcript has no protein or cds; ' +
          "an exon ID (ENSE…) serves genomic (and cdna) sequence only — request cds or protein from a transcript ID such as the exon row's parentId.",
      ),
    species: z
      .string()
      .optional()
      .describe(
        'Species in Ensembl internal format (e.g. homo_sapiens). ' +
          'Required for a bare chr:start-end region. For the species:chr:start-end form the ' +
          'species in id takes precedence and this field is ignored. ' +
          'Unused for stable ID lookups — Ensembl infers species from the ID prefix.',
      ),
    assembly: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe(
        `Genome assembly a region id is on, for coordinates from an older reference (e.g. GRCh37 or hg19). Omit it, or give the species default (GRCh38 for human), to read the region on the default assembly. ${ASSEMBLY_NAMES} For non-default assemblies, notice reports unknown bases and their alignment to the default when available, except with hard masking. The returned id names the assembly served (chromosome:GRCh37:…). Unused for stable IDs, whose sequence Ensembl serves on the default assembly; notice says so.`,
      ),
    expand_5prime: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Number of base pairs to extend upstream (5' direction) of the requested feature. " +
          'Default 0. Only applies to genomic sequences and region queries; on a :-1 region ' +
          'it extends the higher coordinate.',
      ),
    expand_3prime: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Number of base pairs to extend downstream (3' direction) of the requested feature. " +
          'Default 0. Only applies to genomic sequences and region queries; on a :-1 region ' +
          'it extends the lower coordinate.',
      ),
    mask: z
      .union([
        z.enum(MASK_MODES).describe('A masking mode: soft, hard, or features.'),
        z.literal(''),
      ])
      .optional()
      .describe(
        "Masking Ensembl applies to the sequence, one mode per request. soft lowercases repeats and hard replaces them with N, in genomic sequence by stable ID or region. features lowercases a transcript's introns in genomic sequence or its UTRs in cdna, leaving exons (genomic) or the coding sequence (cdna) uppercase; it needs a transcript ID (ENST…), which one /lookup/id confirms first. A mode outside its scope — soft or hard on cdna, cds, or protein; features on a region, a gene or exon ID, cds, or protein — is not sent, and notice says so. Omit for no masking.",
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        '0-based character offset where the returned window starts, counted in the resolved sequence ' +
          '(including any expand_5prime/expand_3prime flank). Default 0. Pass nextOffset from a truncated ' +
          'response to fetch the following window; an offset at or past the end returns an empty window.',
      ),
    max_length: z
      .number()
      .int()
      .min(0)
      .default(10_000)
      .describe(
        'Maximum number of characters in the returned window. Default 10000. ' +
          'Set to 0 to return everything from offset to the end, uncapped.',
      ),
  }),
  output: z.object({
    id: z
      .string()
      .describe(
        "The stable ID used for the lookup, or for a region Ensembl's coordinate descriptor, which names the assembly (chromosome:GRCh37:7:140453130:140453140:1).",
      ),
    version: z
      .number()
      .int()
      .optional()
      .describe(
        'Resolved Ensembl record version for stable-ID queries (omitted for regions and versionless IDs).',
      ),
    type: z.string().describe('Sequence type returned (genomic, cdna, cds, or protein).'),
    seq: z
      .string()
      .describe(
        'The requested window of the sequence: at most max_length characters starting at offset. ' +
          'DNA sequences use IUPAC nucleotide codes (ACGT + ambiguity codes); protein sequences use ' +
          'single-letter amino acid codes. Empty when offset is at or past the end. Letter case ' +
          'carries the mask: with mask soft, repeats are lowercase; with mask hard, repeats are N; ' +
          'with mask features, exons are uppercase and introns lowercase in genomic sequence, the ' +
          'coding sequence uppercase and UTRs lowercase in cdna, and expand_5prime/expand_3prime ' +
          'flanks are uppercase like exons.',
      ),
    length: z
      .number()
      .describe(
        'Full sequence length in characters, not the window size — nucleotides for genomic/cdna/cds, ' +
          'amino-acid residues for protein. Includes any expand_5prime/expand_3prime flank.',
      ),
    offset: z.number().describe('0-based character offset where this window starts.'),
    truncated: z
      .boolean()
      .describe('True when more sequence follows this window; request nextOffset to continue.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset of the first character after this window — pass it as offset to fetch the next ' +
          'window. Present only when truncated.',
      ),
    description: z.string().optional().describe('Sequence description from Ensembl, if provided.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance about the returned sequence: an assembly name read as another (hg19 as GRCh37) ' +
          'or unused for a stable ID, a mask that was not applied and why, clipped region ' +
          'bounds, unknown bases on another assembly, N padding from flank expansion past sequence-region bounds, how to continue when ' +
          'truncated, or why the window is empty when the offset is past the end.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: "The stable ID or region was not found in Ensembl. For a stable ID Ensembl retired, the message and data.retired name the last release that held it, its last version, and the replacements Ensembl's archive records; data.retired also names its object type.",
      recovery:
        'Verify the ID format (ENSG…, ENST…, ENSP…) or region coordinates. A version suffix is already dropped from an ENS… or LRG ID, so one still not found is mistyped or retired. Use ensembl_lookup_gene to get valid stable IDs first.',
    },
    {
      reason: 'type_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when:
        'The requested type does not exist for the id: cdna, cds, or protein for a region id or a ' +
        'gene ID; genomic, cdna, or cds for a protein ID; cds or protein for an exon ID; or protein ' +
        'or cds for a non-coding transcript.',
      recovery:
        'Region ids are genomic-only, a gene ID serves only its genomic sequence, a protein ID ' +
        'serves only its protein, and an exon ID (ENSE…) serves genomic (and cdna) sequence only. ' +
        'Request cdna or cds from a transcript ID (ENST…) and protein from a transcript or protein ' +
        'ID (ENST…/ENSP…); for an exon row, use its parentId transcript for cds or protein. A ' +
        'non-coding transcript has no protein or CDS, so request cdna or genomic from it. Use ' +
        'canonicalTranscript from ensembl_lookup_gene; expand_transcripts=true adds transcript ' +
        'biotypes, then request the sequence from that transcript ID.',
    },
    {
      reason: 'invalid_species',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The species of a region (the species field or the species prefix in id) was not recognized by Ensembl.',
      recovery:
        'Find the internal name with ensembl_list_species, setting nameContains to a genus or ' +
        'common name (e.g. mouse) and division for non-vertebrates. Names are lowercase_underscore ' +
        '(mus_musculus, not Mouse).',
    },
    {
      reason: 'missing_species',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bare chr:start-end region was given without a species.',
      recovery:
        'Set species (e.g. homo_sapiens) alongside the chr:start-end region, ' +
        'or use the combined species:chr:start-end id form.',
    },
    {
      reason: 'invalid_region',
      code: JsonRpcErrorCode.ValidationError,
      when:
        'A region id is not in the [species:]chr:start-end form, has its start after its end, ' +
        'has an end coordinate of 0, starts past the end of its sequence region, spans more than ' +
        'the 10,000,000-base maximum, names the mitochondrion M or chrM where Ensembl resolves ' +
        'that to another region or none, or names a sequence region the species lacks.',
      recovery:
        'Write the region as [species:]chr:start-end with 1-based whole-number coordinates (end at ' +
        'least 1; start..end and a :1 or :-1 strand suffix also work, e.g. 13:32315086-32315100:-1). ' +
        'Give start at or below end, within the sequence region length for the target assembly, ' +
        'spanning at most 10,000,000 bases; split a longer region into windows of at most 10,000,000 ' +
        'bases. Name the chromosome as Ensembl does (13, X, MT; chr13 is also accepted) — the ' +
        'mitochondrion is MT in vertebrates, mitochondrion_genome in Drosophila, and MtDNA in ' +
        'C. elegans; use that name where M or chrM is rejected. ensembl_lookup_gene reports valid ' +
        'coordinates for any gene.',
    },
    {
      reason: 'invalid_assembly',
      code: JsonRpcErrorCode.ValidationError,
      when: 'For a region id, the species has no listed assembly matching the name, even after resolving a UCSC alias or dropping a patch suffix. Also applies to hg19 with the mitochondrion (chrM, M, MT), whose hg19 sequence differs from GRCh37 MT.',
      recovery:
        'Name an assembly the error message lists for the species (human: GRCh38, GRCh37, ' +
        'NCBI36, NCBI35, NCBI34), or omit assembly for the default. GRCh37 MT is the rCRS, so ' +
        'hg19 chrM positions need converting to it first.',
    },
    {
      reason: 'assembly_check_failed',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Ensembl returned an unrecognized error during a required assembly or mitochondrial alias check.',
      recovery: RETRY_HINT,
    },
  ],

  async handler(input, ctx) {
    const mask = input.mask || undefined;
    const requestedAssembly = input.assembly || undefined;
    ctx.log.info('Fetching sequence', {
      id: input.id,
      type: input.type,
      mask,
      assembly: requestedAssembly,
      offset: input.offset,
      maxLength: input.max_length,
    });
    const service = getEnsemblService();

    let resolved: SequenceRecord;
    let defaultAssembly: string | undefined;
    let regionContext: { parsed: ParsedRegion; species: string; assembly?: string } | undefined;
    // How a requested assembly was read, or that a stable ID left it unused: the notice's first fragment.
    let assemblyNotice: string | undefined;
    // Ensembl leaves a sequence outside a mask's scope unchanged, so such a mask is not sent and
    // this fragment says why.
    let maskNotice: string | undefined;
    // Stable IDs never contain a colon, so an id with one is region input, and the
    // grammar decides whether it carries a species prefix.
    if (input.id.includes(':')) {
      const parsed = parseRegion(normalizePunctuation(input.id));
      if (!parsed) {
        throw ctx.fail(
          'invalid_region',
          `Region ${input.id} is not a valid region. Write it as [species:]chr:start-end with ` +
            'whole-number coordinates; chr:start..end and a :1 or :-1 strand suffix are also accepted.',
        );
      }
      // Ensembl's region endpoint serves genomic DNA only and ignores a type parameter,
      // so a cdna/cds/protein request would come back as genomic — reject it up front.
      if (input.type !== 'genomic') {
        throw ctx.fail(
          'type_mismatch',
          `Region ids are genomic-only — type "${input.type}" is not available for region ${input.id}.`,
        );
      }
      // A species prefix names the organism the coordinates belong to, so it wins over
      // the species field.
      const species = parsed.species ?? input.species?.trim();
      if (!species) {
        throw ctx.fail(
          'missing_species',
          `Region ${input.id} needs a species — set species (e.g. homo_sapiens) or use the species:chr:start-end id form.`,
        );
      }
      if (isReversed(parsed)) {
        throw ctx.fail('invalid_region', reversedMessage(input.id, parsed));
      }
      if (isZeroEnd(parsed)) {
        throw ctx.fail('invalid_region', zeroEndMessage(input.id));
      }
      const failOnUnknownSpecies = (err: unknown) => {
        if (UNKNOWN_SPECIES.test(err instanceof Error ? err.message : String(err))) {
          throw ctx.fail('invalid_species', `Species "${species}" not recognized by Ensembl.`);
        }
      };
      // An assembly other than the species' default is sent as coord_system_version; the
      // default, like an omitted assembly, sends nothing.
      let assembly: string | undefined;
      if (requestedAssembly) {
        const names = await service.getAssemblyNames(species, ctx).catch((err: unknown) => {
          failOnUnknownSpecies(err);
          throw err;
        });
        const choice = resolveAssembly(requestedAssembly, names, species, parsed.chromosome);
        if (choice.kind === 'invalid') throw ctx.fail('invalid_assembly', choice.message);
        assemblyNotice = choice.notice;
        if (choice.kind === 'other') {
          assembly = choice.name;
          defaultAssembly = names.defaultName;
        }
      }
      if (isMitochondrionAlias(parsed.chromosome)) {
        const check = await service
          .checkMitochondrionAlias(species, parsed.chromosome, ctx, assembly)
          .catch((err: unknown) => {
            failOnUnknownSpecies(err);
            throw err;
          });
        if (!check.resolves) {
          throw ctx.fail(
            'invalid_region',
            mitochondrionMessage(
              parsed.region,
              parsed.chromosome,
              species,
              check.mitochondrion,
              assembly,
            ),
            mitochondrionRecovery(check.mitochondrion),
          );
        }
      }
      if (mask === 'features') {
        maskNotice = `mask "features" was not applied: it marks the exons of a transcript's genomic or cdna sequence and needs a transcript stable ID (ENST…), so a region is returned unmasked.`;
      }
      resolved = await service
        .getSequenceByRegion(
          species,
          parsed.region,
          {
            expand5prime: input.expand_5prime,
            expand3prime: input.expand_3prime,
            ...(mask !== 'features' && mask && { mask }),
            ...(assembly && { assembly }),
          },
          ctx,
        )
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(err);
          if (
            /cannot request a slice|maximum allowed length|no slice found|negative or 0 end/i.test(
              msg,
            )
          ) {
            throw ctx.fail('invalid_region', `Invalid region ${input.id}: ${msg}`);
          }
          if (/not found|invalid|no stable id/i.test(msg)) {
            throw ctx.fail('not_found', `Region ${input.id} not found: ${msg}`);
          }
          throw err;
        });
      regionContext = { parsed, species, ...(assembly && { assembly }) };
    } else {
      if (requestedAssembly) {
        assemblyNotice = `assembly ${requestedAssembly} was not used: it applies to region ids, and Ensembl serves the sequence of a stable ID on the default assembly of its species.`;
      }
      let idMask: IdSequenceOptions['mask'];
      if (mask === 'soft' || mask === 'hard') {
        if (input.type === 'genomic') idMask = mask;
        else {
          maskNotice = `mask "${mask}" was not applied: Ensembl masks repeats only in genomic sequence, so the ${input.type} sequence is returned unmasked.`;
        }
      } else if (mask === 'features') {
        if (input.type === 'genomic' || input.type === 'cdna') {
          // A gene ID's feature mask matches none of its transcripts and an exon's masks nothing,
          // so features goes only to an ID Ensembl holds as a transcript. The check is a side read:
          // a failure answers undefined and leaves the sequence unmasked; a cancellation fails the call.
          const held = await service.lookupTranscript(input.id, ctx, { sideRead: true });
          if (held?.kind === 'transcript') idMask = 'features';
          else if (held?.kind === 'other') {
            maskNotice = `mask "features" was not applied: ${input.id} is an Ensembl ${held.objectType}, and feature masking needs a transcript ID (ENST…), so the sequence is returned unmasked. Use canonicalTranscript from ensembl_lookup_gene for a gene, or an exon row's parentId from ensembl_query_region.`;
          } else {
            maskNotice = `mask "features" was not applied: Ensembl did not confirm that ${input.id} is a transcript, so the sequence is returned unmasked. Call again to apply it.`;
          }
        } else {
          maskNotice = `mask "features" was not applied: it marks the exons of a transcript's genomic or cdna sequence, so the ${input.type} sequence is returned unmasked.`;
        }
      }
      resolved = await service
        .getSequenceById(
          input.id,
          input.type,
          {
            expand5prime: input.expand_5prime,
            expand3prime: input.expand_3prime,
            ...(idMask && { mask: idMask }),
          },
          ctx,
        )
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          // Ensembl echoes the requested ID into "ID '<id>' not found", and the echo can
          // contain any word — so the looser type heuristics never override a not-found.
          const notFound = /not found|no stable id/i.test(msg);
          // An object with no sequence of the requested type, such as a non-coding
          // transcript asked for protein or cds.
          if (!notFound && /no sequences returned/i.test(msg)) {
            throw ctx.fail(
              'type_mismatch',
              `Ensembl has no ${input.type} sequence for ${input.id}. A non-coding transcript has no ` +
                'protein or CDS sequence — request cdna or genomic from it instead.',
            );
          }
          // Exon stable IDs serve genomic (and cdna) sequence only; Ensembl refuses cds/protein
          // with "The type <t> can not be use when retrieving an Exon".
          if (!notFound && /can ?not be used? when retrieving an exon/i.test(msg)) {
            throw ctx.fail(
              'type_mismatch',
              `Cannot request type "${input.type}" from an exon ID (${input.id}): an exon serves genomic (and cdna) sequence only, while cds and protein require a transcript ID such as the exon row's parentId.`,
            );
          }
          if (
            /requesting a gene and type not equal|multiple sequences detected/i.test(msg) ||
            (!notFound &&
              (mentionsInOrder(msg, 'protein', 'gene') ||
                mentionsInOrder(msg, 'cds', 'gene') ||
                mentionsInOrder(msg, 'type', 'mismatch') ||
                /incompatible/i.test(msg)))
          ) {
            throw ctx.fail(
              'type_mismatch',
              `Cannot request type "${input.type}" from a gene ID — use a transcript or protein stable ID instead. ` +
                `Use canonicalTranscript from ensembl_lookup_gene, or expand_transcripts=true for all transcript IDs.`,
            );
          }
          if (notFound) {
            const retired = retiredIdOf(err);
            throw retired
              ? ctx.fail('not_found', retiredIdMessage(input.id, retired), retiredIdData(retired))
              : ctx.fail('not_found', `ID ${input.id} not found in Ensembl.`);
          }
          throw err;
        });
      // A protein ID answers every type with its protein, so the molecule Ensembl
      // returned — not the ID prefix, which varies by species — decides the mismatch.
      if (resolved.molecule === 'protein' && input.type !== 'protein') {
        throw ctx.fail(
          'type_mismatch',
          `${input.id} is a protein ID: Ensembl serves only its protein sequence, not ${input.type}. ` +
            `Request type "protein", or request ${input.type} from the transcript (ENST…) that encodes it.`,
        );
      }
    }

    // ctx.enrich.notice is last-wins, so the assembly reading, an unapplied mask, clipping,
    // flank N-padding, and windowing compose into ONE string, computed against the full
    // resolved sequence before window slicing.
    const fragments = [assemblyNotice, maskNotice].filter((f): f is string => f !== undefined);
    const desc = parseEnsemblCoordDesc(regionContext ? resolved.id : (resolved.description ?? ''));
    if (desc) {
      // Ensembl ignores flank expansion on non-genomic stable-ID requests; regions are always genomic.
      const [expand5, expand3] =
        input.type === 'genomic' ? [input.expand_5prime, input.expand_3prime] : [0, 0];
      const lowFlank = desc.strand === -1 ? expand3 : expand5;
      const highFlank = desc.strand === -1 ? expand5 : expand3;
      let regionLength: number | undefined;

      if (regionContext) {
        const clippedStart = desc.start + lowFlank;
        const clippedEnd = desc.end - highFlank;
        if (clippedStart >= 1 && clippedEnd >= 1) {
          const startDiff = compareDigitStrings(regionContext.parsed.start, String(clippedStart));
          const endDiff = compareDigitStrings(regionContext.parsed.end, String(clippedEnd));
          if (startDiff !== 0 || endDiff !== 0) {
            if (endDiff > 0) regionLength = clippedEnd;
            fragments.push(
              clippedRegionNotice({
                chromosome: desc.name,
                requestedStart: regionContext.parsed.start,
                requestedEnd: regionContext.parsed.end,
                effectiveStart: clippedStart,
                effectiveEnd: clippedEnd,
                ...(regionLength !== undefined && { regionLength }),
              }),
            );
          }
        }
      }

      const leftOverflow = desc.start < 1 ? Math.min(resolved.seq.length, 1 - desc.start) : 0;
      const highOutermost = desc.strand === -1 ? resolved.seq[0] : resolved.seq.at(-1);
      if (regionLength === undefined && highFlank > 0 && highOutermost?.toUpperCase() === 'N') {
        const species = regionContext?.species ?? (await service.lookupSpeciesById(input.id, ctx));
        if (species) {
          regionLength = (
            await service.getRegionInfo(species, desc.name, ctx, regionContext?.assembly)
          )?.length;
        }
      }
      const rightOverflow =
        regionLength !== undefined && desc.end > regionLength
          ? Math.min(resolved.seq.length, desc.end - regionLength)
          : 0;
      const leadingN = desc.strand === -1 ? rightOverflow : leftOverflow;
      const trailingN = desc.strand === -1 ? leftOverflow : rightOverflow;
      const padNotice = flankPaddingNotice({
        chromosome: desc.name,
        leadingN,
        trailingN,
        ...(regionLength !== undefined && { regionLength }),
      });
      if (padNotice) fragments.push(padNotice);

      if (regionContext?.assembly && defaultAssembly && mask !== 'hard') {
        const { species, assembly } = regionContext;
        const target = defaultAssembly;
        const start = desc.start + leftOverflow;
        const end = desc.end - rightOverflow;
        if (
          desc.end - desc.start + 1 !== resolved.seq.length ||
          desc.strand === 0 ||
          (regionLength === undefined && highFlank > 0 && highOutermost?.toUpperCase() === 'N')
        ) {
          if (/[Nn]/.test(resolved.seq.slice(leadingN, resolved.seq.length - trailingN))) {
            fragments.push(
              `Ensembl returned N on ${assembly}. The bounds of unknown bases and their alignment to ${target} could not be checked.`,
            );
          }
        } else {
          const notice = await unknownBasesNotice(resolved.seq, desc, start, end, target, () =>
            service.mapRegion(
              species,
              assembly,
              { chromosome: desc.name, start: String(start), end: String(end) },
              target,
              ctx,
              { sideRead: true },
            ),
          );
          if (notice) fragments.push(notice);
        }
      }
    } else if (regionContext?.assembly && mask !== 'hard' && /[Nn]/.test(resolved.seq)) {
      fragments.push(
        `Ensembl returned N on ${regionContext.assembly}. The coordinates of unknown bases and their alignment to ${defaultAssembly} could not be checked.`,
      );
    }

    // The window is a post-fetch slice of the resolved sequence, so it indexes past any
    // expansion flank and `length` stays the full length. Ensembl's own start/end trim
    // would hide the full length and cannot be combined with expansion.
    const { length } = resolved;
    const end = input.max_length > 0 ? Math.min(input.offset + input.max_length, length) : length;
    const truncated = end < length;
    if (input.offset >= length) {
      fragments.push(
        `No characters returned: offset ${input.offset} is at or past the end of the sequence, ` +
          `which is ${length.toLocaleString('en-US')} characters long. Request an offset below the length.`,
      );
    } else if (truncated) {
      fragments.push(
        `Showing ${(end - input.offset).toLocaleString('en-US')} of ${length.toLocaleString('en-US')} characters ` +
          `from offset ${input.offset}. Call again with offset ${end} for the next window, or set ` +
          'max_length to 0 for everything from offset to the end.',
      );
    }
    if (fragments.length > 0) {
      ctx.enrich.notice(fragments.join(' '));
    }

    // molecule served the type check above; the output reports the type, never both.
    const { molecule: _molecule, ...record } = resolved;
    return {
      ...record,
      seq: resolved.seq.slice(input.offset, end),
      offset: input.offset,
      truncated,
      ...(truncated && { nextOffset: end }),
    };
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(renderHeading(2, `Sequence: ${result.id}`));
    const unit = result.type === 'protein' ? 'residues' : 'bp';
    lines.push(
      `**Type:** ${escapeMarkdownInline(result.type)} | **Length:** ${result.length.toLocaleString('en-US')} ${unit}`,
    );
    if (result.version !== undefined) lines.push(`**Version:** ${result.version}`);
    if (result.description)
      lines.push(`**Description:** ${escapeMarkdownInline(result.description)}`);
    const extent = result.truncated
      ? `truncated; next offset ${result.nextOffset}`
      : 'not truncated (nothing follows this window)';
    lines.push(
      `**Window:** ${result.seq.length.toLocaleString('en-US')} characters from offset ${result.offset} ` +
        `of ${result.length.toLocaleString('en-US')} — ${extent}`,
    );
    lines.push('');
    if (result.seq) {
      lines.push('```', result.seq, '```');
    } else {
      lines.push('_No sequence characters at this offset._');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
