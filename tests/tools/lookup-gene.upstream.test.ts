/**
 * @fileoverview ensembl_lookup_gene through the real EnsemblService against a
 * strict fetch fake — the seam that includes URL building, error-envelope
 * mapping, the alias fallback, and the reference-region cache. Counts every
 * upstream request. Fixture IDs, names, and regions mirror rest.ensembl.org.
 * @module tests/tools/lookup-gene.upstream.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensemblLookupGene } from '@/mcp-server/tools/definitions/lookup-gene.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import type { RawGeneRecord } from '@/services/ensembl/types.js';
import { RETIRED_GENE, RETIRED_TRANSCRIPT } from '../helpers/archive-entries.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const LOOKUP_SYMBOL = /^https:\/\/rest\.ensembl\.org\/lookup\/symbol\//;
const LOOKUP_ID = /^https:\/\/rest\.ensembl\.org\/lookup\/id/;
const XREF = /^https:\/\/rest\.ensembl\.org\/xrefs\/symbol\//;
const ASSEMBLY = /^https:\/\/rest\.ensembl\.org\/info\/assembly\//;

const gene = (
  id: string,
  display_name: string,
  seq_region_name: string,
  species = 'homo_sapiens',
): RawGeneRecord => ({
  id,
  display_name,
  seq_region_name,
  species,
  biotype: 'protein_coding',
  start: 1000,
  end: 2000,
  strand: 1,
  assembly_name: species === 'zea_mays' ? 'Zm-B73-REFERENCE-NAM-5.0' : 'GRCh38',
  description: `${display_name} gene [Source:HGNC Symbol;Acc:HGNC:1]`,
  Transcript: [{ id: `${id}-T1`, is_canonical: 1, biotype: 'protein_coding' }],
});

/** Every gene the fake can return by stable ID. */
const GENES: Record<string, RawGeneRecord> = {
  ENSG00000139618: gene('ENSG00000139618', 'BRCA2', '13'),
  ENSG00000141510: gene('ENSG00000141510', 'TP53', '17'),
  Zm00001eb054440: gene('Zm00001eb054440', 'TCP1', '1', 'zea_mays'),
  ENSG00000141736: gene('ENSG00000141736', 'ERBB2', '17'),
  ENSG00000185803: gene('ENSG00000185803', 'SLC52A2', '8'),
  ENSG00000285112: gene('ENSG00000285112', 'SLC52A2', 'HG2419_PATCH'),
  ENSG00000085563: gene('ENSG00000085563', 'ABCB1', '7'),
  ENSG00000109436: gene('ENSG00000109436', 'TBC1D9', '4'),
  ENSG00000999901: gene('ENSG00000999901', 'PATCHY1', 'HSCHR1_1_CTG3'),
  ENSG00000999902: gene('ENSG00000999902', 'PATCHY2', 'HSCHR2_1_CTG5'),
  'AT3G52430.1': gene('AT3G52430.1', 'PAD4-201', '3', 'arabidopsis_thaliana'),
};

/** Current display names `/lookup/symbol` matches (case-insensitively, like Ensembl). */
const DIRECT: Record<string, string> = {
  BRCA2: 'ENSG00000139618',
  TP53: 'ENSG00000141510',
};

/** What `/xrefs/symbol/…?object_type=gene` returns per upper-cased name. */
const XREFS: Record<string, string[]> = {
  TB1: ['Zm00001eb054440'],
  HER2: ['ENSG00000141736', 'LRG_724'],
  GPR172A: ['ENSG00000185803', 'ENSG00000285112'],
  MDR1: ['ENSG00000085563', 'ENSG00000109436'],
  PATCHY: ['ENSG00000999901', 'ENSG00000999902'],
};

const SPECIES = new Set(['homo_sapiens', 'zea_mays']);

const REFERENCE_REGIONS = [...Array.from({ length: 22 }, (_, i) => `${i + 1}`), 'X', 'Y', 'MT'];

const badSpecies = (species: string) =>
  Response.json({ error: `Can not find internal name for species '${species}'` }, { status: 400 });

/** `POST /archive/id` entries per unversioned stable ID, as rest.ensembl.org answers them. */
const ARCHIVE: Record<string, Record<string, unknown>> = {
  ENSG00000238009: RETIRED_GENE,
  ENST00000610542: RETIRED_TRANSCRIPT,
  ENSG00000139618: {
    id: 'ENSG00000139618',
    is_current: '1',
    latest: 'ENSG00000139618.19',
    release: '116',
    version: 19,
    type: 'Gene',
    assembly: 'GRCh38',
    peptide: null,
    possible_replacement: [],
  },
};

/** Replaces the archive's answer for one test; reset before each. */
let archiveAnswer: ((ids: string[]) => Response | Promise<Response>) | undefined;

/** In-flight bookkeeping for the xref endpoint, reset per test. */
let xrefEvents: string[] = [];
let xrefInFlight = 0;
let xrefMaxInFlight = 0;

