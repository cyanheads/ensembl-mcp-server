/**
 * @fileoverview Tool to predict functional consequences of sequence variants using Ensembl VEP.
 * @module mcp-server/tools/definitions/predict-variant
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { isMitochondrionAlias, mitochondrionMessage } from '@/mcp-server/tools/region-grammar.js';
import { renderHeading } from '@/mcp-server/tools/render-heading.js';
import { getEnsemblService } from '@/services/ensembl/ensembl-service.js';
import type { VepRecord } from '@/services/ensembl/types.js';

/** Ensembl's rejection of a species it does not know, on every VEP endpoint. */
const UNKNOWN_SPECIES = /can not find internal name for species/i;

const COMPLEMENT = { A: 'T', C: 'G', G: 'C', T: 'A' } as const;

/**
 * HGVS coordinate-system prefixes right after the reference sequence colon
 * (`ENST...:c.`, `13:g.`, `ENSP...:p.`, `NR_...:n.`, `MT:m.`, `ENST...:r.`).
 * Never captured as region+allele even when the string contains `-` or `/`.
 */
const HGVS_PREFIX = /^[cgpnmr]\./i;
const DIGITS = /^\d+$/;
const RS_ID = /^rs\d+$/i;
const ASCII_LETTERS = /^[A-Z]*$/i;
const ELEVEN_DIGITS = /^\d{11}$/;

interface VersionedEnsemblId {
  /** `'T'` for transcript (`hgvsc`), `'P'` for protein (`hgvsp`). */
  kind: 'T' | 'P';
  /** Full versioned reference before `:` as written (e.g. `ENST00000380152.7`). */
  ref: string;
  /** Uppercase unversioned stable ID (e.g. `ENST00000380152`). */
  stableIdUpper: string;
  /** Version digits after `.` (e.g. `7`). */
  version: string;
}

/**
 * Parses a leading versioned Ensembl transcript or protein stable ID from an HGVS string
 * (`ENS[A-Z]*[TP]\d{11}\.\d+:`, case-insensitive) in linear time with no backtracking.
 */
function parseVersionedEnsemblId(hgvs: string): VersionedEnsemblId | undefined {
  const colon = hgvs.indexOf(':');
  if (colon <= 0) return undefined;
  const ref = hgvs.slice(0, colon);
  const dot = ref.lastIndexOf('.');
  if (dot < 15 || dot === ref.length - 1) return undefined;
  const version = ref.slice(dot + 1);
  if (!DIGITS.test(version)) return undefined;
  const stableId = ref.slice(0, dot);
  if (stableId.slice(0, 3).toUpperCase() !== 'ENS') return undefined;
  const kind = stableId.charAt(stableId.length - 12).toUpperCase();
  if (kind !== 'T' && kind !== 'P') return undefined;
  if (!ELEVEN_DIGITS.test(stableId.slice(-11))) return undefined;
  if (!ASCII_LETTERS.test(stableId.slice(3, -12))) return undefined;
  return {
    kind,
    ref,
    stableIdUpper: stableId.toUpperCase(),
    version,
  };
}

type RegionAlleleParse =
  | { kind: 'none' }
  | { kind: 'valid'; chr: string; start: number; end: number; strand: '1' | '-1'; allele: string }
  | { kind: 'invalid'; detail: string };

