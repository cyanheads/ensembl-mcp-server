/**
 * @fileoverview Tests for the ensembl_query_region tool.
 * @module tests/tools/query-region.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadServerConfig } from '@/config/server-config.js';
import { ensemblQueryRegion } from '@/mcp-server/tools/definitions/query-region.tool.js';
import type { OverlapFeature } from '@/services/ensembl/types.js';

const mockQueryRegion = vi.fn();
const mockGetDefaultAssemblyName = vi.fn();
const mockGetRegionInfo = vi.fn();
const { mockCounterAdd } = vi.hoisted(() => ({ mockCounterAdd: vi.fn() }));

vi.mock('@/services/ensembl/ensembl-service.js', () => ({
  getEnsemblService: () => ({
    queryRegion: mockQueryRegion,
    getDefaultAssemblyName: mockGetDefaultAssemblyName,
    getRegionInfo: mockGetRegionInfo,
  }),
}));

// The tool creates its clamp counter at import; record what it adds.
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: () => ({ add: mockCounterAdd }),
}));

beforeEach(() => {
  mockQueryRegion.mockReset();
  mockGetDefaultAssemblyName.mockReset();
  mockGetDefaultAssemblyName.mockResolvedValue('GRCh38');
  mockGetRegionInfo.mockReset();
  mockGetRegionInfo.mockResolvedValue(undefined);
  mockCounterAdd.mockReset();
});

/** Concatenated text of every `content[]` block — what a `content`-only client reads. */
function contentText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content ?? [])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

const brca2Feature: OverlapFeature = {
  id: 'ENSG00000139618',
  name: 'BRCA2',
  featureType: 'gene',
  biotype: 'protein_coding',
  chromosome: '13',
  start: 32315086,
  end: 32400268,
  strand: 1,
  description: 'BRCA2 DNA repair associated',
};

