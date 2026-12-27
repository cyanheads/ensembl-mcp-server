/**
 * @fileoverview Tool to predict functional consequences of sequence variants using Ensembl VEP.
 * @module mcp-server/tools/definitions/predict-variant
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { normalizeVariant } from '@/mcp-server/tools/normalize-punctuation.js';
import {
  ASSEMBLY_NAMES,
  isMitochondrionAlias,
  mitochondrionMessage,
  mitochondrionRecovery,
  resolveAssembly,
} from '@/mcp-server/tools/region-grammar.js';
import { renderHeading } from '@/mcp-server/tools/render-heading.js';
import {
  parseVariantCoordinates,
  verifyVariantCoordinates,
} from '@/mcp-server/tools/variant-coordinates.js';
import { getEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { RETRY_HINT, UNKNOWN_SPECIES } from '@/services/ensembl/error-patterns.js';
import type { VepConsequence, VepRecord } from '@/services/ensembl/normalize-vep.js';
import type { MappedSegment } from '@/services/ensembl/types.js';

const COMPLEMENT = { A: 'T', C: 'G', G: 'C', T: 'A' } as const;

/**
 * HGVS coordinate-system prefixes right after the reference sequence colon
 * (`ENST...:c.`, `13:g.`, `ENSP...:p.`, `NR_...:n.`, `MT:m.`, `ENST...:r.`).
 * Never captured as region+allele even when the string contains `-` or `/`.
 */
const HGVS_PREFIX = /^[cgpnmr]\./i;

/**
 * HGVS on a bare `M`/`m` reference sequence, which VEP's HGVS endpoint reads as an unrelated
 * scaffold or contig in human, mouse, and C. elegans. `chrM` in any case is left out: VEP
 * reads it as `MT` in human and mouse, while `/info/assembly` lands it on a patch.
 */
const BARE_M_SEQUENCE = /^m:/i;
const DIGITS = /^\d+$/;
const RS_ID = /^rs\d+$/i;
const ASCII_LETTERS = /^[A-Z]*$/i;
const ELEVEN_DIGITS = /^\d{11}$/;

interface EnsemblReference {
  /** `'T'` for transcript (`hgvsc`), `'P'` for protein (`hgvsp`). */
  kind: 'T' | 'P';
  /** Full reference before `:` as written (e.g. `ENST00000380152.7`). */
  ref: string;
  /** Uppercase unversioned stable ID (e.g. `ENST00000380152`). */
  stableIdUpper: string;
  /** Version digits after `.` (e.g. `7`). */
  version: string | undefined;
}

/**
 * Parses an Ensembl transcript or protein HGVS reference, with or without a version.
 */
