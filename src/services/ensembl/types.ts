/**
 * @fileoverview Ensembl REST API response types confirmed against live API payloads.
 * @module services/ensembl/types
 */

import type { McpError } from '@cyanheads/mcp-ts-core/errors';

// --- Raw upstream types (fields optional unless guaranteed present) ---

export type RawGeneRecord = {
  id: string;
  canonical_transcript?: string;
  Parent?: string;
  display_name?: string;
  description?: string;
  biotype?: string;
  species?: string;
  seq_region_name?: string;
  start?: number;
  end?: number;
  strand?: number;
  assembly_name?: string;
  Transcript?: RawTranscriptSummary[];
  is_canonical?: number;
  version?: number | null;
  object_type?: string;
  logic_name?: string;
  db_type?: string;
  source?: string;
};

export type RawTranscriptSummary = {
  id: string;
  MANE?: Array<{ type?: string; refseq_match?: string }>;
  display_name?: string;
  biotype?: string;
  is_canonical?: number;
  start?: number;
  end?: number;
  strand?: number;
  length?: number;
  Parent?: string;
  object_type?: string;
  version?: number | null;
};

export type RawTranscriptRecord = {
  id: string;
  display_name?: string;
  biotype?: string;
  is_canonical?: number;
  start?: number;
  end?: number;
  strand?: number;
  length?: number;
  Parent?: string;
  species?: string;
  seq_region_name?: string;
  assembly_name?: string;
  Exon?: Array<{ id: string; start: number; end: number; strand: number }>;
  object_type?: string;
  db_type?: string;
  source?: string;
  version?: number | null;
};

/**
 * The fields a `/lookup/id` record carries whatever it holds: its type (`Gene`, `Transcript`,
 * `Translation`, `Exon`), and in `Parent` a transcript's gene or a translation's transcript.
 * Gene and Exon records carry no `Parent`.
 */
export type RawLookupObject = {
  id: string;
  object_type?: string;
  Parent?: string;
};

export type RawSequenceRecord = {
  id: string;
  seq: string;
  molecule?: string;
  desc?: string | null;
  version?: number | null;
  query?: string;
};

export type RawOverlapFeature = {
  id?: string;
  external_name?: string;
  biotype?: string;
  feature_type?: string;
  seq_region_name?: string;
  start?: number;
  end?: number;
  strand?: number;
  assembly_name?: string;
  description?: string;
  consequence_type?: string;
  clinical_significance?: string[];
  /** A variation's alleles, reference first. */
  alleles?: string[];
  /** A variation's database (dbSNP, ClinVar); other row types name their annotation source here. */
  source?: string;
  /** An exon's transcript (ENST…), or a transcript's gene (ENSG…). */
  Parent?: string;
  /** 1-based position of an exon within its parent transcript. */
  rank?: number;
  /** 1 when a transcript is its gene's canonical transcript, else 0. */
  is_canonical?: number;
  /** A transcript's tags (MANE_Select, Ensembl_canonical, gencode_basic, …). */
  tag?: string[];
  /** A transcript's support level as Ensembl writes it (`1`, `1 (assigned to previous version 8)`). */
  transcript_support_level?: string;
  /** A gene's canonical transcript as `<id>.<version>`, the version empty when there is none. */
  canonical_transcript?: string;
};

/**
 * `/info/assembly/:species` — only the fields read here. `assembly_name` is the
 * patch-level identifier (GRCh38.p14); `default_coord_system_version` is the plain
 * assembly name (GRCh38) that per-feature `assembly_name` values carry.
 */
export type RawAssemblyInfo = {
  assembly_name?: string;
  default_coord_system_version?: string;
  /** Every assembly Ensembl maps the species' coordinates from (GRCh38, GRCh37, NCBI36, …). */
  coord_system_versions?: string[];
  /**
   * Reference top-level regions (chromosomes, unplaced scaffolds) of the default assembly,
   * whatever `coord_system_version` asks; patch and haplotype regions are absent.
   */
  top_level_region?: Array<{ name?: string }>;
};

/**
 * The assembly names a species' coordinates can be given on: the default and every
 * `coord_system_versions` entry, as Ensembl spells them.
 */
export type AssemblyNames = {
  defaultName: string;
  versions: readonly string[];
};

/**
 * One aligned piece of a region on another assembly, from `/map/:species/:from/:region/:to`.
 * An insertion keeps start = end + 1 on both sides.
 */
export type MappedSegment = {
  /** The part of the requested region this piece covers, on the requested assembly. */
  original: { start: number; end: number };
  /** Where that part lies on the target assembly; strand -1 when it lies reversed. */
  mapped: { chromosome: string; start: number; end: number; strand: 1 | -1 };
};

/**
 * `/info/assembly/:species/:region` (with or without `?synonyms=1`) — region
 * length, assembly name, and synonym names resolved by Ensembl.
 */
export type RawRegionInfo = {
  assembly_name?: string;
  length?: number;
  synonyms?: Array<{ dbname?: string; name?: string }>;
};