async function ensembl(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

  if (parts[0] === 'lookup' && parts[1] === 'symbol') {
    const species = parts[2]!;
    if (request.method === 'POST') {
      // Ensembl answers an unknown species and an all-miss batch with the same {}.
      const { symbols } = (await request.json()) as { symbols: string[] };
      const body: Record<string, RawGeneRecord> = {};
      for (const s of symbols) {
        const id = DIRECT[s.toUpperCase()];
        if (SPECIES.has(species) && id) body[s] = GENES[id]!;
      }
      return Response.json(body);
    }
    if (!SPECIES.has(species)) return badSpecies(species);
    const id = DIRECT[parts[3]!.toUpperCase()];
    return id
      ? Response.json(GENES[id])
      : Response.json({ error: `No valid lookup found for symbol ${parts[3]}` }, { status: 400 });
  }

  if (parts[0] === 'lookup' && parts[1] === 'id' && request.method === 'POST') {
    const { ids } = (await request.json()) as { ids: string[] };
    return Response.json(Object.fromEntries(ids.map((id) => [id, GENES[id] ?? null])));
  }

  if (parts[0] === 'lookup' && parts[1] === 'id') {
    // Like Ensembl, a versioned stable ID is not found, even for the current version.
    const record = GENES[parts[2]!];
    return record
      ? Response.json(record)
      : Response.json({ error: `ID '${parts[2]}' not found` }, { status: 400 });
  }

  if (parts[0] === 'xrefs' && parts[1] === 'symbol') {
    const [species, symbol] = [parts[2]!, parts[3]!];
    xrefEvents.push(`start:${symbol}`);
    xrefInFlight++;
    xrefMaxInFlight = Math.max(xrefMaxInFlight, xrefInFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    xrefInFlight--;
    xrefEvents.push(`end:${symbol}`);
    if (!SPECIES.has(species)) return badSpecies(species);
    const ids = XREFS[symbol.toUpperCase()] ?? [];
    return Response.json(ids.map((id) => ({ id, type: 'gene' })));
  }

  if (parts[0] === 'info' && parts[1] === 'assembly') {
    return Response.json({
      assembly_name: 'GRCh38.p14',
      default_coord_system_version: 'GRCh38',
      top_level_region: REFERENCE_REGIONS.map((name) => ({ name, coord_system: 'chromosome' })),
    });
  }

  if (parts[0] === 'archive' && parts[1] === 'id' && request.method === 'POST') {
    // Like Ensembl: entries only for IDs it knows, echoed as sent, and null when it knows none.
    const { id: ids } = (await request.json()) as { id: string[] };
    if (archiveAnswer) return archiveAnswer(ids);
    const entries = ids.flatMap((id) => (Object.hasOwn(ARCHIVE, id) ? [ARCHIVE[id]!] : []));
    return Response.json(entries.length ? entries : null);
  }

  throw new Error(`Unrouted Ensembl request: ${request.method} ${request.url}`);
}

let http: FetchMockHarness;

beforeEach(() => {
  // Strict: an unrouted request throws, so an unexpected upstream call fails the test.
  http = createFetchMock();
  http.route({ match: () => true, respond: ensembl });
  http.install();
  initEnsemblService({} as AppConfig, createInMemoryStorage());
  xrefEvents = [];
  xrefInFlight = 0;
  xrefMaxInFlight = 0;
  archiveAnswer = undefined;
});

afterEach(() => {
  http.restore();
});

const requests = (pattern: RegExp) => http.calls.filter((c) => pattern.test(c.request.url));

type ToolContractResult = Awaited<ReturnType<typeof runToolContract>>;

function contentText(result: ToolContractResult): string {
  return (result.content ?? [])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

const recoveryOf = (reason: string) =>
  ensemblLookupGene.errors!.find((e) => e.reason === reason)!.recovery;

/**
 * The recovery an ID the archive names no retirement for gets: ID advice, since an ID lookup
 * takes no species and has no symbol spelling (issue #98).
 */
const ID_ADVICE =
  'Check the ID for typos: a version suffix is already dropped from an ENS… or LRG ID, so an ID still not found is mistyped or retired. Look the gene up with the symbol field to get its current stable ID.';

/** Runs a call to completion under fake timers, stepping through every retry backoff. */
async function settle(run: Promise<ToolContractResult>): Promise<ToolContractResult> {
  let done = false;
  const tracked = run.finally(() => {
    done = true;
  });
  // Jump to each actual retry or deadline instead of stepping through idle fake time.
  while (!done) await vi.advanceTimersToNextTimerAsync();
  return tracked;
}

describe('bounded batch partitions (issue #50)', () => {
  it.each([20, 21, 1000])(
    'partitions exactly %i distinct submitted queries in both modes',
    async (count) => {
      for (const mode of ['ids', 'symbols'] as const) {
        const queries = Array.from({ length: count }, (_, i) =>
          i === 0 ? (mode === 'ids' ? 'ENSG00000139618' : 'BRCA2') : `missing-${i}`,
        );
        const before = http.calls.length;
        const result = await runToolContract(ensemblLookupGene, { [mode]: queries });
        expect(result.isError).toBeUndefined();
        const batch = (
          result.structuredContent as {
            batch: {
              succeeded: { query: string }[];
              failed: { query: string }[];
              omitted: string[];
            };
          }
        ).batch;
        expect(batch.succeeded.map((row) => row.query)).toEqual(queries.slice(0, 1));
        expect(batch.failed.map((row) => row.query)).toEqual(queries.slice(1, Math.min(20, count)));
        expect(batch.omitted).toEqual(queries.slice(20));
        const calls = http.calls.slice(before);
        expect(
          ((await calls[0]!.request.clone().json()) as Record<string, string[]>)[mode]!.sort(),
        ).toEqual(queries.slice(0, 20).sort());
        // An ids batch adds one archive read covering every miss (issue #98).
        expect(calls).toHaveLength(mode === 'ids' ? 2 : 20);
        if (mode === 'ids') {
          expect(((await calls[1]!.request.clone().json()) as { id: string[] }).id).toEqual(
            queries.slice(1, 20),
          );
        }
      }
    },
  );

  it('characterizes trimming, distinct order, version attribution and typed misses', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: [' ENSG00000139618.17 ', 'missing', 'ENSG00000139618.17', 'ENSG00000141510'],
    });
    expect(result.structuredContent).toMatchObject({
      batch: {
        succeeded: [
          { query: 'ENSG00000139618.17', id: 'ENSG00000139618' },
          { query: 'ENSG00000141510' },
        ],
        failed: [{ query: 'missing', reason: 'not_found', recovery: ID_ADVICE }],
      },
    });
    expect((await lookupIdBody()).ids).toEqual(['ENSG00000139618', 'missing', 'ENSG00000141510']);
    expect(contentText(result)).toContain('ENSG00000139618.17');
  });

  it.each(['ids', 'symbols'] as const)(
    'processes the first 20 distinct %s and names only the unattempted remainder',
    async (mode) => {
      const queries =
        mode === 'ids'
          ? [
              'ENSG00000139618.17',
              ...Array.from({ length: 19 }, (_, i) => `missing${i}`),
              'ENSG00000141510',
            ]
          : ['BRCA2', ...Array.from({ length: 19 }, (_, i) => `missing${i}`), 'HER2'];
      const submitted = [...queries.slice(0, 20), ` ${queries[0]} `, ...queries.slice(20)];
      const result = await runToolContract(ensemblLookupGene, { [mode]: submitted });
      expect(result.isError).toBeUndefined();
      const batch = (
        result.structuredContent as {
          batch: {
            succeeded: { query: string }[];
            failed: { query: string; reason: string }[];
            omitted: string[];
          };
        }
      ).batch;
      expect(batch.succeeded.map((r) => r.query)).toEqual(queries.slice(0, 1));
      expect(batch.failed.map((r) => r.query)).toEqual(queries.slice(1, 20));
      expect(batch.failed.every((r) => r.reason === 'not_found')).toBe(true);
      expect(batch.omitted).toEqual(queries.slice(20));
      const body = (await http.calls[0]!.request.clone().json()) as Record<string, string[]>;
      expect(body[mode]!.sort()).toEqual(
        queries
          .slice(0, 20)
          .map((query) => query.replace(/\.[0-9]+$/, ''))
          .sort(),
      );
      if (mode === 'symbols') {
        expect(
          http.calls
            .slice(1)
            .map((call) =>
              decodeURIComponent(new URL(call.request.url).pathname.split('/').at(-1)!),
            )
            .sort(),
        ).toEqual(queries.slice(1, 20).sort());
      }
      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toContain('Resubmit');
      expect(contentText(result)).toContain(notice);
      expect(contentText(result)).toContain(queries[20]);
      expect(contentText(result)).toContain('Omitted');
    },
  );

  it.each(['ids', 'symbols'] as const)(
    'accepts 1000 submitted %s but rejects 1001 without requests',
    async (mode) => {
      const repeated = Array.from({ length: 1000 }, () =>
        mode === 'ids' ? 'ENSG00000139618' : 'BRCA2',
      );
      const valid = await runToolContract(ensemblLookupGene, { [mode]: repeated });
      expect(valid.isError).toBeUndefined();
      expect(valid.structuredContent).toMatchObject({
        batch: { omitted: [], succeeded: [{ query: repeated[0] }], failed: [] },
      });
      const before = http.calls.length;
      const invalid = await runToolContract(ensemblLookupGene, {
        [mode]: [...repeated, repeated[0]!],
      });
      expect(invalid.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(http.calls).toHaveLength(before);
    },
  );
});

async function lookupIdBody(): Promise<{ ids: string[]; expand?: number }> {
  const [call] = requests(LOOKUP_ID);
  return (await call!.request.clone().json()) as { ids: string[]; expand?: number };
}

describe('ensembl_lookup_gene single symbol (issue #20)', () => {
  it('resolves a current symbol with one request', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'BRCA2' });
    expect(result.structuredContent).toMatchObject({ gene: { id: 'ENSG00000139618' } });
    expect((result.structuredContent as { gene: object }).gene).not.toHaveProperty('matchedAlias');
    expect(http.calls).toHaveLength(1);
  });

  it('classifies an unrecognized species as invalid_species with no xref request', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      symbol: 'BRCA2',
      species: 'not_a_species',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'invalid_species', recovery: { hint: recoveryOf('invalid_species') } },
      },
    });
    expect(http.calls).toHaveLength(1);
    expect(requests(XREF)).toHaveLength(0);
  });

  it('resolves TB1 on zea_mays through its alias after 3 requests', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'TB1', species: 'zea_mays' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      gene: { id: 'Zm00001eb054440', displayName: 'TCP1', matchedAlias: 'TB1' },
    });
    expect(contentText(result)).toContain('**Matched alias:** TB1');
    expect(http.calls).toHaveLength(3);
    expect(requests(XREF)[0]!.request.url).toBe(
      'https://rest.ensembl.org/xrefs/symbol/zea_mays/TB1?object_type=gene',
    );
    expect(requests(ASSEMBLY)).toHaveLength(0);
  });

  it('drops the LRG record so HER2 resolves to ERBB2, not an ambiguity', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'HER2' });
    expect(result.structuredContent).toMatchObject({
      gene: { id: 'ENSG00000141736', displayName: 'ERBB2', matchedAlias: 'HER2' },
    });
    expect(result.structuredContent).not.toHaveProperty('ambiguous');
    expect((await lookupIdBody()).ids).toEqual(['ENSG00000141736']);
    expect(http.calls).toHaveLength(3);
  });

  it('excludes the patch copy of GPR172A using the reference regions (4 requests)', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'GPR172A' });
    expect(result.structuredContent).toMatchObject({
      gene: { id: 'ENSG00000185803', chromosome: '8', matchedAlias: 'GPR172A' },
    });
    expect(http.calls).toHaveLength(4);
    expect(requests(ASSEMBLY)[0]!.request.url).toBe(
      'https://rest.ensembl.org/info/assembly/homo_sapiens',
    );
  });

  it('fetches the reference regions once per species for the process', async () => {
    await runToolContract(ensemblLookupGene, { symbol: 'GPR172A' });
    const second = await runToolContract(ensemblLookupGene, { symbol: 'GPR172A' });
    expect(second.structuredContent).toMatchObject({ gene: { id: 'ENSG00000185803' } });
    expect(requests(ASSEMBLY)).toHaveLength(1);
    expect(http.calls).toHaveLength(7);
  });

  it('returns MDR1 as ambiguous with both genes and no gene field (4 requests)', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'MDR1' });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as {
      gene?: unknown;
      ambiguous: { query: string; candidates: { id: string }[]; guidance: string };
    };
    expect(structured.gene).toBeUndefined();
    expect(structured.ambiguous.query).toBe('MDR1');
    expect(structured.ambiguous.candidates.map((c) => c.id)).toEqual([
      'ENSG00000085563',
      'ENSG00000109436',
    ]);
    expect(structured.ambiguous.guidance).toContain('id');
    expect(structured.ambiguous.guidance).toContain('ENSG00000085563');
    const text = contentText(result);
    expect(text).toContain('## Ambiguous symbol: MDR1');
    expect(text).toContain('### ABCB1');
    expect(text).toContain('### TBC1D9');
    expect(text).toContain('**Chromosome:** 4');
    expect(text).toContain(structured.ambiguous.guidance);
    expect(http.calls).toHaveLength(4);
  });

  it('keeps every candidate when the region filter would drop them all', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'PATCHY' });
    const structured = result.structuredContent as { ambiguous: { candidates: { id: string }[] } };
    expect(structured.ambiguous.candidates.map((c) => c.id)).toEqual([
      'ENSG00000999901',
      'ENSG00000999902',
    ]);
  });

  it('throws not_found for an unknown symbol after 2 requests', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'NO_SUCH_GENE_ABC' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'not_found', recovery: { hint: recoveryOf('not_found') } } },
    });
    expect(http.calls).toHaveLength(2);
    expect(requests(LOOKUP_ID)).toHaveLength(0);
  });

  it('honors expand_transcripts on the candidate lookup', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      symbol: 'TB1',
      species: 'zea_mays',
      expand_transcripts: true,
    });
    expect(result.structuredContent).toMatchObject({
      gene: { transcripts: [{ id: 'Zm00001eb054440-T1', isCanonical: true }] },
    });
    expect((await lookupIdBody()).expand).toBe(1);
  });

  it('propagates an upstream error that is not a direct miss without an xref request', async () => {
    http.reset();
    http.route({
      match: LOOKUP_SYMBOL,
      respond: () => Response.json({ error: 'Something unexpected happened' }, { status: 400 }),
    });
    const result = await runToolContract(ensemblLookupGene, { symbol: 'BRCA2' });
    expect(result.isError).toBe(true);
    expect(errorReason(result)).toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });
});

