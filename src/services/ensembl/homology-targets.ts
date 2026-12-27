/** @fileoverview src/services/ensembl/homology-targets.ts — resolve filters and split Compara requests by membership. */
import { McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { HomologyResult, RawHomologyResponse, RawSpeciesInfo } from './types.js';

/** Repeated taxon IDs can denote several assemblies. Only unique matches identify one species. */
export function indexTargets(rows: RawSpeciesInfo[]) {
  const names = new Set<string>();
  const aliases = new Map<string, string | null>();
  const labels = new Map<string, string | null>();
  const taxa = new Map<string, string | null>();
  function add(map: Map<string, string | null>, key: string | undefined, name: string) {
    if (!key) return;
    const k = key.toLowerCase();
    map.set(k, map.has(k) && map.get(k) !== name ? null : name);
  }
  for (const row of rows) {
    if (!row.name) continue;
    const name = row.name.toLowerCase();
    names.add(name);
    add(taxa, row.taxon_id, name);
    for (const alias of row.aliases ?? []) add(aliases, alias, name);
    add(labels, row.display_name, name);
    add(labels, row.common_name, name);
  }
  return {
    taxa,
    resolve(key: string) {
      if (names.has(key)) return key;
      return aliases.has(key) ? aliases.get(key) : labels.get(key);
    },
  };
}

const decimal = /^\d+$/;
const genomeMiss = "Could not find a GenomeDB named '";
const taxonMiss = 'Could not find a NCBITaxon with dbID=';
const speciesMiss = "Can not find internal name for species '";

type TargetRead = Pick<
  HomologyResult,
  'comparison' | 'targetNotices' | 'comparedSpecies' | 'panTargets'
> & { raw: RawHomologyResponse };

/** Each failed request must identify and remove a target. Never replay an exhausted set without filters. */
export async function readTargets(
  source: string,
  values: string[],
  read: (query: string) => Promise<RawHomologyResponse>,
  catalog: () => Promise<ReturnType<typeof indexTargets> | undefined>,
  membership: () => Promise<ReadonlySet<string>>,
  signal: AbortSignal,
): Promise<TargetRead> {
  const rejected: string[] = [];
  const notices: string[] = [];
  const outside = new Set<string>();
  const targets = new Set<string>();
  const many = values.length > 1;
  const needsCatalog = many && values.some((v) => !/^0+$/.test(v));
  let index = needsCatalog ? await catalog() : undefined;
  for (const value of values) {
    if (decimal.test(value)) {
      const digits = value.replace(/^0+/, '');
      if (!digits)
        rejected.push(
          `target_species "${value}" must be a positive NCBI taxon ID (invalid_species).`,
        );
      else targets.add(digits);
    } else {
      const resolved = index?.resolve(value.toLowerCase());
      if (resolved === null)
        rejected.push(`target_species "${value}" is ambiguous (invalid_species).`);
      else targets.add(resolved ?? value);
    }
  }
  if (needsCatalog && !index)
    notices.push(
      'Ensembl species catalogs were unavailable. Names went to Ensembl as supplied and cross-division taxon coverage could not be checked.',
    );

  async function group(filters: Set<string>, pan = false) {
    while (filters.size) {
      signal.throwIfAborted();
      const query = [...filters]
        .map(
          (v) => `&${decimal.test(v) ? 'target_taxon' : 'target_species'}=${encodeURIComponent(v)}`,
        )
        .join('');
      try {
        return await read(pan ? `${query}&compara=pan_homology` : query);
      } catch (err) {
        signal.throwIfAborted();
        if (!(err instanceof McpError)) throw err;
        const msg = err.message;
        const prefix = [genomeMiss, taxonMiss, speciesMiss].find((p) => msg.startsWith(p));
        if (!prefix) throw err;
        const key = msg.slice(prefix.length, prefix === taxonMiss ? undefined : -1).toLowerCase();
        if (prefix === speciesMiss && key === source.toLowerCase()) throw err;
        const target = [...filters].find((t) => t.toLowerCase() === key);
        if (!target) throw err;
        filters.delete(target);
        if (!many && prefix !== taxonMiss && !target.includes('_') && !index) {
          index = await catalog();
          const resolved = index?.resolve(key);
          if (resolved && resolved !== key) {
            filters.add(resolved);
            continue;
          }
        }
        if (prefix === genomeMiss && !pan) outside.add(target);
        else if (prefix === speciesMiss && !many) throw err;
        else
          rejected.push(
            `target_species "${target}" was not recognized by Ensembl (invalid_species).`,
          );
      }
    }
    return;
  }
  const primary = await group(targets);
  // Empty non-pan data identifies a source miss. Resolve that before probing any target.
  if (primary && !primary.data?.length) return { raw: primary };

  const numeric = [...targets].filter((t) => decimal.test(t));
  const hits = new Set(
    primary?.data?.flatMap(
      (row) => row.homologies?.map((h) => h.target?.species ?? h.species) ?? [],
    ),
  );
  const compared = new Set([...targets].filter((t) => !decimal.test(t)));
  let named: RawHomologyResponse | undefined;
  if (numeric.length && (many || !hits.size)) {
    if (!many) {
      index = await catalog();
      if (!index)
        notices.push(
          'Ensembl species catalogs were unavailable. Cross-division taxon coverage could not be checked.',
        );
    }
    /** A unique species taxon can silently miss in the default comparison. Only a named
     * GenomeDB miss establishes that pan is appropriate. Leave clades on their original route. */
    const probes = new Set<string>();
    for (const taxon of numeric) {
      const name = index?.taxa.get(taxon);
      if (!name) continue;
      if (!hits.has(name) && !compared.has(name) && !outside.has(name)) probes.add(name);
    }
    if (probes.size) {
      named = await group(probes);
      for (const name of probes) compared.add(name);
    }
    for (const taxon of numeric) {
      const name = index?.taxa.get(taxon);
      if (name && outside.has(name)) targets.delete(taxon);
    }
  }

  const eligible = new Set<string>();
  if (outside.size) {
    let members: ReadonlySet<string> | undefined;
    try {
      members = await membership();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
    }
    for (const name of outside) {
      const start = `${name} is outside the homology comparison Ensembl runs for ${source}, and`;
      const absent = [source, name].filter((s) => !members?.has(s.toLowerCase()));
      if (!members)
        rejected.push(
          `${start} the species list of Ensembl's pan-taxonomic comparison could not be read, so the pair was not tried there; retrying later may answer it.`,
        );
      else if (absent.length) {
        const viaOrtholog = absent.includes(source)
          ? ` To reach ${name}, omit target_species to find this gene's ortholog in a species that comparison holds (caenorhabditis_elegans for a Caenorhabditis gene), then query from that ortholog.`
          : '';
        rejected.push(
          `${start} Ensembl's pan-taxonomic comparison does not list ${absent.join(' or ')} among its species, which it names in Ensembl's internal form (homo_sapiens).${viaOrtholog}`,
        );
      } else eligible.add(name);
    }
  }
  const pan = await group(eligible, true);
  if (!targets.size && !eligible.size)
    throw validationError(rejected.join(' '), {
      reason: outside.size ? 'target_not_compared' : 'invalid_species',
    });
  if (rejected.length) notices.push(`Rejected targets: ${rejected.join(' ')}`);
  return {
    raw: { data: [...(primary?.data ?? []), ...(named?.data ?? []), ...(pan?.data ?? [])] },
    ...(pan && { comparison: 'pan_homology' }),
    ...(pan && (many || numeric.length > 0) && { panTargets: [...eligible] }),
    ...(many &&
      index && {
        comparedSpecies: [...compared, ...eligible].filter((name) => index?.resolve(name) === name),
      }),
    ...(notices.length && { targetNotices: notices }),
  };
}
