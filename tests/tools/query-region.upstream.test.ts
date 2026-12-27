/**
 * @fileoverview ensembl_query_region through the real EnsemblService against a
 * strict fetch fake — the seam that includes URL building, error-envelope
 * mapping, and the assembly cache. Counts every upstream request.
 * @module tests/tools/query-region.upstream.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensemblQueryRegion } from '@/mcp-server/tools/definitions/query-region.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { MOUSE_ASSEMBLY } from '../helpers/mouse-assembly.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const OVERLAP = /^https:\/\/rest\.ensembl\.org\/overlap\/region\//;
const ASSEMBLY = /^https:\/\/rest\.ensembl\.org\/info\/assembly\//;
const ASSEMBLY_SPECIES = /^https:\/\/rest\.ensembl\.org\/info\/assembly\/[^/?]+$/;
const ASSEMBLY_REGION = /^https:\/\/rest\.ensembl\.org\/info\/assembly\/[^/]+\/[^/?]+$/;

/** Realistic captured region lengths for strict-mock tests. */
const REGION_LENGTHS: Record<string, number> = {
  '1': 248_956_422,
  '11': 135_086_622,
  '13': 114_364_328,
  '17': 83_257_441,
  MT: 16_569,
  chrMT: 16_569,
  CHRM: 16_569,
  chrM: 19_524,
};

const routeRegionInfo = () =>
  http.route({
    match: ASSEMBLY_REGION,
    respond: (request) => {
      const name = decodeURIComponent(new URL(request.url).pathname.split('/')[4] ?? '');
      return Response.json({
        length: REGION_LENGTHS[name] ?? 248_956_422,
        assembly_name: 'GRCh38',
      });
    },
  });

const geneRow = {
  id: 'ENSG00000244734',
  external_name: 'HBB',
  feature_type: 'gene',
  biotype: 'protein_coding',
  seq_region_name: '11',
  start: 5225464,
  end: 5229395,
  strand: -1,
  assembly_name: 'GRCh38',
};

const regulatoryRow = {
  id: 'ENSR1_C4ND',
  feature_type: 'regulatory',
  seq_region_name: '1',
  start: 999971,
  end: 1001148,
  strand: 0,
  description: 'promoter',
};

const assemblyInfo = {
  assembly_name: 'GRCh38.p14',
  default_coord_system_version: 'GRCh38',
  coord_system_versions: ['GRCh38', 'GRCh37', 'NCBI36', 'NCBI35', 'NCBI34'],
  top_level_region: [
    { name: '1', coord_system: 'chromosome' },
    { name: 'MT', coord_system: 'chromosome' },
  ],
};

let http: FetchMockHarness;

beforeEach(() => {
  // Strict: an unrouted request throws, so an unexpected upstream call fails the test.
  http = createFetchMock();
  http.install();
  initEnsemblService({} as AppConfig, createInMemoryStorage());
});

afterEach(() => {
  http.restore();
});

const requests = (pattern: RegExp) => http.calls.filter((c) => pattern.test(c.request.url)).length;

/** Concatenated text of every `content[]` block — what a `content`-only client reads. */
const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  (result.content ?? []).map((b) => (b as { text?: string }).text ?? '').join('\n');

const invalidRegion = () => ensemblQueryRegion.errors!.find((e) => e.reason === 'invalid_region')!;

describe('variation filters', () => {
  const input = {
    region: 'homo_sapiens:17:7674210-7674240',
    feature: ['variation', 'gene'],
  } satisfies z.input<typeof ensemblQueryRegion.input>;
  const row = {
    feature_type: 'variation',
    id: 'rs375874539',
    seq_region_name: '17',
    start: 7674220,
    end: 7674220,
    consequence_type: 'stop_gained',
    clinical_significance: ['pathogenic'],
  };
  const rows = [
    geneRow,
    row,
    { ...row, id: 'rs2', clinical_significance: ['likely pathogenic'] },
    { ...row, id: 'rs3', clinical_significance: undefined },
  ];

  it('preserves unfiltered rows with missing significance and the displayed consequence', async () => {
    routeRegionInfo();
    http.route({ match: OVERLAP, respond: Response.json(rows) });
    const result = await runToolContract(ensemblQueryRegion, input);
    expect(result.structuredContent).toMatchObject({ totalCount: 4 });
    expect(readMarkdownText(textOf(result))).toContain('stop_gained');
    expect(textOf(result)).toContain('rs3');
  });

  const terms = 'https://rest.ensembl.org/info/variation/consequence_types';
  it.each(['nonsense', 'transcript_variant'])(
    'passes %s through and matches underscores locally',
    async (consequence) => {
      routeRegionInfo();
      http.route({ match: OVERLAP, respond: Response.json(rows) });
      const result = await runToolContract(ensemblQueryRegion, {
        ...input,
        clinical_significance: 'likely_pathogenic',
        consequence,
      });
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        features: [{ id: 'rs2' }, { id: geneRow.id }],
      });
      expect(textOf(result)).toContain('likely pathogenic');
      expect(http.calls[0]?.request.url).toContain(`so_term=${consequence}`);
      expect(http.calls).toHaveLength(2);
    },
  );

  it('uses candidate significance labels after upstream filtering and preserves other features', async () => {
    routeRegionInfo();
    http.route({ match: OVERLAP, respond: Response.json(rows) });
    const result = await runToolContract(ensemblQueryRegion, {
      ...input,
      clinical_significance: 'benign',
      consequence: 'nonsense',
      max_results: 0,
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      features: [{ id: geneRow.id }],
      notice: expect.stringContaining('likely pathogenic, pathogenic'),
    });
    expect(textOf(result)).toContain('likely pathogenic, pathogenic');
    expect(textOf(result)).toContain('5000');
    expect(http.calls).toHaveLength(2);
  });

  it('treats blanks as omitted and discloses skipped variation filters', async () => {
    routeRegionInfo();
    http.route(
      { match: OVERLAP, once: true, respond: Response.json(rows) },
      { match: OVERLAP, respond: Response.json([geneRow]) },
    );
    const blank = await runToolContract(ensemblQueryRegion, {
      ...input,
      clinical_significance: ['', ' '],
      consequence: ' ',
    });
    expect(blank.structuredContent).toMatchObject({ totalCount: 4 });
    expect(blank.structuredContent).not.toHaveProperty('notice');
    const skipped = await runToolContract(ensemblQueryRegion, {
      region: input.region,
      clinical_significance: 'pathogenic',
      consequence: 'nonsense',
    });
    expect(skipped.structuredContent).toMatchObject({
      totalCount: 1,
      notice: expect.stringContaining('skipped'),
    });
    expect(readMarkdownText(textOf(skipped))).toContain('clinical_significance');
    expect(http.calls.some((c) => c.request.url.includes('so_term'))).toBe(false);
  });

  it('suggests close terms only when absent from the list and no variation came back', async () => {
    routeRegionInfo();
    http.route(
      { match: OVERLAP, respond: Response.json([geneRow]) },
      {
        match: terms,
        respond: Response.json([{ SO_term: 'missense_variant' }, { SO_term: 'stop_gained' }]),
      },
    );
    const miss = await runToolContract(ensemblQueryRegion, {
      ...input,
      consequence: 'missence_variant',
      clinical_significance: 'benign',
    });
    expect(miss.structuredContent).toMatchObject({
      totalCount: 1,
      notice: expect.stringContaining('Similar names: missense_variant'),
    });
    expect(readMarkdownText(textOf(miss))).toContain('Similar names: missense_variant');
    expect(textOf(miss)).not.toContain('stop_gained');
    const known = await runToolContract(ensemblQueryRegion, {
      ...input,
      consequence: 'Missense_Variant',
    });
    expect(known.structuredContent).toMatchObject({
      totalCount: 1,
      notice: expect.stringContaining('no variation'),
    });
    expect(textOf(known)).not.toContain('absent');
  });

  it('keeps empty results if suggestions fail and propagates caller cancellation', async () => {
    const controller = new AbortController();
    routeRegionInfo();
    http.route(
      { match: OVERLAP, respond: Response.json([]) },
      { match: terms, once: true, respond: new Response(null, { status: 503 }) },
      {
        match: terms,
        respond: () => {
          controller.abort();
          throw controller.signal.reason;
        },
      },
    );
    const query = { ...input, consequence: 'missence_variant' };
    const result = await runToolContract(ensemblQueryRegion, query);
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      features: [],
      notice: expect.stringContaining('could not be checked'),
    });
    expect(textOf(result)).toContain('could not be checked');
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors, signal: controller.signal });
    await expect(
      ensemblQueryRegion.handler(ensemblQueryRegion.input.parse(query), ctx),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(controller.signal.aborted).toBe(true);
  });

  it('combines SO and exact clinical matches before paging while preserving other types', async () => {
    routeRegionInfo();
    http.route({ match: OVERLAP, respond: Response.json(rows) });
    const query = {
      ...input,
      clinical_significance: [' PATHOGENIC ', 'benign'],
      consequence: 'missense_variant',
      biotype: 'protein_coding',
      max_results: 1,
    };
    const result = await runToolContract(ensemblQueryRegion, query);
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      nextOffset: 1,
      features: [{ id: 'rs375874539', consequenceType: 'stop_gained' }],
    });
    expect(readMarkdownText(textOf(result))).toContain('stop_gained');
    expect(textOf(result)).not.toContain('rs2');
    expect(http.calls[0]?.request.url).toContain('biotype=protein_coding&so_term=missense_variant');
    const second = await runToolContract(ensemblQueryRegion, { ...query, offset: 1 });
    expect(second.structuredContent).toMatchObject({
      totalCount: 2,
      features: [{ id: geneRow.id }],
    });
    expect(textOf(second)).toContain(geneRow.id);
    const past = await runToolContract(ensemblQueryRegion, { ...query, offset: 2 });
    expect(past.structuredContent).toMatchObject({ totalCount: 2, features: [] });
    expect(textOf(past)).toContain('No features on this page');
  });
});