describe('ensemblQueryRegion', () => {
  it('returns features for a valid region with default feature=gene', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature]);
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
    });
    // default feature should be ['gene']
    expect(input.feature).toEqual(['gene']);
    const result = await ensemblQueryRegion.handler(input, ctx);
    expect(result.features).toHaveLength(1);
    expect(result.features[0]!.id).toBe('ENSG00000139618');
    expect(result.totalCount).toBe(1);
    expect(result.region).toBe('13:32315086-32400268');
    expect(result.species).toBe('homo_sapiens');
  });

  it('passes specified feature types to the service', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature]);
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
      feature: ['gene', 'transcript'],
    });
    await ensemblQueryRegion.handler(input, ctx);
    expect(mockQueryRegion).toHaveBeenCalledWith(
      'homo_sapiens',
      '13:32315086-32400268',
      ['gene', 'transcript'],
      undefined,
      expect.anything(),
      undefined,
    );
  });

  it('passes biotype filter to service when provided', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature]);
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
      biotype: 'protein_coding',
    });
    await ensemblQueryRegion.handler(input, ctx);
    expect(mockQueryRegion).toHaveBeenCalledWith(
      'homo_sapiens',
      '13:32315086-32400268',
      ['gene'],
      'protein_coding',
      expect.anything(),
      undefined,
    );
  });

  it('throws invalid_region on coordinate parse error', async () => {
    mockQueryRegion.mockRejectedValueOnce(new Error('invalid region coordinate parse error'));
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: 'bad:region:format',
    });
    await expect(ensemblQueryRegion.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_region' },
    });
  });

  it('throws invalid_region when Ensembl returns "No slice found for location"', async () => {
    mockQueryRegion.mockRejectedValueOnce(new Error('No slice found for location notaregion'));
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: 'notaregion',
    });
    await expect(ensemblQueryRegion.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_region' },
    });
  });

  it('throws invalid_species on unrecognized species', async () => {
    mockQueryRegion.mockRejectedValueOnce(new Error('species invalid unrecognized'));
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'not_a_species',
      region: '1:1-1000',
    });
    await expect(ensemblQueryRegion.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_species' },
    });
  });

  it('surfaces the declared recovery hint on an invalid_region error (issue #16)', async () => {
    mockQueryRegion.mockRejectedValueOnce(new Error('invalid region coordinate parse error'));
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: 'bad:region:format',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_region',
          recovery: {
            hint: ensemblQueryRegion.errors!.find((e) => e.reason === 'invalid_region')!.recovery,
          },
        },
      },
    });
  });

  it('returns empty features array and total 0 for empty results', async () => {
    mockQueryRegion.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '1:1-100',
    });
    const result = await ensemblQueryRegion.handler(input, ctx);
    expect(result.totalCount).toBe(0);
    expect(result.features).toHaveLength(0);
  });

  it('empty result notice includes intergenic guidance and lookup hint', async () => {
    mockQueryRegion.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '13:1000-2000',
    });
    await ensemblQueryRegion.handler(input, ctx);
    const { notice } = getEnrichment(ctx) as { notice?: string };
    expect(notice).toContain('intergenic');
    expect(notice).toContain('ensembl_lookup_gene');
    // Issue #10: chr-prefixed names are accepted, so an empty result must not blame the chr prefix.
    expect(notice).not.toContain('"chr" prefix');
  });

  it('warns about a large result set above 1000 features', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => ({
      ...brca2Feature,
      id: `rs${i}`,
      featureType: 'variation',
    }));
    mockQueryRegion.mockResolvedValueOnce(many);
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
      feature: ['variation'],
    });
    const result = await ensemblQueryRegion.handler(input, ctx);
    expect(result.totalCount).toBe(1500);
    const { notice } = getEnrichment(ctx) as { notice?: string };
    expect(notice).toContain('Large result set (1500 features)');
    // Issue #62: biotype filters no variation row, so it is no remedy for a variation-only set.
    expect(notice).toContain('Consider narrowing the region to reduce context usage.');
    expect(notice).not.toContain('filtering by biotype');
  });

  it('returns an at-or-under-threshold result unchanged on both surfaces', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature]);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      totalCount: 1,
      region: '13:32315086-32400268',
      species: 'homo_sapiens',
      features: [{ id: 'ENSG00000139618', name: 'BRCA2', featureType: 'gene' }],
    });
    expect(structured.notice).toBeUndefined();
    expect(structured.truncated).toBeUndefined();
    const text = contentText(result);
    expect(text).toContain('BRCA2');
    expect(text).toContain('13:32315086-32400268');
  });

  describe('empty feature list (issue #21)', () => {
    it('rejects feature: [] at the schema boundary, naming the supported types, before any request', async () => {
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '11:5227002-5227020',
        feature: [],
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      const hint = (result.structuredContent as { error: { data: { recovery: { hint: string } } } })
        .error.data.recovery.hint;
      for (const type of ['gene', 'transcript', 'variation', 'regulatory', 'exon']) {
        expect(hint).toContain(type);
      }
      expect(mockQueryRegion).not.toHaveBeenCalled();
    });

    it('advertises minItems 1 on the feature array', () => {
      const schema = z.toJSONSchema(ensemblQueryRegion.input, { io: 'input' }) as {
        properties: Record<string, { minItems?: number }>;
      };
      expect(schema.properties.feature?.minItems).toBe(1);
    });
  });

  describe('blank required identifiers (issue #22)', () => {
    it.each([
      ['species', { species: '\t', region: '1:1-1000' }],
      ['species', { species: '   ', region: '1:1-1000' }],
      ['region', { species: 'homo_sapiens', region: '' }],
      ['region', { species: 'homo_sapiens', region: ' \t ' }],
    ])('rejects a blank %s as invalid_arguments before any request', async (field, args) => {
      const result = await runToolContract(ensemblQueryRegion, args);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(contentText(result)).toContain(field);
      expect(mockQueryRegion).not.toHaveBeenCalled();
    });
  });

  describe('oversized region (issue #24)', () => {
    const lengthMessage =
      '5000001 is greater than the maximum allowed length of 5000000. Request smaller regions of sequence';

    it('classifies the upstream maximum-length message as invalid_region with the size limit in recovery', async () => {
      // fetchJson surfaces an unrecognized Ensembl 400 envelope as ValidationError.
      mockQueryRegion.mockRejectedValueOnce(validationError(lengthMessage));
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '1:1-5000001',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
      const text = contentText(result);
      expect(text).toContain('5,000,000');
      expect(text).toContain('(reason invalid_region)');
    });

    it('forwards an at-limit region unchanged — no local clipping or rewriting', async () => {
      mockQueryRegion.mockResolvedValueOnce([brca2Feature]);
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '1:1-5000000',
        biotype: 'protein_coding',
      });
      expect(result.isError).toBeUndefined();
      expect(mockQueryRegion).toHaveBeenCalledWith(
        'homo_sapiens',
        '1:1-5000000',
        ['gene'],
        'protein_coding',
        expect.anything(),
        undefined,
      );
    });
  });

  describe('out-of-bounds, reversed, and undecodable regions (issue #27)', () => {
    const recovery = () =>
      ensemblQueryRegion.errors!.find((e) => e.reason === 'invalid_region')!.recovery;

    it.each([
      [
        '1:250000000-250000100',
        'Cannot request a slice whose start (250000000) is greater than 248956422 for 1.',
      ],
      // Comma grouping skips the local order check, so Ensembl's reversed rejection still arrives.
      [
        '1:5,000-1,000',
        'Cannot request a slice whose start is greater than its end. Start: 5000. End: 1000',
      ],
      ['1:1-5000000.5', 'Could not decode region 1:1-5000000.5'],
    ])('classifies %s as invalid_region with the declared recovery', async (region, message) => {
      // fetchJson surfaces an unrecognized Ensembl 400 envelope as ValidationError.
      mockQueryRegion.mockRejectedValueOnce(validationError(message));
      const result = await runToolContract(ensemblQueryRegion, { species: 'homo_sapiens', region });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region', recovery: { hint: recovery() } } },
      });
      const text = contentText(result);
      expect(text).toContain(message);
      expect(text).toContain('(reason invalid_region)');
    });

    it('still matches "invalid" followed by "region" on one line', async () => {
      mockQueryRegion.mockRejectedValueOnce(validationError('Invalid requested region 13:abc'));
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region: '13:abc',
      });
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
    });

    it('classifies a pathological echoed region in linear time', async () => {
      // "invalid" repeated with no "region" after it is the backtracking worst case for
      // /invalid.*region/: ~210k characters took seconds; a linear scan takes about a millisecond.
      const echoed = 'invalid'.repeat(30_000);
      mockQueryRegion.mockRejectedValueOnce(
        validationError(`No slice found for location ${echoed}`),
      );
      const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
      const input = ensemblQueryRegion.input.parse({ species: 'homo_sapiens', region: echoed });
      const started = performance.now();
      await expect(ensemblQueryRegion.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_region' },
      });
      expect(performance.now() - started).toBeLessThan(250);
    });
  });

  it('formats features with location and type', () => {
    const output = {
      features: [brca2Feature],
      totalCount: 1,
      region: '13:32315086-32400268',
      species: 'homo_sapiens',
    };
    const blocks = ensemblQueryRegion.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('BRCA2');
    expect(text).toContain('ENSG00000139618');
    expect(text).toContain('gene');
    expect(text).toContain('13:32315086-32400268');
    expect(text).toContain('homo_sapiens');
  });

  it('formats empty feature list with no features message', () => {
    const output = {
      features: [],
      totalCount: 0,
      region: '1:1-100',
      species: 'homo_sapiens',
    };
    const blocks = ensemblQueryRegion.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('No features found');
  });

  it('renders parent transcript context for repeated exon rows (issue #9)', () => {
    // The same exon ID is reported once per parent transcript it belongs to — the rows differ
    // only by parentId, so surfacing that discriminator explains why the ID repeats.
    const sharedExonId = 'ENSE00001484009';
    const exonRows: OverlapFeature[] = [
      {
        id: sharedExonId,
        featureType: 'exon',
        chromosome: '13',
        start: 32316422,
        end: 32316527,
        strand: 1,
        parentId: 'ENST00000380152',
        rank: 2,
      },
      {
        id: sharedExonId,
        featureType: 'exon',
        chromosome: '13',
        start: 32316422,
        end: 32316527,
        strand: 1,
        parentId: 'ENST00000544455',
        rank: 2,
      },
    ];
    const output = {
      features: exonRows,
      totalCount: exonRows.length,
      region: '13:32315086-32317000',
      species: 'homo_sapiens',
    };
    const blocks = ensemblQueryRegion.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('Parent transcript');
    expect(text).toContain('ENST00000380152');
    expect(text).toContain('ENST00000544455');
    expect(text).toContain('exon rank 2');
  });

  it('formats variation feature with clinicalSignificance', () => {
    const varFeature: OverlapFeature = {
      id: 'rs12345',
      featureType: 'variation',
      chromosome: '13',
      start: 32315100,
      end: 32315100,
      consequenceType: 'missense_variant',
      clinicalSignificance: ['pathogenic', 'likely_pathogenic'],
    };
    const output = {
      features: [varFeature],
      totalCount: 1,
      region: '13:32315086-32400268',
      species: 'homo_sapiens',
    };
    const blocks = ensemblQueryRegion.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('pathogenic');
    expect(text).toContain('missense_variant');
  });
});

