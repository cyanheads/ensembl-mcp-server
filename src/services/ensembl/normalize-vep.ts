/**
 * @fileoverview Ensembl VEP response types and allele-specific annotation normalization.
 * @module services/ensembl/normalize-vep
 */
export type RawVepTranscriptConsequence = {
  variant_allele?: string;
  canonical?: number;
  mane_select?: string;
  mane_plus_clinical?: string;
  sift_prediction?: string;
  sift_score?: number;
  polyphen_prediction?: string;
  polyphen_score?: number;
  transcript_id?: string;
  gene_id?: string;
  gene_symbol?: string;
  consequence_terms?: string[];
  impact?: string;
  biotype?: string;
  strand?: number;
  amino_acids?: string;
  codons?: string;
  hgvsc?: string;
  hgvsp?: string;
  protein_id?: string;
  sift?: { prediction: string; score: number };
  polyphen?: { prediction: string; score: number };
};

export type RawColocatedVariant = {
  var_synonyms?: Record<string, (string | number)[]>;
  clin_sig?: string[];
  clin_sig_allele?: string;
  clin_sig_ref_allele?: string;
  id?: string;
  allele_string?: string;
  /** Strand `allele_string` and the `clin_sig_allele` keys read on, independent of the record's. */
  strand?: number;
  clinical_significance?: string[];
  /** ClinVar somatic classifications at the position, `;`-joined; repeated on every colocated row there. */
  clinvar_somatic_classification?: string;
  /** `{ allele: { population: frequency } }`, allele keys on the VEP record's strand. */
  frequencies?: Record<string, unknown>;
  pubmed?: number[];
  somatic?: number;
};

type RawFeature = Pick<
  RawVepTranscriptConsequence,
  'variant_allele' | 'impact' | 'consequence_terms'
>;
export type RawVepRecord = {
  input?: string | number;
  vcf_string?: string | string[];
  regulatory_feature_consequences?: (RawFeature & {
    regulatory_feature_id?: string;
    biotype?: string;
  })[];
  motif_feature_consequences?: (RawFeature & {
    motif_feature_id?: string;
    motif_name?: string;
    transcription_factors?: string[];
    motif_pos?: number;
    high_inf_pos?: string;
    motif_score_change?: number;
  })[];
  allele_string?: string;
  start?: number;
  end?: number;
  strand?: number;
  seq_region_name?: string;
  assembly_name?: string;
  most_severe_consequence?: string;
  transcript_consequences?: RawVepTranscriptConsequence[];
  colocated_variants?: RawColocatedVariant[];
};

export type VepConsequence = {
  variantAllele?: string;
  canonical?: boolean;
  maneSelect?: string;
  manePlusClinical?: string;
  transcriptId?: string;
  geneId?: string;
  geneSymbol?: string;
  consequenceTerms: string[];
  impact?: string;
  biotype?: string;
  hgvsc?: string;
  hgvsp?: string;
  aminoAcids?: string;
  sift?: { prediction: string; score: number };
  polyphen?: { prediction: string; score: number };
};

export type ColocatedVariant = {
  synonyms?: Record<string, string[]>;
  clinicalSignificanceByAllele?: Record<string, string[]>;
  clinicalSignificanceReferenceAllele?: string;
  id?: string;
  alleleString?: string;
  /** Strand `alleleString` and the `clinicalSignificanceByAllele` keys read on. */
  strand?: number;
  clinicalSignificance?: string[];
  /** ClinVar's somatic classification at the position, as Ensembl writes it; names no allele. */
  clinicalSignificanceSomatic?: string;
  /** Population frequencies by allele, then population; allele keys on the VEP record's strand. */
  frequencies?: Record<string, Record<string, number>>;
  pubmed?: number[];
  /** True when Ensembl marks the record somatic; omitted otherwise. */
  somatic?: boolean;
};

type Feature = Partial<Pick<VepConsequence, 'variantAllele' | 'impact' | 'consequenceTerms'>>;
export type VepRecord = {
  vcfStrings?: string[];
  positionOnly?: boolean;
  regulatoryConsequences?: (Feature & { regulatoryFeatureId?: string; biotype?: string })[];
  motifConsequences?: (Feature & {
    motifFeatureId?: string;
    motifName?: string;
    transcriptionFactors?: string[];
    motifPosition?: number;
    highInformationPosition?: boolean;
    motifScoreChange?: number;
  })[];
  alleleString?: string;
  /** Strand `alleleString` and every consequence's `variantAllele` read on. */
  strand?: number;
  input?: string;
  chromosome?: string;
  start?: number;
  end?: number;
  assemblyName?: string;
  mostSevereConsequence?: string;
  transcriptConsequences: VepConsequence[];
  colocatedVariants: ColocatedVariant[];
};

const NUCLEOTIDE_ALLELE = /^[ACGT]+$/i;

