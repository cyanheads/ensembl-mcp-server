/** @fileoverview tests/tools/homology-targets.upstream.test.ts — Compara filters and comparison membership. */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ensemblGetHomology } from '@/mcp-server/tools/definitions/get-homology.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const id = 'ENSG00000057663';
const mouse = 'mus_musculus';
const plant = 'arabidopsis_thaliana';
const rat = 'rattus_norvegicus';
const fish = 'danio_rerio';
let http: FetchMockHarness;
const homology = () =>
  http.calls
    .map((c) => new URL(c.request.url))
    .filter((u) => u.pathname.startsWith('/homology/'))
    .map((u) => u.searchParams);
const run = (target_species: string | string[], extra = {}) =>
  runToolContract(ensemblGetHomology, { id, target_species, ...extra });
const bad = (error: string) => Response.json({ error }, { status: 400 });
const answer = (...names: string[]) =>
  Response.json({
    data: [
      { id, homologies: names.map((species, i) => ({ target: { species, id: species + i } })) },
    ],
  });
beforeEach(() => {
  http = createFetchMock();
  http.install();
  initEnsemblService({} as AppConfig, createInMemoryStorage());
  http.route(
    {
      match: /\/info\/species/,
      respond: (req) =>
        Response.json({
          species:
            new URL(req.url).searchParams.get('division') === 'EnsemblPlants'
              ? [{ name: plant, taxon_id: '3702', aliases: ['thale cress'] }]
              : [
                  { name: mouse, aliases: ['mouse', 'mmus'], taxon_id: '10090' },
                  { name: rat, taxon_id: '10116', common_name: 'Norway rat' },
                  { name: fish },
                ],
        }),
    },
    {
      match: /\/info\/compara/,
      respond: Response.json([{ species_set: ['homo_sapiens', plant] }]),
    },
    { match: /\/lookup\/id$/, respond: Response.json({}) },
  );
});
afterEach(() => http.restore());