/** N variation rows on GRCh38 — the per-feature assembly source. */
function variations(n: number, assemblyName = 'GRCh38'): OverlapFeature[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `rs${i + 1}`,
    featureType: 'variation',
    chromosome: '13',
    start: 32315086 + i,
    end: 32315086 + i,
    strand: 1,
    assemblyName,
  }));
}

const brca2Variation = { species: 'homo_sapiens', region: '13:32315086-32400268' } as const;

type PageSc = {
  features: OverlapFeature[];
  totalCount: number;
  nextOffset?: number;
  truncated?: boolean;
  shown?: number;
  cap?: number;
  notice?: string;
};

/** A row's identity — an exon repeats once per parent transcript. */
const identity = (f: OverlapFeature) =>
  `${f.featureType}:${f.id}${f.parentId ? `@${f.parentId}` : ''}`;

/**
 * Ten rows of four types in an order unlike the page order, with ties broken at every
 * key: rs2 shares rs0/rs1's start but ends first, rs0/rs1 share start and end,
 * ENST1/ENST2 share both, ENSE2 repeats per parent. Each key's order contradicts the
 * next key's, so dropping any one of them reorders the page.
 */
const mixedRows: OverlapFeature[] = [
  { id: 'rs3', featureType: 'variation', chromosome: '13', start: 120, end: 120 },
  { id: 'ENSE2', featureType: 'exon', chromosome: '13', start: 100, end: 180, parentId: 'ENST2' },
  { id: 'rs1', featureType: 'variation', chromosome: '13', start: 100, end: 101 },
  { id: 'ENST2', featureType: 'transcript', chromosome: '13', start: 100, end: 400 },
  { id: 'ENSE2', featureType: 'exon', chromosome: '13', start: 100, end: 180, parentId: 'ENST1' },
  { id: 'ENSG1', featureType: 'gene', chromosome: '13', start: 100, end: 500 },
  { id: 'rs2', featureType: 'variation', chromosome: '13', start: 100, end: 100 },
  { id: 'ENST1', featureType: 'transcript', chromosome: '13', start: 100, end: 400 },
  { id: 'ENSE1', featureType: 'exon', chromosome: '13', start: 300, end: 400, parentId: 'ENST1' },
  { id: 'rs0', featureType: 'variation', chromosome: '13', start: 100, end: 101 },
];

/** The page order for feature ["variation", "gene", "transcript", "exon"]. */
const mixedOrder = [
  'variation:rs2',
  'variation:rs0',
  'variation:rs1',
  'variation:rs3',
  'gene:ENSG1',
  'transcript:ENST1',
  'transcript:ENST2',
  'exon:ENSE2@ENST1',
  'exon:ENSE2@ENST2',
  'exon:ENSE1@ENST1',
];

/** The max_results JSON Schema tools/list advertises — the SDK's own conversion call, as the wire carries it. */
function advertisedMaxResults(): Record<string, unknown> {
  const schema = ensemblQueryRegion.input['~standard'].jsonSchema.input({
    target: 'draft-2020-12',
  }) as { properties: Record<string, unknown> };
  return JSON.parse(JSON.stringify(schema.properties.max_results)) as Record<string, unknown>;
}

