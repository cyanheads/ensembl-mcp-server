/**
 * @fileoverview The genomic region grammar shared by ensembl_get_sequence,
 * ensembl_query_region, and ensembl_predict_variant — `[species:]chr:start(-|..)end[:strand]`
 * — with pre-request checks (coordinate order, zero end, `M`/`chrM` mitochondrion aliases),
 * the reading of a requested assembly name, linear-time digit-string comparison, Ensembl
 * coordinate-descriptor parsing, and shared clipping/padding disclosure notices.
 * @module mcp-server/tools/region-grammar
 */

import type { AssemblyNames, SpeciesMitochondrion } from '@/services/ensembl/types.js';

/**
 * Species `[a-z0-9_]+` and chromosome `[\w.]+` (both case-insensitive), digit-string
 * coordinates, strand `1` or `-1`. A chromosome holds no `-` or `:` and a strand is
 * never a range, so at most one reading of the optional species group matches: the
 * parse, not a colon count, decides bare vs. prefixed. Anchored, with each quantified
 * class bounded by a delimiter it cannot match, so matching is linear in the input.
 */
const REGION = /^(?:([a-z0-9_]+):)?(([\w.]+):(\d+)(?:-|\.\.)(\d+)(?::-?1)?)$/i;

/**
 * `M` and `chrM` in any case, which Ensembl resolves per species and spelling: the
 * mitochondrion in Drosophila, an unrelated scaffold in human and mouse, an unrelated
 * contig in C. elegans, nothing in zebrafish. EnsemblService.checkMitochondrionAlias asks.
 */
const MITOCHONDRION_ALIAS = /^(?:chr)?m$/i;

/** A region the grammar accepts. */
export interface ParsedRegion {
  /** Chromosome or sequence region name as written. */
  chromosome: string;
  /** End coordinate with leading zeros stripped. */
  end: string;
  /** Everything after any species prefix, exactly as written — what Ensembl receives. */
  region: string;
  /** Species prefix as written, when the text carries one. */
  species?: string;
  /** Start coordinate with leading zeros stripped. */
  start: string;
}

const SIGNED_INT = /^-?\d+$/;

const stripLeadingZeros = (digits: string) => digits.replace(/^0+(?=\d)/, '');

/**
 * Compares two non-negative integer digit strings numerically (`-1`, `0`, or `1`),
 * staying exact past `Number.MAX_SAFE_INTEGER` and linear in the input where BigInt
 * parsing is not.
 */
export function compareDigitStrings(a: string, b: string): -1 | 0 | 1 {
  const left = stripLeadingZeros(a);
  const right = stripLeadingZeros(b);
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Parses `[species:]chr:start(-|..)end[:strand]`; `undefined` when the text is not that form. */
export function parseRegion(text: string): ParsedRegion | undefined {
  const match = REGION.exec(text);
  if (!match) return;
  const [, species, region = '', chromosome = '', start = '', end = ''] = match;
  return {
    chromosome,
    region,
    start: stripLeadingZeros(start),
    end: stripLeadingZeros(end),
    ...(species && { species }),
  };
}

/** True when start is past end. */
export function isReversed({ start, end }: ParsedRegion): boolean {
  return compareDigitStrings(start, end) > 0;
}

/** Rejection text for a region whose start is past its end. */
export function reversedMessage(text: string, { start, end }: ParsedRegion): string {
  return `Region ${text} is reversed: start ${start} is greater than its end ${end}.`;
}

/** True when a parsed region has an end coordinate of 0 (including leading-zero forms like `00`). */
export function isZeroEnd({ end }: ParsedRegion): boolean {
  return stripLeadingZeros(end) === '0';
}

/** Rejection text for a region whose end coordinate is 0. */
export function zeroEndMessage(text: string): string {
  return `Region ${text} has an end coordinate of 0: Ensembl genomic coordinates are 1-based and end must be at least 1.`;
}

/** Parsed `<coordSystem>:<assembly>:<name>:<start>:<end>:<strand>` Ensembl coordinate descriptor. */
export interface EnsemblCoordDesc {
  assemblyName: string;
  end: number;
  name: string;
  start: number;
  strand: -1 | 0 | 1;
}

/**
 * Parses an Ensembl coordinate descriptor (`<coordSystem>:<assembly>:<name>:<start>:<end>:<strand>`)
 * from `/sequence/region` `id` or `/sequence/id` `desc`. Parses the trailing numeric fields from the
 * right so negative `<start>` coordinates (e.g. `chromosome:GRCh38:MT:-423:647:1`) and any colons
 * inside `<name>` stay intact, in linear time. Returns `undefined` when the string is not that form.
 */
export function parseEnsemblCoordDesc(raw: string): EnsemblCoordDesc | undefined {
  const iStrand = raw.lastIndexOf(':');
  if (iStrand <= 0) return undefined;
  const strandRaw = raw.slice(iStrand + 1);
  const strand =
    strandRaw === '1' ? 1 : strandRaw === '-1' ? -1 : strandRaw === '0' ? 0 : undefined;
  if (strand === undefined) return undefined;

  const iEnd = raw.lastIndexOf(':', iStrand - 1);
  if (iEnd <= 0) return undefined;
  const endRaw = raw.slice(iEnd + 1, iStrand);
  if (!SIGNED_INT.test(endRaw)) return undefined;
  const end = Number(endRaw);
  if (!Number.isSafeInteger(end)) return undefined;

  const iStart = raw.lastIndexOf(':', iEnd - 1);
  if (iStart <= 0) return undefined;
  const startRaw = raw.slice(iStart + 1, iEnd);
  if (!SIGNED_INT.test(startRaw)) return undefined;
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start)) return undefined;

  const prefix = raw.slice(0, iStart);
  const c1 = prefix.indexOf(':');
  if (c1 <= 0) return undefined;
  const c2 = prefix.indexOf(':', c1 + 1);
  if (c2 <= c1 + 1) return undefined;

  const assemblyName = prefix.slice(c1 + 1, c2);
  const name = prefix.slice(c2 + 1);
  if (!name) return undefined;

  return { assemblyName, name, start, end, strand };
}