/**
 * True when an Ensembl `allele_string` (`ref/alt…`) carries a deletion alternate —
 * either an explicit `"-"` alternate (never index-0 `ref`, which marks an insertion
 * like `"-/G"`) or an anchored pure deletion where a nucleotide `alt` is shorter than
 * nucleotide `ref` and completely covered by non-overlapping shared prefix + suffix
 * bases (single-base, multi-base, right-anchored, or two-sided).
 */
function hasDeletionAllele(alleleString: string | undefined): boolean {
  if (!alleleString) return false;
  const [ref, ...alts] = alleleString.split('/');
  if (!ref || alts.length === 0) return false;
  const refUpper = NUCLEOTIDE_ALLELE.test(ref) ? ref.toUpperCase() : undefined;
  for (const alt of alts) {
    if (alt === '-') return true;
    if (!refUpper || alt.length >= refUpper.length || !NUCLEOTIDE_ALLELE.test(alt)) continue;
    const altUpper = alt.toUpperCase();
    let prefix = 0;
    while (prefix < altUpper.length && refUpper[prefix] === altUpper[prefix]) prefix++;
    let suffix = 0;
    const maxSuffix = altUpper.length - prefix;
    while (
      suffix < maxSuffix &&
      refUpper[refUpper.length - 1 - suffix] === altUpper[altUpper.length - 1 - suffix]
    ) {
      suffix++;
    }
    if (prefix + suffix === altUpper.length) return true;
  }
  return false;
}

function feature(row: RawFeature): Feature {
  return {
    ...(row.variant_allele && { variantAllele: row.variant_allele }),
    ...(row.impact && { impact: row.impact }),
    ...(row.consequence_terms?.length && { consequenceTerms: row.consequence_terms }),
  };
}

