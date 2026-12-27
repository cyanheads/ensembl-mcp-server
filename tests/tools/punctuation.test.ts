/**
 * @fileoverview Pasted punctuation at the Ensembl request boundary.
 * @module tests/tools/punctuation.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ensemblGetHomology } from '@/mcp-server/tools/definitions/get-homology.tool.js';
import { ensemblGetSequence } from '@/mcp-server/tools/definitions/get-sequence.tool.js';
import { ensemblListSpecies } from '@/mcp-server/tools/definitions/list-species.tool.js';
import { ensemblLookupGene } from '@/mcp-server/tools/definitions/lookup-gene.tool.js';
import { ensemblPredictVariant } from '@/mcp-server/tools/definitions/predict-variant.tool.js';
import { ensemblQueryRegion } from '@/mcp-server/tools/definitions/query-region.tool.js';
import {
  normalizePunctuation,
  normalizeVariant,
  parseSymbol,
} from '@/mcp-server/tools/normalize-punctuation.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const gene = {
  id: 'ENSG00000183072',
  display_name: 'NKX2-5',
  species: 'homo_sapiens',
  seq_region_name: '5',
  start: 1,
  end: 2,
  strand: 1,
  biotype: 'protein_coding',
};

function upstream() {
  return createFetchMock([
    {
      method: 'POST',
      match: 'https://rest.ensembl.org/lookup/symbol/homo_sapiens',
      respond: Response.json({
        'HLA-B': { ...gene, id: 'ENSG00000234745', display_name: 'HLA-B' },
      }),
    },
    { match: /\/lookup\/symbol\//, respond: Response.json(gene) },
    { match: /\/xrefs\/symbol\//, respond: Response.json([{ id: 'ENSG00000136244' }]) },
    {
      match: /\/lookup\/id/,
      method: 'POST',
      respond: Response.json({
        ENSG00000136244: { ...gene, id: 'ENSG00000136244', display_name: 'IL6' },
      }),
    },
    {
      match: /\/homology\/symbol\//,
      respond: Response.json({ data: [{ id: gene.id, homologies: [] }] }),
    },
    {
      match: /\/info\/assembly\//,
      respond: Response.json({ assembly_name: 'GRCh38', length: 83257441 }),
    },
    { match: /\/overlap\/region\//, respond: Response.json([]) },
    { match: /\/sequence\//, respond: Response.json({ id: '17', seq: 'GA', molecule: 'dna' }) },
    {
      match: /\/info\/species/,
      respond: Response.json({
        species: [{ name: 'gopherus_agassizii', display_name: "Agassiz's desert tortoise" }],
      }),
    },
    {
      match: /\/id\/bad\?/,
      respond: Response.json({ error: "No variant found with ID 'bad'" }, { status: 400 }),
    },
    {
      match: /\/hgvs\/NM_000059\.4%3Ac\.68-7T%3EG\?/,
      respond: Response.json(
        { error: 'ERROR: File "*Bio::EnsEMBL::VEP::Runner::IN" does not exist' },
        { status: 400 },
      ),
    },
    { match: /\/vep\//, respond: Response.json([]) },
  ]);
}

let http: ReturnType<typeof upstream>;
beforeEach(() => {
  initEnsemblService({} as AppConfig, createInMemoryStorage());
  http = upstream();
  http.install();
});
afterEach(() => http.restore());

function paths() {
  return http.calls.map(({ request }) => decodeURIComponent(new URL(request.url).pathname));
}

function text(result: Awaited<ReturnType<typeof runToolContract>>) {
  return readMarkdownText(result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'));
}

it('folds only the supported punctuation, with arrows reserved for variants', () => {
  expect(normalizePunctuation('‐‑‒–—―−﹣－‘’→＞')).toBe("---------''→＞");
  expect(normalizeVariant('T→A T＞A c.76_78del :-1')).toBe('T>A T>A c.76_78del :-1');
  expect(parseSymbol('AB–1’')).toEqual({ symbol: "AB-1'" });
  expect(parseSymbol('AB→')).toMatchObject({ error: expect.stringContaining('→') });
});

it('leaves stable IDs and HGVS deletions alone', async () => {
  await runToolContract(ensemblGetSequence, { id: 'AB–123' });
  await runToolContract(ensemblPredictVariant, { variant: 'NM_000059.4:c.76_78del' });
  expect(paths()).toEqual(['/sequence/id/AB–123', '/vep/homo_sapiens/hgvs/NM_000059.4:c.76_78del']);
});

it('uses ASCII for direct symbols and homology', async () => {
  const lookup = await runToolContract(ensemblLookupGene, { symbol: 'NKX2–5' });
  const homology = await runToolContract(ensemblGetHomology, { symbol: 'NKX2–5' });
  expect(paths()).toEqual([
    '/lookup/symbol/homo_sapiens/NKX2-5',
    '/homology/symbol/homo_sapiens/NKX2-5',
  ]);
  expect(lookup.structuredContent).toMatchObject({ gene: { id: gene.id } });
  expect(homology.structuredContent).toMatchObject({ queryId: gene.id });
  for (const result of [lookup, homology]) expect(text(result)).toContain(gene.id);
});

it('rejects non-ASCII symbols locally and suggests Latin spellings', async () => {
  for (const result of [
    await runToolContract(ensemblLookupGene, { symbol: 'PPARγ' }),
    await runToolContract(ensemblGetHomology, { symbol: 'PPARγ' }),
  ]) {
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('γ'),
        data: { reason: 'not_found', recovery: { hint: expect.stringContaining('PPARgamma') } },
      },
    });
    expect(text(result)).toContain('γ');
    expect(text(result)).toContain('PPARgamma');
  }
  expect(http.calls).toHaveLength(0);
});

it('keeps each submitted spelling while sharing upstream queries and alias lookups', async () => {
  const result = await runToolContract(ensemblLookupGene, {
    symbols: ['IL‑6', 'HLA−B', 'PPARγ', 'HLA-B', 'IL-6', ' IL‑6 '],
  });
  expect(await http.calls[0]?.request.json()).toEqual({ symbols: ['IL-6', 'HLA-B'] });
  expect(paths().filter((p) => p.includes('xrefs'))).toEqual(['/xrefs/symbol/homo_sapiens/IL-6']);
  expect(result.structuredContent).toMatchObject({
    batch: {
      succeeded: [
        { query: 'IL‑6', matchedAlias: 'IL‑6' },
        { query: 'HLA−B', displayName: 'HLA-B' },
        { query: 'HLA-B', displayName: 'HLA-B' },
        { query: 'IL-6', matchedAlias: 'IL-6' },
      ],
      failed: [
        { query: 'PPARγ', reason: 'not_found', recovery: expect.stringContaining('PPARgamma') },
      ],
      omitted: [],
    },
  });
  for (const s of ['IL‑6', 'HLA−B', 'PPARγ', 'PPARgamma']) expect(text(result)).toContain(s);
});

it('counts local failures toward the cap without issuing an empty POST', async () => {
  const symbols = Array.from({ length: 20 }, (_, i) => `α${i}`);
  const result = await runToolContract(ensemblLookupGene, { symbols: [...symbols, 'HLA−B'] });
  expect(result.structuredContent).toMatchObject({
    batch: {
      succeeded: [],
      failed: symbols.map((query) => ({ query, reason: 'not_found' })),
      omitted: ['HLA−B'],
    },
  });
  expect(text(result)).toContain('HLA−B');
  expect(http.calls).toHaveLength(0);
});

it('normalizes regions before parsing species and strand', async () => {
  const region = 'homo_sapiens:17:7661779–7661780:−1';
  const overlap = await runToolContract(ensemblQueryRegion, { region });
  const sequence = await runToolContract(ensemblGetSequence, { id: region });
  expect(paths().filter((p) => p.includes('/region/'))).toEqual([
    '/overlap/region/homo_sapiens/17:7661779-7661780:-1',
    '/sequence/region/homo_sapiens/17:7661779-7661780:-1',
  ]);
  expect(overlap.structuredContent).toMatchObject({ totalCount: 0 });
  expect(sequence.structuredContent).toMatchObject({ seq: 'GA' });
  expect(text(sequence)).toContain('GA');
});

it('matches pasted apostrophes in species names', async () => {
  const result = await runToolContract(ensemblListSpecies, { nameContains: 'Agassiz’s desert' });
  expect(result.structuredContent).toMatchObject({ species: [{ name: 'gopherus_agassizii' }] });
  expect(text(result)).toContain('gopherus_agassizii');
});

it('normalizes HGVS and reverse-strand region alleles before routing', async () => {
  for (const variant of ['NM_000059.4:c.68−7T→A', '11:5227002–5227002:−1/A']) {
    await runToolContract(ensemblPredictVariant, { variant });
  }
  expect(paths().filter((p) => p.includes('/vep/'))).toEqual([
    '/vep/homo_sapiens/hgvs/NM_000059.4:c.68-7T>A',
    '/vep/homo_sapiens/region/11:5227002:5227002:1/T',
  ]);
});

it('routes a bare unknown identifier to the variant ID endpoint', async () => {
  const result = await runToolContract(ensemblPredictVariant, { variant: 'bad' });
  expect(paths()).toEqual(['/vep/homo_sapiens/id/bad']);
  expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });
  expect(text(result)).toContain('not_found');
});

it('classifies the VEP Runner input error with recovery', async () => {
  const result = await runToolContract(ensemblPredictVariant, { variant: 'NM_000059.4:c.68−7T>G' });
  expect(paths()).toEqual(['/vep/homo_sapiens/hgvs/NM_000059.4:c.68-7T>G']);
  expect(result.structuredContent).toMatchObject({
    error: {
      data: { reason: 'invalid_notation', recovery: { hint: expect.stringContaining('HGVS') } },
    },
  });
  expect(text(result)).toContain('invalid_notation');
  expect(text(result)).toContain('HGVS');
});