function errorReason(result: ToolContractResult): unknown {
  return (result.structuredContent as { error?: { data?: { reason?: unknown } } }).error?.data
    ?.reason;
}

describe('ensembl_lookup_gene batch (issues #18, #20)', () => {
  it('throws invalid_species for a symbols batch on an unrecognized species after one xref request', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      symbols: ['BRCA2', 'TP53', 'HER2'],
      species: 'not_a_species',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason: 'invalid_species', recovery: { hint: recoveryOf('invalid_species') } },
      },
    });
    expect(requests(LOOKUP_SYMBOL)).toHaveLength(1);
    expect(requests(XREF)).toHaveLength(1);
    expect(http.calls).toHaveLength(2);
  });

  it('lists every symbol of an all-miss batch on a valid species as not_found', async () => {
    const symbols = ['NOPE_A', 'NOPE_B', 'NOPE_C'];
    const result = await runToolContract(ensemblLookupGene, { symbols });
    expect(result.isError).toBeUndefined();
    const batch = (
      result.structuredContent as {
        batch: { succeeded: unknown[]; failed: Record<string, unknown>[] };
      }
    ).batch;
    expect(batch.succeeded).toEqual([]);
    expect(batch.failed.map((f) => [f.query, f.reason, f.recovery])).toEqual(
      symbols.map((s) => [s, 'not_found', recoveryOf('not_found')]),
    );
    expect(requests(XREF)).toHaveLength(3);
    expect(requests(LOOKUP_ID)).toHaveLength(0);
    expect(http.calls).toHaveLength(4);
  });

  it('runs the first miss alone as the species check when nothing resolved directly', async () => {
    await runToolContract(ensemblLookupGene, { symbols: ['NOPE_A', 'NOPE_B', 'NOPE_C'] });
    expect(xrefEvents.slice(0, 2)).toEqual(['start:NOPE_A', 'end:NOPE_A']);
  });

  it('sends no species check when a symbol resolved directly', async () => {
    await runToolContract(ensemblLookupGene, { symbols: ['BRCA2', 'NOPE_A', 'NOPE_B'] });
    // Both misses start before either finishes: no lone first request.
    expect(xrefEvents.slice(0, 2)).toEqual(['start:NOPE_A', 'start:NOPE_B']);
    expect(requests(XREF)).toHaveLength(2);
  });

  it('keeps at most 4 xref requests in flight', async () => {
    const symbols = Array.from({ length: 10 }, (_, i) => `NOPE_${i}`);
    await runToolContract(ensemblLookupGene, { symbols: ['BRCA2', ...symbols] });
    expect(requests(XREF)).toHaveLength(10);
    expect(xrefMaxInFlight).toBe(4);
  });

  it('starts no further xref request once one has failed the batch', async () => {
    const symbols = ['BRCA2', 'BROKEN', ...Array.from({ length: 8 }, (_, i) => `NOPE_${i}`)];
    http.reset();
    http.route({
      match: /\/xrefs\/symbol\/homo_sapiens\/BROKEN\?/,
      respond: () => Response.json({ error: 'Something unexpected happened' }, { status: 400 }),
    });
    http.route({ match: () => true, respond: ensembl });
    const result = await runToolContract(ensemblLookupGene, { symbols });
    expect(result.isError).toBe(true);
    // Let any worker still running finish its in-flight request and try to start another.
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The first wave: BROKEN plus the three requests already in flight beside it.
    expect(requests(XREF)).toHaveLength(4);
  });

  it('lists a symbol the xref route cannot address as not_found, keeping the batch', async () => {
    // Ensembl decodes %2F before routing, so a symbol with a slash 404s as an unknown page.
    http.reset();
    http.route({
      match: /\/xrefs\/symbol\/homo_sapiens\/foo%2Fbar\?/,
      respond: () =>
        Response.json(
          {
            error:
              'page not found. Please check your uri and refer to our documentation https://rest.ensembl.org/',
          },
          { status: 404 },
        ),
    });
    http.route({ match: () => true, respond: ensembl });
    const result = await runToolContract(ensemblLookupGene, {
      symbols: ['BRCA2', 'foo/bar', 'HER2'],
    });
    expect(result.isError).toBeUndefined();
    const { succeeded, failed } = (
      result.structuredContent as {
        batch: { succeeded: Record<string, unknown>[]; failed: Record<string, unknown>[] };
      }
    ).batch;
    expect(succeeded.map((g) => [g.query, g.matchedAlias])).toEqual([
      ['BRCA2', undefined],
      ['HER2', 'HER2'],
    ]);
    expect(failed).toEqual([
      {
        query: 'foo/bar',
        reason: 'not_found',
        error: 'Symbol foo/bar not found in Ensembl for species homo_sapiens.',
        recovery: recoveryOf('not_found'),
      },
    ]);
  });

  it('makes exactly one request for a fully resolved symbols batch', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbols: ['brca2', 'Tp53'] });
    expect(result.structuredContent).toMatchObject({
      batch: {
        succeeded: [
          { query: 'brca2', id: 'ENSG00000139618' },
          { query: 'Tp53', id: 'ENSG00000141510' },
        ],
        failed: [],
      },
    });
    expect(http.calls).toHaveLength(1);
  });

  it('makes one lookup request and one archive read for an ids batch, with typed failed items', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: ['ENSG99999999999', 'ENSG00000139618'],
    });
    expect(result.structuredContent).toMatchObject({
      batch: {
        succeeded: [{ query: 'ENSG00000139618', id: 'ENSG00000139618' }],
        failed: [
          {
            query: 'ENSG99999999999',
            reason: 'not_found',
            error: 'ID ENSG99999999999 not found in Ensembl.',
            recovery: ID_ADVICE,
          },
        ],
      },
    });
    expect(http.calls.map((c) => new URL(c.request.url).pathname)).toEqual([
      '/lookup/id',
      '/archive/id',
    ]);
  });

  it('resolves a mixed batch: direct hit, alias hit, ambiguous, patch filter, and miss', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      symbols: ['MDR1', 'brca2', 'HER2', 'NO_SUCH_GENE_ABC', 'GPR172A'],
    });
    const { succeeded, failed } = (
      result.structuredContent as {
        batch: { succeeded: Record<string, unknown>[]; failed: Record<string, unknown>[] };
      }
    ).batch;

    // Input order, each carrying the submitted query.
    expect(succeeded.map((g) => [g.query, g.id, g.matchedAlias])).toEqual([
      ['brca2', 'ENSG00000139618', undefined],
      ['HER2', 'ENSG00000141736', 'HER2'],
      ['GPR172A', 'ENSG00000185803', 'GPR172A'],
    ]);
    const [ambiguous, missing] = failed;
    expect(ambiguous).toMatchObject({
      query: 'MDR1',
      reason: 'ambiguous',
      error: 'Symbol MDR1 maps to 2 genes in homo_sapiens.',
    });
    expect((ambiguous!.candidates as { id: string }[]).map((c) => c.id)).toEqual([
      'ENSG00000085563',
      'ENSG00000109436',
    ]);
    expect(ambiguous!.recovery).toContain('ABCB1 (ENSG00000085563), TBC1D9 (ENSG00000109436)');
    expect(ambiguous!.recovery).toContain('with id set to');
    expect(missing).toEqual({
      query: 'NO_SUCH_GENE_ABC',
      reason: 'not_found',
      error: 'Symbol NO_SUCH_GENE_ABC not found in Ensembl for species homo_sapiens.',
      recovery: recoveryOf('not_found'),
    });

    // 1 batch POST + 4 xrefs + 1 POST /lookup/id + 1 assembly fetch.
    expect(requests(LOOKUP_SYMBOL)).toHaveLength(1);
    expect(requests(XREF)).toHaveLength(4);
    expect(requests(LOOKUP_ID)).toHaveLength(1);
    expect(requests(ASSEMBLY)).toHaveLength(1);
    expect(http.calls).toHaveLength(7);
    expect((await lookupIdBody()).ids.sort()).toEqual(
      [
        'ENSG00000085563',
        'ENSG00000109436',
        'ENSG00000141736',
        'ENSG00000185803',
        'ENSG00000285112',
      ].sort(),
    );

    const text = contentText(result);
    expect(text).toContain('**Query:** HER2');
    expect(text).toContain('**Matched alias:** HER2');
    expect(text).toContain('- **MDR1** (ambiguous)');
    expect(text).toContain('#### TBC1D9');
    expect(text).toContain(recoveryOf('not_found'));
    expect(text).toContain(ambiguous!.recovery as string);
  });
});