describe('ensembl_query_region upstream requests', () => {
  it('characterizes unfiltered empty-region guidance', async () => {
    http.route(
      { match: OVERLAP, respond: () => Response.json([]) },
      { match: ASSEMBLY, respond: () => Response.json(assemblyInfo) },
    );
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      features: [],
      notice: expect.stringContaining('may be intergenic'),
    });
    expect(textOf(result)).toContain('may be intergenic');
  });

  it('names a possible biotype mismatch without claiming why an empty region is empty', async () => {
    http.route(
      { match: OVERLAP, respond: () => Response.json([]) },
      { match: ASSEMBLY, respond: () => Response.json({}) },
    );
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
      biotype: 'lncrna',
    });
    expect(result.isError).toBeUndefined();
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('"lncrna" may exclude');
    expect(notice).toContain('case-sensitive');
    expect(notice).toContain('lncRNA');
    expect(notice).toContain('Remove the biotype filter');
    expect(notice).not.toContain('intergenic');
    expect(notice).toContain('assemblyName is omitted');
    expect(textOf(result)).toContain(notice);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('biotype')).toBe('lncrna');
  });

  it('keeps a matching filtered region free of empty-result guidance', async () => {
    http.route({ match: OVERLAP, respond: () => Response.json([geneRow]) });
    routeRegionInfo();
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '11:5225000-5230000',
      biotype: 'protein_coding',
    });
    expect(result.structuredContent).toMatchObject({ totalCount: 1 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(textOf(result)).toContain('HBB');
  });

  it('forwards biotype with a variation request and says it filtered no variation row (issue #62)', async () => {
    const variationRow = (id: string, start: number) => ({
      id,
      feature_type: 'variation',
      seq_region_name: '11',
      start,
      end: start,
      strand: 1,
      assembly_name: 'GRCh38',
    });
    http.route({
      match: OVERLAP,
      respond: () =>
        Response.json([
          variationRow('rs1564875707', 5226990),
          variationRow('rs1847579731', 5226991),
        ]),
    });
    routeRegionInfo();
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '11:5226990-5227020',
      feature: ['variation'],
      biotype: 'SNV',
    });
    expect(result.isError).toBeUndefined();
    const url = new URL(http.calls[0]!.request.url);
    expect(url.searchParams.get('biotype')).toBe('SNV');
    expect(url.searchParams.getAll('feature')).toEqual(['variation']);
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toContain('so the variation features are not filtered by "SNV"');
    expect(textOf(result)).toContain('so the variation features are not filtered by');
  });

  it('re-reads the full overlap set for every page and sends no paging parameter upstream (issue #64)', async () => {
    const gene = (id: string, start: number) => ({ ...geneRow, id, external_name: id, start });
    // Upstream order is not the page order; the tool sorts by start before slicing.
    http.route({
      match: OVERLAP,
      respond: () => Response.json([gene('G3', 300), gene('G1', 100), gene('G2', 200)]),
    });
    routeRegionInfo();
    const args = { species: 'homo_sapiens', region: '11:1-1000', max_results: 2 };

    const first = await runToolContract(ensemblQueryRegion, args);
    const second = await runToolContract(ensemblQueryRegion, { ...args, offset: 2 });

    const ids = (r: typeof first) =>
      (r.structuredContent as { features: { id: string }[] }).features.map((f) => f.id);
    expect(ids(first)).toEqual(['G1', 'G2']);
    expect(first.structuredContent).toMatchObject({ totalCount: 3, nextOffset: 2 });
    expect(ids(second)).toEqual(['G3']);
    expect(second.structuredContent).toMatchObject({ totalCount: 3 });
    expect(second.structuredContent).not.toHaveProperty('nextOffset');
    expect(requests(OVERLAP)).toBe(2);
    expect(requests(ASSEMBLY_REGION)).toBe(1);
    for (const call of http.calls.filter((c) => OVERLAP.test(c.request.url))) {
      const params = new URL(call.request.url).searchParams;
      expect([...params.keys()]).toEqual(['feature']);
    }
  });

  it('skips species-default assembly lookup when a feature row carries its assembly and caches region info (issue #23)', async () => {
    http.route({ match: OVERLAP, respond: () => Response.json([geneRow]) });
    routeRegionInfo();
    const args = { species: 'homo_sapiens', region: '11:5225000-5230000' };
    const first = await runToolContract(ensemblQueryRegion, args);
    const second = await runToolContract(ensemblQueryRegion, args);
    expect(first.structuredContent).toMatchObject({ assemblyName: 'GRCh38', totalCount: 1 });
    expect(second.structuredContent).toMatchObject({ assemblyName: 'GRCh38', totalCount: 1 });
    expect(requests(OVERLAP)).toBe(2);
    expect(requests(ASSEMBLY_REGION)).toBe(1);
    expect(requests(ASSEMBLY_SPECIES)).toBe(0);
  });

  it('reuses cached region info assemblyName for parsed regulatory-only results and falls back to species default once per process for unparsed ones (issue #23)', async () => {
    http.route(
      { match: OVERLAP, respond: () => Response.json([regulatoryRow]) },
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(assemblyInfo) },
    );
    routeRegionInfo();
    const parsedArgs = {
      species: 'homo_sapiens',
      region: '1:999000-1002000',
      feature: ['regulatory'],
    };

    const first = await runToolContract(ensemblQueryRegion, parsedArgs as never);
    const second = await runToolContract(ensemblQueryRegion, parsedArgs as never);
    expect(first.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
    expect(second.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
    expect(requests(ASSEMBLY_REGION)).toBe(1);
    expect(requests(ASSEMBLY_SPECIES)).toBe(0);

    // Unparsed comma-grouped regulatory region falls back to /info/assembly/{species}, cached once.
    const unparsedArgs = {
      species: 'homo_sapiens',
      region: '1:999,000-1,002,000',
      feature: ['regulatory'],
    };
    const u1 = await runToolContract(ensemblQueryRegion, unparsedArgs as never);
    const u2 = await runToolContract(ensemblQueryRegion, unparsedArgs as never);
    expect(u1.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
    expect(u2.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
    expect(requests(OVERLAP)).toBe(4);
    expect(requests(ASSEMBLY_SPECIES)).toBe(1);
    expect(http.calls.find((c) => ASSEMBLY_SPECIES.test(c.request.url))?.request.url).toBe(
      'https://rest.ensembl.org/info/assembly/homo_sapiens',
    );
  });

  it('degrades to a notice when the fallback fails, and retries the lookup next call (issue #23)', async () => {
    http.route(
      { match: OVERLAP, respond: () => Response.json([]) },
      {
        // Region info fails without caching, so assembly falls back to the species endpoint.
        match: ASSEMBLY_REGION,
        respond: () => Response.json({ error: 'Region info unavailable' }, { status: 400 }),
      },
      {
        // A 400 envelope is not retried, so the first call's species lookup fails outright.
        match: ASSEMBLY_SPECIES,
        once: true,
        respond: () => Response.json({ error: 'Something went wrong upstream' }, { status: 400 }),
      },
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(assemblyInfo) },
    );
    const args = { species: 'homo_sapiens', region: '13:1000-2000' };

    const degraded = await runToolContract(ensemblQueryRegion, args);
    expect(degraded.isError).toBeUndefined();
    const structured = degraded.structuredContent as Record<string, unknown>;
    expect(structured.assemblyName).toBeUndefined();
    expect(structured.notice).toContain('intergenic');
    expect(structured.notice).toContain('could not be resolved');
    expect(requests(ASSEMBLY_SPECIES)).toBe(1);

    const recovered = await runToolContract(ensemblQueryRegion, args);
    expect(recovered.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
    expect(requests(ASSEMBLY_SPECIES)).toBe(2);
  });

  it('propagates a cancellation during the fallback as a failure (issue #23)', async () => {
    const controller = new AbortController();
    http.route(
      { match: OVERLAP, respond: () => Response.json([regulatoryRow]) },
      {
        match: ASSEMBLY,
        respond: () => {
          controller.abort();
          throw new DOMException('The operation was aborted.', 'AbortError');
        },
      },
    );
    const result = await runToolContract(
      ensemblQueryRegion,
      { species: 'homo_sapiens', region: '1:999000-1002000', feature: ['regulatory'] },
      { context: { signal: controller.signal } },
    );
    // A failure, never a degraded success: no feature payload, no assembly-gap notice.
    expect(result.isError).toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.error).toBeDefined();
    expect(structured.features).toBeUndefined();
    expect(structured.notice).toBeUndefined();
  });

  it.each([
    ['1:1-5000001', 5000001],
    // A start-only region extends to the chromosome end; Ensembl reports the clipped length.
    ['13:100', 114364229],
  ])(
    'classifies the upstream length rejection for %s as invalid_region (issue #24)',
    async (region, length) => {
      http.route({
        match: OVERLAP,
        respond: () =>
          Response.json(
            {
              error: `${length} is greater than the maximum allowed length of 5000000. Request smaller regions of sequence`,
            },
            { status: 400 },
          ),
      });
      const result = await runToolContract(ensemblQueryRegion, { species: 'homo_sapiens', region });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each([
    [
      '1:250000000-250000100',
      'Cannot request a slice whose start (250000000) is greater than 248956422 for 1.',
    ],
    // A comma-grouped region skips the local order check; Ensembl still rejects it reversed.
    [
      '1:5,000-1,000',
      'Cannot request a slice whose start is greater than its end. Start: 5000. End: 1000',
    ],
    ['1:1-5000000.5', 'Could not decode region 1:1-5000000.5'],
    // A strand spelling the grammar does not take is forwarded, and Ensembl rejects it.
    ['13:32315086-32400268:-', '- is not a valid strand'],
  ])(
    'classifies the upstream rejection of %s as invalid_region (issue #27)',
    async (region, error) => {
      http.route({ match: OVERLAP, respond: () => Response.json({ error }, { status: 400 }) });
      const result = await runToolContract(ensemblQueryRegion, { species: 'homo_sapiens', region });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each([
    ['1:500-100', '500', '100'],
    ['1:500..100', '500', '100'],
    ['1:500-100:-1', '500', '100'],
    ['1:0500-0499', '500', '499'],
    [
      '1:100000000000000000001-100000000000000000000',
      '100000000000000000001',
      '100000000000000000000',
    ],
  ])(
    'rejects the reversed region %s before any request (issue #31)',
    async (region, start, end) => {
      const result = await runToolContract(ensemblQueryRegion, { species: 'homo_sapiens', region });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_region', recovery: { hint: invalidRegion().recovery } },
        },
      });
      const text = textOf(result);
      expect(text).toContain(`start ${start} is greater than its end ${end}`);
      expect(text).toContain('(reason invalid_region)');
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each([
    ['1:100-100', true],
    ['1:100..500', true],
    ['1:100-500:-1', true],
    ['MT:1-100', true],
    ['MT:16000', false],
    ['1:1,000,000-1,001,000', false],
    ['chrMT:1-100', true],
  ])('forwards %s unchanged (issue #31)', async (region, isParsed) => {
    http.route({ match: OVERLAP, respond: () => Response.json([geneRow]) });
    routeRegionInfo();
    const result = await runToolContract(ensemblQueryRegion, { species: 'homo_sapiens', region });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ region, totalCount: 1 });
    expect(requests(OVERLAP)).toBe(1);
    expect(requests(ASSEMBLY_REGION)).toBe(isParsed ? 1 : 0);
    expect(http.calls[0]?.request.url).toBe(
      `https://rest.ensembl.org/overlap/region/homo_sapiens/${encodeURIComponent(region)}?feature=gene`,
    );
  });

  describe('species-prefixed regions (issue #42)', () => {
    const overlapUrl = (species: string, region: string) =>
      `https://rest.ensembl.org/overlap/region/${species}/${encodeURIComponent(region)}?feature=gene`;

    it.each([
      // Before the fix Ensembl read the trailing -end as a strand ("-3 is not a valid strand").
      ['homo_sapiens:13:32315086-32400268', {}, 'homo_sapiens', '13:32315086-32400268'],
      // The prefix names the organism the coordinates belong to, so it wins over species.
      [
        'homo_sapiens:13:32315086-32400268',
        { species: 'mus_musculus' },
        'homo_sapiens',
        '13:32315086-32400268',
      ],
      // Strain and alternate-assembly internal names carry digits (#33's grammar).
      [
        'mus_musculus_129s1svimj:1:3000000-3100000',
        {},
        'mus_musculus_129s1svimj',
        '1:3000000-3100000',
      ],
      ['homo_sapiens:1:100..500:-1', {}, 'homo_sapiens', '1:100..500:-1'],
    ])(
      'reads the prefix of %s as the species and forwards the region without it',
      async (region, extra, species, forwarded) => {
        http.route({ match: OVERLAP, respond: () => Response.json([geneRow]) });
        routeRegionInfo();
        const result = await runToolContract(ensemblQueryRegion, { region, ...extra });
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          species,
          region: forwarded,
          totalCount: 1,
        });
        expect(textOf(result)).toContain(`## Genomic Region: ${species} ${forwarded}`);
        expect(
          http.calls.filter((c) => OVERLAP.test(c.request.url)).map((c) => c.request.url),
        ).toEqual([overlapUrl(species, forwarded)]);
        expect(requests(ASSEMBLY_REGION)).toBe(1);
      },
    );

    it.each([
      ['homo_sapiens:1:500-100', '500', '100'],
      ['mus_musculus_129s1svimj:1:3000020-3000000', '3000020', '3000000'],
      ['homo_sapiens:1:0500..0499:-1', '500', '499'],
    ])('rejects the reversed prefixed region %s before any request', async (region, start, end) => {
      // species set, so the exemption the unfixed code gave a prefixed region is what fails.
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region,
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_region', recovery: { hint: invalidRegion().recovery } },
        },
      });
      expect(textOf(result)).toContain(`start ${start} is greater than its end ${end}`);
      expect(http.calls).toHaveLength(0);
    });

    it('maps an unknown prefixed species to invalid_species naming the prefix', async () => {
      http.route({
        match: OVERLAP,
        respond: () =>
          Response.json(
            { error: "Can not find internal name for species 'homo_sapien'" },
            { status: 400 },
          ),
      });
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'homo_sapien:13:32315086-32400268',
      });
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_species' } },
      });
      expect(textOf(result)).toContain('Species "homo_sapien" not recognized');
      expect(http.calls.map((c) => c.request.url)).toEqual([
        overlapUrl('homo_sapien', '13:32315086-32400268'),
      ]);
    });

    it('fails missing_species for a bare region with no species, before any request', async () => {
      const result = await runToolContract(ensemblQueryRegion, { region: '13:32315086-32400268' });
      const missing = ensemblQueryRegion.errors!.find((e) => e.reason === 'missing_species')!;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'missing_species', recovery: { hint: missing.recovery } },
        },
      });
      expect(textOf(result)).toContain('(reason missing_species)');
      expect(http.calls).toHaveLength(0);
    });

    it('states the prefixed form and its precedence on the region, species, and description', () => {
      const { region, species } = ensemblQueryRegion.input.shape;
      expect(region.description).toContain('species:chr:start-end');
      expect(species.description).toContain('takes precedence');
      expect(ensemblQueryRegion.description).toContain('homo_sapiens:13:32315086-32400268');
    });
  });

  describe('mitochondrion names (issue #39)', () => {
    /**
     * The synonyms of the region rest.ensembl.org resolves each M/chrM spelling to (a name
     * absent here answers "No slice found"), and each species' reference regions.
     */
    const RESOLVED: Record<string, string[]> = {
      'homo_sapiens/chrM': ['MU273394.1', 'NW_025791817.1', 'chrX_MU273394v1_fix'],
      'homo_sapiens/M': ['ML143355.1', 'NW_021160001.1', 'chr10_ML143355v1_fix'],
      'homo_sapiens/chrm': ['KZ208915.1', 'NW_019805491.1', 'chr15_KZ208915v1_fix'],
      'homo_sapiens/CHRM': ['chrM', 'J01415.2', 'NC_012920.1'],
      'drosophila_melanogaster/chrM': ['KJ947872', 'mitochondrion_genome', 'NC_024511.2', 'chrM'],
    };
    const TOP_LEVEL: Record<string, string[]> = {
      homo_sapiens: ['1', '13', 'X', 'Y', 'MT'],
      canis_lupus_familiaris: ['1', 'X', 'JAAUVH010000259.1'],
    };
    const mtRow = {
      ...geneRow,
      id: 'ENSG00000198888',
      external_name: 'MT-ND1',
      seq_region_name: 'MT',
    };
    const flyMitoRow = {
      ...geneRow,
      id: 'FBgn0013680',
      external_name: 'mt:ND2',
      seq_region_name: 'mitochondrion_genome',
      assembly_name: 'BDGP6.54',
    };

    const routeEnsembl = () =>
      http.route(
        {
          match: /\/info\/assembly\/[^/]+\/[^/?]+\?synonyms=1$/,
          respond: (request) => {
            const [, , , species = '', name = ''] = new URL(request.url).pathname
              .split('/')
              .map(decodeURIComponent);
            const synonyms = RESOLVED[`${species}/${name}`];
            return synonyms
              ? Response.json({
                  length: REGION_LENGTHS[name] ?? 16_569,
                  assembly_name: species === 'drosophila_melanogaster' ? 'BDGP6.54' : 'GRCh38',
                  synonyms: synonyms.map((n) => ({ dbname: 'INSDC', name: n })),
                })
              : Response.json({ error: `No slice found for location ${name}` }, { status: 400 });
          },
        },
        {
          match: ASSEMBLY,
          respond: (request) => {
            const species = new URL(request.url).pathname.split('/')[3] ?? '';
            return Response.json({
              ...assemblyInfo,
              top_level_region: (TOP_LEVEL[species] ?? []).map((name) => ({ name })),
            });
          },
        },
        {
          match: OVERLAP,
          respond: (request) =>
            Response.json([request.url.includes('drosophila') ? flyMitoRow : mtRow]),
        },
      );

    const urls = () => http.calls.map((c) => c.request.url.replace('https://rest.ensembl.org', ''));

    it.each([
      ['chrM:1-20', 'chrM', '(MT:1-20)'],
      ['M:1..20', 'M', '(MT:1..20)'],
      ['chrm:1-20:-1', 'chrm', '(MT:1-20:-1)'],
      ['chrM:16000', 'chrM', '(MT:16000)'],
      ['chrM', 'chrM', '(MT)'],
    ])(
      'rejects homo_sapiens %s, which Ensembl resolves to an unrelated scaffold',
      async (region, name, renamed) => {
        routeEnsembl();
        const result = await runToolContract(ensemblQueryRegion, {
          species: 'homo_sapiens',
          region,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: { reason: 'invalid_region', recovery: { hint: invalidRegion().recovery } },
          },
        });
        const text = textOf(result);
        expect(text).toContain(
          `Ensembl does not resolve ${name} to the mitochondrion for homo_sapiens`,
        );
        expect(text).toContain(renamed);
        // The alias check and the reference regions, never the overlap.
        expect(urls()).toEqual([
          `/info/assembly/homo_sapiens/${name}?synonyms=1`,
          '/info/assembly/homo_sapiens',
        ]);
      },
    );

    it('rejects dog M, saying none of its reference regions is named as a mitochondrion rather than offering MT', async () => {
      routeEnsembl();
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'canis_lupus_familiaris',
        region: 'M:1-100',
      });
      const hint =
        "The species' assembly may hold no mitochondrial sequence, or name it otherwise: where it holds one, ensembl_lookup_gene reports its name as the chromosome of a mitochondrially encoded gene.";
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region', recovery: { hint } } },
      });
      const text = textOf(result);
      expect(readMarkdownText(text)).toContain(
        `None of the reference regions Ensembl lists for canis_lupus_familiaris is named as a mitochondrion (such as MT, Mito, MtDNA, or mitochondrion_genome). ${hint}`,
      );
      expect(text).not.toContain('in vertebrates');
      expect(urls()).toEqual([
        '/info/assembly/canis_lupus_familiaris/M?synonyms=1',
        '/info/assembly/canis_lupus_familiaris',
      ]);
    });

    it.each([
      ['drosophila_melanogaster', 'chrM:1-2000', 'chrM', 'mt:ND2', 'BDGP6.54'],
      ['homo_sapiens', 'CHRM:1-2000', 'CHRM', 'MT-ND1', 'GRCh38'],
    ])(
      'forwards %s %s, which Ensembl resolves to the mitochondrion',
      async (species, region, name, gene, assembly) => {
        routeEnsembl();
        const result = await runToolContract(ensemblQueryRegion, { species, region });
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          region,
          totalCount: 1,
          assemblyName: assembly,
          features: [{ name: gene }],
        });
        expect(textOf(result)).toContain(`### ${gene}`);
        expect(urls()).toEqual([
          `/info/assembly/${species}/${name}?synonyms=1`,
          `/overlap/region/${species}/${encodeURIComponent(region)}?feature=gene`,
        ]);
      },
    );

    it('checks the mitochondrion name of a prefixed region against the prefix species (issue #42)', async () => {
      routeEnsembl();
      const rejected = await runToolContract(ensemblQueryRegion, {
        region: 'homo_sapiens:chrM:1-20',
      });
      expect(rejected.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
      const text = textOf(rejected);
      expect(text).toContain('Ensembl does not resolve chrM to the mitochondrion for homo_sapiens');
      expect(text).toContain('(MT:1-20)');
      expect(urls()).toEqual([
        '/info/assembly/homo_sapiens/chrM?synonyms=1',
        '/info/assembly/homo_sapiens',
      ]);

      const before = http.calls.length;
      const forwarded = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'drosophila_melanogaster:chrM:1-2000',
      });
      expect(forwarded.structuredContent).toMatchObject({
        species: 'drosophila_melanogaster',
        region: 'chrM:1-2000',
        features: [{ name: 'mt:ND2' }],
      });
      expect(urls().slice(before)).toEqual([
        '/info/assembly/drosophila_melanogaster/chrM?synonyms=1',
        `/overlap/region/drosophila_melanogaster/${encodeURIComponent('chrM:1-2000')}?feature=gene`,
      ]);
    });

    it('checks reversed coordinates before the mitochondrion name, with no request', async () => {
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'chrM:20-1',
      });
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
      expect(textOf(result)).toContain('start 20 is greater than its end 1');
      expect(http.calls).toHaveLength(0);
    });

    it('maps an unknown species on the mitochondrion check to invalid_species', async () => {
      http.route({
        match: ASSEMBLY,
        respond: () =>
          Response.json(
            { error: "Can not find internal name for species 'not_a_species'" },
            { status: 400 },
          ),
      });
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'not_a_species',
        region: 'chrM:1-20',
      });
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_species' } },
      });
      expect(http.calls).toHaveLength(1);
    });

    it('documents the coordinate order and where M and chrM are accepted on every surface', () => {
      const { when, recovery } = invalidRegion();
      expect(when).toContain('start greater than its end');
      expect(when).toContain('chrM');
      for (const surface of [recovery, ensemblQueryRegion.input.shape.region.description!]) {
        expect(surface).toContain('start at or below end');
        expect(surface).toContain('MT');
        expect(surface).toContain('MtDNA');
        expect(surface).toContain('chrM');
      }
    });
  });

  it('parses a long region in linear time before forwarding it (issue #31)', async () => {
    const unit = 'ab_1:2.c:3-4:5..6:-';
    http.route({ match: OVERLAP, respond: () => Response.json([]) });
    http.route({ match: ASSEMBLY, respond: () => Response.json(assemblyInfo) });
    const cpuMicros = async (size: number) => {
      const region = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const start = process.threadCpuUsage();
      const result = await runToolContract(ensemblQueryRegion, { species: 'homo_sapiens', region });
      const used = process.threadCpuUsage(start);
      // Unparsed, so it is forwarded as written.
      expect(result.isError).toBeUndefined();
      return used.user + used.system;
    };
    await cpuMicros(5_000); // warm-up
    const small = await cpuMicros(5_000);
    const large = await cpuMicros(320_000);
    // 64x the input: linear stays near 64x, quadratic would be ~4096x.
    expect(large / Math.max(small, 1)).toBeLessThan(256);
    expect(large).toBeLessThan(250_000);
  });

  it.each([
    [
      'feature: [] (issue #21)',
      { species: 'homo_sapiens', region: '11:5227002-5227020', feature: [] },
    ],
    ['blank region (issue #22)', { species: 'homo_sapiens', region: '  ' }],
    ['whitespace species (issue #22)', { species: '\t', region: '11:5227002-5227020' }],
  ])('makes no upstream request for %s', async (_label, args) => {
    const result = await runToolContract(ensemblQueryRegion, args as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
    expect(http.calls).toHaveLength(0);
  });

  it('needs a species when the field is unset and the region has no prefix', async () => {
    const result = await runToolContract(ensemblQueryRegion, {
      species: '',
      region: '11:5227002-5227020',
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'missing_species' } },
    });
    expect(http.calls).toHaveLength(0);
  });

  describe('regulatory strand 0 formatting (issue #76)', () => {
    it('renders captured regulatory strand 0 without (+) while keeping strand 1 (+) and numeric strand', async () => {
      const capturedRows = [
        {
          id: 'ENSR17_952ZP',
          feature_type: 'regulatory',
          seq_region_name: '17',
          start: 7650436,
          end: 7650936,
          strand: 0,
          description: 'promoter',
        },
        {
          id: 'ENSR17_53RPQ5',
          feature_type: 'regulatory',
          seq_region_name: '17',
          start: 7673418,
          end: 7673439,
          strand: 1,
          description: 'CTCF_binding_site',
        },
      ];
      http.route(
        { match: OVERLAP, respond: () => Response.json(capturedRows) },
        {
          match: /^https:\/\/rest\.ensembl\.org\/info\/assembly\/homo_sapiens\/17$/,
          respond: () => Response.json({ length: 83257441, assembly_name: 'GRCh38' }),
        },
        { match: ASSEMBLY, respond: () => Response.json(assemblyInfo) },
      );
      const result = await runToolContract(ensemblQueryRegion, {
        region: 'homo_sapiens:17:7650000-7700000',
        feature: ['regulatory'],
      });
      expect(result.isError).toBeUndefined();
      const sc = result.structuredContent as {
        features: Array<{ id?: string; strand?: number }>;
      };
      expect(sc.features.find((f) => f.id === 'ENSR17_952ZP')?.strand).toBe(0);
      expect(sc.features.find((f) => f.id === 'ENSR17_53RPQ5')?.strand).toBe(1);
      const text = textOf(result);
      expect(text).toContain('**Location:** 17:7650436-7650936 strand:0\n');
      expect(text).not.toContain('strand:0 (+)');
      expect(text).toContain('**Location:** 17:7673418-7673439 strand:1 (+)');
    });
  });

  describe('biotype trimming (issue #75)', () => {
    it('forwards trimmed biotype and treats whitespace-only biotype as omitted', async () => {
      http.route(
        { match: OVERLAP, respond: () => Response.json([geneRow]) },
        {
          match: /^https:\/\/rest\.ensembl\.org\/info\/assembly\/homo_sapiens\/11$/,
          respond: () => Response.json({ length: 135086622, assembly_name: 'GRCh38' }),
        },
      );
      await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '11:5225000-5230000',
        biotype: ' lncRNA ',
      });
      expect(new URL(http.calls[0]!.request.url).searchParams.get('biotype')).toBe('lncRNA');

      const before = http.calls.length;
      const blank = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '11:5225000-5230000',
        feature: ['variation'],
        biotype: '   ',
      });
      expect(new URL(http.calls[before]!.request.url).searchParams.has('biotype')).toBe(false);
      expect(blank.structuredContent).not.toHaveProperty('notice');
    });
  });

  describe('clipped intervals and zero-end guard (issue #77)', () => {
    const MT_INFO = {
      is_chromosome: 1,
      length: 16569,
      assembly_exception_type: 'REF',
      coordinate_system: 'chromosome',
      assembly_name: 'GRCh38',
      is_circular: 0,
    };

    it('discloses start-0 and past-end clipping and caches MT length once per process', async () => {
      http.route(
        { match: OVERLAP, respond: () => Response.json([geneRow]) },
        {
          match: /^https:\/\/rest\.ensembl\.org\/info\/assembly\/homo_sapiens\/MT$/,
          respond: () => Response.json(MT_INFO),
        },
      );
      const startClip = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'MT:0-40',
      });
      expect((startClip.structuredContent as { notice?: string }).notice).toBe(
        'Ensembl clipped requested region MT:0-40 to MT:1-40 using 1-based coordinates (MT length is 16,569 bp).',
      );
      expect(textOf(startClip)).toContain('Ensembl clipped requested region MT:0-40 to MT:1-40');

      const endClip = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'MT:16560-16600',
      });
      expect((endClip.structuredContent as { notice?: string }).notice).toBe(
        'Ensembl clipped requested region MT:16560-16600 to MT:16560-16569 using 1-based coordinates (MT length is 16,569 bp).',
      );

      const inRange = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'MT:1-16569',
      });
      expect(inRange.structuredContent).not.toHaveProperty('notice');

      // 3 overlap calls + 1 cached /info/assembly/homo_sapiens/MT call.
      expect(requests(OVERLAP)).toBe(3);
      expect(requests(ASSEMBLY)).toBe(1);
    });

    it('discloses clipping on an empty past-end result and on MT:1-5000001', async () => {
      http.route(
        { match: OVERLAP, respond: () => Response.json([]) },
        {
          match: /^https:\/\/rest\.ensembl\.org\/info\/assembly\/homo_sapiens\/MT$/,
          respond: () => Response.json(MT_INFO),
        },
      );
      const emptyClip = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'MT:16560-16600',
      });
      const notice = (emptyClip.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('No gene features found');
      expect(notice).toContain('Ensembl clipped requested region MT:16560-16600 to MT:16560-16569');
      expect(textOf(emptyClip)).toContain(`> ${notice}`);

      const huge = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'MT:1-5000001',
      });
      expect((huge.structuredContent as { notice?: string }).notice).toContain(
        'Ensembl clipped requested region MT:1-5000001 to MT:1-16569 using 1-based coordinates (MT length is 16,569 bp).',
      );
    });

    it.each(['MT:0-0', 'MT:00-00', 'MT:0..0', 'homo_sapiens:MT:0-0', 'chrM:0-0'])(
      'rejects %s locally as invalid_region with 0 upstream requests',
      async (region) => {
        const result = await runToolContract(ensemblQueryRegion, {
          species: 'homo_sapiens',
          region,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: { reason: 'invalid_region', recovery: { hint: invalidRegion().recovery } },
          },
        });
        expect(textOf(result)).toContain('end coordinate of 0');
        expect(http.calls).toHaveLength(0);
      },
    );

    it('classifies Ensembl negative-or-0-end refusal for unparsed region MT:0,000-0,000 as invalid_region', async () => {
      http.route({
        match: OVERLAP,
        respond: () =>
          Response.json(
            {
              error:
                'Cannot request negative or 0 end indexes through this interface. Given 0 but expected something greater than 0',
            },
            { status: 400 },
          ),
      });
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: 'MT:0,000-0,000',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
      expect(http.calls).toHaveLength(1);
    });

    it('propagates caller cancellation during getRegionInfo directly', async () => {
      const controller = new AbortController();
      let fetchSignal: AbortSignal | undefined;
      http.route(
        { match: OVERLAP, respond: () => Response.json([geneRow]) },
        {
          match: /^https:\/\/rest\.ensembl\.org\/info\/assembly\/homo_sapiens\/MT$/,
          respond: (req) => {
            fetchSignal = req.signal;
            controller.abort();
            throw new DOMException('The operation was aborted.', 'AbortError');
          },
        },
      );
      const ctx = createMockContext({
        errors: ensemblQueryRegion.errors,
        signal: controller.signal,
      });
      const input = ensemblQueryRegion.input.parse({
        species: 'homo_sapiens',
        region: 'MT:0-40',
      });
      await expect(ensemblQueryRegion.handler(input, ctx)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(fetchSignal?.aborted).toBe(true);
    });
  });
});