it.each(['10090', ' 010090 ', '40674'])(
  'routes %s to target_taxon on the symbol path',
  async (value) => {
    http.route({ match: /\/homology\/symbol/, respond: () => answer(mouse) });
    const r = await runToolContract(ensemblGetHomology, { symbol: 'ATG5', target_species: value });
    expect(homology()[0]?.get('target_taxon')).toBe(value === '40674' ? value : '10090');
    expect(homology()[0]?.has('target_species')).toBe(false);
    expect(r.structuredContent).toMatchObject({ totalCount: 1 });
  },
);
it('rejects zero locally with recovery', async () => {
  const r = await run(' 000 ');
  expect(r.structuredContent).toMatchObject({
    error: {
      data: { reason: 'invalid_species', recovery: { hint: expect.stringContaining('taxon') } },
    },
  });
  expect(JSON.stringify(r.content)).toContain('invalid_species');
  expect(http.calls).toHaveLength(0);
});
it('keeps good filters across target errors, deduplicates aliases, checks pan membership and pages once', async () => {
  http.route({
    match: /\/homology\/id/,
    respond: (req) => {
      const p = new URL(req.url).searchParams;
      if (p.has('compara')) return answer(plant);
      if (p.getAll('target_species').includes('unknown'))
        return bad("Can not find internal name for species 'unknown'");
      if (p.getAll('target_taxon').includes('999999999'))
        return bad('Could not find a NCBITaxon with dbID=999999999');
      if (p.getAll('target_species').includes(plant))
        return bad("Could not find a GenomeDB named 'arabidopsis_thaliana'");
      return answer(mouse, rat, rat);
    },
  });
  const r = await run(
    [
      ' Mouse ',
      'MMUS',
      mouse,
      '',
      '10116',
      'unknown',
      '999999999',
      fish,
      'thale cress',
      '0',
      '40674',
    ],
    { max_results: 1 },
  );
  expect(r.structuredContent).toMatchObject({
    totalCount: 4,
    nextOffset: 1,
    homologs: [{ targetSpecies: mouse }],
  });
  expect(homology()[0]?.getAll('target_species')).toEqual([mouse, 'unknown', fish, plant]);
  expect(homology()[0]?.getAll('target_taxon')).toEqual(['10116', '999999999', '40674']);
  expect(homology().at(-1)?.get('compara')).toBe('pan_homology');
  const text = readMarkdownText(r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'));
  for (const value of [
    'unknown',
    '999999999',
    'pan_homology',
    plant,
    fish,
    'invalid_species',
    'nextOffset',
  ]) {
    expect(text).toContain(value);
    expect(r.structuredContent).toMatchObject({ notice: expect.stringContaining(value) });
  }
  expect(text).not.toContain('40674');
});

it.each([['3702'], ['3702', 'Mouse']])(
  'checks membership before using pan for taxon %s',
  async (...targets) => {
    http.route({
      match: /\/homology\//,
      respond: (req) => {
        const p = new URL(req.url).searchParams;
        if (p.has('compara')) return answer(plant);
        if (p.get('target_species') === plant)
          return bad("Could not find a GenomeDB named 'arabidopsis_thaliana'");
        return targets.length === 1 ? answer() : answer(mouse);
      },
    });
    const r = await run(targets);
    expect(
      homology().map((p) => [p.get('target_taxon'), p.get('target_species'), p.get('compara')]),
    ).toEqual([
      ['3702', targets.length === 1 ? null : mouse, null],
      [null, plant, null],
      [null, plant, 'pan_homology'],
    ]);
    expect(r.structuredContent).toMatchObject({
      totalCount: targets.length,
      notice: expect.stringContaining('pan_homology'),
    });
    expect(JSON.stringify(r.content)).toContain(plant);
  },
);
it('never broadens an exhausted filter set', async () => {
  http.route({
    match: /\/homology\//,
    respond: (req) => {
      const p = new URL(req.url).searchParams;
      if (p.has('target_taxon')) return bad('Could not find a NCBITaxon with dbID=999999999');
      return bad("Can not find internal name for species 'unknown'");
    },
  });
  const result = await run(['0', 'unknown', '999999999']);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_species' } },
  });
  expect(homology().map((p) => [p.get('target_taxon'), p.get('target_species')])).toEqual([
    ['999999999', 'unknown'],
    [null, 'unknown'],
  ]);
  for (const v of ['999999999', 'unknown', 'invalid_species'])
    expect(JSON.stringify(result.content)).toContain(v);
});
it('accepts an empty selection and 100 inputs, rejecting 101', async () => {
  http.route({ match: /\/homology\//, respond: () => answer() });
  await run(['', ' ']);
  await run(Array(100).fill('10090'));
  const result = await run(Array(101).fill('10090'));
  expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
  // The empty taxon result is checked by name before declaring no hits.
  expect(homology().map((p) => [p.getAll('target_taxon'), p.getAll('target_species')])).toEqual([
    [[], []],
    [['10090'], []],
    [[], [mouse]],
  ]);
});
it('keeps clades scoped to the default comparison even with no hits', async () => {
  http.route({ match: /\/homology\//, respond: () => answer() });
  const result = await run('40674');
  expect(result.structuredContent).toMatchObject({
    totalCount: 0,
    notice: expect.stringContaining('targeting 40674'),
  });
  expect(homology()).toHaveLength(1);
  expect(homology()[0]?.get('target_taxon')).toBe('40674');
});
it('reports no hits before paging without assigning absence to a clade', async () => {
  http.route({ match: /\/homology\//, respond: () => answer(mouse) });
  const result = await run([mouse, fish, '40674'], { offset: 1 });
  expect(result.structuredContent).toMatchObject({
    totalCount: 1,
    homologs: [],
    notice: expect.stringContaining('Compared species with no hits: danio_rerio.'),
  });
  const text = readMarkdownText(
    result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'),
  );
  expect(text).toContain('Compared species with no hits: danio_rerio.');
  expect(text).not.toContain('40674');
});
it('keeps the default comparison if a pan pair is ineligible', async () => {
  http.route({
    match: /\/homology\//,
    respond: (req) =>
      new URL(req.url).searchParams.getAll('target_species').includes(fish)
        ? bad("Could not find a GenomeDB named 'danio_rerio'")
        : answer(mouse),
  });
  const result = await run([fish, mouse]);
  expect(result.structuredContent).toMatchObject({
    totalCount: 1,
    notice: expect.stringContaining('does not list danio_rerio'),
  });
  expect(homology().every((p) => !p.has('compara'))).toBe(true);
});
it('never merges homologs for distinct source genes across comparisons', async () => {
  http.route({
    match: /\/homology\//,
    respond: (req) => {
      const p = new URL(req.url).searchParams;
      if (p.has('compara'))
        return Response.json({
          data: [{ id: 'another', homologies: [{ target: { id: 'unrelated', species: plant } }] }],
        });
      return p.getAll('target_species').includes(plant)
        ? bad("Could not find a GenomeDB named 'arabidopsis_thaliana'")
        : answer(mouse);
    },
  });
  const result = await run([plant, mouse]);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).not.toContain('unrelated');
});
it('does not drop an arbitrary target when Ensembl rejects something else', async () => {
  http.route({ match: /\/homology\//, respond: () => bad('Unknown comparison') });
  expect((await run([mouse, fish])).isError).toBe(true);
  expect(homology()).toHaveLength(1);
});
it('propagates cancellation on a retry', async () => {
  const controller = new AbortController();
  http.route({
    match: /\/homology\//,
    respond: () => {
      controller.abort(new DOMException('cancel groups', 'AbortError'));
      return bad("Can not find internal name for species 'unknown'");
    },
  });
  const result = await runToolContract(
    ensemblGetHomology,
    { id, target_species: ['unknown', mouse] },
    { context: { signal: controller.signal } },
  );
  expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
  expect(homology()).toHaveLength(1);
});