/** Inputs for {@link clippedRegionNotice}. */
export interface ClippedRegionNoticeInput {
  /** Chromosome or sequence region name to display (e.g. `MT`). */
  chromosome: string;
  /** Effective 1-based end coordinate served by Ensembl. */
  effectiveEnd: string | number;
  /** Effective 1-based start coordinate served by Ensembl. */
  effectiveStart: string | number;
  /** Total length of the sequence region in bases, when known (expected when end-clipped). */
  regionLength?: number;
  /** Requested end coordinate (digit string or number). */
  requestedEnd: string | number;
  /** Requested start coordinate (digit string or number). */
  requestedStart: string | number;
}

/**
 * Shared notice disclosing that Ensembl clipped a requested region to existing 1-based
 * coordinates, naming both intervals and the region length when known.
 */
export function clippedRegionNotice(input: ClippedRegionNoticeInput): string {
  const reqInterval = `${input.chromosome}:${input.requestedStart}-${input.requestedEnd}`;
  const effInterval = `${input.chromosome}:${input.effectiveStart}-${input.effectiveEnd}`;
  const lengthClause =
    input.regionLength !== undefined
      ? ` (${input.chromosome} length is ${input.regionLength.toLocaleString('en-US')} bp)`
      : '';
  return `Ensembl clipped requested region ${reqInterval} to ${effInterval} using 1-based coordinates${lengthClause}.`;
}

/** Inputs for {@link flankPaddingNotice}. */
export interface FlankPaddingNoticeInput {
  /** Chromosome or sequence region name from Ensembl's coordinate descriptor (e.g. `MT`). */
  chromosome: string;
  /** Number of leading `N` bases padded past the start of the returned sequence (0 when none). */
  leadingN: number;
  /** Total length of the sequence region in bases, when known (e.g. when padding past the high end). */
  regionLength?: number;
  /** Number of trailing `N` bases padded past the end of the returned sequence (0 when none). */
  trailingN: number;
}

/**
 * Shared notice disclosing how many returned sequence bases are `N` padding added by flank
 * expansion past the bounds of the sequence region. Returns `undefined` when both counts are 0.
 */
export function flankPaddingNotice(input: FlankPaddingNoticeInput): string | undefined {
  const parts: string[] = [];
  if (input.leadingN > 0) parts.push(`${input.leadingN.toLocaleString('en-US')} leading N`);
  if (input.trailingN > 0) parts.push(`${input.trailingN.toLocaleString('en-US')} trailing N`);
  if (parts.length === 0) return undefined;
  const total = input.leadingN + input.trailingN;
  const lengthClause =
    input.regionLength !== undefined
      ? ` (${input.chromosome} length is ${input.regionLength.toLocaleString('en-US')} bp)`
      : '';
  return `Flank expansion extended past the bounds of ${input.chromosome}${lengthClause}: ${total.toLocaleString('en-US')} returned ${total === 1 ? 'base is' : 'bases are'} N padding (${parts.join(' and ')}), included in length.`;
}