/** Ensembl serializes some identifiers as numbers, losing OMIM's trailing zeroes. */
function variantSynonyms(raw: RawColocatedVariant['var_synonyms']) {
  if (!raw) return;
  const entries = Object.entries(raw).flatMap(([source, values]) => {
    if (!Array.isArray(values)) return [];
    const ids = values.flatMap((value) =>
      typeof value === 'number'
        ? [source === 'OMIM' ? value.toFixed(4) : String(value)]
        : typeof value === 'string' && value
          ? [value]
          : [],
    );
    if (!ids.length) return [];
    if (source === 'ClinVar')
      ids.sort((a, b) => Number(b.startsWith('VCV')) - Number(a.startsWith('VCV')));
    return [[source, ids] as const];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Project one VEP result before ranking or applying caller limits. */
export function normalizeVep(raw: RawVepRecord): VepRecord {
  const positionOnly =
    raw.allele_string === 'HGMD_MUTATION' || raw.allele_string === 'COSMIC_MUTATION';
  const vcfStrings = [raw.vcf_string]
    .flat()
    .filter((vcf): vcf is string => typeof vcf === 'string' && !!vcf);
  return {
    ...(positionOnly
      ? { positionOnly: true }
      : raw.allele_string && { alleleString: raw.allele_string }),
    ...(!positionOnly && vcfStrings.length && { vcfStrings }),
    ...(raw.regulatory_feature_consequences && {
      regulatoryConsequences: raw.regulatory_feature_consequences.map((row) => ({
        ...feature(row),
        ...(row.regulatory_feature_id && { regulatoryFeatureId: row.regulatory_feature_id }),
        ...(row.biotype && { biotype: row.biotype }),
      })),
    }),
    ...(raw.motif_feature_consequences && {
      motifConsequences: raw.motif_feature_consequences.map((row) => ({
        ...feature(row),
        ...(row.motif_feature_id && { motifFeatureId: row.motif_feature_id }),
        ...(row.motif_name && { motifName: row.motif_name }),
        ...(row.transcription_factors?.length && {
          transcriptionFactors: row.transcription_factors,
        }),
        ...(typeof row.motif_pos === 'number' && { motifPosition: row.motif_pos }),
        ...((row.high_inf_pos === 'Y' || row.high_inf_pos === 'N') && {
          highInformationPosition: row.high_inf_pos === 'Y',
        }),
        ...(typeof row.motif_score_change === 'number' && {
          motifScoreChange: row.motif_score_change,
        }),
      })),
    }),
    ...(typeof raw.strand === 'number' && { strand: raw.strand }),
    ...(typeof raw.input === 'number'
      ? { input: Number.isInteger(raw.input) ? String(raw.input) : raw.input.toFixed(4) }
      : raw.input && { input: raw.input }),
    ...(raw.seq_region_name && { chromosome: raw.seq_region_name }),
    ...(typeof raw.start === 'number' && { start: raw.start }),
    ...(typeof raw.end === 'number' && { end: raw.end }),
    ...(raw.assembly_name && { assemblyName: raw.assembly_name }),
    ...(raw.most_severe_consequence &&
      raw.most_severe_consequence !== '?' && {
        mostSevereConsequence: raw.most_severe_consequence,
      }),
    transcriptConsequences: (raw.transcript_consequences ?? []).map((tc) => ({
      ...(tc.variant_allele && { variantAllele: tc.variant_allele }),
      ...(typeof tc.canonical === 'number' && { canonical: tc.canonical === 1 }),
      ...(tc.mane_select && { maneSelect: tc.mane_select }),
      ...(tc.mane_plus_clinical && { manePlusClinical: tc.mane_plus_clinical }),
      ...(tc.transcript_id && { transcriptId: tc.transcript_id }),
      ...(tc.gene_id && { geneId: tc.gene_id }),
      ...(tc.gene_symbol && { geneSymbol: tc.gene_symbol }),
      consequenceTerms: tc.consequence_terms ?? [],
      ...(tc.impact && { impact: tc.impact }),
      ...(tc.biotype && { biotype: tc.biotype }),
      ...(tc.hgvsc && { hgvsc: tc.hgvsc }),
      ...(tc.hgvsp && { hgvsp: tc.hgvsp }),
      ...(tc.amino_acids && { aminoAcids: tc.amino_acids }),
      ...(tc.sift_prediction && typeof tc.sift_score === 'number'
        ? { sift: { prediction: tc.sift_prediction, score: tc.sift_score } }
        : tc.sift && { sift: tc.sift }),
      ...(tc.polyphen_prediction && typeof tc.polyphen_score === 'number'
        ? { polyphen: { prediction: tc.polyphen_prediction, score: tc.polyphen_score } }
        : tc.polyphen && { polyphen: tc.polyphen }),
    })),
    colocatedVariants: (raw.colocated_variants ?? []).map((cv) => {
      /**
       * Ensembl keys a deletion allele's terms with an empty allele (`:pathogenic` on
       * rs63749819 `T/-`, rs113993960 `TCTT/T/TCTTCTT`, rs80338939 `CCCCCC/CCCCC/CCCCCCC`).
       * Read the empty key as `-` only when an alternate in `allele_string` is `-` or an
       * anchored pure deletion; insertions, SNVs, delins, and malformed records attribute nothing.
       */
      const emptyKey = hasDeletionAllele(cv.allele_string) ? '-' : '';
      const termsByAllele = new Map<string, string[]>();
      for (const segment of cv.clin_sig_allele?.split(';') ?? []) {
        const [annotated, term, ...extra] = segment.split(':').map((part) => part.trim());
        const allele = annotated || emptyKey;
        if (!allele || !term || extra.length > 0) continue;
        const terms = termsByAllele.get(allele) ?? [];
        terms.push(term);
        termsByAllele.set(allele, terms);
      }
      const clinicalSignificance = cv.clin_sig ?? cv.clinical_significance;
      const frequencies = alleleFrequencies(cv.frequencies);
      const synonyms = variantSynonyms(cv.var_synonyms);
      return {
        ...(synonyms && { synonyms }),
        ...(cv.id && { id: cv.id }),
        ...(cv.allele_string && { alleleString: cv.allele_string }),
        ...(typeof cv.strand === 'number' && { strand: cv.strand }),
        ...(clinicalSignificance?.length && { clinicalSignificance }),
        ...(termsByAllele.size > 0 && {
          clinicalSignificanceByAllele: Object.fromEntries(termsByAllele),
        }),
        ...(cv.clin_sig_ref_allele && {
          clinicalSignificanceReferenceAllele: cv.clin_sig_ref_allele,
        }),
        ...(cv.clinvar_somatic_classification && {
          clinicalSignificanceSomatic: cv.clinvar_somatic_classification,
        }),
        ...(frequencies && { frequencies }),
        ...(cv.pubmed?.length && { pubmed: cv.pubmed }),
        ...(cv.somatic === 1 && { somatic: true }),
      };
    }),
  };
}

/**
 * A colocated record's `frequencies` (`{ allele: { population: frequency } }`) with only
 * numeric frequencies kept, zeros included; an allele left with none is dropped, and
 * nothing left is `undefined`. Allele keys pass through as Ensembl sends them, on the VEP
 * record's strand.
 */
function alleleFrequencies(raw: unknown): Record<string, Record<string, number>> | undefined {
  if (typeof raw !== 'object' || raw === null) return;
  const byAllele = Object.entries(raw).flatMap(([allele, populations]) => {
    if (typeof populations !== 'object' || populations === null || Array.isArray(populations))
      return [];
    const numeric = Object.entries(populations).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number',
    );
    return numeric.length > 0 ? [[allele, Object.fromEntries(numeric)] as const] : [];
  });
  return byAllele.length > 0 ? Object.fromEntries(byAllele) : undefined;
}
