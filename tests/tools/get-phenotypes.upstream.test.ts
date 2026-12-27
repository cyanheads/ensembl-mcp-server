/**
 * @fileoverview Phenotype routes, attribution, ordering and failure contracts against an HTTP fake.
 * @module tests/tools/get-phenotypes.upstream.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensemblGetPhenotypes as tool } from '@/mcp-server/tools/definitions/get-phenotypes.tool.js';
import {
  ENSEMBL_CALL_DEADLINE_MS,
  initEnsemblService,
} from '@/services/ensembl/ensembl-service.js';
import { RETIRED_GENE } from '../helpers/archive-entries.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

let http: FetchMockHarness;
beforeEach(() => {
  http = createFetchMock();
  http.install();
  initEnsemblService({} as AppConfig, createInMemoryStorage());
});
afterEach(() => {
  http.restore();
  vi.useRealTimers();
});
const route = (path: string, body: unknown, status = 200) =>
  http.route({
    match: `https://rest.ensembl.org${path}`,
    respond: Response.json(body, { status }),
  });
const run = (input: Record<string, unknown>) => runToolContract(tool, input);
type Result = Awaited<ReturnType<typeof run>>;
const text = (r: Result) =>
  (r.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
function check(r: Result, data: object, ...values: string[]) {
  expect(r.isError).toBeUndefined();
  expect(r.structuredContent).toMatchObject(data);
  const rendered = readMarkdownText(text(r));
  for (const v of values) expect(rendered).toContain(v);
}
function failure(r: Result, reason: string, ...values: string[]) {
  expect(r.isError).toBe(true);
  expect(r.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  for (const v of [reason, ...values]) expect(text(r)).toContain(v);
}
const human = 'homo_sapiens';
const cftr = 'ENSG00000001626';
const region = '10:112998590-112998590';
const regionPath = `/phenotype/region/${human}/${region}?feature_type=Variation`;
const variant = 'rs7903146';
const variantPath = `/variation/${human}/${variant}?phenotypes=1`;
const lookup = `/lookup/id/${cftr}`;
const genePath = `/phenotype/gene/${human}/${cftr}`;
const row = { description: '2hr glucose', source: 'MAGIC' };
const gene = { id: cftr, species: human, object_type: 'Gene', display_name: 'CFTR' };

describe('gene identity', () => {
  it.each([
    ['CFTR', human, cftr, 'Orphanet'],
    ['Trp53', 'mus_musculus', 'ENSMUSG00000059552', 'MGI'],
    ['tp53', 'danio_rerio', 'ENSDARG00000035559', 'ZFIN'],
  ])(
    'resolves %s to a stable ID before reading associations',
    async (symbol, species, id, source) => {
      route(`/lookup/symbol/${species}/${symbol}`, { id, species, display_name: symbol });
      route(`/phenotype/gene/${species}/${id}`, [
        { Gene: id, description: 'Trait', source, attributes: { external_id: '001' } },
      ]);
      check(
        await run({ symbol, species: species === human ? '' : species }),
        {
          geneId: id,
          species,
          symbol,
          associations: [{ geneId: id, description: 'Trait', source, externalId: '001' }],
        },
        species,
        symbol,
        id,
        'Trait',
        source,
        '001',
      );
      expect(http.calls).toHaveLength(2);
    },
  );

  it('uses the ID species and preserves gene locus IDs and linked variants separately', async () => {
    route(lookup, gene);
    route(`${genePath}?include_associated=1`, [
      { Gene: 'LRG_663', description: 'Disease', source: 'MIM morbid' },
      { Variation: 'rs113993960', description: 'Cystic fibrosis', source: 'ClinVar' },
    ]);
    check(
      await run({ id: `${cftr}.4`, species: 'mus_musculus', include_associated: true }),
      {
        species: human,
        geneId: cftr,
        associations: [{ geneId: 'LRG_663' }, { variantId: 'rs113993960' }],
        notice: expect.stringContaining('instead of mus_musculus'),
      },
      cftr,
      'LRG_663',
      'rs113993960',
      'instead of mus_musculus',
      '.4',
    );
  });

  it('reports sorted ambiguous aliases and does not select a phenotype route', async () => {
    route(
      '/lookup/symbol/homo_sapiens/MDR1',
      { error: 'No valid lookup found for symbol MDR1' },
      400,
    );
    const ids = ['ENSG00000109436', 'ENSG00000085563'];
    route(
      '/xrefs/symbol/homo_sapiens/MDR1?object_type=gene',
      ids.map((id) => ({ id })),
    );
    route(
      '/lookup/id',
      Object.fromEntries(
        ids.map((id, i) => [
          id,
          { id, display_name: i ? 'ABCB1' : 'TBC1D9', seq_region_name: '4' },
        ]),
      ),
    );
    route('/info/assembly/homo_sapiens', {
      assembly_name: 'GRCh38',
      top_level_region: [{ name: '4' }],
    });
    failure(
      await run({ symbol: 'MDR1' }),
      'ambiguous_symbol',
      'ABCB1 (ENSG00000085563), TBC1D9 (ENSG00000109436)',
      'instead of symbol',
    );
    expect(http.calls).toHaveLength(4);
  });

  it('distinguishes verified empty association data from a missing gene', async () => {
    route(lookup, gene);
    route(genePath, []);
    check(
      await run({ id: cftr, source: 'unknown' }),
      { totalCount: 0, associations: [] },
      'Ensembl returned no associations',
    );
    route(
      '/lookup/symbol/homo_sapiens/XYZ',
      { error: 'No valid lookup found for symbol XYZ' },
      400,
    );
    route('/xrefs/symbol/homo_sapiens/XYZ?object_type=gene', []);
    failure(await run({ symbol: 'XYZ' }), 'not_found', 'XYZ', 'Check the identifier');
  });

  it('rejects a transcript with its object type', async () => {
    route(lookup, { ...gene, object_type: 'Transcript' });
    failure(await run({ id: cftr }), 'wrong_object_type', 'Transcript', 'ensembl_lookup_gene');
  });
  it('reports retirement and archive replacements', async () => {
    route(`/lookup/id/${RETIRED_GENE.id}`, { error: 'ID not found' }, 400);
    route('/archive/id', [RETIRED_GENE]);
    failure(await run({ id: RETIRED_GENE.id }), 'not_found', 'ENSG00000241860', 'retired');
  });
});

describe('variant and region evidence', () => {
  it('keeps variant-wide annotations outside sparse associations', async () => {
    route(variantPath, {
      name: variant,
      clinical_significance: ['risk factor'],
      phenotypes: [
        {
          trait: 'A [trait](x)',
          source: 'MAGIC',
          genes: null,
          variants: null,
          pvalue: '2.574e-08',
          study: 'PMID:42',
          evidence: ['phs01'],
          risk_allele: 'T',
        },
      ],
    });
    const r = await run({ variant, source: '  ', symbol: '' });
    check(
      r,
      { variantId: variant, variantClinicalSignificance: ['risk factor'] },
      variant,
      'A [trait](x)',
      'MAGIC',
      '2.574e-08',
      'PMID:42',
      'phs01',
      'risk factor',
    );
    expect(r.structuredContent).toHaveProperty('associations', [
      {
        variantId: variant,
        description: 'A [trait](x)',
        source: 'MAGIC',
        pValue: '2.574e-08',
        study: 'PMID:42',
        evidence: ['phs01'],
        riskAllele: 'T',
      },
    ]);
  });
  it('flattens multiple parents before sorting, filtering and paging', async () => {
    route(regionPath, [
      {
        id: variant,
        phenotype_associations: [
          {
            ...row,
            attributes: {
              p_value: '2.574e-08',
              risk_allele: 'T',
              clinical_significance: 'likely risk allele',
              external_id: 'RCV002259421.3',
            },
            ontology_accessions: ['Z:1', 'A:2'],
          },
          { ...row, attributes: { p_value: 0 } },
        ],
      },
      {
        id: 'CS065626',
        phenotype_associations: [{ source: 'HGMD-PUBLIC', description: 'Annotated by HGMD' }],
      },
    ]);
    check(
      await run({ region, max_results: 1 }),
      { totalCount: 3, nextOffset: 1, associations: [{ variantId: 'CS065626' }] },
      'HGMD-PUBLIC',
      'CS065626',
      'Next offset: 1',
    );
    check(
      await run({ region, source: '  magic ', max_results: 1 }),
      {
        totalCount: 2,
        associations: [
          {
            variantId: variant,
            clinicalSignificance: 'likely risk allele',
            externalId: 'RCV002259421.3',
            ontologyAccessions: ['A:2', 'Z:1'],
          },
        ],
      },
      variant,
      'likely risk allele',
      'RCV002259421.3',
      '2.574e-08',
      'A:2',
      'Z:1',
    );
    check(
      await run({ region, source: 'MAGIC', offset: 1 }),
      { totalCount: 2, associations: [{ pValue: 0 }] },
      'pValue: 0',
    );
    check(
      await run({ region, source: 'MAG' }),
      { totalCount: 0, associations: [] },
      'No associations matched source "MAG" among 3',
    );
    check(
      await run({ region, offset: 3 }),
      { totalCount: 3, associations: [] },
      'at or past the end',
    );
  });
  it('accepts 100 bases with a species prefix and pasted dash', async () => {
    route('/phenotype/region/homo_sapiens/10:1-100?feature_type=Variation', []);
    check(
      await run({ region: 'homo_sapiens:10:1–100', species: 'mus_musculus' }),
      { species: human, region: '10:1-100' },
      '10:1-100',
      human,
    );
  });
  it('retains duplicates, applies the default and page cap, and resumes after the cap', async () => {
    route(variantPath, {
      name: variant,
      phenotypes: Array.from({ length: 5001 }, () => ({ trait: 'A', source: 'B' })),
    });
    check(
      await run({ variant }),
      { totalCount: 5001, nextOffset: 25, shown: 25 },
      'Showing 25 of 5001',
    );
    const capped = await run({ variant, max_results: 0 });
    expect(capped.structuredContent).toMatchObject({ nextOffset: 5000, cap: 5000, shown: 5000 });
    expect(text(capped)).toContain('applied 5000');
    expect(text(capped)).toContain('**Next offset:** 5000');
    check(await run({ variant, offset: 5000 }), { associations: [{ source: 'B' }] }, 'source: B');
  });
});

describe('input and upstream failures', () => {
  it.each([{}, { symbol: 'X', variant }, { region, include_associated: true }])(
    'rejects conflicting targets %#',
    async (input) => {
      failure(await run(input), 'invalid_query', 'Supply exactly one');
      expect(http.calls).toHaveLength(0);
    },
  );
  it.each(['10:1-101', '10:0-10', '10:2-1', '10:foo', '10:99999999999999999-999999999999999999'])(
    'rejects %s locally',
    async (region) => {
      failure(await run({ region }), 'invalid_region', '1 to 100 bases');
      expect(http.calls).toHaveLength(0);
    },
  );
  it('rejects unsupported symbol punctuation locally', async () => {
    failure(await run({ symbol: 'PPARγ' }), 'not_found', 'Latin spelling');
    expect(http.calls).toHaveLength(0);
  });
  it('maps recognized species, variant and region errors', async () => {
    route(
      '/variation/foo/rs7903146?phenotypes=1',
      { error: 'Can not find internal name for species foo' },
      400,
    );
    route(variantPath, { error: 'rs7903146 not found for homo_sapiens' }, 400);
    route(regionPath, { error: 'No slice found for location' }, 400);
    failure(await run({ variant, species: 'foo' }), 'invalid_species', 'ensembl_list_species');
    failure(await run({ variant }), 'not_found', 'rs7903146');
    failure(await run({ region }), 'invalid_region', 'No slice');
  });
  it.each([
    [{ variant }, variantPath, { name: variant }],
    [{ variant }, variantPath, { name: variant, phenotypes: [{ trait: 'A' }] }],
    [{ region }, regionPath, [{ id: variant, phenotype_associations: [row, null] }]],
    [{ region }, regionPath, [{ phenotype_associations: [row] }]],
    [{ id: cftr }, lookup, { id: cftr }],
    [{ id: cftr }, genePath, [{ ...row, attributes: { p_value: {} } }]],
  ] satisfies [Record<string, unknown>, string, unknown][])(
    'rejects incomplete data %#',
    async (input, path, data) => {
      if (path === genePath) route(lookup, gene);
      route(path, data);
      const r = await run(input);
      expect(r.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ServiceUnavailable },
      });
      expect(text(r)).toContain('Ensembl');
    },
  );
  it('checks mitochondrial aliases against the effective species before the phenotype read', async () => {
    route('/info/assembly/homo_sapiens/chrM?synonyms=1', { synonyms: [] });
    route('/info/assembly/homo_sapiens', {
      assembly_name: 'GRCh38',
      default_coord_system_version: 'GRCh38',
      top_level_region: [{ name: 'MT' }],
    });
    failure(await run({ region: 'chrM:1-10' }), 'invalid_region', 'MT:1-10');
    route('/info/assembly/drosophila_melanogaster/chrM?synonyms=1', {
      synonyms: [{ name: 'mitochondrion_genome' }],
    });
    route('/phenotype/region/drosophila_melanogaster/chrM:1-10?feature_type=Variation', []);
    check(
      await run({ region: 'drosophila_melanogaster:chrM:1-10' }),
      { totalCount: 0 },
      'drosophila_melanogaster',
    );
  });
  it('keeps an assembly outage distinct from an invalid region', async () => {
    vi.useFakeTimers();
    route(
      '/info/assembly/homo_sapiens/chrM?synonyms=1',
      { error: 'Could not access assembly' },
      400,
    );
    const pending = run({ region: 'chrM:1-10' });
    await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS + 1);
    failure(await pending, 'assembly_check_failed', 'Retry the same request');
  });
  it('propagates cancellation on a phenotype read', async () => {
    const controller = new AbortController();
    http.route({
      match: () => true,
      respond: () => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    const r = await runToolContract(tool, { variant }, { context: { signal: controller.signal } });
    expect(r.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(http.calls).toHaveLength(1);
  });
  it('shares the Ensembl call deadline through a stalled association request', async () => {
    vi.useFakeTimers();
    http.route({
      match: () => true,
      respond: (request) =>
        new Promise<Response>((_, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true,
          });
        }),
    });
    const pending = run({ variant });
    await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS + 1);
    expect((await pending).structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout },
    });
  });
});