function parsePositiveSafeInt(raw: string): number | undefined {
  if (!DIGITS.test(raw)) return undefined;
  let firstNonZero = 0;
  while (firstNonZero < raw.length && raw.charCodeAt(firstNonZero) === 48) firstNonZero++;
  const significantLength = raw.length - firstNonZero;
  if (significantLength === 0 || significantLength > 16) return undefined;
  const value = Number(raw.slice(firstNonZero));
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * Parses region+allele input in either `chr:start-end[:strand]/allele` or
 * `chr:start:end[:strand]/allele` form without backtracking. Returns `none` for
 * non-region strings (including all HGVS notations and rsIDs) and `invalid` for
 * region-shaped strings with malformed coordinates, strand, chromosome, or allele.
 */
function parseRegionAllele(variant: string): RegionAlleleParse {
  const slash = variant.indexOf('/');
  if (slash === -1) return { kind: 'none' };

  const regionPart = variant.slice(0, slash);
  const allele = variant.slice(slash + 1);
  const c1 = regionPart.indexOf(':');
  if (c1 === -1) return { kind: 'none' };

  const chr = regionPart.slice(0, c1);
  const afterChr = regionPart.slice(c1 + 1);
  if (HGVS_PREFIX.test(afterChr)) return { kind: 'none' };

  const c2 = afterChr.indexOf(':');
  const c3 = c2 === -1 ? -1 : afterChr.indexOf(':', c2 + 1);
  const c4 = c3 === -1 ? -1 : afterChr.indexOf(':', c3 + 1);

  let startRaw: string;
  let endRaw: string;
  let strandRaw: string | undefined;

  if (c2 === -1) {
    const dash = afterChr.indexOf('-');
    if (dash === -1) return { kind: 'none' };
    startRaw = afterChr.slice(0, dash);
    endRaw = afterChr.slice(dash + 1);
  } else if (c3 === -1) {
    const part1 = afterChr.slice(0, c2);
    const part2 = afterChr.slice(c2 + 1);
    const dash = part1.indexOf('-');
    if (dash !== -1) {
      startRaw = part1.slice(0, dash);
      endRaw = part1.slice(dash + 1);
      strandRaw = part2;
    } else {
      startRaw = part1;
      endRaw = part2;
    }
  } else if (c4 === -1) {
    startRaw = afterChr.slice(0, c2);
    endRaw = afterChr.slice(c2 + 1, c3);
    strandRaw = afterChr.slice(c3 + 1);
  } else {
    return { kind: 'invalid', detail: 'too many ":" segments before "/"' };
  }

  if (!chr) return { kind: 'invalid', detail: 'chromosome name is missing' };

  const start = parsePositiveSafeInt(startRaw);
  const end = parsePositiveSafeInt(endRaw);
  if (start === undefined || end === undefined) {
    return {
      kind: 'invalid',
      detail: 'start and end coordinates must be positive safe integers (>= 1)',
    };
  }
  if (start - end > 1) {
    return {
      kind: 'invalid',
      detail: `start (${start}) cannot exceed end + 1 (${end + 1}); use start <= end for substitutions/deletions or start = end + 1 for insertions`,
    };
  }

  const strand = strandRaw ?? '1';
  if (strand !== '1' && strand !== '-1') {
    return { kind: 'invalid', detail: `strand "${strand}" must be 1 or -1 (or omitted for 1)` };
  }
  if (!allele) {
    return { kind: 'invalid', detail: 'allele after "/" is missing' };
  }
  if (allele.includes('/')) {
    return {
      kind: 'invalid',
      detail:
        'allele contains "/" — Ensembl VEP evaluates only one alternate allele per call; make one call per alternate allele and pass only the alternate allele (not REF/ALT)',
    };
  }

  return { kind: 'valid', chr, start, end, strand, allele };
}

/**
 * The forward-strand spelling of a reverse-strand region allele: a nucleotide allele
 * (either case) is reverse-complemented and returned uppercase; `-`, structural-variant
 * terms (DUP, DEL, INS, …), and anything else pass unchanged for Ensembl to validate.
 */
function forwardAllele(allele: string): string {
  return /^[ACGT]+$/i.test(allele)
    ? [...allele.toUpperCase()]
        .reverse()
        .map((base) => COMPLEMENT[base as keyof typeof COMPLEMENT])
        .join('')
    : allele;
}

const TranscriptConsequenceSchema = z.object({
  variantAllele: z
    .string()
    .optional()
    .describe(
      "Allele this transcript consequence describes, on the record's strand whatever this transcript's own strand. When that strand differs from a colocated variant's, reverse-complement before matching it to the colocated alleleString or clinicalSignificanceByAllele keys.",
    ),
  canonical: z
    .boolean()
    .optional()
    .describe(
      'Whether Ensembl marks this consequence transcript as canonical. Omitted when not reported.',
    ),
  maneSelect: z
    .string()
    .optional()
    .describe('MANE Select RefSeq transcript accession, when supplied.'),
  transcriptId: z
    .string()
    .optional()
    .describe('Ensembl transcript ID (ENST…) affected by this variant.'),
  geneId: z
    .string()
    .optional()
    .describe('Ensembl gene ID (ENSG…) harboring the affected transcript.'),
  geneSymbol: z.string().optional().describe('Gene symbol (e.g. BRCA2, TP53).'),
  consequenceTerms: z
    .array(
      z
        .string()
        .describe('A Sequence Ontology consequence term (e.g. missense_variant, stop_gained).'),
    )
    .describe('Sequence Ontology consequence terms for this transcript.'),
  impact: z
    .string()
    .optional()
    .describe(
      'Impact level: HIGH (frameshift, stop_gained), MODERATE (missense), LOW (synonymous), or MODIFIER.',
    ),
  biotype: z.string().optional().describe('Transcript biotype (e.g. protein_coding).'),
  hgvsc: z.string().optional().describe('HGVS notation at the cDNA level (e.g. c.2T>A).'),
  hgvsp: z.string().optional().describe('HGVS notation at the protein level (e.g. p.Met1Thr).'),
  aminoAcids: z
    .string()
    .optional()
    .describe('Reference/alternate amino acids separated by "/" (e.g. M/T).'),
  sift: z
    .object({
      prediction: z.string().describe('SIFT prediction: deleterious or tolerated.'),
      score: z
        .number()
        .describe('SIFT score (0-1). Lower scores indicate more deleterious variants.'),
    })
    .optional()
    .describe('SIFT pathogenicity prediction for missense variants. Omitted when not applicable.'),
  polyphen: z
    .object({
      prediction: z
        .string()
        .describe('PolyPhen prediction: probably_damaging, possibly_damaging, or benign.'),
      score: z
        .number()
        .describe('PolyPhen score (0-1). Higher scores indicate more damaging variants.'),
    })
    .optional()
    .describe(
      'PolyPhen pathogenicity prediction for missense variants. Omitted when not applicable.',
    ),
});

const ColocatedVariantSchema = z.object({
  id: z.string().optional().describe('Known variant ID (e.g. rs1234567 for dbSNP entries).'),
  alleleString: z
    .string()
    .optional()
    .describe(
      'Reference/alternate alleles of this known variant (e.g. T/A/C/G), on its own strand.',
    ),
  strand: z
    .number()
    .optional()
    .describe(
      'Strand this colocated variant reports its alleleString and clinicalSignificanceByAllele keys on: 1 forward, -1 reverse. Omitted when Ensembl reports none.',
    ),
  clinicalSignificance: z
    .array(z.string().describe('A clinical significance term for this colocated known variant.'))
    .optional()
    .describe(
      'Aggregate clinical significance terms for the colocated record; these do not classify the submitted allele.',
    ),
  clinicalSignificanceByAllele: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe(
      'Clinical significance terms keyed by the allele explicitly annotated in the colocated record, on its own strand; a deletion allele is keyed "-". Missing alleles have no reported attribution.',
    ),
  clinicalSignificanceReferenceAllele: z
    .string()
    .optional()
    .describe('Reference allele for the colocated clinical annotations, when reported.'),
  pubmed: z
    .array(z.number().describe('A PubMed ID for literature citing this variant.'))
    .optional()
    .describe(
      'PubMed IDs for literature associated with this variant, capped to ' +
        'max_pubmed_ids_per_variant. pubmedTotal reports the full count when the list was capped.',
    ),
  pubmedTotal: z
    .number()
    .optional()
    .describe(
      'Total PubMed IDs available for this variant before the max_pubmed_ids_per_variant cap. ' +
        'Equals the returned pubmed length when the list was not capped.',
    ),
});

const VepResultSchema = z.object({
  alleleString: z
    .string()
    .optional()
    .describe(
      "Reference and alternate alleles returned by VEP, separated by slashes, on the record's strand.",
    ),
  strand: z
    .number()
    .optional()
    .describe(
      'Strand this record reports its alleleString and every variantAllele on: 1 forward, -1 reverse. A transcript or protein HGVS input on a reverse-strand transcript reports -1; region+allele input reports 1. Omitted when Ensembl reports none.',
    ),
  input: z.string().optional().describe('The input variant notation as submitted to VEP.'),
  chromosome: z.string().optional().describe('Chromosome the variant is on.'),
  start: z.number().optional().describe('Variant start position (1-based).'),
  end: z.number().optional().describe('Variant end position (1-based).'),
  assemblyName: z.string().optional().describe('Genome assembly name (e.g. GRCh38).'),
  mostSevereConsequence: z
    .string()
    .optional()
    .describe(
      'Most severe Sequence Ontology consequence term across all transcripts ' +
        '(e.g. stop_gained, missense_variant, synonymous_variant).',
    ),
  transcriptConsequences: z
    .array(
      TranscriptConsequenceSchema.describe(
        'Consequence details for one affected transcript, including impact, HGVS notation, and pathogenicity scores.',
      ),
    )
    .describe(
      'Per-transcript consequence details, capped to max_transcript_consequences. High-impact ' +
        'variants may affect many transcripts; canonical and maneSelect identify annotated primary transcripts. ' +
        'transcriptConsequencesTotal reports the full count.',
    ),
  transcriptConsequencesTotal: z
    .number()
    .optional()
    .describe(
      'Total transcript consequences available before the max_transcript_consequences cap. ' +
        'Equals the returned transcriptConsequences length when not capped.',
    ),
  colocatedVariants: z
    .array(
      ColocatedVariantSchema.describe(
        'A known variant at the same genomic position from public databases (dbSNP, ClinVar).',
      ),
    )
    .describe(
      'Known variants at the same position from public databases (dbSNP, ClinVar). ' +
        'Empty when the variant is novel.',
    ),
});

export const ensemblPredictVariant = tool('ensembl_predict_variant', {
  title: 'Predict Variant Effect',
  description:
    'Predict the functional consequences of a sequence variant using the Ensembl Variant Effect Predictor (VEP). Accepts three input formats: HGVS notation without "/" (transcript-relative, e.g. ENST00000380152.8:c.2T>A, or genomic, e.g. 13:g.32316462T>A); region+allele with a single alternate allele (chr:start-end[:strand]/allele or chr:start:end[:strand]/allele, e.g. 11:5227002-5227002:1/A or 1:65568:65568:1/T; strand defaults to 1; pass only the alternate allele, not REF/ALT, and make one call per alternate allele); and a dbSNP rsID (e.g. rs334). Returns the most severe consequence term, affected transcripts and genes, impact level (HIGH/MODERATE/LOW/MODIFIER), and any colocated known variants with clinical significance. HGVS input: provide the full notation including transcript version for best results; if Ensembl annotates a different Ensembl transcript or protein version than submitted, a notice reports both versions. Region+allele input: Ensembl normalizes chromosome names and canonical vertebrate output omits the chr prefix (a chr-prefixed name is also accepted); the mitochondrion is MT in vertebrates, mitochondrion_genome in Drosophila, and MtDNA in C. elegans (M and chrM are accepted only where Ensembl resolves them to the mitochondrion and otherwise fail as invalid_notation naming the species mitochondrion); a reverse-strand (-1) allele is reverse-complemented and sent on the forward strand. Each record and colocated variant reports the strand its alleles read on, which can differ (transcript or protein HGVS on a reverse-strand gene reports -1). By default the response caps transcript consequences (max_transcript_consequences) and per-variant PubMed IDs (max_pubmed_ids_per_variant) to keep large VEP results compact — well-studied variants like rs334 otherwise carry 60+ consequences and 100+ citations. Truthful totals are always reported; set a cap to 0 (or include_all_colocated_pubmed=true) to retrieve the full set.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    variant: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Variant in one of three formats: (1) HGVS notation without "/" — transcript-relative: ENST00000380152.8:c.2T>A; genomic: 13:g.32316462T>A; (2) Region+allele: chr:start-end[:strand]/allele or chr:start:end[:strand]/allele — e.g. 11:5227002-5227002:1/A, 11:5227002-5227002/A, or 1:65568:65568:1/T (strand is 1 for forward or -1 for reverse and defaults to 1 when omitted; start and end are positive integers with start <= end + 1, where start = end + 1 denotes an insertion; supply a single alternate allele after "/" — not REF/ALT — and make one call per alternate allele; a -1 allele is read on the reverse strand, reverse-complemented, and sent as its forward-strand equivalent, while "-" and structural-variant terms such as DUP pass unchanged); (3) dbSNP rsID — e.g. rs334. Ensembl normalizes chromosome names; canonical vertebrate output omits the "chr" prefix, though a chr-prefixed name is also accepted. For region+allele input, the mitochondrion is MT in vertebrates, mitochondrion_genome in Drosophila, and MtDNA in C. elegans; M and chrM are accepted only where Ensembl resolves them to the mitochondrion and otherwise fail as invalid_notation.',
      ),
    species: z
      .string()
      .trim()
      .min(1)
      .default('homo_sapiens')
      .describe(
        'Species in Ensembl internal format. Default is homo_sapiens. ' +
          'For non-human variants, set the appropriate species ' +
          '(e.g. mus_musculus for mouse). Use ensembl_list_species with nameContains (a genus or ' +
          'common name) to find valid values.',
      ),
    max_transcript_consequences: z
      .number()
      .int()
      .min(0)
      .default(10)
      .describe(
        'Maximum transcript consequences to return per VEP record. High-impact variants can affect ' +
          '60+ transcripts; the default keeps the response focused on the top consequences. ' +
          'Set to 0 to return every transcript consequence uncapped. ' +
          'transcriptConsequencesTotal on each record always reports the true pre-cap count.',
      ),
    max_pubmed_ids_per_variant: z
      .number()
      .int()
      .min(0)
      .default(10)
      .describe(
        'Maximum PubMed IDs to return per colocated known variant. Well-studied variants (e.g. rs334) ' +
          'cite 100+ papers; the default trims each list. Set to 0 to return every PubMed ID uncapped. ' +
          'pubmedTotal on each colocated variant reports the true pre-cap count. ' +
          'Ignored when include_all_colocated_pubmed is true.',
      ),
    include_all_colocated_pubmed: z
      .boolean()
      .default(false)
      .describe(
        'When true, return every PubMed ID for each colocated variant, overriding ' +
          'max_pubmed_ids_per_variant. Default false to keep responses compact.',
      ),
  }),
  output: z.object({
    results: z
      .array(
        VepResultSchema.describe(
          'VEP consequence record for one genomic position, with transcript consequences and colocated known variants.',
        ),
      )
      .describe(
        'VEP consequence records — typically one per input variant. ' +
          'Multiple records appear when a single notation matches multiple genomic positions.',
      ),
    totalCount: z.number().describe('Number of VEP consequence records returned.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when a reverse-strand region input was sent on the forward strand, when no results are returned, when a record and its colocated variants report different strands, when an HGVS Ensembl transcript or protein version differs from the version annotated, when a region+allele range extends past the sequence region end, or when caps omitted detail.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when transcript consequences were capped at max_transcript_consequences.'),
    shown: z
      .number()
      .optional()
      .describe('Total transcript consequences returned across all records after the cap.'),
    cap: z.number().optional().describe('The max_transcript_consequences limit applied.'),
  },

  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },

  errors: [
    {
      reason: 'invalid_notation',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The variant notation is malformed, includes multiple slash-separated alleles or "/" in non-region input, names the mitochondrion M or chrM in region+allele input where Ensembl resolves that to another region or none, or cannot be parsed by VEP.',
      recovery:
        'Provide HGVS without "/" (transcript-relative ENST…:c.POSREF>ALT or genomic CHR:g.POSREF>ALT), region+allele with a single alternate allele after "/" (chr:start-end[:strand]/allele or chr:start:end[:strand]/allele; strand defaults to 1; pass only the alternate allele, not REF/ALT, and make one call per alternate allele), or a dbSNP rsID (e.g. rs334). For mitochondrial region+allele queries, use the species mitochondrion name (MT in vertebrates, mitochondrion_genome in Drosophila, MtDNA in C. elegans) where M or chrM is rejected. Verify the transcript version matches the current Ensembl release.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The variant location falls outside the sequence region bounds or any known transcript or assembly region, or the dbSNP rsID was not found for the species.',
      recovery:
        'Verify the chromosome and position are within the target assembly bounds, or verify the rsID and species. Use ensembl_query_region to confirm the genomic context around the position.',
    },
    {
      reason: 'invalid_species',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The species string was not recognized by Ensembl.',
      recovery:
        'Find the internal name with ensembl_list_species, setting nameContains to a genus or ' +
        'common name (e.g. mouse) and division for non-vertebrates. Names are lowercase_underscore ' +
        '(homo_sapiens, not Human).',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Predicting variant effect', { variant: input.variant, species: input.species });
    const service = getEnsemblService();

    /**
     * Route by input format: region+allele (`chr:start-end[:strand]/allele` or
     * `chr:start:end[:strand]/allele`) → /region; else a dbSNP rsID → /id; else HGVS → /hgvs.
     */
    const regionParse = parseRegionAllele(input.variant);

    if (regionParse.kind === 'invalid') {
      throw ctx.fail(
        'invalid_notation',
        `Invalid region+allele notation "${input.variant}": ${regionParse.detail}. Expected chr:start-end[:strand]/allele or chr:start:end[:strand]/allele.`,
      );
    }

    const failOnUnknownSpecies = (msg: string) => {
      if (UNKNOWN_SPECIES.test(msg)) {
        throw ctx.fail('invalid_species', `Species "${input.species}" not recognized by Ensembl.`);
      }
    };

    // ctx.enrich.notice is last-wins: every fragment collects here and lands as ONE notice.
    const notices: string[] = [];
    let boundNotice: string | undefined;
    let versionNotice: string | undefined;
    let results: VepRecord[];
    if (regionParse.kind === 'valid') {
      const { chr, start, end, strand, allele } = regionParse;
      if (isMitochondrionAlias(chr)) {
        const check = await service
          .checkMitochondrionAlias(input.species, chr, ctx)
          .catch((err: unknown) => {
            failOnUnknownSpecies(err instanceof Error ? err.message : String(err));
            throw err;
          });
        if (!check.resolves) {
          throw ctx.fail(
            'invalid_notation',
            mitochondrionMessage(input.variant, chr, input.species, check.mitochondrion),
          );
        }
      }

      const regionInfo = await service.getRegionInfo(input.species, chr, ctx);
      if (regionInfo !== undefined) {
        const regionDesc = regionInfo.assemblyName ? `${chr} on ${regionInfo.assemblyName}` : chr;
        const formattedLength = regionInfo.length.toLocaleString('en-US');
        if (Math.min(start, end) > regionInfo.length) {
          const pos = start === end ? `${start}` : `${start}-${end}`;
          throw ctx.fail(
            'not_found',
            `Variant position ${chr}:${pos} is beyond the end of ${regionDesc} (length ${formattedLength} bp).`,
          );
        }
        if (start <= end && end > regionInfo.length) {
          boundNotice = `Variant range ${chr}:${start}-${end} extends past the end of ${regionDesc} (length ${formattedLength} bp); Ensembl pads past-the-end reference bases with N.`;
        }
      }

      /**
       * GET /vep/{species}/region reads a -1 request's reference on the minus strand but
       * scores its allele as a forward-strand base, so a reverse-strand input goes out as
       * its forward-strand equivalent. (POST applies -1 as documented, but answers a
       * reference-matching allele with HTTP 200 and consequence "?".)
       */
      const reverse = strand === '-1';
      const sentAllele = reverse ? forwardAllele(allele) : allele;
      const sent = `${chr}:${start}:${end}:1/${sentAllele}`;
      if (reverse) {
        notices.push(
          `Converted the reverse-strand input to the forward strand before calling Ensembl: sent ${sent} for ${input.variant}. Response alleles read on the forward strand.`,
        );
      }
      results = await service
        .predictVariantRegion(chr, start, end, 1, sentAllele, input.species, ctx)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          // "… matches reference [A]" and "Allele must be A,T,G,C or SO term" reject the allele.
          if (/invalid|unrecognized|parse|malformed|matches reference|allele must be/i.test(msg)) {
            throw ctx.fail(
              'invalid_notation',
              `Invalid region+allele notation "${input.variant}"${reverse ? ` (sent as ${sent})` : ''}: ${msg}`,
            );
          }
          if (/not found|outside|no slice found/i.test(msg)) {
            throw ctx.fail('not_found', `Variant location not found: ${msg}`);
          }
          throw err;
        });
    } else if (RS_ID.test(input.variant)) {
      results = await service
        .predictVariantId(input.variant, input.species, ctx)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          // A well-formed rsID that dbSNP does not know reports "No variant found with ID …".
          if (/not found|no variant|unknown variant/i.test(msg)) {
            throw ctx.fail(
              'not_found',
              `Variant identifier ${input.variant} not found in dbSNP for ${input.species}.`,
            );
          }
          if (/invalid|unrecognized|parse|malformed/i.test(msg)) {
            throw ctx.fail(
              'invalid_notation',
              `Invalid variant identifier "${input.variant}": ${msg}`,
            );
          }
          throw err;
        });
    } else {
      if (input.variant.includes('/')) {
        throw ctx.fail(
          'invalid_notation',
          `Invalid variant notation "${input.variant}": "/" is not accepted in HGVS or identifier notation because Ensembl VEP truncates requests at "/". Make one call per alternate allele; for region+allele notation (chr:start-end[:strand]/allele or chr:start:end[:strand]/allele), pass only the alternate allele after the single "/" (not REF/ALT).`,
        );
      }
      results = await service
        .predictVariantHgvs(input.variant, input.species, ctx)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          if (/invalid|unrecognized|parse|malformed|hgvs/i.test(msg)) {
            throw ctx.fail('invalid_notation', `Invalid HGVS notation "${input.variant}": ${msg}`);
          }
          if (/not found/i.test(msg)) {
            throw ctx.fail('not_found', `Variant ${input.variant} not found.`);
          }
          throw err;
        });

      const submittedVersion = parseVersionedEnsemblId(input.variant);
      if (submittedVersion) {
        const returnedVersions = new Set<string>();
        for (const r of results) {
          for (const tc of r.transcriptConsequences) {
            const hgvsField = submittedVersion.kind === 'T' ? tc.hgvsc : tc.hgvsp;
            if (!hgvsField) continue;
            const returned = parseVersionedEnsemblId(hgvsField);
            if (
              returned &&
              returned.kind === submittedVersion.kind &&
              returned.stableIdUpper === submittedVersion.stableIdUpper &&
              returned.version !== submittedVersion.version
            ) {
              returnedVersions.add(returned.ref);
            }
          }
        }
        if (returnedVersions.size > 0) {
          versionNotice = `Submitted ${submittedVersion.ref}, but Ensembl annotated ${[...returnedVersions].join(', ')}; the prediction applies to the returned version.`;
        }
      }
    }

    // VEP returns the full consequence + colocated-variant set; cap post-fetch so common
    // calls stay compact by default while the totals stay truthful. A cap of 0 (or
    // include_all_colocated_pubmed for the nested PubMed lists) disables it.
    const capConsequences = input.max_transcript_consequences > 0;
    const capPubmed = input.max_pubmed_ids_per_variant > 0 && !input.include_all_colocated_pubmed;
    let consequencesShown = 0;
    let consequencesTotal = 0;
    let pubmedCapped = false;

    const shaped = results.map((r) => {
      consequencesTotal += r.transcriptConsequences.length;
      const transcriptConsequences = capConsequences
        ? r.transcriptConsequences.slice(0, input.max_transcript_consequences)
        : r.transcriptConsequences;
      consequencesShown += transcriptConsequences.length;

      const colocatedVariants = r.colocatedVariants.map((cv) => {
        if (!cv.pubmed) return cv;
        const pubmedTotal = cv.pubmed.length;
        const pubmed = capPubmed ? cv.pubmed.slice(0, input.max_pubmed_ids_per_variant) : cv.pubmed;
        if (pubmed.length < pubmedTotal) pubmedCapped = true;
        return { ...cv, pubmed, pubmedTotal };
      });

      return {
        ...r,
        transcriptConsequences,
        transcriptConsequencesTotal: r.transcriptConsequences.length,
        colocatedVariants,
      };
    });

    if (shaped.length === 0) {
      notices.push(
        `No VEP results for "${input.variant}". Verify the notation format and that the position falls within an annotated region.`,
      );
    }

    // Alleles pass through as reported, each on its own strand; say so where two disagree.
    const strandMismatches = results.flatMap((r, i) => {
      if (r.strand === undefined) return [];
      const differing = r.colocatedVariants.filter(
        (cv) => cv.strand !== undefined && cv.strand !== r.strand,
      );
      if (differing.length === 0) return [];
      const colocated = [...Map.groupBy(differing, (cv) => cv.strand)]
        .map(
          ([cvStrand, cvs]) =>
            `${cvs.map((cv) => cv.id ?? 'an unnamed variant').join(', ')} (strand ${cvStrand})`,
        )
        .join(', ');
      return [`${r.input ?? `record ${i + 1}`} (strand ${r.strand}) vs colocated ${colocated}`];
    });
    if (strandMismatches.length > 0) {
      notices.push(
        `Strands differ: ${strandMismatches.join('; ')}. Reverse-complement one side before matching variantAllele or alleleString against a colocated alleleString or clinicalSignificanceByAllele key.`,
      );
    }

    if (boundNotice) notices.push(boundNotice);
    if (versionNotice) notices.push(versionNotice);

    // Both caps can trip on one call (rs334: 66 consequences and 100+ PubMed IDs).
    const consequencesOmitted = consequencesTotal - consequencesShown;
    if (consequencesOmitted > 0 && pubmedCapped) {
      notices.push(
        `Showing ${consequencesShown} of ${consequencesTotal} transcript consequences; capped PubMed IDs to ${input.max_pubmed_ids_per_variant} per colocated variant. Set both max_transcript_consequences to 0 and max_pubmed_ids_per_variant to 0 (or include_all_colocated_pubmed to true) to return the full detail.`,
      );
    } else if (consequencesOmitted > 0) {
      notices.push(
        `Showing ${consequencesShown} of ${consequencesTotal} transcript consequences. Set max_transcript_consequences to 0 to return all transcript consequences.`,
      );
    } else if (pubmedCapped) {
      notices.push(
        `Capped PubMed IDs to ${input.max_pubmed_ids_per_variant} per colocated variant. Set max_pubmed_ids_per_variant to 0 or include_all_colocated_pubmed to true to return all PubMed IDs.`,
      );
    }

    const notice = notices.join(' ');
    if (consequencesOmitted > 0) {
      ctx.enrich.truncated({
        shown: consequencesShown,
        cap: input.max_transcript_consequences,
        guidance: notice,
      });
    } else if (notice) {
      ctx.enrich.notice(notice);
    }
    ctx.enrich.total(shaped.length);

    return { results: shaped, totalCount: shaped.length };
  },

  format: (result) => {
    const lines: string[] = [];

    lines.push(`## VEP Results (${result.totalCount} record${result.totalCount !== 1 ? 's' : ''})`);

    if (result.results.length === 0) {
      lines.push('No VEP results returned for this variant.');
      return [{ type: 'text', text: lines.join('\n') }];
    }

    for (const r of result.results) {
      lines.push(`\n${renderHeading(3, `Variant: ${r.input ?? 'unknown'}`)}`);
      if (r.alleleString) lines.push(`**Alleles:** ${escapeMarkdownInline(r.alleleString)}`);
      if (r.strand !== undefined) lines.push(`**Strand:** ${r.strand}`);
      if (r.chromosome && r.start != null) {
        lines.push(
          `**Location:** ${escapeMarkdownInline(r.chromosome)}:${r.start}${r.end !== r.start ? `-${r.end}` : ''}${r.assemblyName ? ` [${escapeMarkdownInline(r.assemblyName)}]` : ''}`,
        );
      }
      if (r.mostSevereConsequence) {
        lines.push(`**Most severe consequence:** ${escapeMarkdownInline(r.mostSevereConsequence)}`);
      }

      if (r.colocatedVariants.length > 0) {
        lines.push(`\n**Known colocated variants:**`);
        for (const cv of r.colocatedVariants) {
          let cvLine = `- ${escapeMarkdownInline(cv.id ?? 'novel')}`;
          const cvAlleles: string[] = [];
          if (cv.alleleString) cvAlleles.push(escapeMarkdownInline(cv.alleleString));
          if (cv.strand !== undefined) cvAlleles.push(`strand ${cv.strand}`);
          if (cvAlleles.length > 0) cvLine += ` (${cvAlleles.join(', ')})`;
          if (cv.clinicalSignificance?.length) {
            cvLine += ` — aggregate clinical significance: ${escapeMarkdownInline(cv.clinicalSignificance.join(', '))}`;
          }
          if (cv.clinicalSignificanceReferenceAllele)
            cvLine += ` | Clinical reference allele: ${escapeMarkdownInline(cv.clinicalSignificanceReferenceAllele)}`;
          for (const [allele, terms] of Object.entries(cv.clinicalSignificanceByAllele ?? {}))
            cvLine += ` | ${escapeMarkdownInline(allele)}: ${escapeMarkdownInline(terms.join(', '))}`;
          if (cv.pubmed?.length) {
            const pubmedTotal = cv.pubmedTotal ?? cv.pubmed.length;
            const pubmedSuffix =
              pubmedTotal > cv.pubmed.length
                ? ` (showing ${cv.pubmed.length} of ${pubmedTotal})`
                : '';
            cvLine += ` | PubMed: ${cv.pubmed.join(', ')}${pubmedSuffix}`;
          }
          lines.push(cvLine);
        }
      }

      if (r.transcriptConsequences.length > 0) {
        const shownTc = r.transcriptConsequences.length;
        const totalTc = r.transcriptConsequencesTotal ?? shownTc;
        const tcCount = totalTc > shownTc ? `${shownTc} of ${totalTc}` : `${shownTc}`;
        lines.push(`\n**Transcript consequences (${tcCount}):**`);
        for (const tc of r.transcriptConsequences) {
          const geneLabel = tc.geneSymbol ?? tc.geneId ?? 'unknown';
          lines.push(`\n${renderHeading(4, `${geneLabel} — ${tc.transcriptId ?? 'unknown'}`)}`);
          if (tc.variantAllele)
            lines.push(`**Variant allele:** ${escapeMarkdownInline(tc.variantAllele)}`);
          if (tc.canonical != null) lines.push(`**Ensembl canonical:** ${tc.canonical}`);
          if (tc.maneSelect) lines.push(`**MANE Select:** ${escapeMarkdownInline(tc.maneSelect)}`);
          if (tc.geneId && tc.geneSymbol)
            lines.push(`**Gene ID:** ${escapeMarkdownInline(tc.geneId)}`);
          lines.push(
            `**Impact:** ${escapeMarkdownInline(tc.impact ?? 'UNKNOWN')} | **Consequence:** ${escapeMarkdownInline(tc.consequenceTerms.join(', '))}`,
          );
          if (tc.biotype) lines.push(`**Biotype:** ${escapeMarkdownInline(tc.biotype)}`);
          if (tc.hgvsc) lines.push(`**HGVSc:** ${escapeMarkdownInline(tc.hgvsc)}`);
          if (tc.hgvsp) lines.push(`**HGVSp:** ${escapeMarkdownInline(tc.hgvsp)}`);
          if (tc.aminoAcids) lines.push(`**Amino acids:** ${escapeMarkdownInline(tc.aminoAcids)}`);
          if (tc.sift) {
            lines.push(
              `**SIFT:** ${escapeMarkdownInline(tc.sift.prediction)} (score: ${tc.sift.score})`,
            );
          }
          if (tc.polyphen) {
            lines.push(
              `**PolyPhen:** ${escapeMarkdownInline(tc.polyphen.prediction)} (score: ${tc.polyphen.score})`,
            );
          }
        }
      }
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