describe('ensemblQueryRegion paging and the max_results cap (issues #17, #64)', () => {
  it('returns 25 by default while totalCount stays the true pre-page count on both surfaces', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(250));
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation'],
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as PageSc;
    expect(structured.features).toHaveLength(25);
    expect(structured.features[0]?.id).toBe('rs1');
    expect(structured.features[24]?.id).toBe('rs25');
    expect(structured.totalCount).toBe(250);
    expect(structured.nextOffset).toBe(25);
    expect(structured).toMatchObject({ truncated: true, shown: 25, cap: 25 });
    expect(structured.notice).toBe(
      'Showing 25 of 250 features from offset 0. Call again with offset 25 (nextOffset) for the next page, raise max_results (at most 5000), or query a smaller region.',
    );

    const text = contentText(result);
    expect(text).toContain('**Features found:** 25 of 250');
    expect(text).toContain('**Next offset:** 25');
    expect(text).toContain('rs25');
    expect(text).not.toContain('rs26');
    expect(text).toContain(
      '> Showing 25 of 250 features from offset 0. Call again with offset 25 (nextOffset) for the next page',
    );
  });

  it('returns a result exactly at the page size unchanged — no truncation, no notice', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(25));
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation'],
    });
    const structured = result.structuredContent as PageSc;
    expect(structured.features).toHaveLength(25);
    expect(structured.totalCount).toBe(25);
    expect(structured).not.toHaveProperty('nextOffset');
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBeUndefined();
    const text = contentText(result);
    expect(text).toContain('**Features found:** 25\n');
    expect(text).not.toContain('Next offset');
  });

  it('orders a page by requested feature type, then start, end, id, and parentId — not upstream order', async () => {
    mockQueryRegion.mockResolvedValueOnce(mixedRows);
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation', 'gene', 'transcript', 'exon'],
    });
    const structured = result.structuredContent as PageSc;
    expect(structured.features.map(identity)).toEqual(mixedOrder);
  });

  it('ranks a feature type named twice by its first position in feature', async () => {
    mockQueryRegion.mockResolvedValueOnce(
      mixedRows.filter((f) => f.id === 'ENSG1' || f.id === 'rs1'),
    );
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation', 'gene', 'variation'],
    });
    const structured = result.structuredContent as PageSc;
    expect(structured.features.map(identity)).toEqual(['variation:rs1', 'gene:ENSG1']);
  });

  it('walks nextOffset to disjoint, contiguous pages that rebuild the full ordered set', async () => {
    const pages: PageSc[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      // Every page re-reads the full overlap set; serve it in a different order each time.
      mockQueryRegion.mockResolvedValueOnce(
        pages.length % 2 === 0 ? mixedRows : mixedRows.toReversed(),
      );
      const result = await runToolContract(ensemblQueryRegion, {
        ...brca2Variation,
        feature: ['variation', 'gene', 'transcript', 'exon'],
        max_results: 3,
        offset,
      });
      const structured = result.structuredContent as PageSc;
      pages.push(structured);
      offset = structured.nextOffset;
    }
    expect(pages.map((p) => p.features.length)).toEqual([3, 3, 3, 1]);
    expect(pages.map((p) => p.nextOffset)).toEqual([3, 6, 9, undefined]);
    expect(pages.map((p) => p.truncated)).toEqual([true, true, true, undefined]);
    for (const p of pages) expect(p.totalCount).toBe(10);
    const walked = pages.flatMap((p) => p.features.map(identity));
    expect(new Set(walked).size).toBe(walked.length);
    expect(walked).toEqual(mixedOrder);
    // The final page carries neither truncation nor a continuation notice.
    expect(pages[3]).not.toHaveProperty('notice');
    expect(mockQueryRegion).toHaveBeenCalledTimes(4);
  });

  it.each([30, 31])(
    'reports offset %i past the end of 30 features with its own notice, keeping totalCount',
    async (offset) => {
      mockQueryRegion.mockResolvedValueOnce(variations(30));
      const result = await runToolContract(ensemblQueryRegion, {
        ...brca2Variation,
        feature: ['variation'],
        offset,
      });
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as PageSc;
      expect(structured.features).toEqual([]);
      expect(structured.totalCount).toBe(30);
      expect(structured).not.toHaveProperty('nextOffset');
      expect(structured).not.toHaveProperty('truncated');
      const pastEnd = `No features returned: offset ${offset} is at or past the end of the 30 matching features. Request an offset below 30, or omit offset for the first page.`;
      expect(structured.notice).toBe(pastEnd);
      const text = contentText(result);
      expect(text).toContain(`> ${pastEnd}`);
      expect(text).toContain('No features on this page — 30 features match in total.');
      expect(text).not.toContain('No features found in this region');
    },
  );

  it('returns 5,000 features with a clamp notice and nextOffset for max_results 0', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(6000));
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation'],
      max_results: 0,
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as PageSc;
    expect(structured.features).toHaveLength(5000);
    expect(structured.features[4999]?.id).toBe('rs5000');
    expect(structured.totalCount).toBe(6000);
    expect(structured.nextOffset).toBe(5000);
    expect(structured).toMatchObject({ truncated: true, shown: 5000, cap: 5000 });
    expect(structured.notice).toContain(
      'Requested max_results 0; applied 5000, the most features one page returns.',
    );
    expect(structured.notice).toContain('Call again with offset 5000 (nextOffset)');
    // Already at the cap: raising max_results is no route to more.
    expect(structured.notice).not.toContain('raise max_results');
    const text = contentText(result);
    expect(text).toContain('> Requested max_results 0; applied 5000');
    expect(text).toContain('Call again with offset 5000 (nextOffset)');
    expect(text).toContain('**Next offset:** 5000');
  });

  it.each([5001, 1e20])(
    'clamps max_results %d to 5,000, logging once and counting the clamp',
    async (maxResults) => {
      mockQueryRegion.mockResolvedValueOnce(variations(6000));
      const result = await runToolContract(ensemblQueryRegion, {
        ...brca2Variation,
        feature: ['variation'],
        max_results: maxResults,
      });
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as PageSc;
      expect(structured.features).toHaveLength(5000);
      expect(structured.nextOffset).toBe(5000);
      expect(structured.cap).toBe(5000);
      const clampNotice = `Requested max_results ${maxResults}; applied 5000, the most features one page returns.`;
      expect(structured.notice).toContain(clampNotice);
      expect(contentText(result)).toContain(clampNotice);
      expect(mockCounterAdd).toHaveBeenCalledTimes(1);
      expect(mockCounterAdd).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'ensembl_query_region' });

      mockQueryRegion.mockResolvedValueOnce(variations(6000));
      const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
      const input = ensemblQueryRegion.input.parse({ ...brca2Variation, max_results: maxResults });
      await ensemblQueryRegion.handler(input, ctx);
      const clampLogs = (ctx.log as MockContextLogger).calls.filter((c) =>
        c.msg.startsWith('Clamped'),
      );
      expect(clampLogs).toEqual([
        {
          level: 'info',
          msg: 'Clamped max_results to the page cap',
          data: { requested: maxResults, applied: 5000 },
        },
      ]);
    },
  );

  it('neither clamps, logs, nor counts at the cap', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(6000));
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({ ...brca2Variation, max_results: 5000 });
    const result = await ensemblQueryRegion.handler(input, ctx);
    expect(result.features).toHaveLength(5000);
    const { notice } = getEnrichment(ctx) as { notice?: string };
    expect(notice).not.toContain('Requested max_results');
    expect(mockCounterAdd).not.toHaveBeenCalled();
    expect((ctx.log as MockContextLogger).calls.some((c) => c.msg.startsWith('Clamped'))).toBe(
      false,
    );
  });

  it('advertises an integer with a minimum and no maximum, accepting any finite integer', () => {
    const schema = advertisedMaxResults();
    expect(schema).toEqual({
      type: 'integer',
      minimum: 0,
      default: 25,
      description: expect.stringContaining(
        'Default 25; 0 returns 5,000 and says so. A value above 5,000 is clamped',
      ),
    });
    expect(
      ensemblQueryRegion.input.safeParse({ ...brca2Variation, max_results: 1e20 }).success,
    ).toBe(true);
  });

  it('returns everything when max_results exceeds the result size', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(7));
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation'],
      max_results: 500,
    });
    const structured = result.structuredContent as Record<string, unknown>;
    expect((structured.features as unknown[]).length).toBe(7);
    expect(structured.truncated).toBeUndefined();
  });

  it('composes truncation and the >1000 warning into ONE notice', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(1500));
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({ ...brca2Variation, feature: ['variation'] });
    const result = await ensemblQueryRegion.handler(input, ctx);
    expect(result.features).toHaveLength(25);
    expect(result.totalCount).toBe(1500);
    const enrichment = getEnrichment(ctx) as {
      notice?: string;
      truncated?: boolean;
      shown?: number;
      cap?: number;
    };
    expect(enrichment).toMatchObject({ truncated: true, shown: 25, cap: 25 });
    expect(enrichment.notice).toContain('Showing 25 of 1500 features');
    expect(enrichment.notice).toContain('Large result set (1500 features)');
  });

  it('keeps the >1000 warning without truncation when one page holds the whole set', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(1500));
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      ...brca2Variation,
      feature: ['variation'],
      max_results: 0,
    });
    const result = await ensemblQueryRegion.handler(input, ctx);
    expect(result.features).toHaveLength(1500);
    const enrichment = getEnrichment(ctx) as { notice?: string; truncated?: boolean };
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.notice).toContain('Large result set (1500 features)');
    expect(enrichment.notice).not.toContain('Showing');
  });

  it('never forwards max_results upstream — feature and biotype reach the service unchanged', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(3));
    await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation', 'gene'],
      biotype: 'SNV',
      max_results: 2,
    });
    expect(mockQueryRegion).toHaveBeenCalledWith(
      'homo_sapiens',
      '13:32315086-32400268',
      ['variation', 'gene'],
      'SNV',
      expect.anything(),
      undefined,
    );
  });

  it.each([
    [-1, 'too_small'],
    [1.5, 'invalid_type'],
  ])(
    'rejects max_results %s as a value error (%s) before any request',
    async (max_results, issueCode) => {
      const result = await runToolContract(ensemblQueryRegion, { ...brca2Variation, max_results });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32602,
          data: { issues: [{ code: issueCode, path: ['max_results'] }] },
        },
      });
      expect(mockQueryRegion).not.toHaveBeenCalled();
    },
  );
});

