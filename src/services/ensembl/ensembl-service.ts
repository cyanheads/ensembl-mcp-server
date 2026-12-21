/**
 * @fileoverview Ensembl REST API service — HTTP client, rate-limit-aware retry,
 * error normalization, and typed methods per endpoint family.
 * @module services/ensembl/ensembl-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { type RetryAttempt, requestContextService, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { RETRY_HINT, UNKNOWN_SPECIES } from './error-patterns.js';
import type {
  AliasResolution,
  AssemblyNames,
  EnsemblErrorEnvelope,
  ExternalDbMatch,
  GeneRecord,
  HomologyAmbiguousCandidate,
  HomologyEntry,
  HomologyResult,
  IdSequenceOptions,
  MappedSegment,
  MitochondrionAliasCheck,
  OtherObject,
  OverlapFeature,
  RawAssemblyInfo,
  RawExternalDb,
  RawGeneRecord,
  RawHomologyResponse,
  RawLookupObject,
  RawOverlapFeature,
  RawRegionInfo,
  RawSequenceRecord,
  RawSpeciesResponse,
  RawSpeciesSet,
  RawTranscriptRecord,
  RawVepRecord,
  RawXrefEntry,
  RawXrefSymbolEntry,
  RegionInfo,
  RegionSequenceOptions,
  RetiredId,
  SequenceRecord,
  SpeciesInfo,
  SpeciesMitochondrion,
  TranscriptRecord,
  VepRecord,
  XrefEntry,
} from './types.js';

// --- Upstream request bounds ---

/**
 * Bound on one Ensembl request attempt — response headers and the full body read
 * together. Sized above the slowest successful response measured against
 * rest.ensembl.org; docs/design.md records the measurements.
 */
export const ENSEMBL_ATTEMPT_TIMEOUT_MS = 180_000;

/**
 * Bound on one tool call as a whole: every upstream request it makes, with every
 * attempt and retry backoff. Leaves room after one full-length attempt for a
 * retry of a fast failure.
 */
export const ENSEMBL_CALL_DEADLINE_MS = 240_000;

// --- Response classification ---

/** Ensembl's error text when its REST server cannot reach the backing database. */
const DATABASE_OUTAGE = /could not connect to database|DBI connect/i;

/**
 * The location Perl appends to an uncaught `die` ("… at /path/Module.pm line 121."):
 * the request crashed inside Ensembl's own code rather than being rejected.
 */
const PERL_DIE_LOCATION = / at \/\S+ line \d+/;

/** Ensembl's answer for a sequence-region name a species does not resolve. */
const NO_SLICE = /^No slice found for location/i;

/**
 * How `/map` refuses a sequence-region name the requested assembly does not list, quoted:
 * `'No slice found for chr7 on coord_system chromosome and assembly GRCh37'`. Matched as a
 * prefix, as Ensembl words it.
 */
const MAP_NO_SLICE = "'No slice found for ";

/**
 * How Ensembl's homology endpoints open their answer when `target_species` names no genome
 * in the comparison Ensembl runs for the source species. Matched as a prefix of the whole
 * message: Ensembl's wording, never this service's.
 */
const GENOMEDB_MISS = "Could not find a GenomeDB named '";

/**
 * Ensembl's refusal of `/lookup/id?expand=1` for a Translation or Exon, sent before any record:
 * the type is learned from the unexpanded record. Matched as a prefix, as Ensembl words it.
 */
const EXPAND_REFUSED = 'Expand option only available for Genes and Transcripts';

/** The species Ensembl's pan-taxonomic comparison holds, across every division. */
const PAN_HOMOLOGY_SPECIES_PATH = '/info/compara/species_sets/PROTEIN_TREES?compara=pan_homology';

/**
 * Homolog name lookup through `POST /lookup/id`. Ensembl's answer time grows with the species
 * a request spans: 25 HBB orthologue IDs across 21 species took 2.6-9.9 s in one request and
 * 1.6 s as five 5-ID requests in parallel; 25 human IDs took 0.4 s. Three requests at a time
 * stay under Ensembl's 15 requests per second even at the fastest 5-ID answer measured (223 ms).
 */
const SYMBOL_LOOKUP_CHUNK = 5;
const SYMBOL_LOOKUP_CONCURRENCY = 3;

/**
 * Budget for one best-effort secondary read (homolog names, the stable-ID archive, the external
 * database list), across every request it makes, inside the call's remaining deadline.
 */
export const SECONDARY_READ_BUDGET_MS = 10_000;

/**
 * Species whose `/info/external_dbs` list a `dbname` is checked against. Ensembl's lists are
 * per species, and human's holds every entry of the lists measured across all five divisions.
 */
const EXTERNAL_DBS_PATH = '/info/external_dbs/homo_sapiens';

/** Most internal names an unrecognized `dbname` lists among those containing it. */
const EXTERNAL_DB_SUGGESTIONS_MAX = 10;

/** Maximum entries kept in the process-level region-info cache (LRU eviction). */
export const REGION_INFO_CACHE_MAX = 2_000;

/** Ensembl's answer when `/lookup/symbol` has no gene with that current name. */
const DIRECT_SYMBOL_MISS = /No valid lookup found for symbol/i;

/**
 * Worded to match no tool's input-error regex (`parse`, `invalid`, `malformed`,
 * `not found`, `species`, `unrecognized`, `no valid lookup`).
 */
const UNEXPECTED_SHAPE_MESSAGE = 'Ensembl API returned an unexpected response shape.';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function unexpectedShape(expected: string): McpError {
  return serviceUnavailable(UNEXPECTED_SHAPE_MESSAGE, { expected });
}

function assertPlainObject(value: unknown, expected: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw unexpectedShape(expected);
  return value;
}

function assertArray<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw unexpectedShape('array');
  return value as T[];
}

function assertLookupRecord<T extends { id: string }>(value: unknown): T {
  const obj = assertPlainObject(value, 'lookup_record');
  if (typeof obj.id !== 'string' || obj.id.length === 0) throw unexpectedShape('lookup_record');
  return obj as T;
}

function assertLookupMap<T extends { id: string }>(value: unknown): Record<string, T | null> {
  const obj = assertPlainObject(value, 'lookup_map');
  for (const entry of Object.values(obj)) {
    if (entry === null) continue;
    if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id.length === 0) {
      throw unexpectedShape('lookup_map');
    }
  }
  return obj as Record<string, T | null>;
}

function assertSequenceRecord(value: unknown): RawSequenceRecord {
  const obj = assertPlainObject(value, 'sequence_record');
  if (typeof obj.id !== 'string' || obj.id.length === 0 || typeof obj.seq !== 'string') {
    throw unexpectedShape('sequence_record');
  }
  return obj as RawSequenceRecord;
}

function assertHomologyResponse(value: unknown): RawHomologyResponse {
  const obj = assertPlainObject(value, 'homology_response');
  if (!Array.isArray(obj.data)) throw unexpectedShape('homology_response');
  return obj as RawHomologyResponse;
}

function assertSpeciesResponse(value: unknown): RawSpeciesResponse {
  const obj = assertPlainObject(value, 'species_response');
  if (!Array.isArray(obj.species)) throw unexpectedShape('species_response');
  return obj as RawSpeciesResponse;
}

function assertRegionSynonyms(value: unknown): RawRegionInfo {
  const obj = assertPlainObject(value, 'region_synonyms');
  if (!Array.isArray(obj.synonyms)) throw unexpectedShape('region_synonyms');
  return obj as RawRegionInfo;
}

function parseRegionInfo(value: unknown): RegionInfo | undefined {
  if (!isPlainObject(value)) return undefined;
  if (typeof value.length !== 'number' || !Number.isInteger(value.length) || value.length <= 0) {
    return undefined;
  }
  const assemblyName =
    typeof value.assembly_name === 'string' && value.assembly_name
      ? value.assembly_name
      : undefined;
  return { length: value.length, ...(assemblyName && { assemblyName }) };
}

/**
 * Region-info cache key: one sequence region on one assembly. The default assembly's key
 * carries none, as it did before other assemblies were read.
 */
function regionInfoKey(species: string, regionName: string, assembly: string | undefined): string {
  const base = `${species.toLowerCase()}\u0000${regionName}`;
  return assembly === undefined ? base : `${base}\u0000${assembly}`;
}

/** The query parameter naming a non-default assembly; none for the default. */
function coordSystemParams(assembly: string | undefined): string[] {
  return assembly === undefined ? [] : [`coord_system_version=${encodeURIComponent(assembly)}`];
}

function parseMapCoords(value: unknown): MappedSegment['mapped'] | undefined {
  if (!isPlainObject(value)) return undefined;
  const { seq_region_name: chromosome, start, end, strand } = value;
  if (typeof chromosome !== 'string' || !chromosome) return undefined;
  if (!safeInteger(start) || !safeInteger(end) || (strand !== 1 && strand !== -1)) return undefined;
  return { chromosome, start, end, strand };
}

/** `/map`'s segments; a body that is not a `mappings` list throws {@link unexpectedShape}. */
function parseMapSegments(value: unknown): MappedSegment[] {
  const { mappings } = assertPlainObject(value, 'map_response');
  if (!Array.isArray(mappings)) throw unexpectedShape('map_response');
  return mappings.map((mapping: unknown) => {
    const original = isPlainObject(mapping) ? parseMapCoords(mapping.original) : undefined;
    const mapped = isPlainObject(mapping) ? parseMapCoords(mapping.mapped) : undefined;
    if (!original || !mapped) throw unexpectedShape('map_response');
    return { original: { start: original.start, end: original.end }, mapped };
  });
}

function isDirectSymbolMiss(err: unknown): boolean {
  if (!(err instanceof McpError)) return false;
  if (err.code === JsonRpcErrorCode.NotFound) return true;
  return err.code === JsonRpcErrorCode.ValidationError && DIRECT_SYMBOL_MISS.test(err.message);
}

/**
 * Waits on a load other calls may share, for one call: the load's answer, or a rejection
 * once this call is cancelled or `remainingMs` passes. Leaving early stops nothing; the
 * load's owner decides that.
 */