describe('ensembl_lookup_gene symbols batch when Ensembl does not answer an alias lookup', () => {
  const XREF_OF = (symbol: string) => new RegExp(`/xrefs/symbol/[^/]+/${symbol}\\?`);
  const html503 = () =>
    new Response('<!DOCTYPE html><html><body>503 Service Unavailable</body></html>', {
      status: 503,
      headers: { 'content-type': 'text/html' },
    });

  /** Re-routes the fake: the given patterns answer an HTML 503 on every attempt. */
  const routeWithOutage = (...down: RegExp[]) => {
    http.reset();
    for (const match of down) http.route({ match, respond: html503 });
    http.route({ match: () => true, respond: ensembl });
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  type Batch = { succeeded: Record<string, unknown>[]; failed: Record<string, unknown>[] };
  const batchOf = (result: ToolContractResult) =>
    (result.structuredContent as { batch: Batch }).batch;

  it('keeps direct and alias hits when one miss fails after its retries', async () => {
    routeWithOutage(XREF_OF('BROKEN'));
    const result = await settle(
      runToolContract(ensemblLookupGene, { symbols: ['BRCA2', 'BROKEN', 'HER2', 'NOPE_A'] }),
    );
    expect(result.isError).toBeUndefined();
    const { succeeded, failed } = batchOf(result);
    expect(succeeded.map((g) => [g.query, g.id, g.matchedAlias])).toEqual([
      ['BRCA2', 'ENSG00000139618', undefined],
      ['HER2', 'ENSG00000141736', 'HER2'],
    ]);
    expect(failed.map((f) => [f.query, f.reason])).toEqual([
      ['BROKEN', 'unavailable'],
      ['NOPE_A', 'not_found'],
    ]);
    const [unavailable] = failed;
    expect(unavailable!.error).toContain('BROKEN');
    expect(unavailable!.error).toContain('failed after 4 attempts');
    expect(unavailable!.recovery).toMatch(/retry/i);
    expect(unavailable!.recovery).toContain('symbol');
    // The failing miss was retried; every other request ran once.
    expect(requests(XREF_OF('BROKEN'))).toHaveLength(4);
    expect(requests(XREF)).toHaveLength(6);
    expect(requests(LOOKUP_ID)).toHaveLength(1);

    const text = contentText(result);
    expect(text).toContain('**Succeeded:** 2 | **Failed:** 2');
    expect(text).toContain('- **BROKEN** (unavailable)');
    expect(text).toContain(unavailable!.recovery as string);
  });

  it('runs the remaining misses when the species-check miss fails, and reports no species verdict', async () => {
    routeWithOutage(XREF_OF('BROKEN'));
    const result = await settle(
      runToolContract(ensemblLookupGene, { symbols: ['BROKEN', 'HER2', 'NOPE_A'] }),
    );
    expect(result.isError).toBeUndefined();
    const { succeeded, failed } = batchOf(result);
    expect(succeeded.map((g) => [g.query, g.matchedAlias])).toEqual([['HER2', 'HER2']]);
    expect(failed.map((f) => [f.query, f.reason])).toEqual([
      ['BROKEN', 'unavailable'],
      ['NOPE_A', 'not_found'],
    ]);
    // The species check ran alone first: its four attempts precede every other xref.
    const order = requests(XREF).map((c) => new URL(c.request.url).pathname.split('/').at(-1));
    expect(order.slice(0, 4)).toEqual(['BROKEN', 'BROKEN', 'BROKEN', 'BROKEN']);
    expect(order.slice(4).sort()).toEqual(['HER2', 'NOPE_A']);
  });

  it('still throws invalid_species when a later miss shows the species is unknown', async () => {
    routeWithOutage(XREF_OF('BROKEN'));
    const result = await settle(
      runToolContract(ensemblLookupGene, {
        symbols: ['BROKEN', 'NOPE_A'],
        species: 'not_a_species',
      }),
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'invalid_species' } },
    });
  });

  it('reports an unanswered species check as unavailable, never as an invalid species', async () => {
    routeWithOutage(XREF_OF('BROKEN'));
    const result = await settle(
      runToolContract(ensemblLookupGene, { symbols: ['BROKEN'], species: 'not_a_species' }),
    );
    expect(result.isError).toBeUndefined();
    expect(batchOf(result).failed.map((f) => [f.query, f.reason])).toEqual([
      ['BROKEN', 'unavailable'],
    ]);
  });

  it('marks alias candidates unavailable when their gene lookup fails, keeping the rest', async () => {
    routeWithOutage(LOOKUP_ID);
    const result = await settle(
      runToolContract(ensemblLookupGene, { symbols: ['BRCA2', 'HER2', 'NOPE_A'] }),
    );
    expect(result.isError).toBeUndefined();
    const { succeeded, failed } = batchOf(result);
    expect(succeeded.map((g) => g.query)).toEqual(['BRCA2']);
    expect(failed.map((f) => [f.query, f.reason])).toEqual([
      ['HER2', 'unavailable'],
      ['NOPE_A', 'not_found'],
    ]);
  });

  it('keeps throwing ServiceUnavailable for a single symbol whose alias lookup fails', async () => {
    routeWithOutage(XREF_OF('BROKEN'));
    const result = await settle(runToolContract(ensemblLookupGene, { symbol: 'BROKEN' }));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: -32000 } });
    expect(errorReason(result)).toBeUndefined();
  });

  it('fails a cancelled batch as cancelled, never as a degraded success', async () => {
    const controller = new AbortController();
    http.reset();
    http.route({
      match: XREF_OF('BROKEN'),
      respond: () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    http.route({ match: () => true, respond: ensembl });
    const result = await settle(
      runToolContract(
        ensemblLookupGene,
        { symbols: ['BRCA2', 'BROKEN', 'HER2'] },
        { context: { signal: controller.signal } },
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
    expect((result.structuredContent as Record<string, unknown>).batch).toBeUndefined();
  });

  it('documents the unavailable reason on the failed-item output', () => {
    const description = JSON.stringify(z.toJSONSchema(ensemblLookupGene.output));
    expect(description).toContain('unavailable');
  });
});

describe('ensembl_lookup_gene versioned stable IDs (issue #41)', () => {
  it('resolves a versioned id to the current record', async () => {
    const result = await runToolContract(ensemblLookupGene, { id: 'ENSG00000139618.19' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      gene: { id: 'ENSG00000139618', displayName: 'BRCA2' },
    });
    expect(contentText(result)).toContain('**ID:** ENSG00000139618');
    expect(http.calls.map((c) => c.request.url)).toEqual([
      'https://rest.ensembl.org/lookup/id/ENSG00000139618',
    ]);
  });

  it('keeps not_found for a versioned ID Ensembl does not hold', async () => {
    const result = await runToolContract(ensemblLookupGene, { id: 'ENSG99999999999.4' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32001,
        data: { reason: 'not_found', recovery: { hint: ID_ADVICE } },
      },
    });
    expect(contentText(result)).toContain('Gene ID "ENSG99999999999.4" not found in Ensembl.');
    expect(http.calls[0]?.request.url).toBe('https://rest.ensembl.org/lookup/id/ENSG99999999999');
  });

  it('resolves an ids batch in one lookup request, each item echoing the ID as submitted', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: [
        'ENSG00000139618.19',
        'ENSG00000141510.21',
        'ENSG00000139618',
        'AT3G52430.1',
        'ENSG99999999999.2',
        'ENSG00000139618.19',
      ],
    });
    const { succeeded, failed } = (
      result.structuredContent as {
        batch: { succeeded: Record<string, unknown>[]; failed: Record<string, unknown>[] };
      }
    ).batch;
    // Inputs that differ only by version are separate items with the same record.
    expect(succeeded.map((g) => [g.query, g.id])).toEqual([
      ['ENSG00000139618.19', 'ENSG00000139618'],
      ['ENSG00000141510.21', 'ENSG00000141510'],
      ['ENSG00000139618', 'ENSG00000139618'],
      ['AT3G52430.1', 'AT3G52430.1'],
    ]);
    expect(failed).toEqual([
      {
        query: 'ENSG99999999999.2',
        reason: 'not_found',
        error: 'ID ENSG99999999999.2 not found in Ensembl.',
        recovery: ID_ADVICE,
      },
    ]);
    // One lookup, then one archive read for the miss (issue #98).
    expect(http.calls).toHaveLength(2);
    expect((await lookupIdBody()).ids).toEqual([
      'ENSG00000139618',
      'ENSG00000141510',
      'AT3G52430.1',
      'ENSG99999999999',
    ]);
    const text = contentText(result);
    expect(text).toContain('**Query:** ENSG00000139618.19');
    expect(text).toContain('**Succeeded:** 4 | **Failed:** 1');
  });

  it('describes the version handling on id and ids', () => {
    const { id, ids } = ensemblLookupGene.input.shape;
    expect(id.description).toContain('version suffix');
    expect(ids.description).toContain('version suffix');
    expect(ids.description).toContain('as submitted');
    expect(recoveryOf('not_found')).not.toContain('omitting the version');
  });
});