describe('ensemblQueryRegion with ENSEMBL_CLAMP_LIMITS=false (issue #64)', () => {
  beforeEach(() => {
    vi.stubEnv('ENSEMBL_CLAMP_LIMITS', 'false');
    // tool() already emitted the schema at import; a config loaded after it still reaches every surface.
    loadServerConfig();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    loadServerConfig();
  });

  it('advertises maximum 5000, and drops it again once the switch is back on', () => {
    expect(advertisedMaxResults()).toMatchObject({ type: 'integer', minimum: 0, maximum: 5000 });
    vi.unstubAllEnvs();
    loadServerConfig();
    expect(advertisedMaxResults()).not.toHaveProperty('maximum');
  });

  it('fails to load on a value that is not a boolean, naming the variable', () => {
    vi.stubEnv('ENSEMBL_CLAMP_LIMITS', 'maybe');
    expect(() => loadServerConfig()).toThrow(/ENSEMBL_CLAMP_LIMITS/);
  });

  it.each([5001, 1e20])(
    'rejects max_results %d as too_big at the cap, before any request',
    async (maxResults) => {
      const result = await runToolContract(ensemblQueryRegion, {
        ...brca2Variation,
        max_results: maxResults,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32602,
          data: { issues: [{ code: 'too_big', path: ['max_results'], maximum: 5000 }] },
        },
      });
      expect(mockQueryRegion).not.toHaveBeenCalled();
      expect(mockCounterAdd).not.toHaveBeenCalled();
    },
  );

  it('serves 5000 and still clamps 0 to one 5,000-feature page', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(6000));
    const atCap = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      max_results: 5000,
    });
    expect((atCap.structuredContent as PageSc).features).toHaveLength(5000);

    mockQueryRegion.mockResolvedValueOnce(variations(6000));
    const zero = await runToolContract(ensemblQueryRegion, { ...brca2Variation, max_results: 0 });
    expect(zero.isError).toBeUndefined();
    const structured = zero.structuredContent as PageSc;
    expect(structured.features).toHaveLength(5000);
    expect(structured.nextOffset).toBe(5000);
    expect(structured.notice).toContain('Requested max_results 0; applied 5000');
  });
});

