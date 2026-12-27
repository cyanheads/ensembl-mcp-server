/**
 * @fileoverview Tool to find genomic features overlapping a chromosomal region.
 * @module mcp-server/tools/definitions/query-region
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { normalizePunctuation } from '@/mcp-server/tools/normalize-punctuation.js';
import {
  applyPageCap,
  cappedMaxResultsSchema,
  PAGE_CAP,
  pageOf,
  pastEndNotice,
} from '@/mcp-server/tools/paging.js';
import {
  ASSEMBLY_NAMES,
  clippedRegionNotice,
  compareDigitStrings,
  isMitochondrionAlias,
  isReversed,
  isZeroEnd,
  leadingChromosome,
  mentionsInOrder,
  mitochondrionMessage,
  mitochondrionRecovery,
  type ParsedRegion,
  parseRegion,
  resolveAssembly,
  reversedMessage,
  zeroEndMessage,
} from '@/mcp-server/tools/region-grammar.js';
import { renderHeading } from '@/mcp-server/tools/render-heading.js';
import { bySignificance, consequenceMiss } from '@/mcp-server/tools/variation-filters.js';
import { getEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { RETRY_HINT, UNKNOWN_SPECIES } from '@/services/ensembl/error-patterns.js';
import type { MappedSegment, OverlapFeature } from '@/services/ensembl/types.js';

const FEATURE_TYPES = ['gene', 'transcript', 'variation', 'regulatory', 'exon'] as const;

/**
 * The feature types Ensembl applies `biotype` to — an exon by its parent
 * transcript's biotype. Variation and regulatory rows carry no biotype, and
 * Ensembl returns them unfiltered.
 */
const BIOTYPE_FILTERED: ReadonlySet<string> = new Set(['gene', 'transcript', 'exon']);

/** Code-unit order with an absent value first — locale-free, so the page order is total and cheap. */
const compareText = (a = '', b = '') => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The notice for a window read on another assembly, from where `/map` places it on the
 * default one. Ensembl places its current gene models on the requested assembly through that
 * mapping and leaves out any model crossing a break anywhere along its length, inside the
 * window or beyond it, so a window that maps always names where it lies on the default
 * assembly: queried there without assembly, it lists every current model. Unmapped bases are
 * counted only over the part of the window known to lie on the chromosome; without its length,
 * the stretch after the last piece is either unmapped or past the chromosome end.
 */
function mappingNotice(
  window: ParsedRegion,
  assembly: string,
  defaultAssembly: string,
  segments: readonly MappedSegment[],
  regionLength: number | undefined,
): string {
  const { chromosome } = window;
  const span = `${chromosome}:${window.start}-${window.end}`;
  if (segments.length === 0) {
    return `No part of ${span} on ${assembly} maps to ${defaultAssembly}. Ensembl places its current gene models on ${assembly} through that mapping, so features can be missing from this result.`;
  }
  const from = Math.max(Number(window.start), 1);
  const end = Number(window.end);
  const lastEnd = segments.reduce((max, s) => Math.max(max, s.original.end), 0);
  const to = Math.min(end, regionLength ?? lastEnd);
  const covered = segments.reduce(
    (sum, s) =>
      sum + Math.max(0, Math.min(s.original.end, to) - Math.max(s.original.start, from) + 1),
    0,
  );
  const unmapped = Math.max(0, to - from + 1 - covered);
  const bp = unmapped.toLocaleString('en-US');
  const gaps =
    regionLength === undefined && lastEnd < end
      ? `${unmapped > 0 ? `, leaving ${bp} bp of ${chromosome}:${from}-${lastEnd} unmapped` : ''}; the length of ${chromosome} on ${assembly} could not be read, so whether ${chromosome}:${lastEnd + 1}-${end} is unmapped or past the end of ${chromosome} is unknown`
      : unmapped > 0
        ? `, leaving ${bp} bp unmapped`
        : '';
  const pieces = segments.map((s) => `${s.mapped.chromosome}:${s.mapped.start}-${s.mapped.end}`);
  const count = segments.length === 1 ? 'one piece' : `${segments.length} pieces`;
  const target = segments.length === 1 ? pieces[0] : 'those pieces';
  return `${span} on ${assembly} maps to ${defaultAssembly} in ${count} (${pieces.join(', ')})${gaps}. Ensembl places its current gene models on ${assembly} through this mapping and leaves out any model that crosses a break between the two assemblies anywhere along its length, inside this window or beyond it. Query ${target} without assembly for every current model there, on ${defaultAssembly}.`;
}