describe('ensembl_lookup_gene object type (issue #67)', () => {
  const EXPAND_REFUSAL = { error: 'Expand option only available for Genes and Transcripts' };

  /** Real `/lookup/id` response shapes captured from rest.ensembl.org across species and object types. */
  const OBJECTS = new Map<string, Record<string, unknown>>([
    [
      'ENSG00000244734',
      {
        id: 'ENSG00000244734',
        object_type: 'Gene',
        display_name: 'HBB',
        canonical_transcript: 'ENST00000335295.4',
        species: 'homo_sapiens',
        biotype: 'protein_coding',
        seq_region_name: '11',
        start: 5225464,
        end: 5229395,
        strand: -1,
        assembly_name: 'GRCh38',
        Transcript: [
          {
            id: 'ENST00000335295',
            object_type: 'Transcript',
            Parent: 'ENSG00000244734',
            display_name: 'HBB-201',
            is_canonical: 1,
            MANE: [{ type: 'MANE_Select', refseq_match: 'NM_000518.5' }],
          },
        ],
      },
    ],
    [
      'ENST00000335295',
      {
        id: 'ENST00000335295',
        object_type: 'Transcript',
        Parent: 'ENSG00000244734',
        display_name: 'HBB-201',
        species: 'homo_sapiens',
        biotype: 'protein_coding',
        seq_region_name: '11',
        start: 5225464,
        end: 5227071,
        strand: -1,
        assembly_name: 'GRCh38',
        is_canonical: 1,
        length: 628,
      },
    ],
    [
      'AT1G01010.1',
      {
        id: 'AT1G01010.1',
        object_type: 'Transcript',
        Parent: 'AT1G01010',
        display_name: 'NAC001-201',
        species: 'arabidopsis_thaliana',
        biotype: 'protein_coding',
        seq_region_name: '1',
        start: 3631,
        end: 5899,
        strand: 1,
        assembly_name: 'TAIR10',
        is_canonical: 1,
      },
    ],
    [
      'YFL039C',
      {
        id: 'YFL039C',
        object_type: 'Gene',
        display_name: 'ACT1',
        canonical_transcript: 'YFL039C_mRNA.',
        species: 'saccharomyces_cerevisiae',
        biotype: 'protein_coding',
        seq_region_name: 'VI',
        start: 53260,
        end: 54696,
        strand: -1,
        assembly_name: 'R64-1-1',
      },
    ],
    [
      'LRG_1t1',
      {
        id: 'LRG_1t1',
        object_type: 'Transcript',
        Parent: 'LRG_1',
        species: 'homo_sapiens',
        biotype: 'LRG_gene',
        seq_region_name: 'LRG_1',
        start: 5001,
        end: 22544,
        strand: 1,
        is_canonical: 1,
      },
    ],
    [
      'ENSG00000141510',
      {
        id: 'ENSG00000141510',
        display_name: 'TP53',
        species: 'homo_sapiens',
        seq_region_name: '17',
      },
    ],
    [
      'ENSP00000333994',
      {
        id: 'ENSP00000333994',
        object_type: 'Translation',
        Parent: 'ENST00000335295',
        species: 'homo_sapiens',
        start: 5225598,
        end: 5227021,
        length: 147,
        version: 3,
      },
    ],
    [
      'ENSP_ORPHAN',
      {
        id: 'ENSP_ORPHAN',
        object_type: 'Translation',
        species: 'homo_sapiens',
        start: 100,
        end: 200,
        length: 33,
      },
    ],
    [
      'ENSE00001829867',
      {
        id: 'ENSE00001829867',
        object_type: 'Exon',
        species: 'homo_sapiens',
        seq_region_name: '11',
        start: 5226930,
        end: 5227071,
        strand: -1,
        assembly_name: 'GRCh38',
      },
    ],
    [
      'ENSMUSP00000104298',
      {
        id: 'ENSMUSP00000104298',
        object_type: 'Translation',
        Parent: 'ENSMUST00000108658',
        species: 'mus_musculus',
        start: 69477717,
        end: 69482257,
        length: 390,
      },
    ],
    [
      'ENSMUSE00002201586',
      {
        id: 'ENSMUSE00002201586',
        object_type: 'Exon',
        species: 'mus_musculus',
        seq_region_name: '11',
        start: 69471109,
        end: 69471341,
        strand: 1,
        assembly_name: 'GRCm39',
      },
    ],
    [
      'FBpp0311818',
      {
        id: 'FBpp0311818',
        object_type: 'Translation',
        Parent: 'FBtr0345894',
        species: 'drosophila_melanogaster',
        start: 5902698,
        end: 5903828,
        length: 376,
      },
    ],
    [
      'FBtr0345894-E1',
      {
        id: 'FBtr0345894-E1',
        object_type: 'Exon',
        species: 'drosophila_melanogaster',
        seq_region_name: 'X',
        start: 5900861,
        end: 5901013,
        strand: 1,
        assembly_name: 'BDGP6.54',
      },
    ],
    [
      'LRG_1p1',
      {
        id: 'LRG_1p1',
        object_type: 'Translation',
        Parent: 'LRG_1t1',
        species: 'homo_sapiens',
        start: 5127,
        end: 21138,
        length: 1464,
      },
    ],
    [
      'ENSR00000000001',
      {
        id: 'ENSR00000000001',
        object_type: 'RegulatoryFeature',
        species: 'homo_sapiens',
      },
    ],
  ]);

  const NON_EXPANDABLE = new Set(['Translation', 'Exon']);

  /** Ensembl `/lookup/id` fake reproducing GET expand refusals and POST expand null coercion. */
  async function lookupIdFake(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] === 'lookup' && parts[1] === 'id') {
      const expanded = url.searchParams.get('expand') === '1';
      if (request.method === 'POST') {
        const { ids } = (await request.json()) as { ids: string[] };
        const out: Record<string, Record<string, unknown> | null> = {};
        for (const id of ids) {
          const rec = OBJECTS.get(id);
          if (!rec || (expanded && NON_EXPANDABLE.has(String(rec.object_type)))) {
            out[id] = null;
          } else {
            out[id] = rec;
          }
        }
        return Response.json(out);
      }
      const key = parts[2]!;
      const rec = OBJECTS.get(key);
      if (!rec) return Response.json({ error: `ID '${key}' not found` }, { status: 400 });
      if (expanded && NON_EXPANDABLE.has(String(rec.object_type))) {
        return Response.json(EXPAND_REFUSAL, { status: 400 });
      }
      return Response.json(rec);
    }
    if (parts[0] === 'lookup' && parts[1] === 'symbol') {
      return Response.json(
        { error: `No valid lookup found for symbol ${parts[3]}` },
        { status: 400 },
      );
    }
    if (parts[0] === 'xrefs' && parts[1] === 'symbol') {
      if (parts[3] === 'MIXED_ALIAS') {
        return Response.json([
          { id: 'ENSG00000244734', type: 'gene' },
          { id: 'ENSP00000333994', type: 'gene' },
        ]);
      }
      return Response.json([]);
    }
    return ensembl(request);
  }

  beforeEach(() => {
    http.reset();
    http.route({ match: () => true, respond: lookupIdFake });
  });

  // Characterization: accepted Gene, Transcript, and untyped records continue succeeding in 1 request.
  it.each([
    { id: 'ENSG00000244734', displayName: 'HBB', parentGeneId: undefined },
    { id: 'ENST00000335295', displayName: 'HBB-201', parentGeneId: 'ENSG00000244734' },
    { id: 'AT1G01010.1', displayName: 'NAC001-201', parentGeneId: 'AT1G01010' },
    { id: 'YFL039C', displayName: 'ACT1', parentGeneId: undefined },
    { id: 'LRG_1t1', displayName: undefined, parentGeneId: 'LRG_1' },
    { id: 'ENSG00000141510', displayName: 'TP53', parentGeneId: undefined },
  ])(
    'accepts $id (Gene, Transcript, or omitted object_type) in 1 request',
    async ({ id, displayName, parentGeneId }) => {
      for (const expand_transcripts of [false, true]) {
        const before = http.calls.length;
        const result = await runToolContract(ensemblLookupGene, { id, expand_transcripts });
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          gene: {
            id,
            ...(displayName && { displayName }),
            ...(parentGeneId && { parentGeneId }),
          },
        });
        expect(http.calls.slice(before)).toHaveLength(1);
      }
    },
  );

  it.each([
    ['empty string', ''],
    ['null', null],
  ])(
    'treats %s object_type as omitted rather than wrong_object_type',
    async (_label, objectType) => {
      http.reset();
      http.route({
        match: () => true,
        respond: () =>
          Response.json({
            id: 'ENSG_BLANK_TYPE',
            object_type: objectType,
            display_name: 'BLANK_TYPE',
            species: 'homo_sapiens',
          }),
      });
      const result = await runToolContract(ensemblLookupGene, { id: 'ENSG_BLANK_TYPE' });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        gene: { id: 'ENSG_BLANK_TYPE', displayName: 'BLANK_TYPE' },
      });
    },
  );

  it.each([
    {
      id: 'ENSP00000333994',
      objectType: 'Translation',
      parentId: 'ENST00000335295',
      hintContains: ['ensembl_lookup_gene', 'ENST00000335295', 'ensembl_get_sequence', 'protein'],
    },
    {
      id: 'ENSP_ORPHAN',
      objectType: 'Translation',
      parentId: undefined,
      hintContains: ['ensembl_get_sequence', 'ENSP_ORPHAN', 'protein'],
    },
    {
      id: 'ENSE00001829867',
      objectType: 'Exon',
      parentId: undefined,
      hintContains: ['ensembl_get_sequence', 'ENSE00001829867'],
    },
    {
      id: 'ENSMUSP00000104298',
      objectType: 'Translation',
      parentId: 'ENSMUST00000108658',
      hintContains: ['ensembl_lookup_gene', 'ENSMUST00000108658', 'ensembl_get_sequence'],
    },
    {
      id: 'ENSMUSE00002201586',
      objectType: 'Exon',
      parentId: undefined,
      hintContains: ['ensembl_get_sequence', 'ENSMUSE00002201586'],
    },
    {
      id: 'FBpp0311818',
      objectType: 'Translation',
      parentId: 'FBtr0345894',
      hintContains: ['ensembl_lookup_gene', 'FBtr0345894', 'ensembl_get_sequence'],
    },
    {
      id: 'FBtr0345894-E1',
      objectType: 'Exon',
      parentId: undefined,
      hintContains: ['ensembl_get_sequence', 'FBtr0345894-E1'],
    },
    {
      id: 'LRG_1p1',
      objectType: 'Translation',
      parentId: 'LRG_1t1',
      hintContains: ['ensembl_lookup_gene', 'LRG_1t1', 'ensembl_get_sequence'],
    },
  ])(
    'rejects single $id ($objectType) as wrong_object_type (unexpanded=1 req, expanded=2 reqs)',
    async ({ id, objectType, parentId, hintContains }) => {
      for (const expand_transcripts of [false, true]) {
        const before = http.calls.length;
        const result = await runToolContract(ensemblLookupGene, { id, expand_transcripts });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: {
              reason: 'wrong_object_type',
              objectType,
              ...(parentId ? { parentId } : {}),
            },
          },
        });
        const data = (result.structuredContent as { error: { data: Record<string, unknown> } })
          .error.data;
        if (!parentId) expect(data).not.toHaveProperty('parentId');
        const hint = (data.recovery as { hint: string }).hint;
        for (const token of hintContains) expect(hint).toContain(token);

        const text = contentText(result);
        expect(text).toContain(id);
        expect(text).toContain(objectType);
        expect(text).toContain(`Recovery: ${hint}`);
        expect(text).toContain('(reason wrong_object_type)');

        const calls = http.calls.slice(before).map((c) => c.request.url);
        expect(calls).toHaveLength(expand_transcripts ? 2 : 1);
      }
    },
  );

  it('rejects an unknown object_type with the declared wrong_object_type contract recovery', async () => {
    const result = await runToolContract(ensemblLookupGene, { id: 'ENSR00000000001' });
    expect(result.isError).toBe(true);
    const declared = recoveryOf('wrong_object_type');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: {
          reason: 'wrong_object_type',
          objectType: 'RegulatoryFeature',
          recovery: { hint: declared },
        },
      },
    });
    expect(contentText(result)).toContain(`Recovery: ${declared}`);
    expect(http.calls).toHaveLength(1);
  });

  it('rejects non-gene/non-transcript IDs in unexpanded batch in 1 request', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: [
        'ENSG00000244734',
        'ENST00000335295',
        'ENSP00000333994.3',
        'ENSE00001829867',
        'ENSMUSP00000104298',
        'ENSMUSE00002201586',
        'FBpp0311818',
        'FBtr0345894-E1',
        'LRG_1p1',
        'ENSR00000000001',
        'ENSG00000000000',
      ],
    });
    expect(result.isError).toBeUndefined();
    const { succeeded, failed } = (
      result.structuredContent as {
        batch: {
          succeeded: Array<{ query: string; id: string; parentGeneId?: string }>;
          failed: Array<{ query: string; reason: string; error: string; recovery: string }>;
        };
      }
    ).batch;
    expect(succeeded.map((s) => [s.query, s.id, s.parentGeneId])).toEqual([
      ['ENSG00000244734', 'ENSG00000244734', undefined],
      ['ENST00000335295', 'ENST00000335295', 'ENSG00000244734'],
    ]);
    expect(failed.map((f) => [f.query, f.reason])).toEqual([
      ['ENSP00000333994.3', 'wrong_object_type'],
      ['ENSE00001829867', 'wrong_object_type'],
      ['ENSMUSP00000104298', 'wrong_object_type'],
      ['ENSMUSE00002201586', 'wrong_object_type'],
      ['FBpp0311818', 'wrong_object_type'],
      ['FBtr0345894-E1', 'wrong_object_type'],
      ['LRG_1p1', 'wrong_object_type'],
      ['ENSR00000000001', 'wrong_object_type'],
      ['ENSG00000000000', 'not_found'],
    ]);
    expect(failed[0]!.error).toContain('ENSP00000333994.3');
    expect(failed[0]!.error).toContain('Translation');
    expect(failed[0]!.recovery).toContain('ENST00000335295');
    expect(failed[1]!.error).toContain('Exon');
    expect(failed[1]!.recovery).toContain('ensembl_get_sequence');
    expect(failed[7]!.recovery).toBe(recoveryOf('wrong_object_type'));
    // The lookup, then one archive read for the one not_found ID only (issue #98).
    expect(http.calls).toHaveLength(2);
    expect(await http.calls[1]!.request.clone().json()).toEqual({ id: ['ENSG00000000000'] });

    const text = contentText(result);
    expect(text).toContain('- **ENSP00000333994.3** (wrong_object_type):');
    expect(text).toContain('- **ENSE00001829867** (wrong_object_type):');
    expect(text).toContain('- **ENSG00000000000** (not_found):');
    expect(text).toContain(failed[0]!.recovery);
  });

  it('separates wrong_object_type from not_found on expanded batch with 1 secondary POST on null IDs only', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: ['ENSG00000244734', 'ENSP00000333994', 'ENSE00001829867', 'ENSG00000000000'],
      expand_transcripts: true,
    });
    expect(result.isError).toBeUndefined();
    const { succeeded, failed } = (
      result.structuredContent as {
        batch: {
          succeeded: Array<{ query: string; id: string; transcripts?: unknown[] }>;
          failed: Array<{ query: string; reason: string; error: string; recovery: string }>;
        };
      }
    ).batch;
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]!.id).toBe('ENSG00000244734');
    expect(succeeded[0]!.transcripts).toHaveLength(1);
    expect(failed.map((f) => [f.query, f.reason])).toEqual([
      ['ENSP00000333994', 'wrong_object_type'],
      ['ENSE00001829867', 'wrong_object_type'],
      ['ENSG00000000000', 'not_found'],
    ]);
    // Exactly 3 requests: expanded POST for all 4, unexpanded POST for the 3 null IDs only,
    // and one archive read for the one ID still not found (issue #98).
    expect(http.calls).toHaveLength(3);
    expect(http.calls[0]!.request.url).toBe('https://rest.ensembl.org/lookup/id?expand=1&mane=1');
    expect(http.calls[1]!.request.url).toBe('https://rest.ensembl.org/lookup/id');
    const secondBody = (await http.calls[1]!.request.clone().json()) as {
      ids: string[];
      expand?: number;
    };
    expect(secondBody).toEqual({
      ids: ['ENSP00000333994', 'ENSE00001829867', 'ENSG00000000000'],
    });
    expect(http.calls[2]!.request.url).toBe('https://rest.ensembl.org/archive/id');
    expect(await http.calls[2]!.request.clone().json()).toEqual({ id: ['ENSG00000000000'] });
  });

  it('spends only 1 request on expanded batch when every ID resolves', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: ['ENSG00000244734', 'ENST00000335295'],
      expand_transcripts: true,
    });
    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });

  it('keeps gene hits only in resolveSymbolAliases when a candidate returns a non-gene object_type', async () => {
    const result = await runToolContract(ensemblLookupGene, { symbol: 'MIXED_ALIAS' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      gene: { id: 'ENSG00000244734', displayName: 'HBB', matchedAlias: 'MIXED_ALIAS' },
    });
  });

  it('describes gene, transcript, and wrong_object_type on the id input', () => {
    const desc = ensemblLookupGene.input.shape.id.description ?? '';
    expect(desc).toContain('ENSG');
    expect(desc).toContain('ENST');
    expect(desc).toContain('wrong_object_type');
  });

  describe('expanded batch when secondary unexpanded POST fails', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      {
        label: '400',
        respond: () => Response.json({ error: 'Lookup refused' }, { status: 400 }),
      },
      {
        label: '429',
        respond: () => new Response('', { status: 429, headers: { 'Retry-After': '1' } }),
      },
      {
        label: '503',
        respond: () => Response.json({ error: 'Service Unavailable' }, { status: 503 }),
      },
      {
        label: 'network error',
        respond: () => Promise.reject(new TypeError('fetch failed')),
      },
      {
        label: 'timeout',
        respond: (request: Request) =>
          new Promise<Response>((_, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason));
          }),
      },
    ])(
      'keeps succeeded genes and marks unresolved IDs unavailable (never not_found) on secondary $label',
      async ({ respond }) => {
        http.reset();
        http.route({
          match: (req) =>
            req.method === 'POST' &&
            new URL(req.url).pathname === '/lookup/id' &&
            !new URL(req.url).searchParams.has('expand'),
          respond,
        });
        http.route({ match: () => true, respond: lookupIdFake });

        const result = await settle(
          runToolContract(ensemblLookupGene, {
            ids: ['ENSG00000244734', 'ENSP00000333994', 'ENSG00000000000'],
            expand_transcripts: true,
          }),
        );
        expect(result.isError).toBeUndefined();
        const { succeeded, failed } = (
          result.structuredContent as {
            batch: {
              succeeded: Array<{ query: string; id: string }>;
              failed: Array<{ query: string; reason: string; error: string; recovery: string }>;
            };
          }
        ).batch;
        expect(succeeded.map((g) => g.id)).toEqual(['ENSG00000244734']);
        expect(failed.map((f) => [f.query, f.reason])).toEqual([
          ['ENSP00000333994', 'unavailable'],
          ['ENSG00000000000', 'unavailable'],
        ]);
        expect(failed[0]!.error).toContain('ENSP00000333994');
        expect(failed[0]!.error).toContain('expanded lookup');
        expect(failed[0]!.recovery).toContain('expand_transcripts');

        const text = contentText(result);
        expect(text).toContain('- **ENSP00000333994** (unavailable):');
        expect(text).toContain(failed[0]!.recovery);
      },
    );

    it('rethrows caller cancellation on the secondary unexpanded POST instead of degrading', async () => {
      const controller = new AbortController();
      http.reset();
      http.route({
        match: (req) =>
          req.method === 'POST' &&
          new URL(req.url).pathname === '/lookup/id' &&
          !new URL(req.url).searchParams.has('expand'),
        respond: () => {
          controller.abort();
          throw new DOMException('The operation was aborted.', 'AbortError');
        },
      });
      http.route({ match: () => true, respond: lookupIdFake });

      const result = await settle(
        runToolContract(
          ensemblLookupGene,
          { ids: ['ENSG00000244734', 'ENSP00000333994'], expand_transcripts: true },
          { context: { signal: controller.signal } },
        ),
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
      expect((result.structuredContent as Record<string, unknown>).batch).toBeUndefined();
    });

    it('propagates unavailable instead of not_found when an expanded alias secondary POST fails', async () => {
      http.reset();
      http.route({
        match: (req) =>
          req.method === 'POST' && new URL(req.url).pathname === '/lookup/symbol/homo_sapiens',
        respond: () => Response.json({}),
      });
      http.route({
        match: (req) =>
          req.method === 'POST' &&
          new URL(req.url).pathname === '/lookup/id' &&
          !new URL(req.url).searchParams.has('expand'),
        respond: () => Response.json({ error: 'Service Unavailable' }, { status: 503 }),
      });
      http.route({ match: () => true, respond: lookupIdFake });

      const result = await settle(
        runToolContract(ensemblLookupGene, {
          symbols: ['MIXED_ALIAS'],
          expand_transcripts: true,
        }),
      );
      expect(result.isError).toBeUndefined();
      const { succeeded, failed } = (
        result.structuredContent as {
          batch: {
            succeeded: Array<{ query: string }>;
            failed: Array<{ query: string; reason: string }>;
          };
        }
      ).batch;
      expect(succeeded).toEqual([]);
      expect(failed).toEqual([
        expect.objectContaining({ query: 'MIXED_ALIAS', reason: 'unavailable' }),
      ]);
    });
  });
});