describe('ensemblQueryRegion composed notice order (issues #62, #64)', () => {
  /** Rows without a per-feature assembly, so a failed fallback adds the assembly fragment. */
  const bare = (n: number, featureType: string): OverlapFeature[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `${featureType}${i}`,
      featureType,
      chromosome: '13',
      start: 1000 + i,
      end: 1000 + i,
    }));

  /** Asserts each fragment appears, in this order, in one notice. */
  function expectOrdered(notice: string | undefined, fragments: string[]) {
    const at = fragments.map((f) => notice?.indexOf(f) ?? -1);
    for (const i of at) expect(i).toBeGreaterThanOrEqual(0);
    expect(at).toEqual(at.toSorted((a, b) => a - b));
  }

  it('orders clamp, next page, biotype, large result, then the assembly gap', async () => {
    mockQueryRegion.mockResolvedValueOnce([...bare(10, 'gene'), ...bare(5990, 'variation')]);
    mockGetDefaultAssemblyName.mockRejectedValueOnce(new Error('Ensembl API returned HTTP 503.'));
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['gene', 'variation'],
      biotype: 'protein_coding',
      max_results: 0,
    });
    const { notice } = result.structuredContent as PageSc;
    expectOrdered(notice, [
      'Requested max_results 0; applied 5000',
      'Showing 5000 of 6000 features from offset 0. Call again with offset 5000 (nextOffset)',
      'so the variation features are not filtered by "protein_coding"',
      'Large result set (6000 features). Consider narrowing the region to reduce context usage.',
      'could not be resolved',
    ]);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('opens with the past-end fragment, ahead of the clamp', async () => {
    mockQueryRegion.mockResolvedValueOnce(bare(1200, 'regulatory'));
    mockGetDefaultAssemblyName.mockRejectedValueOnce(new Error('Ensembl API returned HTTP 503.'));
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['regulatory'],
      biotype: 'promoter',
      max_results: 9000,
      offset: 1200,
    });
    const { notice } = result.structuredContent as PageSc;
    expect(notice?.startsWith('No features returned: offset 1200 is at or past the end')).toBe(
      true,
    );
    expectOrdered(notice, [
      'offset 1200 is at or past the end of the 1200 matching features',
      'Requested max_results 9000; applied 5000',
      'so the regulatory features are not filtered by "promoter"',
      'Large result set (1200 features). Consider narrowing the region to reduce context usage.',
      'could not be resolved',
    ]);
    expect(notice).not.toContain('Showing');
  });
});

describe('ensemblQueryRegion biotype scope (issue #62)', () => {
  const unfilteredFragment = (types: string, biotype: string) =>
    `Ensembl applies biotype only to gene, transcript, and exon features (an exon by its parent transcript's biotype), so the ${types} features are not filtered by "${biotype}".`;

  it('names variation and regulatory as unfiltered on both surfaces, still forwarding biotype', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature, ...variations(2)]);
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['gene', 'variation', 'regulatory'],
      biotype: 'protein_coding',
    });
    expect(result.isError).toBeUndefined();
    const { notice } = result.structuredContent as PageSc;
    expect(notice).toBe(unfilteredFragment('variation and regulatory', 'protein_coding'));
    expect(contentText(result)).toContain(
      'so the variation and regulatory features are not filtered by',
    );
    expect(mockQueryRegion).toHaveBeenCalledWith(
      'homo_sapiens',
      '13:32315086-32400268',
      ['gene', 'variation', 'regulatory'],
      'protein_coding',
      expect.anything(),
      undefined,
    );
  });

  it.each<[string, string[], string | undefined]>([
    ['a gene/transcript/exon-only request', ['gene', 'transcript', 'exon'], 'protein_coding'],
    ['an unset biotype', ['variation', 'regulatory'], undefined],
  ])('adds no unfiltered fragment for %s', async (_label, feature, biotype) => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature]);
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: feature as ('gene' | 'transcript' | 'exon' | 'variation' | 'regulatory')[],
      ...(biotype && { biotype }),
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('blames no biotype for an empty variation-only region, and says it filtered nothing', async () => {
    mockQueryRegion.mockResolvedValueOnce([]);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '1:1-5000',
      feature: ['variation'],
      biotype: 'SNV',
    });
    const { notice } = result.structuredContent as PageSc;
    expect(notice).toContain('No variation features found in 1:1-5000 for homo_sapiens.');
    expect(notice).toContain('may be intergenic');
    expect(notice).not.toContain('may exclude');
    expect(notice).toContain(unfilteredFragment('variation', 'SNV'));
  });

  it('cites the biotype for an empty region when a filterable type was requested', async () => {
    mockQueryRegion.mockResolvedValueOnce([]);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '1:1-5000',
      feature: ['exon', 'variation'],
      biotype: 'lncrna',
    });
    const { notice } = result.structuredContent as PageSc;
    expect(notice).toContain('The biotype filter "lncrna" may exclude matching features.');
    expect(notice).not.toContain('intergenic');
    expect(notice).toContain(unfilteredFragment('variation', 'lncrna'));
  });

  it('suggests filtering by biotype for a large result only when a filterable type was requested', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature, ...variations(1500)]);
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['gene', 'variation'],
    });
    expect((result.structuredContent as PageSc).notice).toContain(
      'Large result set (1501 features). Consider narrowing the region or filtering by biotype to reduce context usage.',
    );
  });

  it('drops the biotype suggestion from a large result when biotype is already set', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature, ...variations(1500)]);
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['gene', 'variation'],
      biotype: 'protein_coding',
    });
    const { notice } = result.structuredContent as PageSc;
    expect(notice).toContain(
      'Large result set (1501 features). Consider narrowing the region to reduce context usage.',
    );
    expect(notice).not.toContain('filtering by biotype');
  });

  it('names the filtered types and drops SNV from the biotype descriptions', () => {
    const inputDescription = ensemblQueryRegion.input.shape.biotype.description ?? '';
    const outputDescription =
      ensemblQueryRegion.output.shape.features.element.shape.biotype.description ?? '';
    expect(inputDescription).toContain('gene, transcript, and exon features');
    expect(inputDescription).toContain('Variation and regulatory features carry no biotype');
    expect(outputDescription).toContain('Exon, variation, and regulatory rows carry none');
    for (const text of [inputDescription, outputDescription]) expect(text).not.toContain('SNV');
  });
});