/**
 * Linear-time `/first.*second/i`: `first`, then `second` later on the same line.
 * Ensembl echoes the caller's ID or region into its error text, and the backtracking
 * regex is quadratic in that echo.
 */
export function mentionsInOrder(msg: string, first: string, second: string): boolean {
  return msg
    .toLowerCase()
    .split(/[\n\r\u2028\u2029]/)
    .some((line) => {
      const at = line.indexOf(first);
      return at !== -1 && line.includes(second, at + first.length);
    });
}

/** The chromosome a species-less region names: everything before its first colon. */
export function leadingChromosome(region: string): string {
  const colon = region.indexOf(':');
  return colon === -1 ? region : region.slice(0, colon);
}

/**
 * True for `M` and `chrM` in any case, which Ensembl can resolve to the wrong sequence region.
 * Shared by `ensembl_get_sequence`, `ensembl_query_region`, and `ensembl_predict_variant`.
 */
export function isMitochondrionAlias(chromosome: string): boolean {
  return MITOCHONDRION_ALIAS.test(chromosome);
}

/**
 * The way forward when no reference region of the species is named as a mitochondrion: it may
 * have none (dog's ROS_Cfam_1.0) or one under another name (Plasmodium's Pf3D7_MIT_v3), so
 * neither MT nor a mitochondrial gene is a sure route.
 */
const NONE_NAMED_RECOVERY =
  "The species' assembly may hold no mitochondrial sequence, or name it otherwise: where it " +
  'holds one, ensembl_lookup_gene reports its name as the chromosome of a mitochondrially ' +
  'encoded gene.';

/**
 * Rejection text for a region, region+allele, or HGVS input (no species prefix) whose
 * `M`/`chrM` chromosome or reference sequence Ensembl does not resolve to the species'
 * mitochondrion: naming the mitochondrion when a reference region is named as one, saying so
 * when none is, and otherwise naming each lineage's usual name. On a non-default `assembly`,
 * whose reference region names Ensembl does not list, it says the name was not looked up.
 * Shared by `ensembl_get_sequence`, `ensembl_query_region`, and `ensembl_predict_variant`.
 */
export function mitochondrionMessage(
  region: string,
  chromosome: string,
  species: string,
  mitochondrion: SpeciesMitochondrion,
  assembly?: string,
): string {
  const notLookedUp = assembly
    ? ` Ensembl lists reference region names for the default assembly only, so the mitochondrion's name on ${assembly} was not looked up.`
    : '';
  const rename =
    mitochondrion.kind === 'named'
      ? `Name it ${mitochondrion.name} (${mitochondrion.name}${region.slice(chromosome.length)}).`
      : mitochondrion.kind === 'none_named'
        ? `None of the reference regions Ensembl lists for ${species} is named as a mitochondrion (such as MT, Mito, MtDNA, or mitochondrion_genome). ${NONE_NAMED_RECOVERY}`
        : 'Name the mitochondrion as Ensembl does for the species — MT in vertebrates, MtDNA in ' +
          'C. elegans, Mt in Arabidopsis — or take the chromosome ensembl_lookup_gene reports for ' +
          `a mitochondrially encoded gene.${notLookedUp}`;
  return (
    `Ensembl does not resolve ${chromosome} to the mitochondrion for ${species}${assembly ? ` on ${assembly}` : ''}: it answers ` +
    `with an unrelated sequence region or none. ${rename}`
  );
}

/**
 * The recovery that replaces a tool's declared one, which names MT for vertebrates, when no
 * reference region of the species is named as a mitochondrion; `undefined` keeps the declared
 * one. Passed as `ctx.fail`'s data beside {@link mitochondrionMessage}.
 */
export function mitochondrionRecovery(
  mitochondrion: SpeciesMitochondrion,
): { recovery: { hint: string } } | undefined {
  return mitochondrion.kind === 'none_named'
    ? { recovery: { hint: NONE_NAMED_RECOVERY } }
    : undefined;
}

/**
 * UCSC assembly aliases, which Ensembl does not list, and the coordinate system
 * version each names. Read only for a species that lists that version.
 */
const UCSC_ASSEMBLIES = [
  ['hg19', 'GRCh37'],
  ['hg38', 'GRCh38'],
  ['hg18', 'NCBI36'],
  ['hg17', 'NCBI35'],
  ['mm10', 'GRCm38'],
  ['mm39', 'GRCm39'],
  ['mm9', 'NCBIM37'],
  ['danRer11', 'GRCz11'],
  ['danRer10', 'GRCz10'],
  ['danRer7', 'Zv9'],
] as const;