describe('ensembl_lookup_gene resolved record versions (issue #87)', () => {
  it('returns id ENST00000380152 and version 8 for ENST00000380152.7 on both surfaces', async () => {
    // Captured from live rest.ensembl.org /lookup/id/ENST00000380152 (Ensembl 116)
    http.reset();
    http.route({
      match: LOOKUP_ID,
      respond: (req) => {
        const key = new URL(req.url).pathname.split('/').at(-1)!;
        if (key !== 'ENST00000380152') {
          return Response.json({ error: `ID '${key}' not found` }, { status: 400 });
        }
        return Response.json({
          id: 'ENST00000380152',
          version: 8,
          object_type: 'Transcript',
          Parent: 'ENSG00000139618',
          display_name: 'BRCA2-201',
          biotype: 'protein_coding',
          is_canonical: 1,
          species: 'homo_sapiens',
          seq_region_name: '13',
          start: 32315508,
          end: 32400268,
          strand: 1,
          assembly_name: 'GRCh38',
        });
      },
    });
    const result = await runToolContract(ensemblLookupGene, { id: 'ENST00000380152.7' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      gene: {
        id: 'ENST00000380152',
        version: 8,
        parentGeneId: 'ENSG00000139618',
      },
    });
    const text = contentText(result);
    expect(text).toContain('**ID:** ENST00000380152');
    expect(text).toContain('**Version:** 8');
    expect(http.calls).toHaveLength(1);
  });

  it('exposes numeric version on gene and expanded transcripts[] and omits null versions in batch', async () => {
    // Shapes captured from live /lookup/symbol/homo_sapiens/TP53?expand=1&mane=1 and POST /lookup/id
    http.reset();
    http.route(
      {
        match: LOOKUP_SYMBOL,
        respond: () =>
          Response.json({
            id: 'ENSG00000141510',
            version: 21,
            object_type: 'Gene',
            display_name: 'TP53',
            canonical_transcript: 'ENST00000269305.9',
            species: 'homo_sapiens',
            seq_region_name: '17',
            start: 7661779,
            end: 7687546,
            strand: -1,
            assembly_name: 'GRCh38',
            Transcript: [
              {
                id: 'ENST00000269305',
                version: 9,
                display_name: 'TP53-201',
                biotype: 'protein_coding',
                is_canonical: 1,
                start: 7668421,
                end: 7687490,
                strand: -1,
                length: 2512,
                MANE: [{ type: 'MANE_Select', refseq_match: 'NM_000546.6' }],
              },
              {
                id: 'ENST00000413465',
                version: 6,
                display_name: 'TP53-202',
                biotype: 'protein_coding',
                is_canonical: 0,
              },
            ],
          }),
      },
      {
        match: LOOKUP_ID,
        respond: () =>
          Response.json({
            ENST00000380152: {
              id: 'ENST00000380152',
              version: 8,
              object_type: 'Transcript',
              Parent: 'ENSG00000139618',
              display_name: 'BRCA2-201',
            },
            'AT2G18790.1': {
              id: 'AT2G18790.1',
              version: null,
              object_type: 'Transcript',
              Parent: 'AT2G18790',
              display_name: 'PHYB-202',
              species: 'arabidopsis_thaliana',
            },
          }),
      },
    );

    const tp53 = await runToolContract(ensemblLookupGene, {
      symbol: 'TP53',
      expand_transcripts: true,
    });
    expect(tp53.isError).toBeUndefined();
    expect(tp53.structuredContent).toMatchObject({
      gene: {
        id: 'ENSG00000141510',
        version: 21,
        transcripts: [
          { id: 'ENST00000269305', version: 9, isCanonical: true },
          { id: 'ENST00000413465', version: 6, isCanonical: false },
        ],
      },
    });
    const tp53Text = contentText(tp53);
    expect(tp53Text).toContain('**Version:** 21');
    expect(tp53Text).toContain('ENST00000269305 (TP53-201) ★ canonical | version 9');
    expect(tp53Text).toContain('ENST00000413465 (TP53-202) | version 6');

    const batch = await runToolContract(ensemblLookupGene, {
      ids: ['ENST00000380152.7', 'AT2G18790.1'],
    });
    expect(batch.isError).toBeUndefined();
    const succeeded = (
      batch.structuredContent as { batch: { succeeded: Record<string, unknown>[] } }
    ).batch.succeeded;
    expect(succeeded[0]).toMatchObject({
      query: 'ENST00000380152.7',
      id: 'ENST00000380152',
      version: 8,
    });
    expect(succeeded[1]).toMatchObject({ query: 'AT2G18790.1', id: 'AT2G18790.1' });
    expect(succeeded[1]).not.toHaveProperty('version');
    const batchText = contentText(batch);
    expect(batchText).toContain('**ID:** ENST00000380152\n**Version:** 8');
    expect(batchText).not.toContain('**ID:** AT2G18790.1\n**Version:**');
  });

  it('exposes numeric version on ambiguous symbol candidates', async () => {
    http.reset();
    http.route(
      {
        match: LOOKUP_SYMBOL,
        respond: () =>
          Response.json({ error: 'No valid lookup found for symbol MDR1' }, { status: 400 }),
      },
      {
        match: XREF,
        respond: () =>
          Response.json([
            { id: 'ENSG00000085563', type: 'gene' },
            { id: 'ENSG00000109436', type: 'gene' },
          ]),
      },
      {
        match: LOOKUP_ID,
        respond: () =>
          Response.json({
            ENSG00000085563: {
              id: 'ENSG00000085563',
              version: 17,
              object_type: 'Gene',
              display_name: 'ABCB1',
              seq_region_name: '7',
            },
            ENSG00000109436: {
              id: 'ENSG00000109436',
              version: 10,
              object_type: 'Gene',
              display_name: 'TBC1D9',
              seq_region_name: '4',
            },
          }),
      },
      { match: () => true, respond: ensembl },
    );

    const result = await runToolContract(ensemblLookupGene, { symbol: 'MDR1' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      ambiguous: {
        query: 'MDR1',
        candidates: [
          { id: 'ENSG00000085563', version: 17 },
          { id: 'ENSG00000109436', version: 10 },
        ],
      },
    });
    const text = contentText(result);
    expect(text).toContain('**ID:** ENSG00000085563\n**Version:** 17');
    expect(text).toContain('**ID:** ENSG00000109436\n**Version:** 10');
  });
});