describe('ensemblQueryRegion assemblyName (issue #23)', () => {
  const regulatory: OverlapFeature = {
    id: 'ENSR1_C4ND',
    featureType: 'regulatory',
    chromosome: '1',
    start: 999971,
    end: 1001148,
    strand: 0,
    description: 'promoter',
  };

  it('sources assemblyName from a feature row with no extra lookup, on both surfaces', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(3));
    const result = await runToolContract(ensemblQueryRegion, {
      ...brca2Variation,
      feature: ['variation'],
    });
    expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
    expect(contentText(result)).toContain('**Assembly:** GRCh38');
    expect(mockGetDefaultAssemblyName).not.toHaveBeenCalled();
    // The per-row value is folded into the one top-level field, not repeated per feature.
    const features = (result.structuredContent as { features: Record<string, unknown>[] }).features;
    expect(features.every((f) => !('assemblyName' in f))).toBe(true);
  });

  it('reads the assembly from the full set even when the capped page holds only regulatory rows', async () => {
    mockQueryRegion.mockResolvedValueOnce([regulatory, ...variations(1)]);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '1:999000-1002000',
      feature: ['regulatory', 'variation'],
      max_results: 1,
    });
    expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh38', totalCount: 2 });
    expect(mockGetDefaultAssemblyName).not.toHaveBeenCalled();
  });

  it.each([
    ['regulatory-only', [regulatory]],
    ['empty', []],
  ])('falls back to the species default assembly for a %s result', async (_label, rows) => {
    mockQueryRegion.mockResolvedValueOnce(rows);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '1:999000-1002000',
      feature: ['regulatory'],
    });
    expect(mockGetDefaultAssemblyName).toHaveBeenCalledTimes(1);
    expect(mockGetDefaultAssemblyName).toHaveBeenCalledWith('homo_sapiens', expect.anything());
    expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh38' });
    expect(contentText(result)).toContain('**Assembly:** GRCh38');
  });

  it('reports GRCh37 from either source when the endpoint serves GRCh37', async () => {
    mockQueryRegion.mockResolvedValueOnce(variations(1, 'GRCh37'));
    const perFeature = await runToolContract(ensemblQueryRegion, brca2Variation);
    expect(perFeature.structuredContent).toMatchObject({ assemblyName: 'GRCh37' });

    mockQueryRegion.mockResolvedValueOnce([regulatory]);
    mockGetDefaultAssemblyName.mockResolvedValueOnce('GRCh37');
    const fallback = await runToolContract(ensemblQueryRegion, brca2Variation);
    expect(fallback.structuredContent).toMatchObject({ assemblyName: 'GRCh37' });
  });

  it('succeeds without assemblyName and discloses the gap when the fallback fails', async () => {
    mockQueryRegion.mockResolvedValueOnce([regulatory]);
    mockGetDefaultAssemblyName.mockRejectedValueOnce(new Error('Ensembl API returned HTTP 503.'));
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '1:999000-1002000',
      feature: ['regulatory'],
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.assemblyName).toBeUndefined();
    expect(structured.totalCount).toBe(1);
    expect(structured.notice).toContain('could not be resolved');
    const text = contentText(result);
    expect(text).not.toContain('**Assembly:**');
    expect(text).toContain('could not be resolved');
  });

  it('composes the empty-result notice with the assembly gap into one notice', async () => {
    mockQueryRegion.mockResolvedValueOnce([]);
    mockGetDefaultAssemblyName.mockRejectedValueOnce(new Error('Ensembl API returned HTTP 503.'));
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '13:1000-2000',
    });
    await ensemblQueryRegion.handler(input, ctx);
    const { notice } = getEnrichment(ctx) as { notice?: string };
    expect(notice).toContain('intergenic');
    expect(notice).toContain('could not be resolved');
  });

  it('propagates a caller cancellation instead of degrading to a notice', async () => {
    const controller = new AbortController();
    mockQueryRegion.mockResolvedValueOnce([regulatory]);
    mockGetDefaultAssemblyName.mockImplementationOnce(async () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const ctx = createMockContext({ errors: ensemblQueryRegion.errors, signal: controller.signal });
    const input = ensemblQueryRegion.input.parse({
      species: 'homo_sapiens',
      region: '1:999000-1002000',
      feature: ['regulatory'],
    });
    await expect(ensemblQueryRegion.handler(input, ctx)).rejects.toThrow('aborted');
    expect(getEnrichment(ctx)).not.toHaveProperty('notice');
  });
});