describe('ensembl_query_region row fields (issue #97)', () => {
  /** Rows captured from rest.ensembl.org (Ensembl 116), every upstream field kept. */
  const tp53203 = {
    is_canonical: 0,
    transcript_id: 'ENST00000413465',
    source: 'havana',
    logic_name: 'havana_homo_sapiens',
    external_name: 'TP53-203',
    version: 6,
    start: 7661779,
    id: 'ENST00000413465',
    end: 7676594,
    transcript_support_level: '1',
    Parent: 'ENSG00000141510',
    strand: -1,
    description: null,
    tag: ['gencode_basic'],
    assembly_name: 'GRCh38',
    seq_region_name: '17',
    feature_type: 'transcript',
    biotype: 'protein_coding',
  };
  const tp53201 = {
    end: 7687490,
    is_canonical: 1,
    transcript_id: 'ENST00000269305',
    source: 'havana',
    logic_name: 'havana_homo_sapiens',
    external_name: 'TP53-201',
    version: 9,
    start: 7668421,
    id: 'ENST00000269305',
    seq_region_name: '17',
    assembly_name: 'GRCh38',
    feature_type: 'transcript',
    biotype: 'protein_coding',
    transcript_support_level: '1 (assigned to previous version 8)',
    Parent: 'ENSG00000141510',
    strand: -1,
    tag: ['gencode_basic', 'Ensembl_canonical', 'gencode_primary', 'MANE_Select'],
    description: null,
    ccdsid: 'CCDS11118.1',
  };
  /** No tag and no transcript_support_level, as 21 of the 85 TP53-window transcripts. */
  const tp53230 = {
    end: 7687490,
    id: 'ENST00000714358',
    version: 1,
    start: 7668421,
    external_name: 'TP53-230',
    logic_name: 'havana_homo_sapiens',
    source: 'havana',
    transcript_id: 'ENST00000714358',
    is_canonical: 0,
    biotype: 'nonsense_mediated_decay',
    feature_type: 'transcript',
    assembly_name: 'GRCh38',
    seq_region_name: '17',
    description: null,
    strand: -1,
    Parent: 'ENSG00000141510',
  };
  const tp53Gene = {
    gene_id: 'ENSG00000141510',
    biotype: 'protein_coding',
    seq_region_name: '17',
    assembly_name: 'GRCh38',
    feature_type: 'gene',
    end: 7687546,
    description: 'tumor protein p53 [Source:HGNC Symbol;Acc:HGNC:11998]',
    id: 'ENSG00000141510',
    external_name: 'TP53',
    version: 21,
    canonical_transcript: 'ENST00000269305.9',
    strand: -1,
    start: 7661779,
    logic_name: 'ensembl_havana_gene_homo_sapiens',
    source: 'ensembl_havana',
  };
  const flyGene = {
    seq_region_name: '2L',
    end: 124031,
    external_name: 'asRNA:CR44969',
    biotype: 'ncRNA',
    description: 'antisense RNA:CR44969',
    feature_type: 'gene',
    canonical_transcript: 'FBtr0344032.',
    logic_name: 'flybase',
    id: 'FBgn0266304',
    start: 122837,
    source: 'FlyBase',
    gene_id: 'FBgn0266304',
    strand: 1,
    assembly_name: 'BDGP6.54',
  };
  const rs1042522 = {
    assembly_name: 'GRCh38',
    strand: 1,
    feature_type: 'variation',
    id: 'rs1042522',
    seq_region_name: '17',
    end: 7676154,
    alleles: ['G', 'A', 'C', 'T'],
    start: 7676154,
    clinical_significance: ['uncertain significance', 'benign', 'likely benign', 'pathogenic'],
    consequence_type: 'missense_variant',
    source: 'dbSNP',
  };
  const hgmd = {
    id: 'CD068497',
    feature_type: 'variation',
    assembly_name: 'GRCh38',
    strand: 1,
    start: 7676003,
    clinical_significance: [],
    consequence_type: 'coding_sequence_variant',
    source: 'HGMD-PUBLIC',
    seq_region_name: '17',
    end: 7676003,
    alleles: ['HGMD_MUTATION'],
  };
  const clinvar = {
    source: 'ClinVar',
    start: 7676041,
    clinical_significance: ['pathogenic'],
    consequence_type: 'frameshift_variant',
    end: 7676040,
    alleles: ['-', 'T'],
    seq_region_name: '17',
    feature_type: 'variation',
    id: 'rs2543625855',
    strand: 1,
    assembly_name: 'GRCh38',
  };
  const exon = {
    ensembl_phase: 0,
    feature_type: 'exon',
    id: 'ENSE00002337729',
    strand: -1,
    exon_id: 'ENSE00002337729',
    assembly_name: 'GRCh38',
    ensembl_end_phase: 2,
    source: 'havana',
    version: 1,
    start: 7676521,
    Parent: 'ENST00000413465',
    constitutive: 0,
    end: 7676594,
    rank: 1,
    seq_region_name: '17',
  };
  const regulatory = {
    strand: 0,
    feature_type: 'regulatory',
    id: 'ENSR17_95399',
    end: 7676860,
    description: 'promoter',
    extended_start: 7676584,
    extended_end: 7676860,
    seq_region_name: '17',
    source: 'Ensembl',
    start: 7676584,
  };

  type Row = Record<string, unknown>;
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const featuresOf = (result: Result) => (result.structuredContent as { features: Row[] }).features;
  const byId = (features: Row[], id: string) => features.find((f) => f.id === id);

  /** The content[] lines of the feature whose ID line names `id`, each read as a CommonMark reader reads it. */
  function featureLines(result: Result, id: string): string[] {
    const lines = textOf(result)
      .split('\n')
      .map((line) => readMarkdownText(line));
    const start = lines.indexOf(`ID: ${id}`);
    expect(start).toBeGreaterThan(-1);
    return lines.slice(start, lines.indexOf('', start));
  }

  async function query(
    rows: unknown[],
    species: string,
    region: string,
    feature: Array<'gene' | 'transcript' | 'variation' | 'regulatory' | 'exon'>,
  ) {
    http.route(
      { match: OVERLAP, respond: () => Response.json(rows) },
      {
        match: ASSEMBLY_REGION,
        respond: () => Response.json({ length: 83_257_441, assembly_name: 'GRCh38' }),
      },
    );
    const result = await runToolContract(ensemblQueryRegion, { species, region, feature });
    expect(result.isError).toBeUndefined();
    return result;
  }

  it("keeps a transcript row's gene, canonical flag, tags, and support level on both surfaces", async () => {
    // A row Ensembl sent without Parent or is_canonical omits those fields rather than guessing.
    const {
      Parent: _parent,
      is_canonical: _canonical,
      ...sparse
    } = {
      ...tp53230,
      id: 'ENST00000000001',
    };
    const result = await query(
      [tp53203, tp53201, tp53230, sparse],
      'homo_sapiens',
      '17:7650000-7700000',
      ['transcript'],
    );
    const features = featuresOf(result);
    expect(byId(features, 'ENST00000413465')).toEqual({
      id: 'ENST00000413465',
      name: 'TP53-203',
      featureType: 'transcript',
      biotype: 'protein_coding',
      chromosome: '17',
      start: 7661779,
      end: 7676594,
      strand: -1,
      parentGeneId: 'ENSG00000141510',
      isCanonical: false,
      tags: ['gencode_basic'],
      transcriptSupportLevel: '1',
    });
    expect(byId(features, 'ENST00000269305')).toMatchObject({
      parentGeneId: 'ENSG00000141510',
      isCanonical: true,
      tags: ['gencode_basic', 'Ensembl_canonical', 'gencode_primary', 'MANE_Select'],
      transcriptSupportLevel: '1 (assigned to previous version 8)',
    });
    const untagged = byId(features, 'ENST00000714358');
    expect(untagged).toMatchObject({ parentGeneId: 'ENSG00000141510', isCanonical: false });
    expect(untagged).not.toHaveProperty('tags');
    expect(untagged).not.toHaveProperty('transcriptSupportLevel');
    const bare = byId(features, 'ENST00000000001');
    expect(bare).not.toHaveProperty('parentGeneId');
    expect(bare).not.toHaveProperty('isCanonical');
    // A transcript's Parent is its gene: parentId stays an exon's transcript.
    for (const f of features) expect(f).not.toHaveProperty('parentId');

    expect(featureLines(result, 'ENST00000413465')).toEqual([
      'ID: ENST00000413465',
      'Type: transcript',
      'Biotype: protein_coding',
      'Location: 17:7661779-7676594 strand:-1 (-)',
      'Gene: ENSG00000141510',
      'Canonical: no',
      'Tags: gencode_basic',
      'Transcript support level: 1',
    ]);
    expect(featureLines(result, 'ENST00000269305').slice(4)).toEqual([
      'Gene: ENSG00000141510',
      'Canonical: yes',
      'Tags: gencode_basic, Ensembl_canonical, gencode_primary, MANE_Select',
      'Transcript support level: 1 (assigned to previous version 8)',
    ]);
    expect(featureLines(result, 'ENST00000714358').slice(4)).toEqual([
      'Gene: ENSG00000141510',
      'Canonical: no',
    ]);
    expect(featureLines(result, 'ENST00000000001')).toHaveLength(4);
  });

  it.each([
    ['homo_sapiens', '17:7650000-7700000', tp53Gene, 'ENST00000269305.9'],
    ['drosophila_melanogaster', '2L:100000-130000', flyGene, 'FBtr0344032'],
  ])(
    "keeps a %s gene row's canonical transcript as ensembl_lookup_gene names it",
    async (species, region, row, canonical) => {
      const result = await query([row], species, region, ['gene']);
      const [feature] = featuresOf(result);
      expect(feature).toMatchObject({ id: row.id, canonicalTranscript: canonical });
      // A gene row's source is its annotation pipeline, not a variant database.
      expect(feature).not.toHaveProperty('source');
      expect(featureLines(result, row.id)).toContain(`Canonical transcript: ${canonical}`);
    },
  );

  it("keeps a variation row's alleles and source, while exon and regulatory rows gain nothing", async () => {
    const result = await query(
      [rs1042522, hgmd, clinvar, exon, regulatory],
      'homo_sapiens',
      '17:7676000-7678000',
      ['variation', 'exon', 'regulatory'],
    );
    const features = featuresOf(result);
    expect(byId(features, 'rs1042522')).toEqual({
      id: 'rs1042522',
      featureType: 'variation',
      chromosome: '17',
      start: 7676154,
      end: 7676154,
      strand: 1,
      consequenceType: 'missense_variant',
      clinicalSignificance: ['uncertain significance', 'benign', 'likely benign', 'pathogenic'],
      alleles: ['G', 'A', 'C', 'T'],
      source: 'dbSNP',
    });
    expect(byId(features, 'CD068497')).toMatchObject({
      alleles: ['HGMD_MUTATION'],
      source: 'HGMD-PUBLIC',
    });
    expect(byId(features, 'rs2543625855')).toMatchObject({
      alleles: ['-', 'T'],
      source: 'ClinVar',
    });
    expect(byId(features, 'ENSE00002337729')).toEqual({
      id: 'ENSE00002337729',
      featureType: 'exon',
      chromosome: '17',
      start: 7676521,
      end: 7676594,
      strand: -1,
      parentId: 'ENST00000413465',
      rank: 1,
    });
    expect(byId(features, 'ENSR17_95399')).toEqual({
      id: 'ENSR17_95399',
      featureType: 'regulatory',
      chromosome: '17',
      start: 7676584,
      end: 7676860,
      strand: 0,
      description: 'promoter',
    });

    // Variation and exon rows render no biotype line, so their own lines start after Location.
    expect(featureLines(result, 'rs1042522').slice(3)).toEqual([
      'Alleles: G/A/C/T',
      'Consequence: missense_variant',
      'Clinical significance: uncertain significance, benign, likely benign, pathogenic',
      'Source: dbSNP',
    ]);
    expect(featureLines(result, 'CD068497').slice(3)).toEqual([
      'Alleles: HGMD_MUTATION',
      'Consequence: coding_sequence_variant',
      'Source: HGMD-PUBLIC',
    ]);
    expect(featureLines(result, 'rs2543625855')).toContain('Alleles: -/T');
    expect(featureLines(result, 'ENSE00002337729').slice(3)).toEqual([
      'Parent transcript: ENST00000413465 (exon rank 1)',
    ]);
    expect(featureLines(result, 'ENSR17_95399').slice(3)).toEqual(['Description: promoter']);
  });
});