/** Name resolution and its one chromosome-specific exception, shared by the region inputs. */
export const ASSEMBLY_NAMES = `Use any assembly Ensembl lists for the species, in any letter case. UCSC aliases work only when Ensembl lists the corresponding assembly for that species (${UCSC_ASSEMBLIES.map(([alias, version]) => `${alias} for ${version}`).join(', ')}). A patch suffix (GRCh37.p13) is dropped. Any other name fails as invalid_assembly, as does hg19 with the mitochondrion (chrM, M, MT), whose hg19 sequence differs from GRCh37 MT.`;

/**
 * Spellings of the mitochondrion, lowercased. hg19's chrM (NC_001807, 16,571 bp) is not
 * GRCh37's MT (the rCRS, 16,569 bp), so hg19 positions on it name other bases.
 */
const HG19_MITOCHONDRION: ReadonlySet<string> = new Set(['m', 'mt', 'chrm', 'chrmt']);

/**
 * A GRC patch release suffix (GRCh37.p13). Run only on the tools' schema-bounded `assembly`
 * input.
 */
const PATCH_SUFFIX = /^(.+)\.p\d+$/i;

/** How a requested assembly name reads for a species. */
export type AssemblyChoice =
  /** The species' default assembly: nothing is sent, as when assembly is omitted. */
  | { kind: 'default'; name: string; notice?: string }
  /** Another assembly the species lists, sent as `coord_system_version` spelled as listed. */
  | { kind: 'other'; name: string; notice?: string }
  | { kind: 'invalid'; message: string };

/**
 * Reads a requested assembly name against the names Ensembl lists for a species: a
 * case-insensitive match, spelled as listed; then a UCSC alias and a dropped
 * patch suffix, each with a notice. hg19 with the mitochondrion as `chromosome` is refused,
 * and so is any other name, listing the accepted ones.
 */
export function resolveAssembly(
  requested: string,
  names: AssemblyNames,
  species: string,
  chromosome: string | undefined,
): AssemblyChoice {
  const accepted = [...new Set([names.defaultName, ...names.versions])];
  const listed = (name: string) => {
    const lower = name.toLowerCase();
    return accepted.find((version) => version.toLowerCase() === lower);
  };
  const lowerRequested = requested.toLowerCase();
  let name = listed(requested);
  let notice: string | undefined;
  if (name === undefined) {
    const ucsc = UCSC_ASSEMBLIES.find(([alias]) => alias.toLowerCase() === lowerRequested)?.[1];
    const unpatched = PATCH_SUFFIX.exec(requested)?.[1];
    const viaUcsc = ucsc === undefined ? undefined : listed(ucsc);
    const viaPatch = unpatched === undefined ? undefined : listed(unpatched);
    if (viaUcsc !== undefined) {
      name = viaUcsc;
      notice = `Read assembly ${requested} as ${name}, the Ensembl name for the same chromosome coordinates.`;
    } else if (viaPatch !== undefined) {
      name = viaPatch;
      notice = `Read assembly ${requested} as ${name}: a patch release keeps the chromosome coordinates of its assembly.`;
    }
  }
  if (name === undefined) {
    const aliases = UCSC_ASSEMBLIES.filter(([, version]) => listed(version) !== undefined).map(
      ([ucsc, version]) => `${ucsc} for ${version}`,
    );
    const choices = accepted.map((v) => (v === names.defaultName ? `${v} (the default)` : v));
    return {
      kind: 'invalid',
      message: `Assembly "${requested}" is not one Ensembl serves ${species} coordinates on. Name one of ${choices.join(', ')}${aliases.length > 0 ? `, or ${aliases.join(' and ')}` : ''}; a patch suffix such as .p13 is dropped.`,
    };
  }
  if (
    lowerRequested === 'hg19' &&
    chromosome !== undefined &&
    HG19_MITOCHONDRION.has(chromosome.toLowerCase())
  ) {
    return {
      kind: 'invalid',
      message: `Assembly hg19 cannot be read for ${chromosome}: hg19's chrM (16,571 bp) is a different mitochondrial sequence from GRCh37's MT (16,569 bp, the rCRS), so hg19 chrM positions name other bases there.`,
    };
  }
  return {
    kind: name === names.defaultName ? 'default' : 'other',
    name,
    ...(notice && { notice }),
  };
}