describe('ensemblQueryRegion strand 0 formatting (issue #76)', () => {
  it('renders strand 1 (+), -1 (-), 0 without a sign, and omits absent strand while keeping numeric structuredContent', async () => {
    const mixed: OverlapFeature[] = [
      {
        id: 'ENSR17_952ZP',
        featureType: 'regulatory',
        chromosome: '17',
        start: 7650436,
        end: 7650936,
        strand: 0,
        description: 'promoter',
      },
      {
        id: 'ENSR17_53RPQ5',
        featureType: 'regulatory',
        chromosome: '17',
        start: 7673418,
        end: 7673439,
        strand: 1,
        description: 'CTCF_binding_site',
      },
      {
        id: 'ENSG00000141510',
        name: 'TP53',
        featureType: 'gene',
        chromosome: '17',
        start: 7661779,
        end: 7687538,
        strand: -1,
      },
      {
        id: 'ENSR17_NOSTRAND',
        featureType: 'regulatory',
        chromosome: '17',
        start: 7690000,
        end: 7690100,
      },
    ];
    mockQueryRegion.mockResolvedValueOnce(mixed);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '17:7650000-7700000',
      feature: ['regulatory', 'gene'],
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as { features: OverlapFeature[] };
    expect(structured.features.find((f) => f.id === 'ENSR17_952ZP')?.strand).toBe(0);
    expect(structured.features.find((f) => f.id === 'ENSR17_53RPQ5')?.strand).toBe(1);
    expect(structured.features.find((f) => f.id === 'ENSG00000141510')?.strand).toBe(-1);
    expect(structured.features.find((f) => f.id === 'ENSR17_NOSTRAND')?.strand).toBeUndefined();

    const text = contentText(result);
    expect(text).toContain('**Location:** 17:7650436-7650936 strand:0\n');
    expect(text).not.toContain('strand:0 (+)');
    expect(text).not.toContain('strand:0 (-)');
    expect(text).toContain('**Location:** 17:7673418-7673439 strand:1 (+)');
    expect(text).toContain('**Location:** 17:7661779-7687538 strand:-1 (-)');
    expect(text).toContain('**Location:** 17:7690000-7690100\n');
  });

  it('documents strand 1, -1, and 0 (unstranded) in the FeatureSchema strand description', () => {
    const desc = ensemblQueryRegion.output.shape.features.element.shape.strand.description ?? '';
    expect(desc).toContain('1');
    expect(desc).toContain('-1');
    expect(desc).toContain('0');
    expect(desc.toLowerCase()).toContain('unstranded');
  });
});

describe('ensemblQueryRegion biotype trimming (issue #75)', () => {
  it('trims biotype across service calls and notices', async () => {
    mockQueryRegion.mockResolvedValueOnce([]);
    const emptyRes = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
      feature: ['gene', 'variation'],
      biotype: ' lncRNA ',
    });
    expect(mockQueryRegion).toHaveBeenCalledWith(
      'homo_sapiens',
      '13:32315086-32400268',
      ['gene', 'variation'],
      'lncRNA',
      expect.anything(),
      undefined,
    );
    const notice = (emptyRes.structuredContent as PageSc).notice ?? '';
    expect(notice).toContain('The biotype filter "lncRNA" may exclude');
    expect(notice).toContain('not filtered by "lncRNA"');
    expect(notice).not.toContain('" lncRNA "');
  });

  it.each(['   ', '\t\n', ''])('treats blank biotype %j as omitted', async (blank) => {
    mockQueryRegion.mockResolvedValueOnce([]);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: '13:32315086-32400268',
      feature: ['gene', 'variation'],
      biotype: blank,
    });
    expect(mockQueryRegion).toHaveBeenCalledWith(
      'homo_sapiens',
      '13:32315086-32400268',
      ['gene', 'variation'],
      undefined,
      expect.anything(),
      undefined,
    );
    const notice = (result.structuredContent as PageSc).notice ?? '';
    expect(notice).toContain('intergenic');
    expect(notice).not.toContain('biotype filter');
    expect(notice).not.toContain('not filtered by');
  });
});

describe('ensemblQueryRegion clipped intervals and zero-end guard (issue #77)', () => {
  it.each(['MT:0-0', 'MT:00-00', 'MT:0..0', 'homo_sapiens:MT:0-0'])(
    'rejects %s as invalid_region before calling the service',
    async (region) => {
      const result = await runToolContract(ensemblQueryRegion, {
        species: 'homo_sapiens',
        region,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_region' } },
      });
      expect(contentText(result)).toContain('end coordinate of 0');
      expect(mockQueryRegion).not.toHaveBeenCalled();
    },
  );

  it('discloses start-0 clipping even when getRegionInfo degrades to undefined', async () => {
    mockQueryRegion.mockResolvedValueOnce([brca2Feature]);
    mockGetRegionInfo.mockResolvedValueOnce(undefined);
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: 'MT:0-40',
    });
    expect(result.isError).toBeUndefined();
    const notice = (result.structuredContent as PageSc).notice ?? '';
    expect(notice).toBe(
      'Ensembl clipped requested region MT:0-40 to MT:1-40 using 1-based coordinates.',
    );
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('reuses regionInfo.assemblyName without calling getDefaultAssemblyName', async () => {
    mockQueryRegion.mockResolvedValueOnce([]);
    mockGetRegionInfo.mockResolvedValueOnce({ length: 16569, assemblyName: 'GRCh38' });
    const result = await runToolContract(ensemblQueryRegion, {
      species: 'homo_sapiens',
      region: 'MT:16560-16600',
    });
    expect(result.structuredContent).toMatchObject({ assemblyName: 'GRCh38', totalCount: 0 });
    expect(mockGetDefaultAssemblyName).not.toHaveBeenCalled();
    const notice = (result.structuredContent as PageSc).notice ?? '';
    expect(notice).toContain('Ensembl clipped requested region MT:16560-16600 to MT:16560-16569');
    expect(notice).toContain('16,569 bp');
    expect(notice).toContain('No gene features found');
  });
});