const FeatureSchema = z.object({
  id: z.string().optional().describe('Ensembl stable ID for this feature (e.g. ENSG…, rs…).'),
  name: z.string().optional().describe('External name or symbol for this feature.'),
  featureType: z
    .string()
    .describe('Feature type: gene, transcript, variation, regulatory, or exon.'),
  biotype: z
    .string()
    .optional()
    .describe(
      'Biotype of a gene or transcript feature (e.g. protein_coding, lncRNA). Exon, variation, and regulatory rows carry none.',
    ),
  chromosome: z.string().describe('Chromosome or sequence region name.'),
  start: z.number().describe('Start position on the chromosome (1-based).'),
  end: z.number().describe('End position on the chromosome (1-based).'),
  strand: z
    .number()
    .optional()
    .describe('Strand: 1 for forward, -1 for reverse, 0 for unstranded.'),
  description: z.string().optional().describe('Feature description when provided.'),
  consequenceType: z
    .string()
    .optional()
    .describe('Most severe consequence type for variation features.'),
  clinicalSignificance: z
    .array(z.string().describe('A clinical significance term for this variant.'))
    .optional()
    .describe('Clinical significance terms for variation features (e.g. pathogenic, benign).'),
  parentId: z
    .string()
    .optional()
    .describe(
      'Parent transcript ID (ENST…) for exon features. An exon is reported once per parent transcript it belongs to, so the same exon ID can appear on multiple rows that differ only by this field — not duplicates. A transcript row names its gene in parentGeneId instead.',
    ),
  rank: z
    .number()
    .optional()
    .describe('Position (1-based) of an exon within its parent transcript.'),
  parentGeneId: z
    .string()
    .optional()
    .describe('Gene stable ID (ENSG…) a transcript feature belongs to. Transcript rows only.'),
  isCanonical: z
    .boolean()
    .optional()
    .describe("True when a transcript feature is its gene's Ensembl canonical transcript."),
  tags: z
    .array(z.string().describe('One Ensembl transcript tag.'))
    .optional()
    .describe(
      'Tags Ensembl attaches to a transcript feature (e.g. MANE_Select, Ensembl_canonical, gencode_basic). Omitted when Ensembl lists none.',
    ),
  transcriptSupportLevel: z
    .string()
    .optional()
    .describe(
      'Transcript support level of a transcript feature as Ensembl writes it: 1 (best) through 5 or NA, sometimes with a note (e.g. "1 (assigned to previous version 8)"). Omitted when Ensembl gives none.',
    ),
  canonicalTranscript: z
    .string()
    .optional()
    .describe(
      "Stable ID of a gene feature's canonical transcript, with its version where it has one (e.g. ENST00000269305.9), as ensembl_lookup_gene names it. Gene rows only.",
    ),
  alleles: z
    .array(z.string().describe('One allele: bases, - for a deletion, or an Ensembl placeholder.'))
    .optional()
    .describe(
      'Alleles of a variation feature, reference first (e.g. G, A, C). HGMD-PUBLIC rows carry the placeholder HGMD_MUTATION.',
    ),
  source: z
    .string()
    .optional()
    .describe('Database a variation feature comes from (e.g. dbSNP, ClinVar, HGMD-PUBLIC).'),
});