export type RawVepTranscriptConsequence = {
  variant_allele?: string;
  canonical?: number;
  mane_select?: string;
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

export type RawVepRecord = {
  input?: string;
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

export type RawHomologyEntry = {
  id: string;
  species?: string;
  type?: string;
  perc_id?: number;
  perc_pos?: number;
  taxonomy_level?: string;
  target?: {
    id?: string;
    protein_id?: string;
    species?: string;
    perc_id?: number;
    perc_pos?: number;
  };
};

export type RawHomologyResponse = {
  data?: Array<{
    id: string;
    homologies?: RawHomologyEntry[];
  }>;
};

export type RawXrefEntry = {
  dbname?: string;
  db_display_name?: string;
  primary_id?: string;
  display_id?: string;
  description?: string;
  info_type?: string;
  info_text?: string;
  linkage_types?: string[];
  synonyms?: string[];
  version?: string;
};

/** `/xrefs/symbol/:species/:symbol` row — an Ensembl object an external name maps to. */
export type RawXrefSymbolEntry = {
  id: string;
  type?: string;
};

export type RawSpeciesInfo = {
  name?: string;
  display_name?: string;
  common_name?: string;
  taxon_id?: string;
  assembly?: string;
  division?: string;
  groups?: string[];
  aliases?: string[];
  accession?: string;
  strain?: string;
  release?: number | null;
};

export type RawSpeciesResponse = {
  species?: RawSpeciesInfo[];
};

// --- Ensembl API error envelope ---

export type EnsemblErrorEnvelope = {
  error: string;
};

// --- Normalized domain types ---

export type GeneRecord = {
  id: string;
  version?: number;
  canonicalTranscript?: string;
  parentGeneId?: string;
  species?: string;
  displayName?: string;
  description?: string;
  biotype?: string;
  chromosome?: string;
  start?: number;
  end?: number;
  strand?: number;
  assemblyName?: string;
  transcripts?: TranscriptSummary[];
};

/**
 * Outcome of resolving a symbol that `/lookup/symbol` missed through
 * `/xrefs/symbol`: one gene, several unrelated genes, nothing, or no answer —
 * Ensembl stayed unavailable (or timed out) through every retry of a request
 * the symbol needed, carried as that request's error.
 */
export type AliasResolution =
  | { kind: 'gene'; gene: GeneRecord }
  | { kind: 'ambiguous'; candidates: GeneRecord[] }
  | { kind: 'none' }
  | { kind: 'unavailable'; error: McpError };

/**
 * What a species' reference regions show of its mitochondrion: the region named as one; none
 * so named, which is not the same as none at all (Plasmodium's is Pf3D7_MIT_v3); or unknown,
 * when the regions could not be read or the assembly is not the default, for which Ensembl
 * lists none.
 */
export type SpeciesMitochondrion =
  { kind: 'named'; name: string } | { kind: 'none_named' } | { kind: 'unknown' };

/**
 * Whether Ensembl resolves an `M`/`chrM` spelling to the species' mitochondrion; when it
 * does not, what the species' reference regions show of it.
 */
export type MitochondrionAliasCheck =
  { resolves: true } | { resolves: false; mitochondrion: SpeciesMitochondrion };

/**
 * Length and assembly name of one sequence region from `/info/assembly/:species/:region`.
 */
export type RegionInfo = {
  length: number;
  assemblyName?: string;
};

/** One candidate source gene returned when a homology symbol lookup is ambiguous. */
export type HomologyAmbiguousCandidate = {
  id: string;
  displayName?: string;
};

export type TranscriptSummary = {
  id: string;
  version?: number;
  maneSelect?: string;
  displayName?: string;
  biotype?: string;
  isCanonical: boolean;
  start?: number;
  end?: number;
  strand?: number;
  lengthInBp?: number;
};

export type TranscriptRecord = {
  id: string;
  version?: number;
  parentGeneId?: string;
  displayName?: string;
  biotype?: string;
  isCanonical: boolean;
  species?: string;
  chromosome?: string;
  start?: number;
  end?: number;
  strand?: number;
  assemblyName?: string;
  lengthInBp?: number;
};

/**
 * What a typed lookup found when Ensembl holds the stable ID as another kind of record than
 * the one asked for: its `object_type` as Ensembl names it, and its parent when Ensembl names
 * one (a transcript's gene, a translation's transcript).
 */
export type OtherObject = {
  kind: 'other';
  objectType: string;
  parentId?: string;
};

/**
 * Ensembl's archive record of a retired stable ID (`POST /archive/id` with `is_current` empty):
 * its object type (`Gene`, `Transcript`, `Translation`, `Exon`), the last release that held it,
 * the ID with its last version (`latest`, echoed in the letter case the ID was sent in), and
 * the IDs Ensembl's ID mapping proposes in its place, which are of the same object type, with
 * their 0-1 scores, empty when it records none.
 */
export type RetiredId = {
  objectType: string;
  lastRelease: number;
  latest: string;
  possibleReplacements: Array<{ id: string; score: number }>;
};

export type SequenceRecord = {
  id: string;
  version?: number;
  type: string;
  seq: string;
  length: number;
  /**
   * Molecule Ensembl returned (`dna` or `protein`). It can differ from the requested
   * `type`: a protein ID answers every type with its protein.
   */
  molecule?: string;
  description?: string;
};

/** Ensembl's repeat masking: `soft` lowercases repeats, `hard` replaces them with N. */
export type RepeatMask = 'soft' | 'hard';

/** Request options for `/sequence/region`; each is sent as given. */
export type RegionSequenceOptions = {
  /** Bases added on the region's 5' side; 0 or absent adds none. */
  expand5prime?: number;
  /** Bases added on the region's 3' side; 0 or absent adds none. */
  expand3prime?: number;
  mask?: RepeatMask;
  /** Assembly the coordinates are on, sent as `coord_system_version`; absent for the default. */
  assembly?: string;
};

/** Request options for `/sequence/id`. */
export type IdSequenceOptions = {
  /** Bases added on the feature's 5' side, sent for genomic sequence only; 0 or absent adds none. */
  expand5prime?: number;
  /** Bases added on the feature's 3' side, sent for genomic sequence only; 0 or absent adds none. */
  expand3prime?: number;
  /**
   * Repeat masking, or `features` (sent as `mask_feature=1`): a transcript's introns (genomic)
   * or UTRs (cdna) lowercase. Ensembl takes one mode per request, so one field carries both
   * kinds. Sent as given.
   */
  mask?: RepeatMask | 'features';
};

export type OverlapFeature = {
  id?: string;
  name?: string;
  featureType: string;
  biotype?: string;
  chromosome: string;
  start: number;
  end: number;
  strand?: number;
  /** Assembly the coordinates are on (e.g. GRCh38). Absent on regulatory features. */
  assemblyName?: string;
  description?: string;
  consequenceType?: string;
  clinicalSignificance?: string[];
  /**
   * Parent transcript stable ID (ENST…) for exon features. The same exon ID
   * appears once per parent transcript it belongs to, so this is the
   * discriminator that explains repeated exon rows in a region query.
   */
  parentId?: string;
  /** 1-based rank of an exon within its parent transcript. */
  rank?: number;
  /** Gene stable ID a transcript feature belongs to. */
  parentGeneId?: string;
  /** Whether a transcript feature is its gene's canonical transcript. */
  isCanonical?: boolean;
  /** A transcript feature's tags (MANE_Select, Ensembl_canonical, gencode_basic, …). */
  tags?: string[];
  /** A transcript feature's support level, as Ensembl writes it. */
  transcriptSupportLevel?: string;
  /** A gene feature's canonical transcript, as `ensembl_lookup_gene` names it. */
  canonicalTranscript?: string;
  /** A variation feature's alleles, reference first. */
  alleles?: string[];
  /** A variation feature's database (dbSNP, ClinVar, HGMD-PUBLIC). */
  source?: string;
};

export type VepConsequence = {
  variantAllele?: string;
  canonical?: boolean;
  maneSelect?: string;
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

export type VepRecord = {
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

export type HomologyEntry = {
  targetId: string;
  targetProteinId?: string;
  targetSymbol?: string;
  targetSpecies?: string;
  type?: string;
  percId?: number;
  percPos?: number;
  taxonomyLevel?: string;
};

/**
 * Homology lookup result. `resolvedQueryId` is the Ensembl stable gene ID the
 * upstream response matched the query to (from the `data[].id` entry) — present
 * for both symbol- and ID-mode queries, absent only when the response carries no
 * data entry. Lets the tool surface a stable, chainable `queryId` even when the
 * caller queried by symbol.
 */
export type HomologyResult = {
  homologs: HomologyEntry[];
  resolvedQueryId?: string;
  /**
   * Set when the homologs come from Ensembl's pan-taxonomic comparison rather than the
   * comparison Ensembl runs for the source species, which did not hold the target.
   */
  comparison?: 'pan_homology';
};

/** One entry of `/info/compara/species_sets/{method}`: the species a comparison holds. */
export type RawSpeciesSet = {
  species_set?: string[];
};

export type XrefEntry = {
  dbname?: string;
  dbDisplayName?: string;
  primaryId?: string;
  displayId?: string;
  description?: string;
  infoType?: string;
  infoText?: string;
  linkageTypes?: string[];
};

/** One row of `/info/external_dbs/:species`. */
export type RawExternalDb = {
  name?: string;
  display_name?: string | null;
  description?: string | null;
  release?: string | null;
};

/**
 * How a `dbname` an xref filter matched nothing for compares with Ensembl's external database
 * names: an internal name itself (any case), one internal name by normalized internal or display
 * name, several such names, or none, with up to 10 internal names whose normalized name or
 * display name contains it and how many contain it in all.
 */
export type ExternalDbMatch =
  | { kind: 'exact'; name: string }
  | { kind: 'mapped'; name: string }
  | { kind: 'ambiguous'; names: string[] }
  | { kind: 'unknown'; containing: string[]; containingCount: number };

export type SpeciesInfo = {
  name: string;
  displayName?: string;
  commonName?: string;
  taxonId?: string;
  assembly?: string;
  division?: string;
  release?: number;
};