describe('ensembl_query_region on another assembly (issue #100)', () => {
  const MAP = /^https:\/\/rest\.ensembl\.org\/map\//;
  const REGION_ON_37 =
    /^https:\/\/rest\.ensembl\.org\/info\/assembly\/[^/]+\/[^/?]+\?coord_system_version=GRCh37$/;
  const urls = () => http.calls.map((c) => c.request.url.replace('https://rest.ensembl.org', ''));
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;

  /** BRCA2 as `/overlap/region` places it on GRCh37 (Ensembl 116). */
  const brca2On37 = {
    id: 'ENSG00000139618',
    external_name: 'BRCA2',
    feature_type: 'gene',
    biotype: 'protein_coding',
    seq_region_name: '13',
    start: 32889223,
    end: 32974405,
    strand: 1,
    assembly_name: 'GRCh37',
  };
  const piece = (from: [number, number], to: [number, number], chromosome = '13') => ({
    original: { seq_region_name: chromosome, start: from[0], end: from[1], strand: 1 },
    mapped: { seq_region_name: chromosome, start: to[0], end: to[1], strand: 1 },
  });
  const BRCA2_WINDOW = '13:32889611-32973805';
  /** What every mapped GRCh37 window's notice says next, before naming where to query. */
  const LEFT_OUT =
    'Ensembl places its current gene models on GRCh37 through this mapping and leaves out any model that crosses a break between the two assemblies anywhere along its length, inside this window or beyond it.';
  const BRCA2_COUNTERPART = `${BRCA2_WINDOW} on GRCh37 maps to GRCh38 in one piece (13:32315474-32399668). ${LEFT_OUT} Query 13:32315474-32399668 without assembly for every current model there, on GRCh38.`;

  /** Routes a GRCh37 query: species assembly, GRCh37 region info, /map, and the overlap. */
  const routeGrch37 = (
    options: {
      rows?: unknown[];
      mappings?: unknown[];
      mapFails?: boolean;
      regionInfoFails?: boolean;
    } = {},
  ) =>
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(assemblyInfo) },
      {
        match: REGION_ON_37,
        respond: () =>
          options.regionInfoFails
            ? Response.json({ error: 'Internal Server Error' }, { status: 500 })
            : Response.json({ length: 115_169_878, assembly_name: 'GRCh37' }),
      },
      {
        match: MAP,
        respond: () =>
          options.mapFails
            ? Response.json({ error: 'Something went wrong upstream' }, { status: 400 })
            : Response.json({
                mappings: options.mappings ?? [piece([32889611, 32973805], [32315474, 32399668])],
              }),
      },
      { match: OVERLAP, respond: () => Response.json(options.rows ?? [brca2On37]) },
    );

  it('reads GRCh37 coordinates on GRCh37: BRCA2 at its GRCh37 place, naming the GRCh38 counterpart of a window that maps in one piece', async () => {
    routeGrch37();
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: BRCA2_WINDOW,
      assembly: 'GRCh37',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      assemblyName: 'GRCh37',
      totalCount: 1,
      features: [{ id: 'ENSG00000139618', name: 'BRCA2', start: 32889223, end: 32974405 }],
    });
    expect(noticeOf(result)).toBe(BRCA2_COUNTERPART);
    expect(readMarkdownText(textOf(result))).toContain(BRCA2_COUNTERPART);
    expect(textOf(result)).toContain('**Assembly:** GRCh37');
    expect(urls().toSorted()).toEqual(
      [
        '/info/assembly/homo_sapiens',
        `/map/homo_sapiens/GRCh37/13%3A32889611..32973805/GRCh38`,
        `/overlap/region/homo_sapiens/${encodeURIComponent(BRCA2_WINDOW)}?feature=gene&coord_system_version=GRCh37`,
        '/info/assembly/homo_sapiens/13?coord_system_version=GRCh37',
      ].toSorted(),
    );
  });

  it.each([
    [
      'several pieces',
      [
        piece([1560000, 1566075], [1624620, 1630695], '1'),
        piece([1566076, 1600000], [1630697, 1664621], '1'),
      ],
      `1:1560000-1600000 on GRCh37 maps to GRCh38 in 2 pieces (1:1624620-1630695, 1:1630697-1664621). ${LEFT_OUT} Query those pieces without assembly for every current model there, on GRCh38.`,
    ],
    [
      'one piece covering part of it',
      [piece([1570000, 1600000], [1634624, 1664624], '1')],
      `1:1560000-1600000 on GRCh37 maps to GRCh38 in one piece (1:1634624-1664624), leaving 10,000 bp unmapped. ${LEFT_OUT} Query 1:1634624-1664624 without assembly for every current model there, on GRCh38.`,
    ],
    [
      'no piece',
      [],
      'No part of 1:1560000-1600000 on GRCh37 maps to GRCh38. Ensembl places its current gene models on GRCh37 through that mapping, so features can be missing from this result.',
    ],
  ])(
    'says features can be missing when the window maps to GRCh38 as %s',
    async (_label, mappings, notice) => {
      routeGrch37({
        rows: [{ ...brca2On37, seq_region_name: '1', start: 1559000, end: 1601000 }],
        mappings,
      });
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '1:1560000-1600000',
        assembly: 'GRCh37',
      });
      expect(noticeOf(result)).toBe(notice);
      expect(readMarkdownText(textOf(result))).toContain(notice);
    },
  );

  it('says the break check could not run when the /map side read fails, and still answers', async () => {
    routeGrch37({ mapFails: true });
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: BRCA2_WINDOW,
      assembly: 'GRCh37',
    });
    expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh37', totalCount: 1 });
    expect(noticeOf(result)).toBe(
      `Whether ${BRCA2_WINDOW} on GRCh37 maps to GRCh38 in one piece could not be checked, so features crossing a break between the two assemblies can be missing without further notice.`,
    );
  });

  /**
   * GRCh37 1:1590000-1590100 maps to GRCh38 in one piece, yet its overlap is empty: CDK11B
   * covers the GRCh38 counterpart but crosses a break elsewhere along its length.
   */
  it('names the counterpart of an empty one-piece window instead of calling it intergenic', async () => {
    routeGrch37({ rows: [], mappings: [piece([1590000, 1590100], [1658539, 1658639], '1')] });
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '1:1590000-1590100',
      assembly: 'GRCh37',
    });
    const notice = `1:1590000-1590100 on GRCh37 maps to GRCh38 in one piece (1:1658539-1658639). ${LEFT_OUT} Query 1:1658539-1658639 without assembly for every current model there, on GRCh38. No gene features found in 1:1590000-1590100 for homo_sapiens on GRCh37.`;
    expect(result.structuredContent).toMatchObject({ totalCount: 0, assemblyName: 'GRCh37' });
    expect(noticeOf(result)).toBe(notice);
    expect(readMarkdownText(textOf(result))).toContain(notice);
  });

  it.each([
    [
      'an unchecked window',
      { mapFails: true },
      [],
      `Whether ${BRCA2_WINDOW} on GRCh37 maps to GRCh38 in one piece could not be checked, so features crossing a break between the two assemblies can be missing without further notice. No gene features found in ${BRCA2_WINDOW} for homo_sapiens on GRCh37.`,
    ],
    [
      'a biotype filter',
      {},
      ['lncRNA'],
      `${BRCA2_COUNTERPART} No gene features found in ${BRCA2_WINDOW} for homo_sapiens on GRCh37. The biotype filter "lncRNA" may exclude matching features. Biotypes are case-sensitive (protein_coding, lncRNA). Remove the biotype filter to inspect the region.`,
    ],
  ])(
    'keeps the intergenic reading off an empty GRCh37 window with %s',
    async (_label, options, biotype, notice) => {
      routeGrch37({ rows: [], ...options });
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: BRCA2_WINDOW,
        assembly: 'GRCh37',
        ...(biotype[0] !== undefined && { biotype: biotype[0] }),
      });
      expect(noticeOf(result)).toBe(notice);
      expect(readMarkdownText(textOf(result))).toContain(notice);
    },
  );

  /** 13:114364000-115200000 runs past GRCh37 13's end (115,169,878) by 30,122 bp. */
  const PAST_END_WINDOW = '13:114364000-115200000';
  it.each([
    [
      'stop short of the window end: the stretch after the last piece is unknown',
      [
        piece([114364000, 114400000], [113661000, 113697000]),
        piece([114400100, 115100000], [113697100, 114397000]),
      ],
      `${PAST_END_WINDOW} on GRCh37 maps to GRCh38 in 2 pieces (13:113661000-113697000, 13:113697100-114397000), leaving 99 bp of 13:114364000-115100000 unmapped; the length of 13 on GRCh37 could not be read, so whether 13:115100001-115200000 is unmapped or past the end of 13 is unknown. ${LEFT_OUT} Query those pieces without assembly for every current model there, on GRCh38.`,
    ],
    [
      'reach the window end: every gap lies on the chromosome',
      [
        piece([114364000, 114400000], [113661000, 113697000]),
        piece([114400100, 115200000], [113697100, 114497000]),
      ],
      `${PAST_END_WINDOW} on GRCh37 maps to GRCh38 in 2 pieces (13:113661000-113697000, 13:113697100-114497000), leaving 99 bp unmapped. ${LEFT_OUT} Query those pieces without assembly for every current model there, on GRCh38.`,
    ],
  ])(
    'counts unmapped bases only where the GRCh37 length is not needed when it cannot be read, when the pieces %s',
    async (_label, mappings, notice) => {
      routeGrch37({ regionInfoFails: true, mappings });
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: PAST_END_WINDOW,
        assembly: 'GRCh37',
      });
      expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh37', totalCount: 1 });
      expect(noticeOf(result)).toBe(notice);
      expect(readMarkdownText(textOf(result))).toContain(notice);
    },
  );

  it('serves a window past the GRCh38 end of chromosome 13 unclipped, reading the GRCh37 length', async () => {
    routeGrch37({
      rows: [
        {
          ...brca2On37,
          id: 'ENSG00000184497',
          external_name: 'TMEM255B',
          start: 114462167,
          end: 114519968,
        },
      ],
      mappings: [piece([114500000, 114500010], [113797027, 113797037])],
    });
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '13:114500000-114500010',
      assembly: 'GRCh37',
    });
    expect(result.structuredContent).toMatchObject({ features: [{ name: 'TMEM255B' }] });
    expect(noticeOf(result)).toBe(
      `13:114500000-114500010 on GRCh37 maps to GRCh38 in one piece (13:113797027-113797037). ${LEFT_OUT} Query 13:113797027-113797037 without assembly for every current model there, on GRCh38.`,
    );
  });

  it('falls back to the requested assembly for assemblyName, and cannot check an unparsed window for breaks', async () => {
    routeGrch37({ rows: [regulatoryRow] });
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '1:999,000-1,002,000',
      feature: ['regulatory'],
      assembly: 'GRCh37',
    });
    expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh37' });
    expect(noticeOf(result)).toContain(
      'Whether 1:999,000-1,002,000 on GRCh37 maps to GRCh38 in one piece could not be checked',
    );
    expect(requests(MAP)).toBe(0);
  });

  it.each([
    ['omitted', undefined],
    ['blank', ''],
    ['whitespace', '  '],
  ])('sends exactly what it sent before when assembly is %s', async (_label, assembly) => {
    http.route(
      { match: OVERLAP, respond: () => Response.json([geneRow]) },
      {
        match: ASSEMBLY_REGION,
        respond: () => Response.json({ length: 135_086_622, assembly_name: 'GRCh38' }),
      },
    );
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '11:5225464-5229395',
      ...(assembly !== undefined && { assembly }),
    });
    expect(result.structuredContent).toMatchObject({
      assemblyName: 'GRCh38',
      features: [{ name: 'HBB' }],
    });
    expect(noticeOf(result)).toBeUndefined();
    expect(urls()).toEqual([
      `/overlap/region/homo_sapiens/${encodeURIComponent('11:5225464-5229395')}?feature=gene`,
      '/info/assembly/homo_sapiens/11',
    ]);
  });

  it.each([
    ['GRCh38', undefined],
    ['grch38', undefined],
    ['hg38', 'Read assembly hg38 as GRCh38, the Ensembl name for the same chromosome coordinates.'],
  ])(
    'reads %s as the default assembly: one assembly read, then the request it sends without one',
    async (assembly, notice) => {
      http.route(
        { match: ASSEMBLY_SPECIES, respond: () => Response.json(assemblyInfo) },
        { match: OVERLAP, respond: () => Response.json([geneRow]) },
        {
          match: ASSEMBLY_REGION,
          respond: () => Response.json({ length: 135_086_622, assembly_name: 'GRCh38' }),
        },
      );
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '11:5225464-5229395',
        assembly,
      });
      expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
      expect(noticeOf(result)).toBe(notice);
      expect(urls()).toEqual([
        '/info/assembly/homo_sapiens',
        `/overlap/region/homo_sapiens/${encodeURIComponent('11:5225464-5229395')}?feature=gene`,
        '/info/assembly/homo_sapiens/11',
      ]);
    },
  );

  it.each([
    ['MM10', 'GRCm38', '&coord_system_version=GRCm38', 1],
    ['mM39', 'GRCm39', '', 0],
  ] as const)('reads mouse overlaps on %s', async (assembly, name, query, maps) => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(MOUSE_ASSEMBLY) },
      { match: OVERLAP, respond: () => Response.json([]) },
      {
        match: (request: Request) =>
          new URL(request.url).pathname === '/info/assembly/mus_musculus/12',
        respond: () => Response.json({ length: 120_000_000, assembly_name: name }),
      },
      {
        match: MAP,
        respond: () =>
          Response.json({ mappings: [piece([56741761, 56741771], [56788546, 56788556], '12')] }),
      },
    );
    const region = '12:56741761-56741771';
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'mus_musculus',
      region,
      assembly,
    });
    const notice = `Read assembly ${assembly} as ${name}, the Ensembl name for the same chromosome coordinates.`;
    expect(result.structuredContent).toMatchObject({
      assemblyName: name,
      notice: expect.stringContaining(notice),
    });
    expect(readMarkdownText(textOf(result))).toContain(notice);
    expect(urls()).toContain(
      `/overlap/region/mus_musculus/${encodeURIComponent(region)}?feature=gene${query}`,
    );
    expect(requests(MAP)).toBe(maps);
  });

  it('reads hg19 as GRCh37 with a notice', async () => {
    routeGrch37();
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: BRCA2_WINDOW,
      assembly: 'hg19',
    });
    expect(result.structuredContent).toMatchObject({
      assemblyName: 'GRCh37',
      features: [{ name: 'BRCA2' }],
    });
    expect(noticeOf(result)).toBe(
      `Read assembly hg19 as GRCh37, the Ensembl name for the same chromosome coordinates. ${BRCA2_COUNTERPART}`,
    );
    expect(urls()).toContain(
      `/overlap/region/homo_sapiens/${encodeURIComponent(BRCA2_WINDOW)}?feature=gene&coord_system_version=GRCh37`,
    );
  });

  it.each([
    [
      'homo_sapiens',
      'T2T-CHM13',
      BRCA2_WINDOW,
      'Assembly "T2T-CHM13" is not one Ensembl serves homo_sapiens coordinates on',
    ],
    [
      'homo_sapiens',
      'hg19',
      'chrM:1-100',
      "Assembly hg19 cannot be read for chrM: hg19's chrM (16,571 bp)",
    ],
  ])(
    'fails %s %s on %s as invalid_assembly after the one assembly read',
    async (species, assembly, region, message) => {
      http.route({ match: ASSEMBLY_SPECIES, respond: () => Response.json(assemblyInfo) });
      const result = await runToolContract(ensemblQueryRegion, { species, region, assembly });
      const entry = ensemblQueryRegion.errors!.find((e) => e.reason === 'invalid_assembly')!;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_assembly', recovery: { hint: entry.recovery } },
        },
      });
      expect(textOf(result)).toContain(message);
      expect(urls()).toEqual(['/info/assembly/homo_sapiens']);
    },
  );

  it('fails an unknown species named with an assembly as invalid_species', async () => {
    http.route({
      match: ASSEMBLY_SPECIES,
      respond: () =>
        Response.json(
          { error: "Can not find internal name for species 'homo_sapien'" },
          { status: 400 },
        ),
    });
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapien',
      region: BRCA2_WINDOW,
      assembly: 'GRCh37',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_species' } },
    });
    expect(http.calls).toHaveLength(1);
  });

  it('asks the mitochondrion check on the requested assembly, never naming the default assembly mitochondrion', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(assemblyInfo) },
      {
        match: ASSEMBLY,
        respond: () =>
          Response.json({ error: 'No slice found for location chrM' }, { status: 400 }),
      },
    );
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: 'chrM:1-100',
      assembly: 'GRCh37',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_region' } },
    });
    expect(textOf(result)).toContain(
      'Ensembl does not resolve chrM to the mitochondrion for homo_sapiens on GRCh37',
    );
    expect(textOf(result)).toContain("the mitochondrion's name on GRCh37 was not looked up");
    expect(urls()).toEqual([
      '/info/assembly/homo_sapiens',
      '/info/assembly/homo_sapiens/chrM?synonyms=1&coord_system_version=GRCh37',
    ]);
  });

  it('says on the tool, the assembly input, and the notice that a model crossing a break anywhere is left out, and where to query instead', () => {
    const notice = (ensemblQueryRegion.enrichment as { notice: { description?: string } }).notice;
    for (const text of [
      ensemblQueryRegion.description,
      ensemblQueryRegion.input.shape.assembly.description,
      notice.description,
    ]) {
      expect(text).toContain('anywhere along its length');
      expect(text).toContain('without assembly');
    }
  });

  it('bounds the assembly name at 100 characters', () => {
    const parse = (assembly: string) =>
      ensemblQueryRegion.input.safeParse({
        species: 'homo_sapiens',
        region: BRCA2_WINDOW,
        assembly,
      }).success;
    expect(parse('x'.repeat(100))).toBe(true);
    expect(parse('x'.repeat(101))).toBe(false);
  });
});