function parseEnsemblReference(hgvs: string): EnsemblReference | undefined {
  const colon = hgvs.indexOf(':');
  if (colon <= 0) return undefined;
  const ref = hgvs.slice(0, colon);
  const dot = ref.lastIndexOf('.');
  const version = dot < 0 ? undefined : ref.slice(dot + 1);
  if (version !== undefined && !DIGITS.test(version)) return undefined;
  const stableId = dot < 0 ? ref : ref.slice(0, dot);
  if (stableId.length < 15) return undefined;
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

/** VEP impact levels, most severe first; any other value ranks with a row that reports none. */
const IMPACT_RANK = new Map([
  ['HIGH', 0],
  ['MODERATE', 1],
  ['LOW', 2],
  ['MODIFIER', 3],
]);
const UNRANKED_IMPACT = IMPACT_RANK.size;

/**
 * Keep MANE Select and Plus Clinical ahead of other canonical transcripts.
 * Stable sorting preserves VEP's order for alleles tied on every criterion.
 */
function byPrimaryTranscript(a: VepConsequence, b: VepConsequence): number {
  return (
    Number(a.maneSelect === undefined) - Number(b.maneSelect === undefined) ||
    Number(a.manePlusClinical === undefined) - Number(b.manePlusClinical === undefined) ||
    Number(a.canonical !== true) - Number(b.canonical !== true) ||
    (IMPACT_RANK.get(a.impact ?? '') ?? UNRANKED_IMPACT) -
      (IMPACT_RANK.get(b.impact ?? '') ?? UNRANKED_IMPACT)
  );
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

/** `start` for one position, `start-end` otherwise (an insertion point reads end + 1-end). */
const spanOf = (start: number, end: number) => (start === end ? `${start}` : `${start}-${end}`);

/**
 * Why a region+allele position on assembly `from` cannot go to VEP on `to`: no piece of `to`
 * aligns to it, several do, or one covers only part of it.
 */
function unmappableMessage(
  from: string,
  to: string,
  chr: string,
  start: number,
  end: number,
  segments: readonly MappedSegment[],
): string {
  const position = `${from} ${chr}:${spanOf(start, end)}`;
  if (segments.length === 0) {
    return `${position} does not map to ${to}: Ensembl's assembly map aligns no ${to} sequence to it, and VEP annotates ${to} only.`;
  }
  const pieces = segments
    .map(
      (s) =>
        `${chr}:${spanOf(s.original.start, s.original.end)} to ${s.mapped.chromosome}:${spanOf(s.mapped.start, s.mapped.end)}${s.mapped.strand === -1 ? ' (reverse strand)' : ''}`,
    )
    .join(', ');
  const shape =
    segments.length === 1 ? 'one piece covering only part of it' : `${segments.length} pieces`;
  return `${position} maps to ${to} as ${shape} (${pieces}) rather than one, and VEP annotates ${to} only, one position per call.`;
}

const TranscriptConsequenceSchema = z.object({
  variantAllele: z
    .string()
    .optional()
    .describe(
      "Allele this transcript consequence describes, on the record's strand whatever this transcript's own strand. When that strand differs from a colocated variant's, reverse-complement before matching it to the colocated alleleString or clinicalSignificanceByAllele keys; colocated frequencies keys already read on the record's strand.",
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
  manePlusClinical: z
    .string()
    .optional()
    .describe('MANE Plus Clinical RefSeq transcript accession, when supplied.'),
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
  synonyms: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe(
      'Identifiers by source for the whole colocated record across alleles. ClinVar VCV accessions precede RCV accessions.',
    ),
  id: z
    .string()
    .optional()
    .describe(
      'Known variant ID: an rsID for dbSNP (e.g. rs113488022), COSV… for COSMIC, or an HGMD accession (e.g. CM112509).',
    ),
  alleleString: z
    .string()
    .optional()
    .describe(
      'Reference/alternate alleles of this known variant on its own strand (e.g. A/C/G/T for a dbSNP record). COSMIC and HGMD records carry the placeholder COSMIC_MUTATION or HGMD_MUTATION instead of alleles.',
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
  clinicalSignificanceSomatic: z
    .string()
    .optional()
    .describe(
      "ClinVar's somatic classification reported at this position, as Ensembl writes it (condition(classification) entries joined by ;). Ensembl repeats the same string on every colocated record at the position: it names no allele and does not assess this record or the submitted allele. Never merged into clinicalSignificance, which holds the germline terms.",
    ),
  frequencies: z
    .record(
      z.string(),
      z.record(z.string(), z.number()).describe('Allele frequency by population for one allele.'),
    )
    .optional()
    .describe(
      "Population allele frequencies keyed by allele, then population (af and afr, amr, eas, eur, sas from 1000 Genomes; gnomade… from gnomAD exomes; gnomadg… from gnomAD genomes). Allele keys read on the VEP record's strand, the spelling variantAllele uses, not this colocated record's strand: match them to variantAllele as written. Ensembl reports only the alleles VEP evaluated (the submitted alternate allele, or every dbSNP alternate for identifier input), so a missing allele or population means no frequency was reported, never 0. Omitted when none was reported.",
    ),
  somatic: z
    .boolean()
    .optional()
    .describe('True when Ensembl marks this record somatic (COSMIC records). Omitted otherwise.'),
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

const featureFields = {
  variantAllele: z.string().optional().describe('Affected allele on the VEP record strand.'),
  impact: z.string().optional().describe('VEP impact level.'),
  consequenceTerms: z
    .array(z.string())
    .optional()
    .describe('Sequence Ontology terms for this allele and feature.'),
};
const VepResultSchema = z.object({
  positionOnly: z
    .boolean()
    .optional()
    .describe('True when Ensembl supplies a location without the alleles needed for prediction.'),
  vcfStrings: z
    .array(z.string())
    .optional()
    .describe(
      'VCF-style chromosome-position-REF-ALT strings on the served assembly (GRCh38 by default for human), forward strand.',
    ),
  regulatoryConsequences: z
    .array(
      z
        .object({
          ...featureFields,
          regulatoryFeatureId: z
            .string()
            .optional()
            .describe(
              'Ensembl regulatory feature ID. For bounds use ensembl_query_region with feature ["regulatory"].',
            ),
          biotype: z.string().optional().describe('Regulatory feature type, such as enhancer.'),
        })
        .describe('One affected regulatory feature.'),
    )
    .optional()
    .describe('Regulatory feature consequences in VEP order.'),
  regulatoryConsequencesTotal: z
    .number()
    .optional()
    .describe('Regulatory rows before the per-record limit.'),
  motifConsequences: z
    .array(
      z
        .object({
          ...featureFields,
          motifFeatureId: z.string().optional().describe('Ensembl motif feature ID.'),
          motifName: z.string().optional().describe('Motif name.'),
          transcriptionFactors: z
            .array(z.string())
            .optional()
            .describe('Transcription factors associated with this motif.'),
          motifPosition: z.number().optional().describe('Position within the motif.'),
          highInformationPosition: z
            .boolean()
            .optional()
            .describe('Whether VEP flags a high-information position. Omitted when unknown.'),
          motifScoreChange: z.number().optional().describe('Change in motif score.'),
        })
        .describe('One affected motif.'),
    )
    .optional()
    .describe('Motif consequences in VEP order.'),
  motifConsequencesTotal: z.number().optional().describe('Motif rows before the per-record limit.'),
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
      "Strand this record reports its alleleString, every variantAllele, and its colocated variants' frequencies keys on: 1 forward, -1 reverse. A transcript or protein HGVS input on a reverse-strand transcript reports -1; region+allele input reports 1. Omitted when Ensembl reports none.",
    ),
  input: z
    .string()
    .optional()
    .describe(
      "VEP's echo of the input, not the string as submitted: region+allele input comes back in VEP's own form (11:5227002-5227002/A as 11 5227002 5227002 T/A 1).",
    ),
  chromosome: z.string().optional().describe('Chromosome the variant is on.'),
  start: z.number().optional().describe('Variant start position (1-based).'),
  end: z.number().optional().describe('Variant end position (1-based).'),
  assemblyName: z.string().optional().describe('Genome assembly name (e.g. GRCh38).'),
  mostSevereConsequence: z
    .string()
    .optional()
    .describe(
      'Most severe Sequence Ontology consequence across all affected features, including regulatory regions and motifs.',
    ),
  transcriptConsequences: z
    .array(
      TranscriptConsequenceSchema.describe(
        'Consequence details for one affected transcript, including impact, HGVS notation, and pathogenicity scores.',
      ),
    )
    .describe(
      'One row per transcript and allele. Ordered MANE Select (maneSelect) first, then MANE Plus Clinical, then Ensembl canonical, then by impact (HIGH, MODERATE, LOW, MODIFIER, then none), with ties in the order Ensembl sends them (transcript ID). The cap keeps the leading rows per record and can omit primary transcripts for variants with multiple alternate alleles or several overlapping genes. Compare the row count with transcriptConsequencesTotal. Set max_transcript_consequences to 0 for all rows.',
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
        'A known variant at the same genomic position from dbSNP, COSMIC, or HGMD.',
      ),
    )
    .describe(
      'Known variants at the same position from dbSNP, COSMIC, and HGMD, with ClinVar germline and somatic classifications and population allele frequencies where Ensembl reports them. Empty when the variant is novel.',
    ),
});

export const ensemblPredictVariant = tool('ensembl_predict_variant', {
  title: 'Predict Variant Effect',
  description:
    'Predict variant effects with Ensembl VEP. Provide HGVS without "/" (ENST00000380152.8:c.68_69del, 13:g.32316462T>A, BRAF:p.Val600Glu or NM_000059.4:c.68_69del), region+allele (chr:start-end[:strand]/allele or chr:start:end[:strand]/allele, one alternate only), one-based chr-pos-ref-alt or chr:pos:ref:alt (17-7674220-C-T), zero-based SPDI (NC_000017.11:7674219:C:T) or a variant identifier (rs334, ClinVar, COSMIC, HGMD, OMIM or UniProt). ClinVar, OMIM and UniProt identifiers can annotate a whole dbSNP record across alleles. COSMIC and HGMD can supply a position without alleles. For older region or chromosome REF/ALT coordinates, set assembly to map to the default before prediction. SPDI requires an exact chromosome accession on the served assembly. M and chrM in region input and bare M in HGVS must resolve to the mitochondrion. Region nucleotide alleles on strand -1 are reverse-complemented. Include the transcript version in HGVS when available. Ensembl transcript and protein HGVS references can trigger a species correction confirmed by lookup. Check querySpecies and notices for species changes and mismatches between submitted and annotated Ensembl versions. Returns the most severe consequence when known, forward VCF strings on the served assembly, transcript, regulatory and motif consequences, colocated record identifiers, clinical annotations and population frequencies. Transcript rows rank MANE Select first, then MANE Plus Clinical, canonical and impact. Compare record and colocated strands before matching alleles. A reverse-strand transcript or protein HGVS can yield strand -1. Frequency keys follow the VEP record strand. Totals cover all rows before limits. Set each limit to 0 for all rows or citations.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    variant: z
      .string()
      .trim()
      .min(1)
      .describe(
        'HGVS without "/" (BRAF:p.Val600Glu, NM_000059.4:c.68_69del), a variant identifier (rs334 or VCV000013961), or region+allele (chr:start-end[:strand]/allele or chr:start:end[:strand]/allele, e.g. 11:5227002-5227002:1/A). Use positive integers with start <= end + 1. Insertions use start = end + 1. Pass only the alternate after "/", one call per alternate. Strand defaults to 1. On -1, nucleotide alleles are reverse-complemented, while "-" and structural terms such as DUP pass unchanged. Ensembl accepts a chr prefix and omits it on canonical vertebrate chromosomes. For one-based forward REF/ALT, use 17-7674220-C-T or chr17:7674220:C:T. SPDI uses a versioned chromosome accession and zero-based offset (NC_000017.11:7674219:C:T), accepts an empty deletion or insertion and a numeric deletion length. Use A/C/G/T for literal bases in REF/ALT and SPDI. REF is checked before trimming or mapping, up to 10,000,000 bases. M and chrM in region input and bare M in HGVS must resolve to the mitochondrion or fail as invalid_notation. Use MT in human and mouse, mitochondrion_genome in Drosophila and MtDNA in C. elegans. Pasted dashes, minus signs and curly apostrophes are accepted. In substitutions, → and ＞ mean >.',
      ),
    species: z
      .string()
      .trim()
      .min(1)
      .default('homo_sapiens')
      .describe(
        'Species in Ensembl internal format (default homo_sapiens). Set species explicitly for non-human coordinates and variant IDs. If VEP cannot find an Ensembl transcript or protein HGVS reference, a lookup confirming a different species triggers one retry there. Use ensembl_list_species with nameContains and a genus or common name to find valid names.',
      ),
    assembly: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe(
        `Genome assembly for region+allele or chromosome REF/ALT, for coordinates from an older reference (e.g. GRCh37 or hg19). VEP annotates the default assembly only (GRCh38 for human), so the position is first mapped there with Ensembl's assembly map: the response reports the mapped position, and notice names both. A position that maps to no single gap-free piece of the default assembly fails as unmappable_region. Omit it, or give the default, to read the position on the default assembly. ${ASSEMBLY_NAMES} SPDI accepts only the served assembly. Unused for HGVS (a genomic g. position included) and identifier input, which Ensembl reads on the default assembly; notice says so.`,
      ),
    max_regulatory_consequences: z
      .int()
      .min(0)
      .default(10)
      .describe(
        'Maximum rows per VEP record, applied independently to regulatory and motif consequences. Set to 0 for all rows of both lists.',
      ),
    max_transcript_consequences: z
      .number()
      .int()
      .min(0)
      .default(10)
      .describe(
        'Maximum transcript consequences to return per VEP record. Variants in multi-transcript genes can affect 60+ transcripts; the cap keeps the leading rows of the ordered list (MANE Select, then MANE Plus Clinical, then Ensembl canonical, then by impact). Set to 0 to return every transcript consequence uncapped. transcriptConsequencesTotal on each record always reports the true pre-cap count.',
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
    querySpecies: z
      .string()
      .describe('Species used for VEP after any correction confirmed by Ensembl.'),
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
        'Guidance when an Ensembl ID lookup changes the species, an identifier covers multiple alleles or only a position, an assembly name was read as another (hg19 as GRCh37) or went unused for HGVS or identifier input, when a region+allele position was mapped from its assembly to the default one (both positions named), when a reverse-strand region input was sent on the forward strand, when no results are returned, when a record and its colocated variants report different strands, when an HGVS Ensembl transcript or protein version differs from the version annotated, when a region+allele range extends past the sequence region end, or when caps omitted detail.',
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
      when: 'The reference allele differs from the sequence, SPDI lacks an exact chromosome accession on the served assembly, or the variant notation is malformed, includes multiple slash-separated alleles or "/" in non-region input, names the mitochondrion M or chrM in region+allele input, or a bare M in HGVS, where Ensembl resolves that to another region or none, or cannot be parsed by VEP.',
      recovery:
        'Provide HGVS without "/" (transcript-relative ENST…:c.POSREF>ALT or genomic CHR:g.POSREF>ALT), region+allele with a single alternate allele after "/" (chr:start-end[:strand]/allele or chr:start:end[:strand]/allele; strand defaults to 1; pass only the alternate allele, not REF/ALT, and make one call per alternate allele), a variant identifier (e.g. rs334), one-based 17-7674220-C-T or zero-based NC_000017.11:7674219:C:T. Check REF on the input assembly. Use BRAF:p.Val600Glu or NM_000059.4:c.68_69del for gene or RefSeq HGVS. For mitochondrial variants, use the species mitochondrion name (MT in vertebrates, mitochondrion_genome in Drosophila, MtDNA in C. elegans) where M or chrM is rejected. Verify the transcript version matches the current Ensembl release.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The variant location falls outside the sequence region bounds or any known transcript or assembly region, or the variant identifier was not found for the species.',
      recovery:
        'Verify the chromosome and position are within the target assembly bounds, or verify the identifier and species, retaining leading zeros. Use BRAF:p.Val600Glu or NM_000059.4:c.68_69del for HGVS. Use ensembl_query_region to confirm the genomic context around the position.',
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
    {
      reason: 'invalid_assembly',
      code: JsonRpcErrorCode.ValidationError,
      when: 'SPDI names a nondefault assembly or the species has no listed assembly matching the name, even after resolving a UCSC alias or dropping a patch suffix. Also applies to hg19 with the mitochondrion (chrM, M, MT), whose hg19 sequence differs from GRCh37 MT.',
      recovery:
        'Name an assembly the error message lists for the species (human: GRCh38, GRCh37, ' +
        'NCBI36, NCBI35, NCBI34), or omit assembly for the default. GRCh37 MT is the rCRS, so ' +
        'hg19 chrM positions need converting to it first.',
    },
    {
      reason: 'assembly_check_failed',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Ensembl could not verify the reference sequence or complete a required assembly check, mitochondrial alias check, or coordinate mapping.',
      recovery: RETRY_HINT,
    },
    {
      reason: 'vep_assembly_mismatch',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The assembly configured by VEP disagrees with its database.',
      recovery: RETRY_HINT,
    },
    {
      reason: 'unmappable_region',
      code: JsonRpcErrorCode.ValidationError,
      when: 'With assembly set, the region+allele position does not map to one gap-free piece of the default assembly VEP annotates: no part of it aligns there, or it spans a break between the two assemblies.',
      recovery:
        'Submit the variant as an rsID or transcript HGVS (ENST…:c.…), which need no coordinate ' +
        'mapping. Calling each piece the error message names annotates only that part of the ' +
        'variant, never the variant as submitted.',
    },
  ],

  async handler(input, caller) {
    const variant = normalizeVariant(input.variant);
    const explicit = variant.includes('/') ? undefined : parseVariantCoordinates(variant);
    if (explicit?.kind === 'invalid') throw caller.fail('invalid_notation', explicit.detail);
    const ctx = explicit
      ? { ...caller, signal: AbortSignal.any([caller.signal, AbortSignal.timeout(48_000)]) }
      : caller;
    const requestedAssembly = input.assembly || undefined;
    ctx.log.info('Predicting variant effect', {
      variant: input.variant,
      species: input.species,
      assembly: requestedAssembly,
    });
    const service = getEnsemblService();

    const regionParse = explicit ?? parseRegionAllele(variant);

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

    /** Fails the call when Ensembl does not resolve an `M`/`chrM` name to the species' mitochondrion. */
    const rejectUnresolvedMitochondrion = async (name: string, assembly?: string) => {
      const check = await service
        .checkMitochondrionAlias(input.species, name, ctx, assembly)
        .catch((err: unknown) => {
          failOnUnknownSpecies(err instanceof Error ? err.message : String(err));
          throw err;
        });
      if (!check.resolves) {
        throw ctx.fail(
          'invalid_notation',
          mitochondrionMessage(input.variant, name, input.species, check.mitochondrion, assembly),
          mitochondrionRecovery(check.mitochondrion),
        );
      }
    };

    // ctx.enrich.notice is last-wins: every fragment collects here and lands as ONE notice.
    const notices: string[] = [];
    let boundNotice: string | undefined;
    let versionNotice: string | undefined;
    let querySpecies = input.species;
    let results: VepRecord[];
    if (requestedAssembly && regionParse.kind !== 'valid') {
      notices.push(
        `assembly ${requestedAssembly} was not used: it applies to region+allele and chromosome REF/ALT input. Ensembl reads HGVS (a genomic g. position included) and variant identifiers on the default assembly of the species.`,
      );
    }
    if (regionParse.kind === 'valid') {
      const { strand } = regionParse;
      let { chr, start, end, allele } = regionParse;

      // An assembly other than the species' default is read on that assembly and mapped to the
      // default before VEP, which annotates the default only; the default, like an omitted
      // assembly, reads nothing more.
      let assembly: string | undefined;
      let defaultAssembly: string | undefined;
      if (requestedAssembly) {
        const names = await service.getAssemblyNames(input.species, ctx).catch((err: unknown) => {
          failOnUnknownSpecies(err instanceof Error ? err.message : String(err));
          throw err;
        });
        const choice = resolveAssembly(requestedAssembly, names, input.species, chr);
        if (choice.kind === 'invalid') throw ctx.fail('invalid_assembly', choice.message);
        if (choice.notice) notices.push(choice.notice);
        if (choice.kind === 'other') {
          if (explicit?.spdi)
            throw ctx.fail(
              'invalid_assembly',
              `SPDI requires the served assembly ${names.defaultName} for ${input.species}.`,
            );
          assembly = choice.name;
          defaultAssembly = names.defaultName;
        }
      }

      if (isMitochondrionAlias(chr)) await rejectUnresolvedMitochondrion(chr, assembly);

      const regionInfo = explicit?.spdi
        ? undefined
        : await service.getRegionInfo(input.species, chr, ctx, assembly);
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
          if (explicit)
            throw ctx.fail(
              'not_found',
              `REF extends past the end of ${regionDesc} (length ${formattedLength} bp).`,
            );
          boundNotice = `Variant range ${chr}:${start}-${end} extends past the end of ${regionDesc} (length ${formattedLength} bp); Ensembl pads past-the-end reference bases with N.`;
        }
      }

      /**
       * GET /vep/{species}/region reads a -1 request's reference on the minus strand but
       * scores its allele as a forward-strand base, so a reverse-strand input goes out as
       * its forward-strand equivalent. (POST applies -1 as documented, but answers a
       * reference-matching allele with HTTP 200 and consequence "?".)
       */
      if (explicit) {
        ({ chr, start, end, allele } = await verifyVariantCoordinates(
          service,
          ctx,
          input.species,
          explicit,
          assembly,
        ).catch((err: unknown) => {
          ctx.signal.throwIfAborted();
          if (!(err instanceof Error)) throw err;
          failOnUnknownSpecies(err.message);
          if (/no slice found|cannot request a slice/i.test(err.message))
            throw ctx.fail(
              explicit.spdi ? 'invalid_notation' : 'not_found',
              `Could not resolve ${chr}:${start}-${end} on the requested reference for ${input.species}.`,
            );
          throw err;
        }));
      }
      const reverse = strand === '-1';
      let target = { chr, start, end };
      let sentAllele = reverse ? forwardAllele(allele) : allele;
      /** Where the position was mapped from and to, and whether it lies reversed there. */
      let placement: { from: string; to: string; reverse: boolean } | undefined;
      if (assembly && defaultAssembly) {
        const segments = await service
          .mapRegion(input.species, assembly, { chromosome: chr, start, end }, defaultAssembly, ctx)
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            failOnUnknownSpecies(msg);
            if (msg.toLowerCase().includes('no slice found')) {
              throw ctx.fail('not_found', `Variant location not found on ${assembly}: ${msg}`);
            }
            throw err;
          });
        const [only] = segments;
        if (
          segments.length !== 1 ||
          only === undefined ||
          only.original.start !== start ||
          only.original.end !== end
        ) {
          throw ctx.fail(
            'unmappable_region',
            unmappableMessage(assembly, defaultAssembly, chr, start, end, segments),
          );
        }
        target = { chr: only.mapped.chromosome, start: only.mapped.start, end: only.mapped.end };
        placement = { from: assembly, to: defaultAssembly, reverse: only.mapped.strand === -1 };
        // A piece lying reversed on the default assembly reads the allele on the other strand.
        if (placement.reverse) sentAllele = forwardAllele(sentAllele);
      }
      const sent = `${target.chr}:${target.start}:${target.end}:1/${sentAllele}`;
      if (placement) {
        const flips =
          reverse && placement.reverse
            ? ` The -1 input and the reverse-strand placement each reverse-complement the allele.`
            : reverse
              ? ' The -1 input reverse-complements the allele.'
              : placement.reverse
                ? ' The reverse-strand placement reverse-complements the allele.'
                : '';
        notices.push(
          `Mapped ${placement.from} ${chr}:${spanOf(start, end)} to ${placement.to} ${target.chr}:${spanOf(target.start, target.end)}${placement.reverse ? ' (reverse strand)' : ''} before calling VEP, which annotates ${placement.to} only: sent ${sent} for ${input.variant}.${flips} Response positions are on ${placement.to} and alleles read on its forward strand.`,
        );
      } else if (reverse) {
        notices.push(
          `Converted the reverse-strand input to the forward strand before calling Ensembl: sent ${sent} for ${input.variant}. Response alleles read on the forward strand.`,
        );
      }
      results = await service
        .predictVariantRegion(
          target.chr,
          target.start,
          target.end,
          1,
          sentAllele,
          input.species,
          ctx,
        )
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          // "… matches reference [A]" and "Allele must be A,T,G,C or SO term" reject the allele.
          if (/invalid|unrecognized|parse|malformed|matches reference|allele must be/i.test(msg)) {
            throw ctx.fail(
              'invalid_notation',
              `Invalid region+allele notation "${input.variant}"${reverse || placement ? ` (sent as ${sent})` : ''}: ${msg}`,
            );
          }
          if (/not found|outside|no slice found/i.test(msg)) {
            throw ctx.fail('not_found', `Variant location not found: ${msg}`);
          }
          throw err;
        });
    } else if (
      !variant.includes(':') &&
      !variant.includes('/') &&
      !/\s/.test(variant) &&
      !HGVS_PREFIX.test(variant)
    ) {
      const rs = RS_ID.test(variant);
      results = await service
        .predictVariantId(variant, input.species, ctx)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          // A well-formed rsID that dbSNP does not know reports "No variant found with ID …".
          if (/not found|no variant|unknown variant/i.test(msg)) {
            throw ctx.fail(
              'not_found',
              `Variant identifier ${input.variant} not found${rs ? ' in dbSNP' : ''} for ${input.species}.`,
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
      if (!rs && results.length && results.some((r) => !r.positionOnly))
        notices.push(
          'ClinVar, OMIM and UniProt identifiers can annotate a whole dbSNP record across alternate alleles. Use region+allele for a single alternate.',
        );
    } else {
      if (variant.includes('/')) {
        throw ctx.fail(
          'invalid_notation',
          `Invalid variant notation "${input.variant}": "/" is not accepted in HGVS or identifier notation because Ensembl VEP truncates requests at "/". Make one call per alternate allele; for region+allele notation (chr:start-end[:strand]/allele or chr:start:end[:strand]/allele), pass only the alternate allele after the single "/" (not REF/ALT).`,
        );
      }
      if (BARE_M_SEQUENCE.test(variant)) {
        await rejectUnresolvedMitochondrion(variant.slice(0, 1));
      }
      const submittedVersion = parseEnsemblReference(variant);
      results = await service
        .predictVariantHgvs(variant, querySpecies, ctx)
        .catch(async (err: unknown) => {
          ctx.signal.throwIfAborted();
          if (!submittedVersion || !(err instanceof Error) || err.name === 'AbortError') throw err;
          const { stableIdUpper, kind, ref } = submittedVersion;
          const coordinate = variant.slice(ref.length + 1, ref.length + 3).toLowerCase();
          if (!['c.', 'p.', 'r.', 'n.'].includes(coordinate)) throw err;
          // VEP can call a missing protein a Transcript too.
          const message = err.message.toUpperCase();
          if (
            !['TRANSCRIPT', 'PROTEIN', 'TRANSLATION'].some((type) =>
              message.endsWith(`COULD NOT GET A ${type} OBJECT FOR '${stableIdUpper}'`),
            )
          )
            throw err;
          const species = await service.lookupSpeciesById(
            stableIdUpper,
            ctx,
            kind === 'T' ? 'Transcript' : 'Translation',
          );
          if (!species || species.toLowerCase() === querySpecies.toLowerCase()) throw err;
          notices.push(
            `Ensembl identifies ${stableIdUpper} in ${species}, so VEP used ${species} instead of ${querySpecies}.`,
          );
          querySpecies = species;
          return service.predictVariantHgvs(variant, querySpecies, ctx);
        })
        .catch((err: unknown) => {
          ctx.signal.throwIfAborted();
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          if (msg.includes('VEP::Runner::IN')) {
            throw ctx.fail(
              'invalid_notation',
              `VEP could not read HGVS notation "${input.variant}".`,
            );
          }
          if (/invalid|unrecognized|parse|malformed|hgvs/i.test(msg)) {
            throw ctx.fail('invalid_notation', `Invalid HGVS notation "${input.variant}": ${msg}`);
          }
          if (/not found/i.test(msg)) {
            throw ctx.fail('not_found', `Variant ${input.variant} not found.`);
          }
          throw err;
        });

      if (submittedVersion?.version) {
        const returnedVersions = new Set<string>();
        for (const r of results) {
          for (const tc of r.transcriptConsequences) {
            const hgvsField = submittedVersion.kind === 'T' ? tc.hgvsc : tc.hgvsp;
            if (!hgvsField) continue;
            const returned = parseEnsemblReference(hgvsField);
            if (
              returned?.version &&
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

    /**
     * VEP returns the full consequence + colocated-variant set; cap post-fetch so common
     * calls stay compact by default while the totals stay truthful. A cap of 0 (or
     * include_all_colocated_pubmed for the nested PubMed lists) disables it. Each record's
     * consequences are ordered before the cap. Multiple alleles or genes can put even
     * canonical rows beyond it. Keep Ensembl's order in `results` for the version notice
     * above, which scans every row.
     */
    if (results.some((r) => r.positionOnly))
      notices.push(
        'A position-only record lacks public allele information. Use ensembl_query_region with feature ["variation"] for the location or provide region+allele for a prediction.',
      );
    const capConsequences = input.max_transcript_consequences > 0;
    const capPubmed = input.max_pubmed_ids_per_variant > 0 && !input.include_all_colocated_pubmed;
    let consequencesShown = 0;
    let consequencesTotal = 0;
    let pubmedCapped = false;
    const limit = input.max_regulatory_consequences;
    let featuresCapped = false;

    const shaped = results.map((r) => {
      consequencesTotal += r.transcriptConsequences.length;
      const ordered = r.transcriptConsequences.toSorted(byPrimaryTranscript);
      const transcriptConsequences = capConsequences
        ? ordered.slice(0, input.max_transcript_consequences)
        : ordered;
      consequencesShown += transcriptConsequences.length;

      const colocatedVariants = r.colocatedVariants.map((cv) => {
        if (!cv.pubmed) return cv;
        const pubmedTotal = cv.pubmed.length;
        const pubmed = capPubmed ? cv.pubmed.slice(0, input.max_pubmed_ids_per_variant) : cv.pubmed;
        if (pubmed.length < pubmedTotal) pubmedCapped = true;
        return { ...cv, pubmed, pubmedTotal };
      });

      const { regulatoryConsequences: regs, motifConsequences: motifs } = r;
      if (limit && ((regs?.length ?? 0) > limit || (motifs?.length ?? 0) > limit))
        featuresCapped = true;
      return {
        ...r,
        ...(regs && {
          regulatoryConsequencesTotal: regs.length,
          regulatoryConsequences: limit ? regs.slice(0, limit) : regs,
        }),
        ...(motifs && {
          motifConsequencesTotal: motifs.length,
          motifConsequences: limit ? motifs.slice(0, limit) : motifs,
        }),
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

    /**
     * Alleles pass through as reported, each on its own strand; say so where two disagree.
     * Colocated frequencies keys are the exception: Ensembl keys them on the record's strand.
     */
    const mismatched = results.flatMap((r, i) => {
      if (r.strand === undefined) return [];
      const differing = r.colocatedVariants.filter(
        (cv) => cv.strand !== undefined && cv.strand !== r.strand,
      );
      return differing.length > 0 ? [{ r, i, differing }] : [];
    });
    if (mismatched.length > 0) {
      const strandMismatches = mismatched.map(({ r, i, differing }) => {
        const colocated = [...Map.groupBy(differing, (cv) => cv.strand)]
          .map(
            ([cvStrand, cvs]) =>
              `${cvs.map((cv) => cv.id ?? 'an unnamed variant').join(', ')} (strand ${cvStrand})`,
          )
          .join(', ');
        return `${r.input ?? `record ${i + 1}`} (strand ${r.strand}) vs colocated ${colocated}`;
      });
      const frequencyClause = mismatched.some(({ differing }) =>
        differing.some((cv) => cv.frequencies),
      )
        ? " Colocated frequencies keys already read on the record's strand and match variantAllele as written."
        : '';
      notices.push(
        `Strands differ: ${strandMismatches.join('; ')}. Reverse-complement one side before matching variantAllele or alleleString against a colocated alleleString or clinicalSignificanceByAllele key.${frequencyClause}`,
      );
    }

    if (boundNotice) notices.push(boundNotice);
    if (versionNotice) notices.push(versionNotice);

    // Both caps can trip on one call (rs334: 66 consequences and 100+ PubMed IDs).
    const consequencesOmitted = consequencesTotal - consequencesShown;
    if (consequencesOmitted > 0 && pubmedCapped) {
      notices.push(
        `Showing ${consequencesShown} of ${consequencesTotal} transcript consequences; capped PubMed IDs to ${input.max_pubmed_ids_per_variant} per colocated variant. Set both max_transcript_consequences to 0 and max_pubmed_ids_per_variant to 0 (or include_all_colocated_pubmed to true) to return ${featuresCapped ? 'all transcript consequences and PubMed IDs' : 'the full detail'}.`,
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

    if (featuresCapped)
      notices.push(
        `Regulatory and motif lists are each limited to ${limit} per record. Set max_regulatory_consequences to 0 for all regulatory and motif rows.`,
      );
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

    return { querySpecies, results: shaped, totalCount: shaped.length };
  },

  format: (result) => {
    const lines: string[] = [];

    lines.push(`## VEP Results (${result.totalCount} record${result.totalCount !== 1 ? 's' : ''})`);
    lines.push(`**Species:** ${escapeMarkdownInline(result.querySpecies)}`);

    if (result.results.length === 0) {
      lines.push('No VEP results returned for this variant.');
      return [{ type: 'text', text: lines.join('\n') }];
    }

    for (const r of result.results) {
      lines.push(`\n${renderHeading(3, `Variant: ${r.input ?? 'unknown'}`)}`);
      if (r.alleleString) lines.push(`**Alleles:** ${escapeMarkdownInline(r.alleleString)}`);
      if (r.positionOnly) lines.push('**Position only:** true');
      if (r.vcfStrings) lines.push(`**VCF:** ${escapeMarkdownInline(r.vcfStrings.join(', '))}`);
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
          if (cv.somatic) cvLine += ' | Somatic: true';
          if (cv.synonyms) {
            cvLine += ' | Synonyms across alleles';
            for (const [source, ids] of Object.entries(cv.synonyms))
              cvLine += ` | ${escapeMarkdownInline(source)}: ${escapeMarkdownInline(ids.join(', '))}`;
          }
          if (cv.clinicalSignificance?.length) {
            cvLine += ` — aggregate clinical significance: ${escapeMarkdownInline(cv.clinicalSignificance.join(', '))}`;
          }
          if (cv.clinicalSignificanceReferenceAllele)
            cvLine += ` | Clinical reference allele: ${escapeMarkdownInline(cv.clinicalSignificanceReferenceAllele)}`;
          for (const [allele, terms] of Object.entries(cv.clinicalSignificanceByAllele ?? {}))
            cvLine += ` | ${escapeMarkdownInline(allele)}: ${escapeMarkdownInline(terms.join(', '))}`;
          if (cv.clinicalSignificanceSomatic)
            cvLine += ` | ClinVar somatic classification at this position: ${escapeMarkdownInline(cv.clinicalSignificanceSomatic)}`;
          if (cv.frequencies) {
            const byAllele = Object.entries(cv.frequencies).map(
              ([allele, populations]) =>
                `${escapeMarkdownInline(allele)}: ${Object.entries(populations)
                  .map(
                    ([population, frequency]) => `${escapeMarkdownInline(population)} ${frequency}`,
                  )
                  .join(', ')}`,
            );
            cvLine += ` | Frequencies by record-strand allele — ${byAllele.join('; ')}`;
          }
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

      for (const [label, rows, total] of [
        ['Regulatory', r.regulatoryConsequences, r.regulatoryConsequencesTotal],
        ['Motif', r.motifConsequences, r.motifConsequencesTotal],
      ] as const) {
        if (!rows) continue;
        lines.push(
          `\n**${label} consequences (${rows.length}${total !== undefined && total > rows.length ? ` of ${total}` : ''}):**`,
        );
        for (const row of rows) {
          const fields = Object.entries(row).map(([key, value]) => {
            const name = key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`);
            return `${name}: ${escapeMarkdownInline(Array.isArray(value) ? value.join(', ') : String(value))}`;
          });
          lines.push(`- ${fields.join(' | ') || 'No feature details supplied'}`);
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
          if (tc.manePlusClinical)
            lines.push(`**MANE Plus Clinical:** ${escapeMarkdownInline(tc.manePlusClinical)}`);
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