export const ensemblQueryRegion = tool('ensembl_query_region', {
  title: 'Query Genomic Region',
  description:
    'Find genomic features overlapping a chromosomal region: genes, transcripts, variants, regulatory elements, or exons. Returns each feature with its stable ID, type, location, biotype, and name, plus the genome assembly the coordinates are on. Transcript rows add their gene (parentGeneId), canonical flag, tags such as MANE_Select, and support level; gene rows add their canonical transcript; variation rows add their alleles and source database and can be filtered by consequence and clinical_significance. Useful for "what\'s in this locus?" and for seeding follow-up lookups. Region format is chr:start-end with species set (e.g. 13:32315086-32400268 for the BRCA2 locus), or species:chr:start-end (e.g. homo_sapiens:13:32315086-32400268), spanning at most 5,000,000 bases. Ensembl normalizes chromosome names and canonical vertebrate output omits the chr prefix (13, not chr13); a chr-prefixed name like chr13 is also accepted. The feature parameter defaults to gene only — requesting variation in an 85 kb region matches 44,000+ entries. Explicitly include variation, regulatory, transcript, or exon only when needed. Features come in one fixed order — by requested feature type, then start, end, ID, and parent transcript — max_results at a time (default 25); totalCount reports every match, and when more follow, nextOffset is the offset for the next page. Exon rows carry the parent transcript ID, so the same exon appears once per transcript it belongs to. For coordinates on an older assembly, set assembly (e.g. GRCh37 or hg19): features come back on that assembly, leaving out any that crosses a break between it and the default assembly anywhere along its length, and the notice names where the region lies on the default assembly, to query without assembly for every current model there.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    species: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Species in Ensembl internal format (e.g. homo_sapiens, mus_musculus). Required for a bare ' +
          'chr:start-end region; for the species:chr:start-end form the species in region takes ' +
          'precedence and this field is ignored. Use ensembl_list_species with nameContains (a genus ' +
          'or common name, e.g. mouse) to find valid values.',
      ),
    region: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Genomic region as chr:start-end with species set (e.g. 13:32315086-32400268), or ' +
          'species:chr:start-end (e.g. homo_sapiens:13:32315086-32400268), with start at or below ' +
          'end. Pasted dashes, minus signs and curly apostrophes are accepted. Ensembl serves at most 5,000,000 bases per region; split a larger area into smaller ' +
          'windows. Ensembl normalizes chromosome names and canonical vertebrate output omits the chr ' +
          'prefix (13, not chr13); a chr-prefixed name like chr13 is also accepted. The mitochondrion ' +
          'is MT in vertebrates, mitochondrion_genome in Drosophila, and MtDNA in C. elegans; M and ' +
          'chrM are accepted only where Ensembl resolves them to the mitochondrion (Drosophila, for ' +
          'one) and otherwise fail as invalid_region naming the mitochondrion of the species. ' +
          'For large regions (>100 kb), limit to gene feature type to avoid overwhelming results.',
      ),
    assembly: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe(
        `Genome assembly the region coordinates are on, for coordinates from an older reference (e.g. GRCh37 or hg19). Omit it, or give the species default (GRCh38 for human), to read them on the default assembly. ${ASSEMBLY_NAMES} Features and assemblyName come back on that assembly: Ensembl's current gene models placed on it through its mapping to the default assembly, leaving out any model that crosses a break between the two anywhere along its length, inside the region or beyond it. notice names where the region lies on the default assembly; query that region without assembly for every current model there.`,
      ),
    feature: z
      .array(
        z
          .enum(FEATURE_TYPES)
          .describe(
            'A feature type to retrieve: gene, transcript, variation, regulatory, or exon.',
          ),
      )
      .min(1, `Provide at least one feature type: ${FEATURE_TYPES.join(', ')}.`)
      .default(['gene'])
      .describe(
        'Feature types to retrieve — at least one. Default is gene only. ' +
          'Requesting variation in a large region can match tens of thousands of features. ' +
          'Include variation only for targeted small regions (single gene loci or smaller).',
      ),
    biotype: z
      .string()
      .optional()
      .describe(
        "Optional biotype filter (e.g. protein_coding, lncRNA), applied by Ensembl to gene, transcript, and exon features — an exon by its parent transcript's biotype. Variation and regulatory features carry no biotype and ignore this filter. Case-sensitive (lncRNA, not lncrna); remove the filter to inspect every matching feature.",
      ),
    clinical_significance: z
      .union([
        z.string().describe('One clinical significance value.'),
        z
          .array(z.string().describe('One clinical significance value.'))
          .describe('Match any listed value.'),
      ])
      .optional()
      .describe(
        'Keep variation rows with any of these whole clinical significance values, ignoring case and treating underscores as spaces (e.g. likely_pathogenic). Missing values never match. Blank entries are ignored. Include variation in feature to apply this filter.',
      ),
    consequence: z
      .string()
      .trim()
      .optional()
      .describe(
        'One consequence term for Ensembl’s so_term filter (e.g. missense_variant). Include variation in feature. Ensembl can match a consequence other than the most severe one shown in consequenceType. Blank means no filter.',
      ),
    max_results: cappedMaxResultsSchema('features'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        '0-based position in the ordered features where the returned page starts. Default 0. Pass nextOffset from a previous response to fetch the following page; an offset at or past totalCount returns no features.',
      ),
  }),
  output: z.object({
    features: z
      .array(FeatureSchema.describe('A single genomic feature overlapping the queried region.'))
      .describe(
        'One page of the features overlapping the region: at most max_results, starting at offset, ordered by requested feature type, then start, end, ID, and parent transcript.',
      ),
    totalCount: z
      .number()
      .describe(
        'Total number of features overlapping the region, after filtering and before offset and max_results. Exceeds the returned features count when the list was paged.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset of the first feature after this page — pass it as offset to fetch the next page. Present only when more features follow.',
      ),
    region: z
      .string()
      .describe('The region queried, as provided minus any species prefix (reported as species).'),
    species: z
      .string()
      .describe(
        "The species queried: the region's species prefix when it has one, otherwise the species field.",
      ),
    assemblyName: z
      .string()
      .optional()
      .describe(
        'Genome assembly the coordinates are on (e.g. GRCh38). Omitted only when it could not be ' +
          'resolved, in which case the notice says so.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance about the result set: an assembly name read as another (hg19 as GRCh37); with assembly, where the region lies on the default assembly (or that no part of it maps there, or that this could not be checked), since a model crossing a break between the two anywhere along its length is left out, and that region queried without assembly lists every current model there; empty, offset past the end, clipped region bounds, max_results clamped, more features following, skipped or unmatched filters, large, or missing assembly.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when more features follow this page; pass nextOffset as offset to continue.'),
    shown: z.number().optional().describe('Number of features returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe('The max_results value applied to this page, after any clamp to 5,000.'),
  },

  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },

  errors: [
    {
      reason: 'invalid_region',
      code: JsonRpcErrorCode.ValidationError,
      when:
        'The region string could not be parsed, has its start greater than its end, has an end ' +
        'coordinate of 0, names the mitochondrion M or chrM where Ensembl resolves that to ' +
        'another region or none, contains coordinates outside the sequence region, or spans more ' +
        'than the 5,000,000-base maximum.',
      recovery:
        'Use the format [species:]chr:start-end (e.g. 13:32315086-32400268) with 1-based ' +
        'coordinates (end at least 1) and start at or below end, spanning at most 5,000,000 ' +
        'bases; split a larger area into smaller windows. ' +
        'Chromosome names normalize either way — canonical vertebrate names omit the chr prefix ' +
        '(13, not chr13), but a chr-prefixed name is also accepted; the mitochondrion is MT in ' +
        'vertebrates, mitochondrion_genome in Drosophila, and MtDNA in C. elegans — use that name ' +
        'where M or chrM is rejected. ' +
        'Verify coordinates are within the chromosome bounds for the target assembly.',
    },
    {
      reason: 'invalid_species',
      code: JsonRpcErrorCode.ValidationError,
      when: "The species (the species field or the region's species prefix) was not recognized by Ensembl.",
      recovery:
        'Find the internal name with ensembl_list_species, setting nameContains to a genus or common ' +
        'name (e.g. mouse) and division for non-vertebrates. Names are lowercase_underscore ' +
        '(mus_musculus, not Mouse).',
    },
    {
      reason: 'missing_species',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bare chr:start-end region was given without a species.',
      recovery:
        'Set species (e.g. homo_sapiens) alongside the chr:start-end region, or write the region ' +
        'as species:chr:start-end.',
    },
    {
      reason: 'invalid_assembly',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The species has no listed assembly matching the name, even after resolving a UCSC alias or dropping a patch suffix. Also applies to hg19 with the mitochondrion (chrM, M, MT), whose hg19 sequence differs from GRCh37 MT.',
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
    const biotype = input.biotype?.trim() || undefined;
    const variation = input.feature.includes('variation');
    const consequence = variation ? input.consequence || undefined : undefined;
    const labels = (
      Array.isArray(input.clinical_significance)
        ? input.clinical_significance
        : [input.clinical_significance ?? '']
    ).filter((value) => value.trim());
    const requestedAssembly = input.assembly || undefined;
    ctx.log.info('Querying region', {
      species: input.species,
      region: input.region,
      features: input.feature,
      biotype,
      assembly: requestedAssembly,
      maxResults: input.max_results,
      offset: input.offset,
    });
    const service = getEnsemblService();

    // A species prefix names the organism the coordinates belong to, so it wins over the
    // species field, and Ensembl receives the region without it. Reversed, zero-end, and
    // non-resolving M/chrM shapes are rejected before the request; everything else is
    // forwarded after punctuation normalization, including forms the grammar does not take (comma-grouped
    // coordinates, a start-only MT:16000), which Ensembl serves or rejects itself.
    const normalized = normalizePunctuation(input.region);
    const parsed = parseRegion(normalized);
    const species = parsed?.species ?? input.species;
    const region = parsed?.region ?? normalized;
    if (!species) {
      throw ctx.fail(
        'missing_species',
        `Region ${input.region} needs a species — set species (e.g. homo_sapiens) or write the ` +
          'region as species:chr:start-end.',
      );
    }
    if (parsed && isReversed(parsed)) {
      throw ctx.fail('invalid_region', reversedMessage(input.region, parsed));
    }
    if (parsed && isZeroEnd(parsed)) {
      throw ctx.fail('invalid_region', zeroEndMessage(input.region));
    }
    const chromosome = parsed?.chromosome ?? leadingChromosome(region);
    const rejectUnknownSpecies = (err: unknown): never => {
      if (UNKNOWN_SPECIES.test(err instanceof Error ? err.message : String(err))) {
        throw ctx.fail('invalid_species', `Species "${species}" not recognized.`);
      }
      throw err;
    };

    // An assembly other than the species' default is sent as coord_system_version; the
    // default, like an omitted assembly, sends nothing and reads nothing.
    let assembly: string | undefined;
    let defaultAssembly: string | undefined;
    let assemblyNotice: string | undefined;
    if (requestedAssembly) {
      const names = await service.getAssemblyNames(species, ctx).catch(rejectUnknownSpecies);
      const choice = resolveAssembly(requestedAssembly, names, species, chromosome);
      if (choice.kind === 'invalid') throw ctx.fail('invalid_assembly', choice.message);
      assemblyNotice = choice.notice;
      if (choice.kind === 'other') {
        assembly = choice.name;
        defaultAssembly = names.defaultName;
      }
    }

    if (isMitochondrionAlias(chromosome)) {
      const check = await service
        .checkMitochondrionAlias(species, chromosome, ctx, assembly)
        .catch(rejectUnknownSpecies);
      if (!check.resolves) {
        throw ctx.fail(
          'invalid_region',
          mitochondrionMessage(region, chromosome, species, check.mitochondrion, assembly),
          mitochondrionRecovery(check.mitochondrion),
        );
      }
    }

    // Beside the overlap, a best-effort read of where the window lies on the default assembly:
    // Ensembl places its current gene models on another assembly through that mapping and
    // leaves out any model crossing a break in it, anywhere along the model.
    const mapping =
      assembly && defaultAssembly && parsed
        ? service.mapRegion(
            species,
            assembly,
            { chromosome: parsed.chromosome, start: parsed.start, end: parsed.end },
            defaultAssembly,
            ctx,
            { sideRead: true },
          )
        : undefined;
    const overlap = service
      .queryRegion(
        species,
        region,
        input.feature,
        biotype,
        ctx,
        assembly,
        ...(consequence ? [consequence] : []),
      )
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          mentionsInOrder(msg, 'invalid', 'region') ||
          /coordinate|parse/i.test(msg) ||
          /is not a valid (?:start|end|chr|strand)/i.test(msg) ||
          /no slice found|cannot request a slice|could not decode region/i.test(msg) ||
          /maximum allowed length|negative or 0 end/i.test(msg)
        ) {
          throw ctx.fail('invalid_region', `Invalid region "${input.region}": ${msg}`);
        }
        if (/species|invalid|unrecognized/i.test(msg)) {
          throw ctx.fail('invalid_species', `Species "${species}" not recognized.`);
        }
        throw err;
      });
    const [features, segments] = await Promise.all([overlap, mapping]);

    // Cached once per (species, chromosome, assembly) per process; a side read that degrades
    // to undefined on non-cancellation errors, while propagating caller cancellation.
    const regionInfo = parsed
      ? await service.getRegionInfo(species, parsed.chromosome, ctx, assembly)
      : undefined;

    let assemblyMapping: string | undefined;
    if (assembly && defaultAssembly) {
      assemblyMapping =
        parsed && segments !== undefined
          ? mappingNotice(parsed, assembly, defaultAssembly, segments, regionInfo?.length)
          : `Whether ${parsed ? `${parsed.chromosome}:${parsed.start}-${parsed.end}` : region} on ${assembly} maps to ${defaultAssembly} in one piece could not be checked, so features crossing a break between the two assemblies can be missing without further notice.`;
    }

    // 0 or a value above the cap asks for as many features as one page holds. Strict
    // mode rejects a value above the cap at the schema, so only 0 is clamped there.
    const { limit, clampNotice } = applyPageCap(
      input.max_results,
      'ensembl_query_region',
      'features',
      ctx.log,
    );

    // Ensembl returns the full overlap set with no paging, so every page re-reads it and
    // slices one total order: requested type, start, end, id, then parentId (an exon is
    // reported once per parent transcript). totalCount stays the true pre-page count.
    const typeRank = new Map<string, number>();
    for (const [i, type] of input.feature.entries()) {
      if (!typeRank.has(type)) typeRank.set(type, i);
    }
    const rankOf = (f: OverlapFeature) => typeRank.get(f.featureType) ?? input.feature.length;
    let matches = features;
    let filterNotice: string | undefined;
    if (!variation && (input.consequence || labels.length)) {
      filterNotice =
        'Variation filters were skipped. Include variation in feature to apply clinical_significance or consequence.';
    } else if (consequence || labels.length) {
      if (!features.some((f) => f.featureType === 'variation')) {
        filterNotice = consequence
          ? consequenceMiss(consequence, await service.getConsequenceTerms(ctx))
          : 'Ensembl returned no variation to filter by clinical_significance.';
      } else if (labels.length) {
        const filtered = bySignificance(features, labels);
        matches = filtered.rows;
        filterNotice = filtered.notice;
      }
    }
    const ordered = matches.toSorted(
      (a, b) =>
        rankOf(a) - rankOf(b) ||
        a.start - b.start ||
        a.end - b.end ||
        compareText(a.id, b.id) ||
        compareText(a.parentId, b.parentId),
    );
    const totalCount = ordered.length;
    const { page: returned, nextOffset } = pageOf(ordered, input.offset, limit);

    // Every overlap row type except regulatory carries its assembly, and getRegionInfo
    // carries assembly_name for parsed regions; only an unparsed empty/regulatory-only
    // result or a failed region-info read falls back, to the requested assembly when one
    // was sent and otherwise to the species-default lookup. A failed lookup degrades to a
    // notice, but a cancelled request still fails.
    const assemblyName =
      features.find((f) => f.assemblyName)?.assemblyName ??
      regionInfo?.assemblyName ??
      assembly ??
      (await service.getDefaultAssemblyName(species, ctx).catch((err: unknown) => {
        if (ctx.signal.aborted) throw err;
        ctx.log.warning('Assembly lookup failed', {
          species,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }));

    let clipNotice: string | undefined;
    if (parsed) {
      const startClipped = compareDigitStrings(parsed.start, '1') < 0;
      const endClipped =
        regionInfo !== undefined && compareDigitStrings(parsed.end, String(regionInfo.length)) > 0;
      if (startClipped || endClipped) {
        clipNotice = clippedRegionNotice({
          chromosome: parsed.chromosome,
          requestedStart: parsed.start,
          requestedEnd: parsed.end,
          effectiveStart: startClipped ? '1' : parsed.start,
          effectiveEnd: endClipped ? String(regionInfo.length) : parsed.end,
          ...(regionInfo !== undefined && { regionLength: regionInfo.length }),
        });
      }
    }

    // biotype narrows only these requested types, so only they make it a cause or a remedy.
    const filterable = input.feature.some((f) => BIOTYPE_FILTERED.has(f));
    const unfiltered = input.feature.filter((f) => !BIOTYPE_FILTERED.has(f));

    // ctx.enrich.notice is last-wins, so every applicable fragment composes into ONE string.
    const fragments: string[] = [];
    if (assemblyNotice) fragments.push(assemblyNotice);
    if (assemblyMapping) fragments.push(assemblyMapping);
    if (filterNotice) fragments.push(filterNotice);
    if (totalCount === 0) {
      // On another assembly an empty window can hold a model left out for a break, which the
      // mapping fragment covers; ensembl_lookup_gene reports default-assembly coordinates.
      const cause =
        biotype && filterable
          ? `The biotype filter "${biotype}" may exclude matching features. Biotypes are case-sensitive (protein_coding, lncRNA). Remove the biotype filter to inspect the region.`
          : assembly || filterNotice
            ? undefined
            : 'The region may be intergenic, or the coordinates may not cover the intended locus.';
      fragments.push(
        [
          `No ${input.feature.join(', ')} features found in ${region} for ${species}${assembly ? ` on ${assembly}` : ''}${variation && filterNotice ? ' with these filters' : ''}.`,
          cause,
          assembly ? undefined : 'Use ensembl_lookup_gene to confirm the locus coordinates.',
        ]
          .filter((part) => part !== undefined)
          .join(' '),
      );
    } else if (input.offset >= totalCount) {
      fragments.push(pastEndNotice('features', input.offset, totalCount));
    }
    if (clipNotice) {
      fragments.push(clipNotice);
    }
    if (clampNotice) {
      fragments.push(clampNotice);
    }
    if (nextOffset !== undefined) {
      fragments.push(
        `Showing ${returned.length} of ${totalCount} features from offset ${input.offset}. Call again with offset ${nextOffset} (nextOffset) for the next page${limit < PAGE_CAP ? `, raise max_results (at most ${PAGE_CAP})` : ''}, or query a smaller region.`,
      );
    }
    if (biotype && unfiltered.length > 0) {
      fragments.push(
        `Ensembl applies biotype only to gene, transcript, and exon features (an exon by its parent transcript's biotype), so the ${unfiltered.join(' and ')} features are not filtered by "${biotype}".`,
      );
    }
    if (totalCount > 1000) {
      fragments.push(
        `Large result set (${totalCount} features). Consider narrowing the region${filterable && !biotype ? ' or filtering by biotype' : ''} to reduce context usage.`,
      );
    }
    if (!assemblyName) {
      fragments.push(
        `The assembly for ${species} could not be resolved, so assemblyName is omitted; ` +
          'ensembl_lookup_gene reports the assembly for any gene in this region.',
      );
    }
    if (fragments.length > 0) {
      const guidance = fragments.join(' ');
      if (nextOffset !== undefined) {
        ctx.enrich.truncated({ shown: returned.length, cap: limit, guidance });
      } else {
        ctx.enrich.notice(guidance);
      }
    }

    return {
      features: returned,
      totalCount,
      ...(nextOffset !== undefined && { nextOffset }),
      region,
      species,
      ...(assemblyName && { assemblyName }),
    };
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(renderHeading(2, `Genomic Region: ${result.species} ${result.region}`));
    if (result.assemblyName)
      lines.push(`**Assembly:** ${escapeMarkdownInline(result.assemblyName)}`);
    const shown = result.features.length;
    const found =
      result.totalCount > shown ? `${shown} of ${result.totalCount}` : `${result.totalCount}`;
    lines.push(`**Features found:** ${found}`);
    if (result.nextOffset !== undefined) lines.push(`**Next offset:** ${result.nextOffset}`);
    lines.push('');

    if (result.features.length === 0) {
      lines.push(
        result.totalCount === 0
          ? 'No features found for this query.'
          : `No features on this page — ${result.totalCount} features match in total.`,
      );
      return [{ type: 'text', text: lines.join('\n') }];
    }

    for (const f of result.features) {
      const label = f.name ?? f.id ?? f.featureType;
      lines.push(renderHeading(3, label));
      if (f.id) lines.push(`**ID:** ${escapeMarkdownInline(f.id)}`);
      lines.push(`**Type:** ${escapeMarkdownInline(f.featureType)}`);
      if (f.biotype) lines.push(`**Biotype:** ${escapeMarkdownInline(f.biotype)}`);
      const strandSuffix =
        f.strand == null
          ? ''
          : f.strand === 1
            ? ' strand:1 (+)'
            : f.strand === -1
              ? ' strand:-1 (-)'
              : ` strand:${f.strand}`;
      lines.push(
        `**Location:** ${escapeMarkdownInline(f.chromosome)}:${f.start}-${f.end}${strandSuffix}`,
      );
      if (f.parentGeneId) lines.push(`**Gene:** ${escapeMarkdownInline(f.parentGeneId)}`);
      if (f.isCanonical !== undefined) lines.push(`**Canonical:** ${f.isCanonical ? 'yes' : 'no'}`);
      if (f.tags?.length) lines.push(`**Tags:** ${escapeMarkdownInline(f.tags.join(', '))}`);
      if (f.transcriptSupportLevel) {
        lines.push(
          `**Transcript support level:** ${escapeMarkdownInline(f.transcriptSupportLevel)}`,
        );
      }
      if (f.canonicalTranscript) {
        lines.push(`**Canonical transcript:** ${escapeMarkdownInline(f.canonicalTranscript)}`);
      }
      if (f.parentId) {
        lines.push(
          `**Parent transcript:** ${escapeMarkdownInline(f.parentId)}${f.rank != null ? ` (exon rank ${f.rank})` : ''}`,
        );
      }
      if (f.description) lines.push(`**Description:** ${escapeMarkdownInline(f.description)}`);
      if (f.alleles?.length)
        lines.push(`**Alleles:** ${escapeMarkdownInline(f.alleles.join('/'))}`);
      if (f.consequenceType)
        lines.push(`**Consequence:** ${escapeMarkdownInline(f.consequenceType)}`);
      if (f.clinicalSignificance?.length) {
        lines.push(
          `**Clinical significance:** ${escapeMarkdownInline(f.clinicalSignificance.join(', '))}`,
        );
      }
      if (f.source) lines.push(`**Source:** ${escapeMarkdownInline(f.source)}`);
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