describe('ensembl_lookup_gene retired stable IDs (issue #98)', () => {
  const ARCHIVE_URL = /^https:\/\/rest\.ensembl\.org\/archive\/id$/;
  const archiveBodies = () =>
    Promise.all(
      requests(ARCHIVE_URL).map(
        async (call) => ((await call.request.clone().json()) as { id: string[] }).id,
      ),
    );
  const errorOf = (result: ToolContractResult) =>
    (result.structuredContent as { error: { message: string; data: Record<string, unknown> } })
      .error;

  it('fails a retired id as not_found naming its release, last version, and replacement on both surfaces', async () => {
    const result = await runToolContract(ensemblLookupGene, { id: 'ENSG00000238009' });
    const message =
      'ENSG00000238009 is retired: last seen in Ensembl release 112 as ENSG00000238009.7. Possible replacement: ENSG00000241860 (score 0.99).';
    const hint =
      "Retry with ENSG00000241860, the replacement Ensembl's ID mapping proposes, after confirming it is the intended feature.";
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32001,
        message,
        data: {
          reason: 'not_found',
          retired: {
            lastRelease: 112,
            latest: 'ENSG00000238009.7',
            possibleReplacements: [{ id: 'ENSG00000241860', score: 0.99 }],
          },
          recovery: { hint },
        },
      },
    });
    const text = readMarkdownText(contentText(result));
    expect(text).toContain(message);
    expect(text).toContain(hint);
    expect(await archiveBodies()).toEqual([['ENSG00000238009']]);
    expect(http.calls).toHaveLength(2);
  });

  it('names a retired transcript with no replacement, sending the archive its unversioned ID', async () => {
    const result = await runToolContract(ensemblLookupGene, { id: 'ENST00000610542.1' });
    expect(errorOf(result)).toMatchObject({
      message:
        'ENST00000610542.1 is retired: last seen in Ensembl release 110 as ENST00000610542.1. Ensembl records no replacement.',
      data: {
        reason: 'not_found',
        retired: { lastRelease: 110, latest: 'ENST00000610542.1', possibleReplacements: [] },
        recovery: {
          hint: 'Ensembl records no replacement for this ID. Look the gene up by symbol with ensembl_lookup_gene to find its current stable ID, if it still has one.',
        },
      },
    });
    expect(await archiveBodies()).toEqual([['ENST00000610542']]);
  });

  it('keeps the plain not_found with ID advice for an ID the archive does not know', async () => {
    const result = await runToolContract(ensemblLookupGene, { id: 'ENSG99999999999' });
    const error = errorOf(result);
    expect(error).toMatchObject({
      message: 'Gene ID "ENSG99999999999" not found in Ensembl.',
      data: { reason: 'not_found', recovery: { hint: ID_ADVICE } },
    });
    expect(error.data).not.toHaveProperty('retired');
    expect(readMarkdownText(contentText(result))).toContain(ID_ADVICE);
    expect(await archiveBodies()).toEqual([['ENSG99999999999']]);
  });

  it.each([
    ['an HTTP 503', () => Response.json({ error: 'Service Unavailable' }, { status: 503 })],
    ['a body that is not a list', () => Response.json({ ENSG00000238009: 'retired' })],
  ])(
    'keeps the plain not_found when the archive answers %s, without retrying it',
    async (_label, answer) => {
      archiveAnswer = answer;
      const result = await runToolContract(ensemblLookupGene, { id: 'ENSG00000238009' });
      const error = errorOf(result);
      expect(error).toMatchObject({
        message: 'Gene ID "ENSG00000238009" not found in Ensembl.',
        data: { reason: 'not_found', recovery: { hint: ID_ADVICE } },
      });
      expect(error.data).not.toHaveProperty('retired');
      expect(requests(ARCHIVE_URL)).toHaveLength(1);
    },
  );

  it("sends one archive request for a batch's misses, carrying the record on the retired item", async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: ['ENSG00000139618', 'ENSG00000238009.7', 'ENSG99999999999'],
    });
    const retiredError =
      'ENSG00000238009.7 is retired: last seen in Ensembl release 112 as ENSG00000238009.7. Possible replacement: ENSG00000241860 (score 0.99).';
    const retiredRecovery =
      "Retry with ENSG00000241860, the replacement Ensembl's ID mapping proposes, after confirming it is the intended feature.";
    const { batch } = result.structuredContent as {
      batch: { succeeded: Record<string, unknown>[]; failed: Record<string, unknown>[] };
    };
    expect(batch.succeeded.map((g) => g.query)).toEqual(['ENSG00000139618']);
    expect(batch.failed).toEqual([
      {
        query: 'ENSG00000238009.7',
        reason: 'not_found',
        error: retiredError,
        recovery: retiredRecovery,
        retired: {
          objectType: 'Gene',
          lastRelease: 112,
          latest: 'ENSG00000238009.7',
          possibleReplacements: [{ id: 'ENSG00000241860', score: 0.99 }],
        },
      },
      {
        query: 'ENSG99999999999',
        reason: 'not_found',
        error: 'ID ENSG99999999999 not found in Ensembl.',
        recovery: ID_ADVICE,
      },
    ]);
    expect(await archiveBodies()).toEqual([['ENSG00000238009', 'ENSG99999999999']]);
    const text = readMarkdownText(contentText(result));
    expect(text).toContain(retiredError);
    expect(text).toContain(retiredRecovery);
    expect(text).toContain(ID_ADVICE);
  });

  it("routes a retired translation's replacement to the protein sequence, on id and on a batch item", async () => {
    const translation = {
      ...RETIRED_TRANSCRIPT,
      id: 'ENSP00000000001',
      type: 'Translation',
      latest: 'ENSP00000000001.3',
      possible_replacement: [{ score: 0.93, stable_id: 'ENSP00000000002' }],
    };
    archiveAnswer = () => Response.json([translation]);
    const recovery =
      'Ensembl\'s archive records this ID as object_type Translation, and its ID mapping proposes ENSP00000000002 in its place; confirm it is the intended feature. Fetch the protein sequence with ensembl_get_sequence (id ENSP00000000002, type "protein").';
    const message =
      'ENSP00000000001 is retired: last seen in Ensembl release 110 as ENSP00000000001.3. Possible replacement: ENSP00000000002 (score 0.93).';
    const retired = {
      objectType: 'Translation',
      lastRelease: 110,
      latest: 'ENSP00000000001.3',
      possibleReplacements: [{ id: 'ENSP00000000002', score: 0.93 }],
    };

    const single = await runToolContract(ensemblLookupGene, { id: 'ENSP00000000001' });
    expect(errorOf(single)).toMatchObject({
      message,
      data: { reason: 'not_found', retired, recovery: { hint: recovery } },
    });

    const batch = await runToolContract(ensemblLookupGene, { ids: ['ENSP00000000001'] });
    expect(
      (batch.structuredContent as { batch: { failed: Record<string, unknown>[] } }).batch.failed,
    ).toEqual([
      { query: 'ENSP00000000001', reason: 'not_found', error: message, recovery, retired },
    ]);
    const text = readMarkdownText(contentText(batch));
    expect(text).toContain(recovery);
    expect(text).toContain(
      'Retired: Translation ID, last release 110, last version ENSP00000000001.3; possible replacements: ENSP00000000002 (score 0.93)',
    );
  });

  it('sends no archive request for a batch whose IDs all resolve', async () => {
    const result = await runToolContract(ensemblLookupGene, {
      ids: ['ENSG00000139618', 'ENSG00000141510'],
    });
    expect(result.isError).toBeUndefined();
    expect(requests(ARCHIVE_URL)).toHaveLength(0);
    expect(http.calls).toHaveLength(1);
  });

  it('describes the retired record on a failed batch item', () => {
    const failed = (
      ensemblLookupGene.output.shape.batch.unwrap().shape.failed.element as z.ZodObject
    ).shape;
    expect(failed.retired.description).toContain('retired');
    const record = (failed.retired.unwrap() as z.ZodObject).shape;
    expect(record.objectType.description).toContain('Gene, Transcript, Translation, or Exon');
    // Ensembl echoes the ID as sent: a lowercase ID's `latest` is lowercase too.
    expect(record.latest.description).toContain('in the letter case the ID was submitted in');
    expect(record.latest.description).not.toContain('as that release held it');
  });
});