function awaitShared<T>(load: Promise<T>, signal: AbortSignal, remainingMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = () => settle(() => reject(signal.reason));
    const timer = setTimeout(
      () =>
        settle(() =>
          reject(
            timeout(`Ensembl request exceeded its ${ENSEMBL_CALL_DEADLINE_MS}ms call deadline.`, {
              deadlineMs: ENSEMBL_CALL_DEADLINE_MS,
            }),
          ),
        ),
      Math.max(0, remainingMs),
    );
    load.then(
      (value) => settle(() => resolve(value)),
      (err: unknown) => settle(() => reject(err)),
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

// --- Names ---

/**
 * An Ensembl stable ID with a trailing version (ENSG00000139618.19), or an LRG transcript or
 * translation ID with one (LRG_1t1.1, LRG_1p1.1: an LRG gene's canonical_transcript carries
 * it). Ensembl's stable-ID endpoints answer a versioned ID as not found, even its current
 * version, and `/homology/id` answers it with an empty list, so the version is dropped before
 * every stable-ID request. An ID whose suffix is part of the ID (AT3G52430.1) never matches.
 * Anchored, each branch opening on its own literal, with every quantified run followed by a
 * disjoint class, so matching is linear in the input.
 */
const VERSIONED_STABLE_ID = /^(ENS[A-Z]*\d{11}|LRG_\d+[tp]\d+)\.\d+$/i;

/** The ID without its version when it is a versioned stable ID; otherwise unchanged. */
function unversioned(id: string): string {
  return id.replace(VERSIONED_STABLE_ID, '$1');
}

/**
 * A sequence-region name or synonym that names a mitochondrion: MT, Mt, Mito, MtDNA, M,
 * chrM, mitochondrion_genome. Anchored literal alternatives, so linear in the input.
 */
const MITOCHONDRION_NAME = /^(?:(?:chr)?(?:m|mt|mito|mtdna)|mitochondri(?:on|al)(?:_genome)?)$/i;

/**
 * Turns an Ensembl response body into the parsed payload or a classified error.
 * Ensembl answers every caught exception with an `{ error }` envelope, usually on
 * HTTP 400 whether the cause was the request or its own backend, so the message
 * decides first and the status only for messages no pattern recognizes. Input
 * errors keep Ensembl's message unchanged: the tools map them by its text.
 */
function parseEnsemblBody<T>(status: number, text: string, check: RequestOptions['check']): T {
  if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
    throw serviceUnavailable(
      'Ensembl API returned HTML instead of JSON — service may be degraded.',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Worded to match no tool's input-error pattern ("parse", "invalid", "malformed").
    throw serviceUnavailable('Ensembl API returned a response that is not JSON.', { status });
  }

  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'error' in parsed &&
    typeof (parsed as EnsemblErrorEnvelope).error === 'string'
  ) {
    const msg = (parsed as EnsemblErrorEnvelope).error;
    /**
     * VEP's BaseRunner compares its own configuration with its database. A Perl
     * source location can follow this diagnostic, so classify it before a generic die.
     */
    if (
      check === 'vep' &&
      msg.includes('Assembly version specified by --assembly (') &&
      msg.includes(') and assembly version in coord_system table (') &&
      msg.includes(') do not match')
    ) {
      throw serviceUnavailable(
        'The assembly configured by Ensembl VEP disagrees with its database.',
        {
          status,
          reason: 'vep_assembly_mismatch',
          recovery: { hint: RETRY_HINT },
        },
        { cause: new Error(msg) },
      );
    }
    if (DATABASE_OUTAGE.test(msg)) {
      // Ensembl's text carries its database DSN and server paths: it rides `cause`
      // into the log, never the message or data a caller sees.
      throw serviceUnavailable(
        'Ensembl is temporarily unavailable: its REST server lost its database connection.',
        {
          status,
          recovery: {
            hint: 'Retry the call in a minute or two. This is an Ensembl outage, not a problem with the request.',
          },
        },
        { cause: new Error(msg) },
      );
    }
    if (PERL_DIE_LOCATION.test(msg)) {
      // The text names Ensembl's server paths; like an outage's, it stays in the log.
      throw serviceUnavailable(
        'Ensembl hit an internal error answering this request.',
        { status },
        { cause: new Error(msg) },
      );
    }
    /**
     * These reads gate the main request. Only a recognized species or region
     * rejection establishes anything about the input, even on HTTP 400 or 404.
     */
    if (
      (status === 400 || status === 404) &&
      check !== undefined &&
      check !== 'vep' &&
      !UNKNOWN_SPECIES.test(msg) &&
      !(check === 'alias' && NO_SLICE.test(msg)) &&
      !(check === 'map' && msg.toLowerCase().includes('no slice found'))
    ) {
      throw serviceUnavailable(
        'Ensembl could not complete the required assembly check.',
        {
          status,
          reason: 'assembly_check_failed',
          recovery: { hint: RETRY_HINT },
        },
        { cause: new Error(msg) },
      );
    }
    if (/not found|not exist|does not exist|no stable id/i.test(msg)) {
      throw notFound(msg);
    }
    if (/invalid|unrecognized|malformed|bad request/i.test(msg)) {
      throw validationError(msg);
    }
    if (status === 404) throw notFound(msg);
    if (status >= 500) {
      throw serviceUnavailable(
        `Ensembl API returned HTTP ${status}.`,
        { status },
        { cause: new Error(msg) },
      );
    }
    throw validationError(msg);
  }

  if (status < 200 || status > 299) {
    throw serviceUnavailable(`Ensembl API returned HTTP ${status}.`, { status });
  }

  return parsed as T;
}

// --- Normalizers ---

/**
 * A gene's `canonical_transcript` as an ID that chains. Ensembl builds it as `<id>.<version>`
 * and leaves the version empty for transcripts without one (`FBtr0084360.`, `AT2G18790.1.`),
 * so that trailing dot is dropped.
 */
function canonicalTranscriptId(raw: string | undefined): string | undefined {
  return raw?.endsWith('.') ? raw.slice(0, -1) : raw;
}

function normalizeGene(raw: RawGeneRecord): GeneRecord {
  const desc = raw.description?.split('[')[0]?.trim();
  const canonical = canonicalTranscriptId(raw.canonical_transcript);
  return {
    id: raw.id,
    ...(safeInteger(raw.version) && { version: raw.version }),
    ...(canonical && { canonicalTranscript: canonical }),
    ...(raw.object_type === 'Transcript' && raw.Parent && { parentGeneId: raw.Parent }),
    ...(raw.species && { species: raw.species }),
    ...(raw.display_name && { displayName: raw.display_name }),
    ...(desc ? { description: desc } : {}),
    ...(raw.biotype && { biotype: raw.biotype }),
    ...(raw.seq_region_name && { chromosome: raw.seq_region_name }),
    ...(typeof raw.start === 'number' && { start: raw.start }),
    ...(typeof raw.end === 'number' && { end: raw.end }),
    ...(typeof raw.strand === 'number' && { strand: raw.strand }),
    ...(raw.assembly_name && { assemblyName: raw.assembly_name }),
    ...(raw.Transcript && {
      transcripts: raw.Transcript.map((t) => {
        const maneSelect = t.MANE?.find((entry) => entry.type === 'MANE_Select')?.refseq_match;
        return {
          id: t.id,
          ...(safeInteger(t.version) && { version: t.version }),
          ...(maneSelect && { maneSelect }),
          ...(t.display_name && { displayName: t.display_name }),
          ...(t.biotype && { biotype: t.biotype }),
          isCanonical: t.is_canonical === 1,
          ...(typeof t.start === 'number' && { start: t.start }),
          ...(typeof t.end === 'number' && { end: t.end }),
          ...(typeof t.strand === 'number' && { strand: t.strand }),
          ...(typeof t.length === 'number' && { lengthInBp: t.length }),
        };
      }),
    }),
  };
}

function normalizeTranscript(raw: RawTranscriptRecord): TranscriptRecord {
  return {
    id: raw.id,
    ...(safeInteger(raw.version) && { version: raw.version }),
    ...(raw.Parent && { parentGeneId: raw.Parent }),
    ...(raw.display_name && { displayName: raw.display_name }),
    ...(raw.biotype && { biotype: raw.biotype }),
    isCanonical: raw.is_canonical === 1,
    ...(raw.species && { species: raw.species }),
    ...(raw.seq_region_name && { chromosome: raw.seq_region_name }),
    ...(typeof raw.start === 'number' && { start: raw.start }),
    ...(typeof raw.end === 'number' && { end: raw.end }),
    ...(typeof raw.strand === 'number' && { strand: raw.strand }),
    ...(raw.assembly_name && { assemblyName: raw.assembly_name }),
    ...(typeof raw.length === 'number' && { lengthInBp: raw.length }),
  };
}

/** A transcript stable ID's record, or the other object type Ensembl holds under the ID. */
export type TranscriptLookup = { kind: 'transcript'; transcript: TranscriptRecord } | OtherObject;

/** A `/lookup/id` answer read as {@link TranscriptLookup}: its `object_type` decides. */
function readTranscriptLookup(value: unknown): TranscriptLookup {
  const raw = assertLookupRecord<RawTranscriptRecord>(value);
  return (
    otherObject(raw, 'Transcript') ?? { kind: 'transcript', transcript: normalizeTranscript(raw) }
  );
}

/**
 * The record's type and parent when Ensembl names a type outside `expected`; undefined for
 * an expected type and for a record that names none, which reads as the expected kind.
 */
function otherObject(raw: RawLookupObject, ...expected: string[]): OtherObject | undefined {
  if (!raw.object_type || expected.includes(raw.object_type)) return undefined;
  return {
    kind: 'other',
    objectType: raw.object_type,
    ...(raw.Parent && { parentId: raw.Parent }),
  };
}

function normalizeSequence(raw: RawSequenceRecord, type: string): SequenceRecord {
  return {
    id: raw.id,
    ...(safeInteger(raw.version) && { version: raw.version }),
    type,
    seq: raw.seq,
    length: raw.seq.length,
    ...(raw.molecule && { molecule: raw.molecule }),
    ...(raw.desc && { description: raw.desc }),
  };
}

function normalizeOverlapFeature(raw: RawOverlapFeature): OverlapFeature {
  const canonical = canonicalTranscriptId(raw.canonical_transcript);
  return {
    ...(raw.id && { id: raw.id }),
    ...(raw.external_name && { name: raw.external_name }),
    featureType: raw.feature_type ?? 'unknown',
    ...(raw.biotype && { biotype: raw.biotype }),
    chromosome: raw.seq_region_name ?? '',
    start: raw.start ?? 0,
    end: raw.end ?? 0,
    ...(typeof raw.strand === 'number' && { strand: raw.strand }),
    ...(raw.assembly_name && { assemblyName: raw.assembly_name }),
    ...(raw.description && { description: raw.description }),
    ...(raw.consequence_type && { consequenceType: raw.consequence_type }),
    ...(raw.clinical_significance?.length && {
      clinicalSignificance: raw.clinical_significance,
    }),
    // Parent + rank are exon-specific here: an exon's Parent is its transcript.
    // Other overlap types reuse `Parent` with different semantics (a transcript's
    // Parent is its gene), so scope these to exons to avoid mislabeling other modes.
    ...(raw.feature_type === 'exon' && raw.Parent && { parentId: raw.Parent }),
    ...(raw.feature_type === 'exon' && typeof raw.rank === 'number' && { rank: raw.rank }),
    ...(raw.feature_type === 'transcript' && raw.Parent && { parentGeneId: raw.Parent }),
    ...(typeof raw.is_canonical === 'number' && { isCanonical: raw.is_canonical === 1 }),
    ...(raw.tag?.length && { tags: raw.tag }),
    ...(raw.transcript_support_level && {
      transcriptSupportLevel: raw.transcript_support_level,
    }),
    ...(canonical && { canonicalTranscript: canonical }),
    ...(raw.alleles?.length && { alleles: raw.alleles }),
    // Every row type carries `source`, but only a variation's names a database (dbSNP,
    // ClinVar); the others name the annotation that built them (havana, Ensembl).
    ...(raw.feature_type === 'variation' && raw.source && { source: raw.source }),
  };
}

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

function normalizeVep(raw: RawVepRecord): VepRecord {
  return {
    ...(raw.allele_string && { alleleString: raw.allele_string }),
    ...(typeof raw.strand === 'number' && { strand: raw.strand }),
    ...(raw.input && { input: raw.input }),
    ...(raw.seq_region_name && { chromosome: raw.seq_region_name }),
    ...(typeof raw.start === 'number' && { start: raw.start }),
    ...(typeof raw.end === 'number' && { end: raw.end }),
    ...(raw.assembly_name && { assemblyName: raw.assembly_name }),
    ...(raw.most_severe_consequence && {
      mostSevereConsequence: raw.most_severe_consequence,
    }),
    transcriptConsequences: (raw.transcript_consequences ?? []).map((tc) => ({
      ...(tc.variant_allele && { variantAllele: tc.variant_allele }),
      ...(typeof tc.canonical === 'number' && { canonical: tc.canonical === 1 }),
      ...(tc.mane_select && { maneSelect: tc.mane_select }),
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
      return {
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

type RawHomologyDataEntry = NonNullable<RawHomologyResponse['data']>[number];

function normalizeHomologyEntry(dataEntry: RawHomologyDataEntry | undefined): HomologyResult {
  const homologs: HomologyEntry[] = (dataEntry?.homologies ?? []).map((h) => ({
    targetId: h.target?.id ?? h.id,
    ...(h.target?.protein_id && { targetProteinId: h.target.protein_id }),
    ...(h.target?.species
      ? { targetSpecies: h.target.species }
      : h.species
        ? { targetSpecies: h.species }
        : {}),
    ...(h.type && { type: h.type }),
    ...(typeof (h.target?.perc_id ?? h.perc_id) === 'number' && {
      percId: h.target?.perc_id ?? h.perc_id,
    }),
    ...(typeof (h.target?.perc_pos ?? h.perc_pos) === 'number' && {
      percPos: h.target?.perc_pos ?? h.perc_pos,
    }),
    ...(h.taxonomy_level && { taxonomyLevel: h.taxonomy_level }),
  }));
  // dataEntry.id is the Ensembl stable gene ID the query resolved to — surface it
  // so symbol-mode callers get a chainable stable ID, not the echoed symbol.
  return {
    homologs,
    ...(dataEntry?.id && { resolvedQueryId: dataEntry.id }),
  };
}

function normalizeHomology(raw: RawHomologyResponse, sourceId: string): HomologyResult {
  const dataEntry = raw.data?.find((d) => d.id === sourceId) ?? raw.data?.[0];
  return normalizeHomologyEntry(dataEntry);
}

function normalizeXref(raw: RawXrefEntry): XrefEntry {
  return {
    ...(raw.dbname && { dbname: raw.dbname }),
    ...(raw.db_display_name && { dbDisplayName: raw.db_display_name }),
    ...(raw.primary_id && { primaryId: raw.primary_id }),
    ...(raw.display_id && { displayId: raw.display_id }),
    ...(raw.description && { description: raw.description }),
    ...(raw.info_type && { infoType: raw.info_type }),
    ...(raw.info_text && { infoText: raw.info_text }),
    ...(raw.linkage_types?.length ? { linkageTypes: raw.linkage_types } : {}),
  };
}

/** The entries of a `POST /archive/id` answer, which is `null` when it knows none of the IDs. */
function parseArchiveEntries(value: unknown): Record<string, unknown>[] {
  if (value === null) return [];
  return assertArray<unknown>(value).map((entry) => assertPlainObject(entry, 'archive_entry'));
}

/**
 * The record of an archive entry that marks its ID retired (`is_current` empty); undefined for a
 * current ID, or for an entry missing a field the record states, rather than a partial record.
 */
function parseRetiredEntry(entry: Record<string, unknown>): RetiredId | undefined {
  const {
    is_current: isCurrent,
    type: objectType,
    latest,
    release,
    possible_replacement: replacements,
  } = entry;
  if (isCurrent !== '') return undefined;
  const lastRelease =
    typeof release === 'string' || typeof release === 'number' ? Number(release) : Number.NaN;
  if (
    typeof objectType !== 'string' ||
    !objectType ||
    typeof latest !== 'string' ||
    !latest ||
    !Number.isSafeInteger(lastRelease) ||
    lastRelease <= 0 ||
    !Array.isArray(replacements)
  ) {
    return undefined;
  }
  const possibleReplacements: RetiredId['possibleReplacements'] = [];
  for (const replacement of replacements) {
    if (
      !isPlainObject(replacement) ||
      typeof replacement.stable_id !== 'string' ||
      !replacement.stable_id ||
      typeof replacement.score !== 'number' ||
      !Number.isFinite(replacement.score)
    ) {
      return undefined;
    }
    possibleReplacements.push({ id: replacement.stable_id, score: replacement.score });
  }
  return { objectType, lastRelease, latest, possibleReplacements };
}

/**
 * Lowercase letters and digits only: how a `dbname` meets Ensembl's names, so `Uniprot SWISSPROT`
 * and the display name `UniProtKB/Swiss-Prot` both reach `Uniprot/SWISSPROT`. One character class
 * with no quantifier, so linear in the input.
 */
function normalizeDbName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** One distinct internal name and display name pair of the external database list. */
interface ExternalDbName {
  lowerName: string;
  name: string;
  normalizedDisplayName: string;
  normalizedName: string;
}

/**
 * The distinct name pairs of an `/info/external_dbs` answer. Rows repeat per release (`PFAM`
 * seven times), so pairs are kept once. An answer listing no database is malformed: every
 * species has some.
 */
function parseExternalDbs(value: unknown): ExternalDbName[] {
  const pairs = new Map<string, ExternalDbName>();
  for (const row of assertArray<unknown>(value)) {
    const { name, display_name: displayName } = assertPlainObject(
      row,
      'external_db',
    ) as RawExternalDb;
    if (typeof name !== 'string' || !name) throw unexpectedShape('external_db');
    const display = typeof displayName === 'string' ? displayName : '';
    pairs.set(JSON.stringify([name, display]), {
      name,
      lowerName: name.toLowerCase(),
      normalizedName: normalizeDbName(name),
      normalizedDisplayName: normalizeDbName(display),
    });
  }
  if (pairs.size === 0) throw unexpectedShape('external_dbs');
  return [...pairs.values()];
}

/** Matches `dbname` against the external database list, in the order {@link ExternalDbMatch} states. */
function matchExternalDb(dbname: string, dbs: readonly ExternalDbName[]): ExternalDbMatch {
  const lower = dbname.toLowerCase();
  const exact = dbs.find((db) => db.lowerName === lower);
  if (exact) return { kind: 'exact', name: exact.name };
  const query = normalizeDbName(dbname);
  // Nothing left to compare (a dbname of punctuation alone) matches nothing.
  if (!query) return { kind: 'unknown', containing: [], containingCount: 0 };
  const namesWhere = (test: (normalized: string) => boolean) =>
    [
      ...new Set(
        dbs
          .filter((db) => test(db.normalizedName) || test(db.normalizedDisplayName))
          .map((db) => db.name),
      ),
    ].sort();
  const matched = namesWhere((normalized) => normalized === query);
  const [only] = matched;
  if (only !== undefined && matched.length === 1) return { kind: 'mapped', name: only };
  if (matched.length > 1) return { kind: 'ambiguous', names: matched };
  const containing = namesWhere((normalized) => normalized.includes(query));
  return {
    kind: 'unknown',
    containing: containing.slice(0, EXTERNAL_DB_SUGGESTIONS_MAX),
    containingCount: containing.length,
  };
}

function normalizeSpecies(raw: RawSpeciesResponse): SpeciesInfo[] {
  return (raw.species ?? []).map((s) => ({
    name: s.name ?? '',
    ...(s.display_name && { displayName: s.display_name }),
    ...(s.common_name && { commonName: s.common_name }),
    ...(s.taxon_id && { taxonId: s.taxon_id }),
    ...(s.assembly && { assembly: s.assembly }),
    ...(s.division && { division: s.division }),
    ...(safeInteger(s.release) && { release: s.release }),
  }));
}

// --- Service ---

/** Most `/xrefs/symbol` requests in flight at once while resolving a batch's misses. */
const XREF_CONCURRENCY = 4;

interface RequestOptions {
  body?: unknown;
  check?: 'assembly' | 'alias' | 'map' | 'vep';
  method?: 'GET' | 'POST';
}

/** One species' `/info/assembly/:species` answer, as far as it carries each field. */
interface AssemblyInfo {
  defaultName?: string;
  topLevelRegions: Set<string>;
  versions: readonly string[];
}

/** A region `mapRegion` aligns: 1-based coordinates, start = end + 1 for an insertion point. */
export interface RegionToMap {
  chromosome: string;
  end: number | string;
  start: number | string;
}

/** A species read shared by concurrent calls; `stop` aborts it once no call waits on it. */
interface PanHomologyLoad {
  species: Promise<ReadonlySet<string>>;
  stop: AbortController;
  waiters: number;
}

/**
 * Per-ID outcome of `lookupGenesBatch`: a Gene or Transcript record, another Ensembl object
 * type (`Translation`, `Exon`, etc.), absent from Ensembl (with the archive's record when
 * Ensembl retired the ID), or `unavailable` when Ensembl omitted the ID from an expanded batch
 * and the unexpanded type check failed.
 */
export type BatchIdLookupEntry =
  | { kind: 'gene'; gene: GeneRecord }
  | OtherObject
  | { kind: 'not_found'; retired?: RetiredId }
  | { kind: 'unavailable'; error: McpError };

export class EnsemblService {
  private readonly baseUrl: string;
  /**
   * Default assembly, assembly versions, and reference top-level region names
   * (chromosomes and unplaced scaffolds, never patch or haplotype regions) per species.
   * The endpoint's assembly can only change with a restart under a different
   * ENSEMBL_BASE_URL, so an answer is kept for the process lifetime; failed and
   * malformed answers are never stored.
   */
  private readonly assemblies = new Map<string, AssemblyInfo>();
  /**
   * Per species, `M`/`chrM` spelling, and assembly, whether Ensembl resolves the name to
   * the mitochondrion, kept for the process lifetime on the same grounds.
   */
  private readonly mitochondrionAliases = new Map<string, boolean>();
  /**
   * Length and assembly per `(species.toLowerCase(), regionName, assembly)`, bounded to
   * {@link REGION_INFO_CACHE_MAX} entries with LRU eviction; failures are never cached.
   */
  private readonly regionInfo = new Map<string, RegionInfo>();
  /**
   * When each tool call's first upstream request started, keyed by the call's
   * Context: every later request of the call spends the same
   * {@link ENSEMBL_CALL_DEADLINE_MS} budget.
   */
  private readonly callStarts = new WeakMap<Context, number>();
  /**
   * The species in Ensembl's pan-taxonomic comparison, lowercased, kept for the process
   * lifetime on the same grounds as assemblies once a read succeeds.
   */
  private panHomologySpecies: ReadonlySet<string> | undefined;
  /** The pan-taxonomic species read in flight, shared by every call waiting on it. */
  private panHomologyLoad: PanHomologyLoad | undefined;
  /**
   * Ensembl's external database names, kept for the process lifetime on the same grounds as
   * assemblies once a read succeeds; a failed read is never kept.
   */
  private externalDbs: readonly ExternalDbName[] | undefined;

  constructor(_config: AppConfig, _storage: StorageService) {
    this.baseUrl = getServerConfig().baseUrl;
  }

  // --- Core fetch ---

  /**
   * One request attempt. It aborts on the first of three clocks: its own
   * {@link ENSEMBL_ATTEMPT_TIMEOUT_MS} timer, the call deadline, and the caller's
   * cancellation — the last two arrive together on `attempt.signal`. The timer
   * stays armed through the body read, so a response that sends its headers and
   * then stalls is bounded too.
   */
  private async fetchJson<T>(
    path: string,
    ctx: Context,
    options: RequestOptions | undefined,
    attempt: RetryAttempt,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const method = options?.method ?? 'GET';
    const timer = new AbortController();
    const timerId = setTimeout(
      () =>
        timer.abort(
          new DOMException(
            `Ensembl request timed out after ${ENSEMBL_ATTEMPT_TIMEOUT_MS}ms.`,
            'TimeoutError',
          ),
        ),
      ENSEMBL_ATTEMPT_TIMEOUT_MS,
    );

    ctx.log.debug('Ensembl request', { url, method });

    try {
      const response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        ...(options?.body !== undefined && { body: JSON.stringify(options.body) }),
        signal: AbortSignal.any([attempt.signal, timer.signal]),
      });

      if (response.status === 429) {
        const retryAfter = response.headers.get('Retry-After');
        throw serviceUnavailable(
          `Ensembl rate limit exceeded.${retryAfter ? ` Retry after ${retryAfter}s.` : ''}`,
          { retryAfter: retryAfter ? Number(retryAfter) : undefined },
        );
      }

      return parseEnsemblBody<T>(response.status, await response.text(), options?.check);
    } catch (err) {
      // A deadline expiry or a caller cancellation propagates as thrown, so withRetry
      // can tell them apart; only this attempt's own timer becomes a (retryable) Timeout.
      if (err instanceof McpError || attempt.signal.aborted) throw err;
      if (timer.signal.aborted) {
        throw timeout(
          `Ensembl did not respond within ${ENSEMBL_ATTEMPT_TIMEOUT_MS / 1000}s.`,
          { timeoutMs: ENSEMBL_ATTEMPT_TIMEOUT_MS },
          { cause: err },
        );
      }
      // A transport failure (refused, reset, DNS) names the upstream host: it rides
      // `cause` into the log and the caller gets a retryable error without it.
      throw serviceUnavailable('Ensembl could not be reached.', undefined, { cause: err });
    } finally {
      clearTimeout(timerId);
    }
  }

  // --- withRetry wrapper ---

  private async fetchWithRetry<T>(
    path: string,
    ctx: Context,
    options?: RequestOptions,
  ): Promise<T> {
    const callStart = this.callStarts.get(ctx) ?? Date.now();
    this.callStarts.set(ctx, callStart);
    const reqCtx = requestContextService.createRequestContext({
      operation: `EnsemblService.fetch:${path.split('?')[0]}`,
      parentContext: ctx,
    });
    try {
      return await withRetry((attempt) => this.fetchJson<T>(path, ctx, options, attempt), {
        // A fixed label, not the path: a path echoes caller input the tools' message
        // patterns could misread as an input error. It rides the log context instead.
        operation: 'Ensembl request',
        context: reqCtx,
        baseDelayMs: 1000,
        signal: ctx.signal,
        deadlineMs: Math.max(1, callStart + ENSEMBL_CALL_DEADLINE_MS - Date.now()),
      });
    } catch (err) {
      // withRetry reports the share of the budget this request was given; the caller
      // is told the call's own deadline.
      if (err instanceof McpError && err.data?.reason === 'retry_deadline_exceeded') {
        const attempts = Number(err.data.retryAttempts);
        throw timeout(
          `Ensembl request exceeded its ${ENSEMBL_CALL_DEADLINE_MS}ms retry deadline after ` +
            `${attempts} attempt${attempts > 1 ? 's' : ''}.`,
          {
            reason: 'retry_deadline_exceeded',
            deadlineMs: ENSEMBL_CALL_DEADLINE_MS,
            elapsedMs: Date.now() - callStart,
            retryAttempts: attempts,
          },
          { cause: err },
        );
      }
      throw err;
    }
  }

  /**
   * A best-effort read beside a call's primary answer, which never depends on it: one attempt
   * of `read`, no retries, every request it makes sharing {@link SECONDARY_READ_BUDGET_MS}
   * capped by the call's remaining deadline, on `attempt.signal` (that budget plus the caller's
   * cancellation). Any failure — transport, error envelope, timeout, or a body `read` rejects as
   * malformed — logs and resolves `undefined`, and so does a call whose deadline is already
   * spent, sending nothing. Both log at `logLevel`: `warning` by default, so an outage of the
   * read shows at the default log level; `debug` for a read whose failure is routine (homolog
   * names, whose budget runs out on wide answers). Caller cancellation propagates and logs
   * nothing. Nothing is cached here: a caller keeps only a value it received, so a failed read
   * is never kept.
   */
  private async readSecondary<T>(
    operation: string,
    ctx: Context,
    read: (attempt: RetryAttempt) => Promise<T>,
    logLevel: 'warning' | 'debug' = 'warning',
  ): Promise<T | undefined> {
    ctx.signal.throwIfAborted();
    const callStart = this.callStarts.get(ctx) ?? Date.now();
    this.callStarts.set(ctx, callStart);
    const budget = Math.min(
      SECONDARY_READ_BUDGET_MS,
      callStart + ENSEMBL_CALL_DEADLINE_MS - Date.now(),
    );
    if (budget <= 0) {
      ctx.log[logLevel](`${operation} skipped: call deadline exhausted`);
      return undefined;
    }
    try {
      return await withRetry(read, {
        operation,
        signal: ctx.signal,
        deadlineMs: budget,
        maxRetries: 0,
      });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      ctx.log[logLevel](`${operation} failed`, {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  // --- Stable-ID archive ---

  /**
   * The archive's record of each retired ID in `ids`, keyed by the ID as given, from one
   * `POST /archive/id` of the distinct IDs without their versions (the archive, like every
   * stable-ID endpoint, misses a versioned ID), read through {@link readSecondary}. Ensembl
   * takes at most 1,000 IDs a request; every caller sends at most 20. An ID the archive omits
   * (unknown, or outside the vertebrate archive) or holds as current gets no entry, and a
   * failed or malformed read answers an empty map. The POST serves single IDs too: Ensembl's
   * `GET /archive/id` crashes on a non-vertebrate ID instead of omitting it.
   */
  async getRetiredIds(ids: string[], ctx: Context): Promise<Map<string, RetiredId>> {
    const keys = [...new Set(ids.map(unversioned))];
    const entries = await this.readSecondary(
      'Ensembl stable-ID archive read',
      ctx,
      async (attempt) =>
        parseArchiveEntries(
          await this.fetchJson<unknown>(
            '/archive/id',
            ctx,
            { method: 'POST', body: { id: keys } },
            attempt,
          ),
        ),
    );
    const byKey = new Map<string, RetiredId>();
    for (const entry of entries ?? []) {
      const record = parseRetiredEntry(entry);
      // Ensembl echoes each ID as sent, so the key it was sent under finds it.
      if (record && typeof entry.id === 'string') byKey.set(entry.id, record);
    }
    const retired = new Map<string, RetiredId>();
    for (const id of ids) {
      const record = byKey.get(unversioned(id));
      if (record) retired.set(id, record);
    }
    return retired;
  }

  /**
   * Rethrows `err`. A not-found answer for the stable ID `id` first gains `data.retired`, the
   * archive's record, when Ensembl retired the ID; its message and other data stay.
   */
  private async rethrowRetired(id: string, err: unknown, ctx: Context): Promise<never> {
    if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
      const retired = (await this.getRetiredIds([id], ctx)).get(id);
      if (retired) throw notFound(err.message, { ...err.data, retired }, { cause: err });
    }
    throw err;
  }

  // --- Gene lookup ---

  async lookupGene(
    symbol: string,
    species: string,
    expandTranscripts: boolean,
    ctx: Context,
  ): Promise<GeneRecord> {
    const expand = expandTranscripts ? '?expand=1&mane=1' : '';
    const path = `/lookup/symbol/${encodeURIComponent(species)}/${encodeURIComponent(symbol)}${expand}`;
    const raw = assertLookupRecord<RawGeneRecord>(await this.fetchWithRetry<unknown>(path, ctx));
    return normalizeGene(raw);
  }

  private async lookupIdAsGene(
    id: string,
    expandTranscripts: boolean,
    expected: readonly string[],
    ctx: Context,
  ): Promise<{ kind: 'gene'; gene: GeneRecord } | OtherObject> {
    const path = `/lookup/id/${encodeURIComponent(unversioned(id))}`;
    let raw: RawGeneRecord;
    try {
      raw = assertLookupRecord<RawGeneRecord>(
        await this.fetchWithRetry<unknown>(
          expandTranscripts ? `${path}?expand=1&mane=1` : path,
          ctx,
        ),
      );
    } catch (err) {
      if (
        !expandTranscripts ||
        !(err instanceof McpError) ||
        !err.message.startsWith(EXPAND_REFUSED)
      ) {
        return this.rethrowRetired(id, err, ctx);
      }
      const other = otherObject(
        assertLookupRecord<RawLookupObject>(await this.fetchWithRetry<unknown>(path, ctx)),
        ...expected,
      );
      if (!other) throw err;
      return other;
    }
    return otherObject(raw, ...expected) ?? { kind: 'gene', gene: normalizeGene(raw) };
  }

  /**
   * The Gene or Transcript record for a stable ID, or what Ensembl holds under it instead.
   * Records omitting `object_type` read as a gene record. When `expandTranscripts` is true
   * and Ensembl refuses expansion for a Translation or Exon, one unexpanded request learns
   * its type (the refusal stands if it names none). A not-found ID Ensembl retired fails with
   * the archive's record as `data.retired`, as every stable-ID method here does.
   */
  lookupGeneById(
    id: string,
    expandTranscripts: boolean,
    ctx: Context,
  ): Promise<{ kind: 'gene'; gene: GeneRecord } | OtherObject> {
    return this.lookupIdAsGene(id, expandTranscripts, ['Gene', 'Transcript'], ctx);
  }

  /**
   * The expanded gene record for a stable ID that names a gene, or what Ensembl holds under it
   * instead. One request answers a gene or a transcript; Ensembl refuses to expand a translation
   * or exon, and one unexpanded request then names its type (the refusal stands if it names
   * none). `lookupGeneById` accepts both Gene and Transcript; `lookupGeneOnly` accepts only Gene.
   */
  lookupGeneOnly(
    id: string,
    ctx: Context,
  ): Promise<{ kind: 'gene'; gene: GeneRecord } | OtherObject> {
    return this.lookupIdAsGene(id, true, ['Gene'], ctx);
  }

  /**
   * One `POST /lookup/id` for every ID, each sent once and unversioned, classifying each
   * submitted ID into a Gene/Transcript record, another Ensembl `object_type`, or `not_found`.
   * When `expandTranscripts` is true, Ensembl coerces non-expandable IDs (`Translation`, `Exon`)
   * to `null` alongside missing IDs; one unexpanded `POST /lookup/id` on only those `null`/absent
   * keys separates `OtherObject` from `not_found`. If that secondary check fails with a
   * non-cancellation error, already-resolved genes stay and the unresolved IDs report `unavailable`.
   * Every `not_found` ID then goes to one {@link getRetiredIds} read, and a retired one carries
   * the archive's record.
   */
  async lookupGenesBatch(
    ids: string[],
    expandTranscripts: boolean,
    ctx: Context,
  ): Promise<Map<string, BatchIdLookupEntry>> {
    const uniqueKeys = [...new Set(ids.map(unversioned))];
    if (uniqueKeys.length === 0) return new Map();

    const body: Record<string, unknown> = { ids: uniqueKeys };
    if (expandTranscripts) body.expand = 1;
    const path = `/lookup/id${expandTranscripts ? '?expand=1&mane=1' : ''}`;
    const raw = assertLookupMap<RawGeneRecord>(
      await this.fetchWithRetry<unknown>(path, ctx, {
        method: 'POST',
        body,
      }),
    );

    let unexpanded: Record<string, RawGeneRecord | null> | undefined;
    let typeCheckError: McpError | undefined;
    if (expandTranscripts) {
      const missingKeys = uniqueKeys.filter((key) => !Object.hasOwn(raw, key) || !raw[key]);
      if (missingKeys.length > 0) {
        try {
          unexpanded = assertLookupMap<RawGeneRecord>(
            await this.fetchWithRetry<unknown>('/lookup/id', ctx, {
              method: 'POST',
              body: { ids: missingKeys },
            }),
          );
        } catch (err) {
          if (
            ctx.signal.aborted ||
            (err instanceof Error && err.name === 'AbortError') ||
            (err instanceof McpError && err.code === JsonRpcErrorCode.RequestCancelled)
          ) {
            throw err;
          }
          typeCheckError =
            err instanceof McpError
              ? err
              : serviceUnavailable(err instanceof Error ? err.message : String(err));
        }
      }
    }

    const toEntry = (record: RawGeneRecord): BatchIdLookupEntry =>
      otherObject(record, 'Gene', 'Transcript') ?? { kind: 'gene', gene: normalizeGene(record) };

    const result = new Map<string, BatchIdLookupEntry>();
    for (const id of ids) {
      // Own keys only: a caller's ID such as "constructor" must not read the prototype.
      const key = unversioned(id);
      const record =
        (Object.hasOwn(raw, key) ? raw[key] : null) ??
        (unexpanded && Object.hasOwn(unexpanded, key) ? unexpanded[key] : null);
      if (record) {
        result.set(id, toEntry(record));
      } else if (typeCheckError) {
        result.set(id, { kind: 'unavailable', error: typeCheckError });
      } else {
        result.set(id, { kind: 'not_found' });
      }
    }

    const missing = ids.filter((id) => result.get(id)?.kind === 'not_found');
    if (missing.length > 0) {
      for (const [id, retired] of await this.getRetiredIds(missing, ctx)) {
        result.set(id, { kind: 'not_found', retired });
      }
    }
    return result;
  }

  async lookupSymbolsBatch(
    symbols: string[],
    species: string,
    expandTranscripts: boolean,
    ctx: Context,
  ): Promise<Map<string, GeneRecord>> {
    const body: Record<string, unknown> = { symbols };
    if (expandTranscripts) body.expand = 1;
    const raw = assertLookupMap<RawGeneRecord>(
      await this.fetchWithRetry<unknown>(
        `/lookup/symbol/${encodeURIComponent(species)}${expandTranscripts ? '?expand=1&mane=1' : ''}`,
        ctx,
        { method: 'POST', body },
      ),
    );
    const result = new Map<string, GeneRecord>();
    for (const [k, v] of Object.entries(raw)) {
      if (v) result.set(k, normalizeGene(v));
    }
    return result;
  }

  // --- Alias resolution ---

  /**
   * Gene stable IDs a synonym, former symbol, or other external name maps to in
   * one species. LRG records are dropped: each mirrors an Ensembl gene locus.
   * Sorted, since Ensembl's own order varies between identical requests. A name
   * the endpoint cannot address — Ensembl decodes a `/` before routing and answers
   * 404 — maps to no gene.
   */
  async getGeneIdsBySymbol(symbol: string, species: string, ctx: Context): Promise<string[]> {
    const path = `/xrefs/symbol/${encodeURIComponent(species)}/${encodeURIComponent(symbol)}?object_type=gene`;
    const raw = await this.fetchWithRetry<unknown>(path, ctx).catch((err: unknown) => {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) return [];
      throw err;
    });
    const entries = assertArray<RawXrefSymbolEntry>(raw);
    return [
      ...new Set(entries.map((r) => r.id).filter((id) => id && !id.startsWith('LRG_'))),
    ].sort();
  }

  private setRegionInfoCache(key: string, info: RegionInfo): void {
    if (this.regionInfo.has(key)) {
      this.regionInfo.delete(key);
    } else if (this.regionInfo.size >= REGION_INFO_CACHE_MAX) {
      const oldest = this.regionInfo.keys().next().value;
      if (oldest !== undefined) this.regionInfo.delete(oldest);
    }
    this.regionInfo.set(key, info);
  }

  /**
   * Length and optional assembly name for one sequence region from
   * `/info/assembly/:species/:region`, on `assembly` when given (sent as
   * `coord_system_version`) and the species' default otherwise, cached per
   * `(species, regionName, assembly)` up to {@link REGION_INFO_CACHE_MAX} entries (LRU).
   * A side read through {@link readSecondary}: a failed or malformed read answers
   * `undefined` and is not cached; caller cancellation propagates.
   */
  async getRegionInfo(
    species: string,
    regionName: string,
    ctx: Context,
    assembly?: string,
  ): Promise<RegionInfo | undefined> {
    ctx.signal.throwIfAborted();
    const key = regionInfoKey(species, regionName, assembly);
    const cached = this.regionInfo.get(key);
    if (cached) {
      this.regionInfo.delete(key);
      this.regionInfo.set(key, cached);
      return cached;
    }

    const params = coordSystemParams(assembly);
    const path = `/info/assembly/${encodeURIComponent(species)}/${encodeURIComponent(regionName)}${params.length > 0 ? `?${params.join('&')}` : ''}`;
    const info = await this.readSecondary('Ensembl region info lookup', ctx, async (attempt) => {
      const parsed = parseRegionInfo(await this.fetchJson<unknown>(path, ctx, undefined, attempt));
      if (!parsed) throw unexpectedShape('region_info');
      return parsed;
    });
    if (info) this.setRegionInfoCache(key, info);
    return info;
  }

  /**
   * Best-effort species lookup for any stable ID (Gene, Transcript, Translation, Exon) via
   * `/lookup/id/:id`, for the optional flank-padding check. A side read through
   * {@link readSecondary}: a failed or malformed read answers `undefined`, so it never
   * starves the primary sequence call; caller cancellation propagates.
   */
  lookupSpeciesById(id: string, ctx: Context): Promise<string | undefined> {
    const path = `/lookup/id/${encodeURIComponent(unversioned(id))}`;
    return this.readSecondary('Ensembl species lookup by ID', ctx, async (attempt) => {
      const raw = await this.fetchJson<unknown>(path, ctx, undefined, attempt);
      if (isPlainObject(raw) && typeof raw.species === 'string' && raw.species.length > 0) {
        return raw.species;
      }
      throw unexpectedShape('lookup_record');
    });
  }

  /**
   * Whether Ensembl resolves `name`, an `M` or `chrM` spelling, to the species'
   * mitochondrion on `assembly` (the default when absent). It answers these names per
   * species, spelling, and assembly: the mitochondrion in Drosophila, an unrelated scaffold
   * or contig in human, mouse, and C. elegans (a different one between calls), or no region
   * at all. `/info/assembly` resolves a name as the sequence and overlap endpoints do; the
   * region it lands on is the mitochondrion when one of its synonyms names one. A verdict is
   * kept for the process lifetime, and a resolving response seeds the {@link getRegionInfo}
   * cache for that assembly from the `length` and `assembly_name` already present. On the
   * default assembly, a failing name also carries what the species' reference regions show
   * of its mitochondrion: the region named as one, or that none is — a lookup that degrades
   * to unknown, as does an answer listing no region at all. Ensembl lists reference regions
   * for the default assembly only, so on another assembly that lookup is not made and the
   * mitochondrion stays unknown.
   */
  async checkMitochondrionAlias(
    species: string,
    name: string,
    ctx: Context,
    assembly?: string,
  ): Promise<MitochondrionAliasCheck> {
    const key = `${species}\u0000${name}${assembly === undefined ? '' : `\u0000${assembly}`}`;
    let resolves = this.mitochondrionAliases.get(key);
    if (resolves === undefined) {
      try {
        const params = ['synonyms=1', ...coordSystemParams(assembly)].join('&');
        const raw = assertRegionSynonyms(
          await this.fetchWithRetry<unknown>(
            `/info/assembly/${encodeURIComponent(species)}/${encodeURIComponent(name)}?${params}`,
            ctx,
            { check: 'alias' },
          ),
        );
        resolves = (raw.synonyms ?? []).some((s) => MITOCHONDRION_NAME.test(s?.name ?? ''));
        if (resolves) {
          const info = parseRegionInfo(raw);
          if (info) this.setRegionInfoCache(regionInfoKey(species, name, assembly), info);
        }
      } catch (err) {
        if (err instanceof McpError && NO_SLICE.test(err.message)) {
          resolves = false;
        } else {
          throw err;
        }
      }
      this.mitochondrionAliases.set(key, resolves);
    }
    if (resolves) return { resolves };
    if (assembly !== undefined) return { resolves: false, mitochondrion: { kind: 'unknown' } };

    const mitochondrion = await this.getReferenceRegions(species, ctx).then(
      (regions): SpeciesMitochondrion => {
        if (regions.size === 0) return { kind: 'unknown' };
        const named = [...regions].find((region) => MITOCHONDRION_NAME.test(region));
        return named === undefined ? { kind: 'none_named' } : { kind: 'named', name: named };
      },
      (err: unknown): SpeciesMitochondrion => {
        if (ctx.signal.aborted) throw err;
        ctx.log.warning('Reference region lookup failed', {
          species,
          error: err instanceof Error ? err.message : String(err),
        });
        return { kind: 'unknown' };
      },
    );
    return { resolves: false, mitochondrion };
  }

  /**
   * Resolve symbols `/lookup/symbol` missed through `/xrefs/symbol`: at most
   * XREF_CONCURRENCY xref requests in flight, one `POST /lookup/id` for every
   * candidate, and — only when a symbol still maps to several genes — the
   * species' reference regions, which drop patch and haplotype copies unless
   * that would drop them all; regions that cannot be read leave every candidate
   * in place. With `verifySpeciesFirst`, the first symbol's xref request runs
   * alone, so an unrecognized species fails once rather than once per symbol.
   *
   * A request Ensembl leaves unanswered through every retry marks only the symbols
   * that needed it `unavailable`; the rest still resolve. An unanswered species check
   * proves nothing about the species, so the remaining requests run and an unknown
   * species fails them. Any other failure, and a cancellation, fails the resolution.
   */
  async resolveSymbolAliases(
    symbols: string[],
    species: string,
    expandTranscripts: boolean,
    ctx: Context,
    verifySpeciesFirst = false,
  ): Promise<Map<string, AliasResolution>> {
    const unanswered = (err: unknown): err is McpError =>
      !ctx.signal.aborted &&
      err instanceof McpError &&
      (err.code === JsonRpcErrorCode.ServiceUnavailable || err.code === JsonRpcErrorCode.Timeout);

    const idsBySymbol = new Map<string, string[]>();
    const unavailable = new Map<string, McpError>();
    const pending = [...symbols];
    const resolveNext = async (symbol: string) => {
      try {
        idsBySymbol.set(symbol, await this.getGeneIdsBySymbol(symbol, species, ctx));
      } catch (err) {
        if (!unanswered(err)) throw err;
        unavailable.set(symbol, err);
      }
    };
    const first = verifySpeciesFirst ? pending.shift() : undefined;
    if (first !== undefined) await resolveNext(first);
    const worker = async () => {
      for (let symbol = pending.shift(); symbol !== undefined; symbol = pending.shift()) {
        await resolveNext(symbol).catch((err: unknown) => {
          // One failure fails the whole resolution: the other workers start nothing more.
          pending.length = 0;
          throw err;
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(XREF_CONCURRENCY, pending.length) }, worker));

    const candidateIds = [...new Set([...idsBySymbol.values()].flat())];
    let genes = new Map<string, BatchIdLookupEntry>();
    if (candidateIds.length > 0) {
      try {
        genes = await this.lookupGenesBatch(candidateIds, expandTranscripts, ctx);
      } catch (err) {
        if (!unanswered(err)) throw err;
        for (const [symbol, ids] of idsBySymbol) {
          if (ids.length > 0) unavailable.set(symbol, err);
        }
      }
    }

    // Read at most once per call. The filter only narrows candidates that are already
    // a truthful answer, so a failed read skips it rather than failing the call.
    let referenceRegions: Promise<Set<string>> | undefined;
    const readReferenceRegions = () =>
      (referenceRegions ??= this.getReferenceRegions(species, ctx).catch((err: unknown) => {
        if (ctx.signal.aborted) throw err;
        ctx.log.warning('Reference region lookup failed', {
          species,
          error: err instanceof Error ? err.message : String(err),
        });
        return new Set<string>();
      }));

    const result = new Map<string, AliasResolution>();
    for (const symbol of symbols) {
      const error = unavailable.get(symbol);
      if (error) {
        result.set(symbol, { kind: 'unavailable', error });
        continue;
      }
      const candidateEntries = (idsBySymbol.get(symbol) ?? []).map((id) => genes.get(id));
      const unavailableEntry = candidateEntries.find(
        (entry): entry is Extract<BatchIdLookupEntry, { kind: 'unavailable' }> =>
          entry?.kind === 'unavailable',
      );
      if (unavailableEntry) {
        result.set(symbol, { kind: 'unavailable', error: unavailableEntry.error });
        continue;
      }
      let matches = candidateEntries.flatMap((entry) =>
        entry?.kind === 'gene' ? [entry.gene] : [],
      );
      if (matches.length > 1) {
        const regions = await readReferenceRegions();
        const onReference = matches.filter((gene) => regions.has(gene.chromosome ?? ''));
        if (onReference.length > 0) matches = onReference;
      }
      const [only] = matches;
      result.set(
        symbol,
        matches.length > 1
          ? { kind: 'ambiguous', candidates: matches }
          : only
            ? { kind: 'gene', gene: only }
            : { kind: 'none' },
      );
    }
    return result;
  }

  // --- Transcript lookup ---

  /**
   * The transcript record for a stable ID that names a transcript, or what Ensembl holds under
   * it instead: `/lookup/id` answers gene, translation, and exon IDs too, and some IDs are
   * shared across types (AT1G01010.1 names a transcript and its translation), so the record's
   * `object_type` decides, never the ID's form. With `sideRead`, the lookup only informs another
   * request: it goes through {@link readSecondary}, answering `undefined` when that read fails,
   * and a not-found ID gains no archive record.
   */
  lookupTranscript(id: string, ctx: Context): Promise<TranscriptLookup>;
  lookupTranscript(
    id: string,
    ctx: Context,
    options: { sideRead: true },
  ): Promise<TranscriptLookup | undefined>;
  async lookupTranscript(
    id: string,
    ctx: Context,
    options?: { sideRead: true },
  ): Promise<TranscriptLookup | undefined> {
    const path = `/lookup/id/${encodeURIComponent(unversioned(id))}`;
    if (options?.sideRead) {
      return this.readSecondary('Ensembl transcript check', ctx, async (attempt) =>
        readTranscriptLookup(await this.fetchJson<unknown>(path, ctx, undefined, attempt)),
      );
    }
    return readTranscriptLookup(
      await this.fetchWithRetry<unknown>(path, ctx).catch((err: unknown) =>
        this.rethrowRetired(id, err, ctx),
      ),
    );
  }

  // --- Sequence ---

  async getSequenceById(
    id: string,
    type: string,
    options: IdSequenceOptions,
    ctx: Context,
  ): Promise<SequenceRecord> {
    const { expand5prime = 0, expand3prime = 0, mask } = options;
    const params = [`type=${encodeURIComponent(type)}`];
    // Ensembl only honors expansion when type=genomic; it is meaningless for
    // cdna/cds/protein, so gate the params to avoid sending them where the API ignores them.
    if (type === 'genomic') {
      if (expand5prime > 0) params.push(`expand_5prime=${expand5prime}`);
      if (expand3prime > 0) params.push(`expand_3prime=${expand3prime}`);
    }
    if (mask === 'features') params.push('mask_feature=1');
    else if (mask) params.push(`mask=${mask}`);
    const path = `/sequence/id/${encodeURIComponent(unversioned(id))}?${params.join('&')}`;
    const raw = assertSequenceRecord(
      await this.fetchWithRetry<unknown>(path, ctx).catch((err: unknown) =>
        this.rethrowRetired(id, err, ctx),
      ),
    );
    return normalizeSequence(raw, type);
  }

  async getSequenceByRegion(
    species: string,
    region: string,
    options: RegionSequenceOptions,
    ctx: Context,
  ): Promise<SequenceRecord> {
    const { expand5prime = 0, expand3prime = 0, mask, assembly } = options;
    let path = `/sequence/region/${encodeURIComponent(species)}/${encodeURIComponent(region)}`;
    const params: string[] = [];
    if (expand5prime > 0) params.push(`expand_5prime=${expand5prime}`);
    if (expand3prime > 0) params.push(`expand_3prime=${expand3prime}`);
    if (mask) params.push(`mask=${mask}`);
    params.push(...coordSystemParams(assembly));
    if (params.length > 0) path += `?${params.join('&')}`;
    const raw = assertSequenceRecord(await this.fetchWithRetry<unknown>(path, ctx));
    return normalizeSequence(raw, 'genomic');
  }

  // --- Overlap/region ---

  /**
   * Features overlapping a region, on `assembly` when given (sent as `coord_system_version`:
   * Ensembl places its current gene models on that assembly) and the default otherwise.
   */
  async queryRegion(
    species: string,
    region: string,
    features: string[],
    biotype: string | undefined,
    ctx: Context,
    assembly?: string,
  ): Promise<OverlapFeature[]> {
    const featureParams = features.map((f) => `feature=${encodeURIComponent(f)}`).join('&');
    let path = `/overlap/region/${encodeURIComponent(species)}/${encodeURIComponent(region)}?${featureParams}`;
    if (biotype) path += `&biotype=${encodeURIComponent(biotype)}`;
    for (const param of coordSystemParams(assembly)) path += `&${param}`;
    const raw = assertArray<RawOverlapFeature>(await this.fetchWithRetry<unknown>(path, ctx));
    return raw.map(normalizeOverlapFeature);
  }

  // --- Assembly ---

  /**
   * A species' `/info/assembly/:species` answer, read once per process. An answer that names
   * no default assembly or lists no top-level region is malformed (every species has both),
   * so it is used for this call but not kept.
   */
  private async getAssemblyInfo(
    species: string,
    ctx: Context,
    options?: { check: 'assembly' },
  ): Promise<AssemblyInfo> {
    const cached = this.assemblies.get(species);
    if (cached) return cached;
    const raw = assertPlainObject(
      await this.fetchWithRetry<unknown>(
        `/info/assembly/${encodeURIComponent(species)}`,
        ctx,
        options,
      ),
      'assembly_object',
    ) as RawAssemblyInfo;
    const defaultName =
      typeof raw.default_coord_system_version === 'string' && raw.default_coord_system_version
        ? raw.default_coord_system_version
        : undefined;
    const versions = Array.isArray(raw.coord_system_versions)
      ? raw.coord_system_versions.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [];
    const topLevelRegions = new Set(
      (Array.isArray(raw.top_level_region) ? raw.top_level_region : []).flatMap((region) =>
        typeof region?.name === 'string' && region.name ? [region.name] : [],
      ),
    );
    const info: AssemblyInfo = { ...(defaultName && { defaultName }), versions, topLevelRegions };
    if (defaultName && topLevelRegions.size > 0) this.assemblies.set(species, info);
    return info;
  }

  /**
   * Reference top-level region names for a species, from the cached assembly read. Ensembl
   * lists them for the default assembly only, whatever `coord_system_version` asks.
   */
  async getReferenceRegions(species: string, ctx: Context): Promise<Set<string>> {
    return (await this.getAssemblyInfo(species, ctx)).topLevelRegions;
  }

  /**
   * Plain default assembly name for a species (GRCh38, not the patch-level
   * GRCh38.p14), matching the per-feature `assembly_name` overlap rows carry.
   */
  async getDefaultAssemblyName(species: string, ctx: Context): Promise<string> {
    const { defaultName } = await this.getAssemblyInfo(species, ctx);
    if (!defaultName) {
      throw serviceUnavailable('Ensembl assembly info carried no default_coord_system_version.', {
        species,
      });
    }
    return defaultName;
  }

  /**
   * The assembly names a species' coordinates can be given on, from the cached assembly
   * read. An answer listing no `coord_system_versions` cannot check a name: it fails the call
   * and is dropped, so the next call reads again.
   */
  async getAssemblyNames(species: string, ctx: Context): Promise<AssemblyNames> {
    const { defaultName, versions } = await this.getAssemblyInfo(species, ctx, {
      check: 'assembly',
    });
    if (!defaultName || versions.length === 0) {
      this.assemblies.delete(species);
      throw unexpectedShape('assembly_object');
    }
    return { defaultName, versions };
  }

  /**
   * Where a region on assembly `from` lies on assembly `to`, as `/map` aligns it: one segment
   * per gap-free piece, none where nothing aligns. `/map` reads a sequence-region name only as
   * the assembly lists it, where every other endpoint also takes a UCSC `chr` prefix, so a
   * `chr`-prefixed name it refuses is asked again without the prefix. The side-read form goes
   * through {@link readSecondary}, answering `undefined` when the read fails.
   */
  mapRegion(
    species: string,
    from: string,
    region: RegionToMap,
    to: string,
    ctx: Context,
  ): Promise<MappedSegment[]>;
  mapRegion(
    species: string,
    from: string,
    region: RegionToMap,
    to: string,
    ctx: Context,
    options: { sideRead: true },
  ): Promise<MappedSegment[] | undefined>;
  mapRegion(
    species: string,
    from: string,
    region: RegionToMap,
    to: string,
    ctx: Context,
    options?: { sideRead: true },
  ): Promise<MappedSegment[] | undefined> {
    const pathFor = (name: string) =>
      `/map/${encodeURIComponent(species)}/${encodeURIComponent(from)}/${encodeURIComponent(`${name}:${region.start}..${region.end}`)}/${encodeURIComponent(to)}`;
    const request = async (fetch: (path: string) => Promise<unknown>) => {
      try {
        return parseMapSegments(await fetch(pathFor(region.chromosome)));
      } catch (err) {
        const bare = region.chromosome.slice(3);
        const prefixed = region.chromosome.slice(0, 3).toLowerCase() === 'chr' && bare.length > 0;
        const refused = err instanceof McpError && err.message.startsWith(MAP_NO_SLICE);
        if (!prefixed || !refused) throw err;
        return parseMapSegments(await fetch(pathFor(bare)));
      }
    };
    if (options?.sideRead) {
      return this.readSecondary('Ensembl assembly map', ctx, (attempt) =>
        request((path) => this.fetchJson<unknown>(path, ctx, undefined, attempt)),
      );
    }
    return request((path) => this.fetchWithRetry<unknown>(path, ctx, { check: 'map' }));
  }

  // --- VEP ---

  private async fetchVep(species: string, route: string, ctx: Context): Promise<VepRecord[]> {
    const path = `/vep/${encodeURIComponent(species)}/${route}?hgvs=1&canonical=1&mane=1`;
    const raw = assertArray<RawVepRecord>(
      await this.fetchWithRetry<unknown>(path, ctx, { check: 'vep' }),
    );
    return raw.map(normalizeVep);
  }

  async predictVariantHgvs(notation: string, species: string, ctx: Context): Promise<VepRecord[]> {
    return await this.fetchVep(species, `hgvs/${encodeURIComponent(notation)}`, ctx);
  }

  async predictVariantRegion(
    chr: string,
    start: number,
    end: number,
    strand: number,
    allele: string,
    species: string,
    ctx: Context,
  ): Promise<VepRecord[]> {
    const regionAllele = `${encodeURIComponent(`${chr}:${start}:${end}:${strand}`)}/${encodeURIComponent(allele)}`;
    return await this.fetchVep(species, `region/${regionAllele}`, ctx);
  }

  async predictVariantId(id: string, species: string, ctx: Context): Promise<VepRecord[]> {
    return await this.fetchVep(species, `id/${encodeURIComponent(id)}`, ctx);
  }

  // --- Homology ---

  /** One `POST /lookup/id` batch populating `names` with every non-empty `display_name`. */
  private async fetchDisplayNamesBatch(
    ids: string[],
    ctx: Context,
    attempt: RetryAttempt,
    names: Map<string, string>,
  ): Promise<void> {
    const raw = assertPlainObject(
      await this.fetchJson<unknown>('/lookup/id', ctx, { method: 'POST', body: { ids } }, attempt),
      'lookup_map',
    );
    attempt.signal.throwIfAborted();
    for (const id of ids) {
      const record = Object.hasOwn(raw, id) ? raw[id] : null;
      if (isPlainObject(record) && typeof record.display_name === 'string' && record.display_name) {
        names.set(id, record.display_name);
      }
    }
  }

  /**
   * Best-effort names for returned homologs, read through {@link readSecondary}:
   * {@link SYMBOL_LOOKUP_CHUNK} IDs a request, {@link SYMBOL_LOOKUP_CONCURRENCY} requests at a
   * time, every request sharing its one budget. A failed request starts no further one; names
   * already answered are kept. Primary rows never depend on this lookup; only caller
   * cancellation escapes.
   */
  async getHomologyTargetSymbols(ids: string[], ctx: Context): Promise<Map<string, string>> {
    ctx.signal.throwIfAborted();
    const names = new Map<string, string>();
    const distinct = [...new Set(ids)];
    if (!distinct.length) return names;
    await this.readSecondary(
      'Ensembl homology symbol enrichment',
      ctx,
      async (attempt) => {
        const pending = Array.from(
          { length: Math.ceil(distinct.length / SYMBOL_LOOKUP_CHUNK) },
          (_, i) => distinct.slice(i * SYMBOL_LOOKUP_CHUNK, (i + 1) * SYMBOL_LOOKUP_CHUNK),
        );
        const worker = async () => {
          for (let chunk = pending.shift(); chunk !== undefined; chunk = pending.shift()) {
            await this.fetchDisplayNamesBatch(chunk, ctx, attempt, names);
          }
        };
        // Every worker settles before the attempt does, so no request outlives the lookup.
        const settled = await Promise.allSettled(
          Array.from({ length: Math.min(SYMBOL_LOOKUP_CONCURRENCY, pending.length) }, () =>
            worker().catch((err: unknown) => {
              pending.length = 0;
              throw err;
            }),
          ),
        );
        const failure = settled.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failure) throw failure.reason;
      },
      'debug',
    );
    return names;
  }

  /**
   * The species in Ensembl's pan-taxonomic comparison, read once per process. Concurrent
   * calls share one read and each waits only within its own cancellation and call deadline;
   * the read is aborted once no call waits on it. A failed or empty read is never kept.
   */
  async getPanHomologySpecies(ctx: Context): Promise<ReadonlySet<string>> {
    if (this.panHomologySpecies) return this.panHomologySpecies;
    this.panHomologyLoad ??= this.readPanHomologySpecies(ctx);
    const load = this.panHomologyLoad;
    load.waiters++;
    const callStart = this.callStarts.get(ctx) ?? Date.now();
    this.callStarts.set(ctx, callStart);
    try {
      return await awaitShared(
        load.species,
        ctx.signal,
        callStart + ENSEMBL_CALL_DEADLINE_MS - Date.now(),
      );
    } finally {
      if (--load.waiters === 0) {
        if (this.panHomologyLoad === load) this.panHomologyLoad = undefined;
        load.stop.abort();
      }
    }
  }

  private readPanHomologySpecies(ctx: Context): PanHomologyLoad {
    const stop = new AbortController();
    const species = withRetry(
      (attempt) => this.fetchJson<unknown>(PAN_HOMOLOGY_SPECIES_PATH, ctx, undefined, attempt),
      {
        operation: 'Ensembl pan-taxonomic species read',
        baseDelayMs: 1000,
        signal: stop.signal,
        deadlineMs: ENSEMBL_CALL_DEADLINE_MS,
      },
    )
      .then((raw) => {
        const sets = assertArray<RawSpeciesSet>(raw);
        const members = new Set<string>();
        for (const set of sets) {
          for (const name of set?.species_set ?? []) {
            if (typeof name === 'string') members.add(name.toLowerCase());
          }
        }
        if (members.size === 0) {
          throw serviceUnavailable("Ensembl's pan-taxonomic species set listed no species.");
        }
        this.panHomologySpecies = members;
        return members;
      })
      .finally(() => {
        if (this.panHomologyLoad === load) this.panHomologyLoad = undefined;
      });
    const load: PanHomologyLoad = { species, stop, waiters: 0 };
    return load;
  }

  /**
   * One homology request (`path` ends in its query string). A `target_species` outside the
   * comparison Ensembl runs for the source species answers a GenomeDB miss; when Ensembl's
   * pan-taxonomic comparison holds both species, the request is repeated there. Membership is
   * checked first because Ensembl crashes, rather than rejects, a pan request from a source
   * outside it. A pair it cannot try fails as `target_not_compared`. Both requests send
   * `sequence=none`: nothing reads the aligned sequences Ensembl otherwise sends per row
   * (42% of the HBB orthologue body).
   */
  private async requestHomology(
    path: string,
    species: string,
    targetSpecies: string | undefined,
    ctx: Context,
  ): Promise<{ raw: RawHomologyResponse; comparison?: 'pan_homology' }> {
    const query = targetSpecies
      ? `${path}&sequence=none&target_species=${encodeURIComponent(targetSpecies)}`
      : `${path}&sequence=none`;
    try {
      return {
        raw: assertHomologyResponse(await this.fetchWithRetry<unknown>(query, ctx)),
      };
    } catch (err) {
      if (!targetSpecies || !(err instanceof McpError) || !err.message.startsWith(GENOMEDB_MISS)) {
        throw err;
      }
      const outsideDefault = `${targetSpecies} is outside the homology comparison Ensembl runs for ${species}, and`;
      let members: ReadonlySet<string>;
      try {
        members = await this.getPanHomologySpecies(ctx);
      } catch (readErr) {
        if (ctx.signal.aborted) throw readErr;
        ctx.log.warning('Pan-taxonomic species read failed', {
          error: readErr instanceof Error ? readErr.message : String(readErr),
        });
        throw validationError(
          `${outsideDefault} the species list of Ensembl's pan-taxonomic comparison could not be read, so the pair was not tried there; retrying later may answer it.`,
          { reason: 'target_not_compared' },
          { cause: readErr },
        );
      }
      const outside = [species, targetSpecies].filter((name) => !members.has(name.toLowerCase()));
      if (outside.length > 0) {
        const viaOrtholog = outside.includes(species)
          ? ` To reach ${targetSpecies}, omit target_species to find this gene's ortholog in a species that comparison holds (caenorhabditis_elegans for a Caenorhabditis gene), then query from that ortholog.`
          : '';
        throw validationError(
          `${outsideDefault} Ensembl's pan-taxonomic comparison does not list ${outside.join(' or ')} among its species, which it names in Ensembl's internal form (homo_sapiens).${viaOrtholog}`,
          { reason: 'target_not_compared' },
        );
      }
      return {
        raw: assertHomologyResponse(
          await this.fetchWithRetry<unknown>(`${query}&compara=pan_homology`, ctx),
        ),
        comparison: 'pan_homology',
      };
    }
  }

  /**
   * One best-effort `POST /lookup/id`, through {@link readSecondary}, to attach current gene
   * display names to ambiguous homology candidates. Non-cancellation failures degrade to bare
   * IDs; cancellation aborts.
   */
  private async lookupCandidateDisplayNames(
    ids: string[],
    ctx: Context,
  ): Promise<Map<string, string>> {
    ctx.signal.throwIfAborted();
    const names = new Map<string, string>();
    if (!ids.length) return names;
    await this.readSecondary(
      'Ensembl homology candidate name lookup',
      ctx,
      (attempt) => this.fetchDisplayNamesBatch(ids, ctx, attempt, names),
      'debug',
    );
    return names;
  }

  /**
   * Resolves homologs by gene symbol. When `/homology/symbol` returns several distinct
   * source genes (e.g. a current symbol shared as another gene's synonym, or an ambiguous
   * alias), runs one `GET /lookup/symbol/{species}/{symbol}` to pick the current gene; if
   * that misses or names a gene absent from the homology response, enriches candidate
   * display names via one best-effort `POST /lookup/id` and throws `ValidationError`
   * (`data: { reason: 'ambiguous_symbol', candidates }`) in sorted ID order.
   */
  async getHomologyBySymbol(
    symbol: string,
    species: string,
    type: string,
    targetSpecies: string | undefined,
    ctx: Context,
  ): Promise<HomologyResult> {
    const { raw, comparison } = await this.requestHomology(
      `/homology/symbol/${encodeURIComponent(species)}/${encodeURIComponent(symbol)}?type=${encodeURIComponent(type)}`,
      species,
      targetSpecies,
      ctx,
    );

    const byId = new Map<string, RawHomologyDataEntry>();
    for (const entry of raw.data ?? []) {
      if (!entry?.id) continue;
      const existing = byId.get(entry.id);
      if (existing) {
        existing.homologies = [...(existing.homologies ?? []), ...(entry.homologies ?? [])];
      } else {
        byId.set(entry.id, {
          id: entry.id,
          ...(entry.homologies && { homologies: [...entry.homologies] }),
        });
      }
    }

    if (byId.size <= 1) {
      const only = byId.values().next().value;
      return { ...normalizeHomologyEntry(only), ...(comparison && { comparison }) };
    }

    const lookupPath = `/lookup/symbol/${encodeURIComponent(species)}/${encodeURIComponent(symbol)}`;
    let resolvedId: string | undefined;
    try {
      const lookup = assertLookupRecord<RawGeneRecord>(
        await this.fetchWithRetry<unknown>(lookupPath, ctx),
      );
      resolvedId = lookup.id;
    } catch (err) {
      if (!isDirectSymbolMiss(err)) throw err;
    }

    if (resolvedId && byId.has(resolvedId)) {
      return {
        ...normalizeHomologyEntry(byId.get(resolvedId)),
        ...(comparison && { comparison }),
      };
    }

    const candidateIds = [...byId.keys()].sort();
    const names = await this.lookupCandidateDisplayNames(candidateIds, ctx);
    const candidates: HomologyAmbiguousCandidate[] = candidateIds.map((id) => {
      const displayName = names.get(id);
      return displayName ? { id, displayName } : { id };
    });
    const listed = candidates
      .map((c) => (c.displayName ? `${c.displayName} (${c.id})` : c.id))
      .join(', ');
    throw validationError(
      `Gene symbol "${symbol}" matches ${candidates.length} genes in ${species}: ${listed}. Retry with id set to the intended Ensembl gene ID.`,
      { reason: 'ambiguous_symbol', candidates },
    );
  }

  async getHomologyById(
    id: string,
    species: string,
    type: string,
    targetSpecies: string | undefined,
    ctx: Context,
  ): Promise<HomologyResult> {
    const queryId = unversioned(id);
    const { raw, comparison } = await this.requestHomology(
      `/homology/id/${encodeURIComponent(species)}/${encodeURIComponent(queryId)}?type=${encodeURIComponent(type)}`,
      species,
      targetSpecies,
      ctx,
    );
    // An ID absent from the source species answers HTTP 200 {"data":[]}; a known gene
    // with no homologs still carries its own entry with an empty homologies list. The
    // pan-taxonomic comparison answers {"data":[]} for a gene outside its trees; the GenomeDB
    // miss before it already showed the gene is in the source species.
    if (!raw.data?.length && !comparison) {
      return this.rethrowRetired(
        id,
        notFound(`Gene ID "${id}" not found in ${species}.`, { reason: 'not_found' }),
        ctx,
      );
    }
    return { ...normalizeHomology(raw, queryId), ...(comparison && { comparison }) };
  }

  // --- Xrefs ---

  async getXrefsById(
    id: string,
    dbname: string | undefined,
    ctx: Context,
    allLevels = false,
  ): Promise<XrefEntry[]> {
    let path = `/xrefs/id/${encodeURIComponent(unversioned(id))}`;
    const params = new URLSearchParams();
    if (dbname) params.set('external_db', dbname);
    if (allLevels) params.set('all_levels', '1');
    if (params.size) path += `?${params}`;
    const raw = assertArray<RawXrefEntry>(
      await this.fetchWithRetry<unknown>(path, ctx).catch((err: unknown) =>
        this.rethrowRetired(id, err, ctx),
      ),
    );
    return raw.map(normalizeXref);
  }

  /**
   * How `dbname` compares with Ensembl's external database names (see {@link ExternalDbMatch}),
   * or undefined when the list cannot be read. The list is read once per process through
   * {@link readSecondary}; a failed or malformed read is not kept, so a later call reads again.
   */
  async matchExternalDb(dbname: string, ctx: Context): Promise<ExternalDbMatch | undefined> {
    if (!this.externalDbs) {
      const read = await this.readSecondary(
        'Ensembl external database list read',
        ctx,
        async (attempt) =>
          parseExternalDbs(
            await this.fetchJson<unknown>(EXTERNAL_DBS_PATH, ctx, undefined, attempt),
          ),
      );
      // Assigned after the await: a concurrent call may have kept a list meanwhile, which a
      // failed read here must not replace.
      this.externalDbs ??= read;
    }
    return this.externalDbs && matchExternalDb(dbname, this.externalDbs);
  }

  // --- Species ---

  async listSpecies(division: string | undefined, ctx: Context): Promise<SpeciesInfo[]> {
    let path = '/info/species';
    if (division) path += `?division=${encodeURIComponent(division)}`;
    const raw = assertSpeciesResponse(await this.fetchWithRetry<unknown>(path, ctx));
    return normalizeSpecies(raw);
  }
}

// --- Init/accessor pattern ---

let _service: EnsemblService | undefined;

export function initEnsemblService(config: AppConfig, storage: StorageService): void {
  _service = new EnsemblService(config, storage);
}

export function getEnsemblService(): EnsemblService {
  if (!_service) {
    throw new Error('EnsemblService not initialized — call initEnsemblService() in setup()');
  }
  return _service;
}
