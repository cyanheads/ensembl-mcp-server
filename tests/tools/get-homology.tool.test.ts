/**
 * @fileoverview Tests for the ensembl_get_homology tool.
 * @module tests/tools/get-homology.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensemblGetHomology } from '@/mcp-server/tools/definitions/get-homology.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import type { HomologyEntry } from '@/services/ensembl/types.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const mockGetHomologyBySymbol = vi.fn();
const mockGetHomologyById = vi.fn();

/** When `real` is set, the tool runs against the real EnsemblService over a fetch fake. */
const upstream = vi.hoisted(() => ({ real: false }));

vi.mock('@/services/ensembl/ensembl-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/ensembl/ensembl-service.js')>();
  return {
    ...actual,
    getEnsemblService: () =>
      upstream.real
        ? actual.getEnsemblService()
        : {
            getHomologyBySymbol: mockGetHomologyBySymbol,
            getHomologyById: mockGetHomologyById,
            getHomologyTargetSymbols: async () => new Map<string, string>(),
          },
  };
});

const mouseOrtholog: HomologyEntry = {
  targetId: 'ENSMUSG00000041147',
  targetSpecies: 'mus_musculus',
  type: 'ortholog_one2one',
  percId: 94.7,
  percPos: 96.2,
  taxonomyLevel: 'Amniota',
};

const ratOrtholog: HomologyEntry = {
  targetId: 'ENSRNOG00000023990',
  targetSpecies: 'rattus_norvegicus',
  type: 'ortholog_one2one',
  percId: 91.3,
  percPos: 93.8,
  taxonomyLevel: 'Amniota',
};

const BRCA2_ID = 'ENSG00000139618';
const TP53_ID = 'ENSG00000141510';

/**
 * 174 homologs, mirroring the BRCA2-orthologues field-test evidence (issue #15). Frozen: the
 * expected order is read from this array, so a handler that reordered it in place would
 * rewrite its own expectation.
 */
const manyHomologs: readonly HomologyEntry[] = Object.freeze(
  Array.from({ length: 174 }, (_, i) => ({
    targetId: `ENSORG${String(i).padStart(11, '0')}`,
    targetSpecies: `species_${i}`,
    type: 'ortholog_one2one',
    percId: 90,
    percPos: 92,
    taxonomyLevel: 'Vertebrata',
  })),
);

const EGFR_ID = 'ENSG00000146648';
const ERBB2 = 'ENSG00000141736';
const ERBB3 = 'ENSG00000065361';
const ERBB4 = 'ENSG00000178568';
const LTK = 'ENSG00000062524';

/**
 * EGFR paralogues as Ensembl 116 returns them: 53 `other_paralog` rows at Bilateria, each
 * [target gene ID, target-side perc_id], in Ensembl's order, where ERBB3, ERBB4, and ERBB2
 * sit at positions 32, 37, and 42.
 */
const EGFR_PARALOGUES: readonly HomologyEntry[] = Object.freeze(
  (
    [
      [LTK, 18.4028],
      ['ENSG00000183317', 15.7738],
      ['ENSG00000164715', 9.38124],
      ['ENSG00000092445', 19.8876],
      ['ENSG00000047936', 8.32977],
      ['ENSG00000140443', 17.4835],
      ['ENSG00000140538', 20.0238],
      ['ENSG00000145242', 18.0118],
      ['ENSG00000135333', 17.5351],
      ['ENSG00000066468', 22.8989],
      ['ENSG00000160867', 22.9426],
      ['ENSG00000142627', 17.5205],
      ['ENSG00000171094', 13.3951],
      ['ENSG00000106123', 14.8728],
      ['ENSG00000066056', 15.0264],
      ['ENSG00000163785', 17.2982],
      ['ENSG00000148053', 19.6897],
      ['ENSG00000134853', 14.9679],
      ['ENSG00000167601', 20.6935],
      ['ENSG00000185483', 18.2497],
      ['ENSG00000169071', 18.1336],
      ['ENSG00000182578', 15.3292],
      ['ENSG00000120156', 14.5018],
      ['ENSG00000113721', 15.642],
      ['ENSG00000196411', 18.0344],
      ['ENSG00000080224', 15.5752],
      ['ENSG00000116106', 18.357],
      ['ENSG00000171105', 17.3661],
      ['ENSG00000164078', 15.1429],
      ['ENSG00000044524', 18.9217],
      ['ENSG00000182580', 17.4349],
      [ERBB3, 37.4814],
      ['ENSG00000153208', 18.8188],
      ['ENSG00000146904', 17.418],
      ['ENSG00000133216', 17.7485],
      ['ENSG00000068078', 22.2084],
      [ERBB4, 48.0122],
      ['ENSG00000105976', 14.6043],
      ['ENSG00000128052', 12.5369],
      ['ENSG00000027644', 17.1164],
      ['ENSG00000102755', 13.2287],
      [ERBB2, 48.9243],
      ['ENSG00000198400', 21.3568],
      ['ENSG00000165731', 16.158],
      ['ENSG00000077782', 23.236],
      ['ENSG00000157404', 15.7787],
      ['ENSG00000204580', 16.8675],
      ['ENSG00000122025', 15.005],
      ['ENSG00000037280', 11.8855],
      ['ENSG00000030304', 16.8009],
      ['ENSG00000070886', 17.1144],
      ['ENSG00000162733', 18.1287],
      ['ENSG00000154928', 18.4959],
    ] as const
  ).map(([targetId, percId]) => ({
    targetId,
    targetSpecies: 'homo_sapiens',
    type: 'other_paralog',
    percId,
    taxonomyLevel: 'Bilateria',
  })),
);

/** EGFR's first 12 orthologues under type=all, in Ensembl's order, which is not by percId. */
const EGFR_ORTHOLOGUES: readonly HomologyEntry[] = Object.freeze(
  (
    [
      ['ENSPPAG00000044119', 'pan_paniscus', 'ortholog_one2one', 97.2523, 'Homininae'],
      ['ENSPPYG00000017549', 'pongo_abelii', 'ortholog_one2one', 99.2562, 'Hominidae'],
      ['ENSPTRG00000019196', 'pan_troglodytes', 'ortholog_one2one', 99.6694, 'Homininae'],
      ['ENSNLEG00000008441', 'nomascus_leucogenys', 'ortholog_one2one', 97.1808, 'Hominoidea'],
      ['ENSOANG00000010685', 'ornithorhynchus_anatinus', 'ortholog_one2one', 83.9256, 'Mammalia'],
      ['ENSGGOG00000007623', 'gorilla_gorilla', 'ortholog_one2one', 98.0913, 'Homininae'],
      ['ENSSHAG00000008346', 'sarcophilus_harrisii', 'ortholog_one2one', 83.1137, 'Theria'],
      ['ENSMEUG00000002628', 'notamacropus_eugenii', 'ortholog_one2one', 68.4355, 'Theria'],
      ['ENSCHOG00000002830', 'choloepus_hoffmanni', 'ortholog_one2one', 76.1662, 'Eutheria'],
      ['ENSDNOG00000015935', 'dasypus_novemcinctus', 'ortholog_one2one', 82.7948, 'Eutheria'],
      ['ENSEEUG00000012984', 'erinaceus_europaeus', 'ortholog_one2one', 76.6502, 'Boreoeutheria'],
      ['ENSETEG00000004611', 'echinops_telfairi', 'ortholog_one2many', 51.6596, 'Eutheria'],
    ] as const
  ).map(([targetId, targetSpecies, type, percId, taxonomyLevel]) => ({
    targetId,
    targetSpecies,
    type,
    percId,
    taxonomyLevel,
  })),
);

/** Concatenated text of every `content[]` block — what a `content`-only client reads. */
const contentText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  (result.content ?? [])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

describe('ensemblGetHomology', () => {
  it('finds orthologs by gene symbol and returns the resolved stable ID as queryId', async () => {
    mockGetHomologyBySymbol.mockResolvedValueOnce({
      homologs: [mouseOrtholog, ratOrtholog],
      resolvedQueryId: BRCA2_ID,
    });
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({ symbol: 'BRCA2', species: 'homo_sapiens' });
    const result = await ensemblGetHomology.handler(input, ctx);
    expect(result.homologs).toHaveLength(2);
    expect(result.totalCount).toBe(2);
    // #6: queryId is the resolved Ensembl stable ID, not the submitted symbol.
    expect(result.queryId).toBe(BRCA2_ID);
    expect(result.querySpecies).toBe('homo_sapiens');
    expect(result.queryType).toBe('orthologues');
  });

  it('resolves a symbol query to a stable queryId, not the echoed symbol (#6 regression)', async () => {
    // Mirrors the issue repro: TP53 symbol mode must surface ENSG00000141510.
    mockGetHomologyBySymbol.mockResolvedValueOnce({
      homologs: [mouseOrtholog],
      resolvedQueryId: TP53_ID,
    });
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({
      symbol: 'TP53',
      species: 'homo_sapiens',
      target_species: 'mus_musculus',
    });
    const result = await ensemblGetHomology.handler(input, ctx);
    expect(result.queryId).toBe(TP53_ID);
    expect(result.queryId).not.toBe('TP53');
  });

  it('falls back to the submitted symbol when no query id resolves', async () => {
    mockGetHomologyBySymbol.mockResolvedValueOnce({ homologs: [mouseOrtholog] });
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({ symbol: 'BRCA2', species: 'homo_sapiens' });
    const result = await ensemblGetHomology.handler(input, ctx);
    expect(result.queryId).toBe('BRCA2');
  });

  it('finds orthologs by stable gene ID', async () => {
    mockGetHomologyById.mockResolvedValueOnce({
      homologs: [mouseOrtholog],
      resolvedQueryId: BRCA2_ID,
    });
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({ id: BRCA2_ID });
    const result = await ensemblGetHomology.handler(input, ctx);
    expect(result.homologs).toHaveLength(1);
    expect(result.queryId).toBe(BRCA2_ID);
    // Verify species is forwarded to the service (required for correct API URL)
    expect(mockGetHomologyById).toHaveBeenCalledWith(
      BRCA2_ID,
      'homo_sapiens',
      expect.any(String),
      undefined,
      expect.anything(),
    );
  });

  it('includes perc_id and perc_pos in ortholog results', async () => {
    mockGetHomologyBySymbol.mockResolvedValueOnce({
      homologs: [mouseOrtholog, ratOrtholog],
      resolvedQueryId: BRCA2_ID,
    });
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({ symbol: 'BRCA2' });
    const result = await ensemblGetHomology.handler(input, ctx);
    const mouse = result.homologs.find((h) => h.targetSpecies === 'mus_musculus');
    expect(mouse).toBeDefined();
    expect(mouse!.percId).toBe(94.7);
    expect(mouse!.percPos).toBe(96.2);
    expect(mouse!.type).toBe('ortholog_one2one');
    expect(mouse!.taxonomyLevel).toBe('Amniota');
  });

  it('defaults species to homo_sapiens and type to orthologues', () => {
    const input = ensemblGetHomology.input.parse({ symbol: 'TP53' });
    expect(input.species).toBe('homo_sapiens');
    expect(input.type).toBe('orthologues');
  });

  it('throws no_input when neither symbol nor id is provided', async () => {
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({});
    await expect(ensemblGetHomology.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_input' },
    });
  });

  it('throws conflicting_input when both symbol and id are provided', async () => {
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({
      id: BRCA2_ID,
      symbol: 'TP53',
      species: 'homo_sapiens',
    });
    await expect(ensemblGetHomology.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'conflicting_input' },
    });
  });

  it('throws not_found when gene is unknown', async () => {
    mockGetHomologyBySymbol.mockRejectedValueOnce(new Error('Gene not found in Ensembl'));
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({ symbol: 'FAKEGENE' });
    await expect(ensemblGetHomology.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_found when Ensembl returns species name as error (invalid symbol behavior)', async () => {
    // Ensembl homology/symbol returns {"error":"homo_sapiens"} for invalid gene symbols
    mockGetHomologyBySymbol.mockRejectedValueOnce(new Error('homo_sapiens'));
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({ symbol: 'FAKEGENE', species: 'homo_sapiens' });
    await expect(ensemblGetHomology.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('returns empty list when no homologs found but still surfaces the resolved queryId', async () => {
    mockGetHomologyBySymbol.mockResolvedValueOnce({ homologs: [], resolvedQueryId: BRCA2_ID });
    const ctx = createMockContext({ errors: ensemblGetHomology.errors });
    const input = ensemblGetHomology.input.parse({
      symbol: 'BRCA2',
      target_species: 'caenorhabditis_elegans',
    });
    const result = await ensemblGetHomology.handler(input, ctx);
    expect(result.totalCount).toBe(0);
    expect(result.homologs).toHaveLength(0);
    expect(result.queryId).toBe(BRCA2_ID);
  });

  it('formats homology results with perc_id and perc_pos', () => {
    const output = {
      homologs: [mouseOrtholog, ratOrtholog],
      totalCount: 2,
      queryId: BRCA2_ID,
      querySpecies: 'homo_sapiens',
      queryType: 'orthologues',
    };
    const blocks = ensemblGetHomology.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('ENSMUSG00000041147');
    expect(text).toContain('mus_musculus');
    expect(text).toContain('94.7%');
    expect(text).toContain('96.2%');
    expect(text).toContain('Amniota');
    expect(text).toContain('ortholog_one2one');
  });

  it('formats empty homology results, leaving the guidance to the notice', () => {
    const output = {
      homologs: [],
      totalCount: 0,
      queryId: BRCA2_ID,
      querySpecies: 'homo_sapiens',
      queryType: 'orthologues',
    };
    const blocks = ensemblGetHomology.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text.split('\n')).toContain('No homologs found.');
    expect(text).not.toContain('target_species');
  });

  it('formats sparse homology entry (only targetId) without crash', () => {
    const sparseHomolog: HomologyEntry = { targetId: 'ENSORG00000001234' };
    const output = {
      homologs: [sparseHomolog],
      totalCount: 1,
      queryId: BRCA2_ID,
      querySpecies: 'homo_sapiens',
      queryType: 'orthologues',
    };
    const blocks = ensemblGetHomology.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('ENSORG00000001234');
    expect(text).not.toContain('undefined');
  });

  describe('result shaping (issue #15)', () => {
    it('caps homologs to the default (25) but keeps totalCount at the true available count', async () => {
      mockGetHomologyBySymbol.mockResolvedValueOnce({
        homologs: manyHomologs,
        resolvedQueryId: BRCA2_ID,
      });
      const ctx = createMockContext({ errors: ensemblGetHomology.errors });
      const input = ensemblGetHomology.input.parse({ symbol: 'BRCA2', species: 'homo_sapiens' });
      const result = await ensemblGetHomology.handler(input, ctx);
      expect(result.homologs).toHaveLength(25);
      // totalCount reports the full available count, not the capped page length.
      expect(result.totalCount).toBe(174);
    });

    it('returns every homolog when max_results is 0', async () => {
      mockGetHomologyBySymbol.mockResolvedValueOnce({
        homologs: manyHomologs,
        resolvedQueryId: BRCA2_ID,
      });
      const ctx = createMockContext({ errors: ensemblGetHomology.errors });
      const input = ensemblGetHomology.input.parse({ symbol: 'BRCA2', max_results: 0 });
      const result = await ensemblGetHomology.handler(input, ctx);
      expect(result.homologs).toHaveLength(174);
      expect(result.totalCount).toBe(174);
    });

    it('emits a truncation notice reporting shown-of-total when capped', async () => {
      mockGetHomologyBySymbol.mockResolvedValueOnce({
        homologs: manyHomologs,
        resolvedQueryId: BRCA2_ID,
      });
      const ctx = createMockContext({ errors: ensemblGetHomology.errors });
      const input = ensemblGetHomology.input.parse({ symbol: 'BRCA2' });
      await ensemblGetHomology.handler(input, ctx);
      const { notice, truncated, shown, cap } = getEnrichment(ctx) as {
        notice?: string;
        truncated?: boolean;
        shown?: number;
        cap?: number;
      };
      expect(notice).toContain('25 of 174 homologs');
      expect(truncated).toBe(true);
      expect(shown).toBe(25);
      expect(cap).toBe(25);
    });

    it('does not truncate when the available set is within max_results', async () => {
      mockGetHomologyBySymbol.mockResolvedValueOnce({
        homologs: [mouseOrtholog, ratOrtholog],
        resolvedQueryId: BRCA2_ID,
      });
      const ctx = createMockContext({ errors: ensemblGetHomology.errors });
      const input = ensemblGetHomology.input.parse({ symbol: 'BRCA2' });
      const result = await ensemblGetHomology.handler(input, ctx);
      expect(result.homologs).toHaveLength(2);
      expect(result.totalCount).toBe(2);
      const { truncated } = getEnrichment(ctx) as { truncated?: boolean };
      expect(truncated).toBeUndefined();
    });

    it('renders shown-of-total in the text output when capped', () => {
      const output = {
        homologs: manyHomologs.slice(0, 25),
        totalCount: 174,
        queryId: BRCA2_ID,
        querySpecies: 'homo_sapiens',
        queryType: 'orthologues',
      };
      const text = (ensemblGetHomology.format!(output)[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('25 of 174');
    });
  });

  describe('offset continuation (#64)', () => {
    type Page = {
      homologs: HomologyEntry[];
      totalCount: number;
      nextOffset?: number;
      notice?: string;
      truncated?: boolean;
      shown?: number;
      cap?: number;
    };
    const page = async (args: Record<string, unknown>) => {
      const result = await runToolContract(ensemblGetHomology, { symbol: 'BRCA2', ...args });
      return { result, data: result.structuredContent as Page, text: contentText(result) };
    };
    const ids = (rows: readonly HomologyEntry[]) => rows.map((h) => h.targetId);

    beforeEach(() => {
      // A fresh array per call, as the service returns one.
      mockGetHomologyBySymbol.mockImplementation(async () => ({
        homologs: [...manyHomologs],
        resolvedQueryId: BRCA2_ID,
      }));
    });
    afterEach(() => mockGetHomologyBySymbol.mockReset());

    it('walks disjoint pages in Ensembl order that together equal the full set', async () => {
      const offsets: number[] = [];
      const seen: string[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined && offsets.length < 10) {
        offsets.push(offset);
        const { data } = await page({ offset });
        expect(data.totalCount).toBe(174);
        seen.push(...ids(data.homologs));
        offset = data.nextOffset;
      }
      expect(offsets).toEqual([0, 25, 50, 75, 100, 125, 150]);
      expect(offset).toBeUndefined();
      // Upstream order, not a re-sort (species_10 would precede species_2 alphabetically).
      expect(seen).toEqual(ids(manyHomologs));
    });

    it('names the next offset on both surfaces while homologs remain', async () => {
      const { data, text } = await page({ offset: 25 });
      expect(ids(data.homologs)).toEqual(ids(manyHomologs.slice(25, 50)));
      expect(data).toMatchObject({
        totalCount: 174,
        nextOffset: 50,
        truncated: true,
        shown: 25,
        cap: 25,
      });
      expect(
        data.notice?.startsWith(
          'Showing 25 of 174 homologs from offset 25. Call again with offset 50 (nextOffset) for the next page, set max_results to 0 for every remaining homolog, or set target_species to narrow to one species. ',
        ),
      ).toBe(true);
      const lines = text.split('\n');
      expect(lines).toContain('**Next offset:** 50');
      expect(lines).toContain(`> ${escapeMarkdownInline(data.notice!)}`);
      expect(text).toContain('**Found:** 25 of 174');
    });

    it('drops the target_species suggestion when target_species is already set', async () => {
      const { data } = await page({ target_species: 'mus_musculus' });
      expect(data.nextOffset).toBe(25);
      expect(
        data.notice?.startsWith(
          'Showing 25 of 174 homologs from offset 0. Call again with offset 25 (nextOffset) for the next page, or set max_results to 0 for every remaining homolog. ',
        ),
      ).toBe(true);
    });

    it('ends on a final page with no nextOffset and no continuation', async () => {
      const { data, text } = await page({ offset: 150 });
      expect(ids(data.homologs)).toEqual(ids(manyHomologs.slice(150)));
      expect(data.totalCount).toBe(174);
      expect(data).not.toHaveProperty('nextOffset');
      expect(data).not.toHaveProperty('truncated');
      expect(data.notice).not.toContain('offset');
      expect(text).not.toContain('Next offset');
    });

    it.each([174, 500])(
      'answers offset %i past the end with totalCount and its own notice',
      async (offset) => {
        const { data, text } = await page({ offset });
        expect(data.homologs).toEqual([]);
        expect(data.totalCount).toBe(174);
        expect(data).not.toHaveProperty('nextOffset');
        expect(data).not.toHaveProperty('truncated');
        expect(data.notice).toBe(
          `No homologs returned: offset ${offset} is at or past the end of the 174 matching homologs. Request an offset below 174, or omit offset for the first page.`,
        );
        const lines = text.split('\n');
        expect(lines).toContain('No homologs on this page — 174 homologs match in total.');
        expect(lines).not.toContain('No homologs found.');
        expect(lines).toContain(`> ${escapeMarkdownInline(data.notice!)}`);
      },
    );

    it('returns every homolog from offset to the end when max_results is 0', async () => {
      const { data } = await page({ offset: 170, max_results: 0 });
      expect(ids(data.homologs)).toEqual(ids(manyHomologs.slice(170)));
      expect(data.totalCount).toBe(174);
      expect(data).not.toHaveProperty('nextOffset');
    });

    it('keeps the empty-result notice, not the past-end one, for a gene with no homologs', async () => {
      mockGetHomologyBySymbol.mockResolvedValue({ homologs: [], resolvedQueryId: BRCA2_ID });
      const { data, text } = await page({ offset: 10 });
      expect(data).toMatchObject({ homologs: [], totalCount: 0 });
      expect(data.notice).toBe(
        `No orthologues found for "${BRCA2_ID}" in homo_sapiens. Try type=all.`,
      );
      expect(text.split('\n')).toContain('No homologs found.');
    });

    it('defaults offset to 0 and rejects a negative or fractional offset before any request', async () => {
      expect(ensemblGetHomology.input.parse({ symbol: 'BRCA2' }).offset).toBe(0);
      expect(ensemblGetHomology.input.parse({ symbol: 'BRCA2', offset: 3 }).offset).toBe(3);
      for (const offset of [-1, 1.5]) {
        const { result } = await page({ offset });
        expect(result.structuredContent).toMatchObject({
          error: { code: -32602, data: { reason: 'invalid_arguments' } },
        });
      }
      expect(mockGetHomologyBySymbol).not.toHaveBeenCalled();
    });
  });

  describe('paralogue order (#99)', () => {
    type Page = { homologs: HomologyEntry[]; totalCount: number; nextOffset?: number };
    const ids = (rows: readonly HomologyEntry[]) => rows.map((h) => h.targetId);
    const percIds = (rows: readonly HomologyEntry[]) => rows.map((h) => h.percId);
    const descending = (values: readonly (number | undefined)[]) =>
      values.every((v, i) => i === 0 || (values[i - 1] ?? -1) >= (v ?? -1));

    /** Serves `homologs` for EGFR by ID, a fresh array per call as the service returns one. */
    const serve = (homologs: readonly HomologyEntry[]) =>
      mockGetHomologyById.mockImplementation(async () => ({
        homologs: [...homologs],
        resolvedQueryId: EGFR_ID,
      }));
    afterEach(() => mockGetHomologyById.mockReset());

    const call = async (args: Record<string, unknown>) => {
      const result = await runToolContract(ensemblGetHomology, { id: EGFR_ID, ...args });
      return { data: result.structuredContent as Page, text: contentText(result) };
    };

    /** Every page from offset 0, following nextOffset. */
    const walk = async (args: Record<string, unknown>) => {
      const pages: HomologyEntry[][] = [];
      const offsets: number[] = [];
      const totals: number[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined && pages.length < 10) {
        offsets.push(offset);
        const { data } = await call({ ...args, offset });
        pages.push(data.homologs);
        totals.push(data.totalCount);
        offset = data.nextOffset;
      }
      return { pages, offsets, totals };
    };

    it("keeps Ensembl's orthologue order, which is not a percId ranking", async () => {
      expect(descending(percIds(EGFR_ORTHOLOGUES))).toBe(false);
      serve(EGFR_ORTHOLOGUES);
      const { pages, offsets, totals } = await walk({ type: 'orthologues', max_results: 5 });
      expect(offsets).toEqual([0, 5, 10]);
      expect(totals).toEqual([12, 12, 12]);
      expect(ids(pages.flat())).toEqual(ids(EGFR_ORTHOLOGUES));
    });

    it('ranks EGFR paralogues by percId over disjoint pages, ERBB2, ERBB4, and ERBB3 first', async () => {
      expect(descending(percIds(EGFR_PARALOGUES))).toBe(false);
      serve(EGFR_PARALOGUES);
      const { pages, offsets, totals } = await walk({ type: 'paralogues' });
      expect(offsets).toEqual([0, 25, 50]);
      expect(totals).toEqual([53, 53, 53]);
      expect(pages.map((p) => p.length)).toEqual([25, 25, 3]);
      expect(ids(pages[0]!.slice(0, 3))).toEqual([ERBB2, ERBB4, ERBB3]);
      expect(percIds(pages[0]!.slice(0, 3))).toEqual([48.9243, 48.0122, 37.4814]);
      const seen = pages.flat();
      expect(new Set(ids(seen)).size).toBe(53);
      expect(ids(seen).toSorted()).toEqual(ids(EGFR_PARALOGUES).toSorted());
      expect(descending(percIds(seen))).toBe(true);
      // The two lowest, last: ROS1 (8.32977) after LMTK2 (9.38124).
      expect(ids(seen.slice(-2))).toEqual(['ENSG00000164715', 'ENSG00000047936']);
    });

    it('lists the ranked paralogues in content[] in the order structuredContent carries them', async () => {
      serve(EGFR_PARALOGUES);
      const { data, text } = await call({ type: 'paralogues', max_results: 5 });
      const headings = text
        .split('\n')
        .filter((line) => line.startsWith('### '))
        .map((line) => line.slice(4));
      expect(headings).toEqual(ids(data.homologs));
      expect(headings.slice(0, 3)).toEqual([ERBB2, ERBB4, ERBB3]);
      expect(text.indexOf('**Percent identity:** 48.9243%')).toBeLessThan(
        text.indexOf('**Percent identity:** 48.0122%'),
      );
      expect(text).toContain('**Found:** 5 of 53');
    });

    it('ranks type=all paralogues within the leading block they hold; orthologues follow in Ensembl order', async () => {
      serve([...EGFR_PARALOGUES, ...EGFR_ORTHOLOGUES]);
      const { data } = await call({ type: 'all', max_results: 0 });
      expect(data.totalCount).toBe(65);
      const block = data.homologs.slice(0, 53);
      expect(ids(block.slice(0, 3))).toEqual([ERBB2, ERBB4, ERBB3]);
      expect(block.every((h) => h.type === 'other_paralog')).toBe(true);
      expect(descending(percIds(block))).toBe(true);
      expect(ids(data.homologs.slice(53))).toEqual(ids(EGFR_ORTHOLOGUES));

      serve(EGFR_PARALOGUES);
      const { data: paralogues } = await call({ type: 'paralogues', max_results: 0 });
      expect(ids(block)).toEqual(ids(paralogues.homologs));

      serve([...EGFR_PARALOGUES, ...EGFR_ORTHOLOGUES]);
      const { pages, offsets, totals } = await walk({ type: 'all' });
      expect(offsets).toEqual([0, 25, 50]);
      expect(totals).toEqual([65, 65, 65]);
      expect(ids(pages.flat())).toEqual(ids(data.homologs));
    });

    it('ranks paralogue rows only within the positions they hold, whatever their paralogue type', async () => {
      const row = (targetId: string, type: string | undefined, percId: number): HomologyEntry => ({
        targetId,
        ...(type && { type }),
        percId,
      });
      serve([
        row('ORTHO_A', 'ortholog_one2one', 50),
        row('PARA_B', 'within_species_paralog', 10),
        row('ORTHO_C', 'ortholog_many2many', 99),
        row('PARA_D', 'other_paralog', 30),
        row('PARA_E', 'gene_split', 20),
        row('UNTYPED_F', undefined, 70),
        row('ORTHO_G', 'ortholog_one2many', 60),
      ]);
      const { data } = await call({ type: 'all' });
      expect(ids(data.homologs)).toEqual([
        'ORTHO_A',
        'PARA_D',
        'ORTHO_C',
        'PARA_E',
        'PARA_B',
        'UNTYPED_F',
        'ORTHO_G',
      ]);
    });

    it('keeps homoeologue rows and rows of an unlisted type at their positions', async () => {
      // Wheat under type=all: homoeologues (sub-genome copies, diverged by speciation) sit
      // among the orthologues with the highest percId of any row.
      const row = (targetId: string, type: string, percId: number): HomologyEntry => ({
        targetId,
        type,
        percId,
      });
      serve([
        row('ORTHO_A', 'ortholog_one2one', 80),
        row('PARA_B', 'other_paralog', 12.9108),
        row('HOMOEO_C', 'homoeolog_one2one', 99.4524),
        row('PARA_D', 'within_species_paralog', 40),
        row('HOMOEO_E', 'homoeolog_one2many', 99.3428),
        row('OTHER_F', 'alt_allele', 100),
        row('HOMOEO_G', 'homoeolog_many2many', 95),
        row('PARA_H', 'gene_split', 55),
      ]);
      const { data, text } = await call({ type: 'all' });
      expect(ids(data.homologs)).toEqual([
        'ORTHO_A',
        'PARA_H',
        'HOMOEO_C',
        'PARA_D',
        'HOMOEO_E',
        'OTHER_F',
        'HOMOEO_G',
        'PARA_B',
      ]);
      const headings = text
        .split('\n')
        .filter((line) => line.startsWith('### '))
        .map((line) => line.slice(4));
      expect(headings).toEqual(ids(data.homologs));
    });

    it("keeps Ensembl's order among tied percIds and puts paralogues without one last", async () => {
      const para = (targetId: string, percId?: number): HomologyEntry => ({
        targetId,
        type: 'other_paralog',
        ...(percId !== undefined && { percId }),
      });
      serve([
        para('P1', 20),
        para('P2'),
        para('P3', 30),
        para('P4', 20),
        para('P5'),
        para('P6', 30),
        para('P7', 0),
      ]);
      const { data, text } = await call({ type: 'paralogues' });
      expect(ids(data.homologs)).toEqual(['P3', 'P6', 'P1', 'P4', 'P7', 'P2', 'P5']);
      expect(text).toContain('**Percent identity:** 0%');
    });

    it('answers an offset past the ranked paralogues with totalCount unchanged', async () => {
      serve(EGFR_PARALOGUES);
      const { data } = await call({ type: 'paralogues', offset: 53 });
      expect(data.homologs).toEqual([]);
      expect(data.totalCount).toBe(53);
      expect(data).not.toHaveProperty('nextOffset');
    });
  });

  it('renders percId and percPos in content[] exactly as structuredContent carries them (#65)', async () => {
    // Four-decimal values as Ensembl serves them (SOX9 → danio_rerio), plus integers.
    const rows: HomologyEntry[] = [
      { targetId: 'ENSDARG00000003293', percId: 78.5714, percPos: 85.0649 },
      { targetId: 'ENSDARG00000043923', percId: 70.7617, percPos: 81.3268 },
      { targetId: 'ENSORG00000000090', percId: 90, percPos: 100 },
    ];
    mockGetHomologyBySymbol.mockResolvedValueOnce({
      homologs: rows,
      resolvedQueryId: 'ENSG00000125398',
    });
    const result = await runToolContract(ensemblGetHomology, {
      symbol: 'SOX9',
      target_species: 'danio_rerio',
    });
    const { homologs } = result.structuredContent as { homologs: HomologyEntry[] };
    expect(homologs.map((h) => [h.percId, h.percPos])).toEqual([
      [78.5714, 85.0649],
      [70.7617, 81.3268],
      [90, 100],
    ]);
    const lines = contentText(result).split('\n');
    for (const h of homologs) {
      expect(lines).toContain(`**Percent identity:** ${h.percId}%`);
      expect(lines).toContain(`**Percent positives:** ${h.percPos}%`);
    }
    expect(lines).toContain('**Percent identity:** 78.5714%');
    expect(lines).toContain('**Percent positives:** 100%');
    expect(contentText(result)).not.toMatch(/78\.6%|90\.0%/);
  });

  it('surfaces the declared recovery hint on a not_found error (issue #16)', async () => {
    mockGetHomologyBySymbol.mockRejectedValueOnce(new Error('Gene not found in Ensembl'));
    const result = await runToolContract(ensemblGetHomology, { symbol: 'FAKEGENE' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'not_found',
          recovery: {
            hint: ensemblGetHomology.errors!.find((e) => e.reason === 'not_found')!.recovery,
          },
        },
      },
    });
  });
});

describe('ensemblGetHomology blank species (issue #22)', () => {
  it.each(['\t', '   '])(
    'rejects species %j as invalid_arguments before any request',
    async (species) => {
      mockGetHomologyBySymbol.mockClear();
      mockGetHomologyById.mockClear();
      const result = await runToolContract(ensemblGetHomology, { symbol: 'BRCA2', species });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(mockGetHomologyBySymbol).not.toHaveBeenCalled();
      expect(mockGetHomologyById).not.toHaveBeenCalled();
    },
  );

  it('still accepts a blank optional target_species and omits it', async () => {
    mockGetHomologyBySymbol.mockClear();
    mockGetHomologyBySymbol.mockResolvedValueOnce({
      homologs: [mouseOrtholog],
      resolvedQueryId: 'ENSG00000139618',
    });
    const result = await runToolContract(ensemblGetHomology, {
      symbol: 'BRCA2',
      target_species: '',
    });
    expect(result.isError).toBeUndefined();
    expect(mockGetHomologyBySymbol).toHaveBeenCalledWith(
      'BRCA2',
      'homo_sapiens',
      'orthologues',
      undefined,
      expect.anything(),
    );
  });

  it('trims target_species and treats whitespace-only target_species as omitted (#75)', async () => {
    mockGetHomologyBySymbol.mockClear();
    mockGetHomologyBySymbol.mockResolvedValueOnce({
      homologs: [],
      resolvedQueryId: BRCA2_ID,
    });
    const trimmed = await runToolContract(ensemblGetHomology, {
      symbol: 'BRCA2',
      target_species: ' mus_musculus ',
    });
    expect(trimmed.isError).toBeUndefined();
    expect(mockGetHomologyBySymbol).toHaveBeenLastCalledWith(
      'BRCA2',
      'homo_sapiens',
      'orthologues',
      'mus_musculus',
      expect.anything(),
    );
    expect((trimmed.structuredContent as { notice?: string }).notice).toBe(
      `No orthologues found for "${BRCA2_ID}" in homo_sapiens targeting mus_musculus. Try type=all or remove the target_species filter.`,
    );

    mockGetHomologyBySymbol.mockResolvedValueOnce({
      homologs: [],
      resolvedQueryId: BRCA2_ID,
    });
    const blank = await runToolContract(ensemblGetHomology, {
      symbol: 'BRCA2',
      target_species: '   ',
    });
    expect(blank.isError).toBeUndefined();
    expect(mockGetHomologyBySymbol).toHaveBeenLastCalledWith(
      'BRCA2',
      'homo_sapiens',
      'orthologues',
      undefined,
      expect.anything(),
    );
    expect((blank.structuredContent as { notice?: string }).notice).toBe(
      `No orthologues found for "${BRCA2_ID}" in homo_sapiens. Try type=all.`,
    );
  });
});

describe('ensemblGetHomology through EnsemblService (issues #34, #37)', () => {
  const HOMOLOGY = /^https:\/\/rest\.ensembl\.org\/homology\//;
  const unknownSpecies = (name: string) => `Can not find internal name for species '${name}'`;
  let http: FetchMockHarness;

  beforeEach(() => {
    upstream.real = true;
    // Strict: an unrouted request throws, so an unexpected upstream call fails the test.
    http = createFetchMock();
    http.route({ match: 'https://rest.ensembl.org/lookup/id', respond: () => Response.json({}) });
    http.install();
    initEnsemblService({} as AppConfig, createInMemoryStorage());
  });

  afterEach(() => {
    http.restore();
    upstream.real = false;
  });

  const recovery = (reason: string) =>
    ensemblGetHomology.errors!.find((e) => e.reason === reason)!.recovery;

  const rejectWith = (error: string) =>
    http.route({ match: HOMOLOGY, respond: () => Response.json({ error }, { status: 400 }) });

  /** Ensembl's `POST /archive/id`: `entries`, or null when it knows none of the IDs. */
  const routeArchive = (entries: unknown[] | null) =>
    http.route({
      method: 'POST',
      match: 'https://rest.ensembl.org/archive/id',
      respond: () => Response.json(entries),
    });

  it.each([
    [
      'species on the symbol path',
      { symbol: 'BRCA2', species: 'not_a_species' },
      'species',
      'not_a_species',
    ],
    [
      'species on the ID path',
      { id: 'ENSG00000139618', species: 'not_a_species' },
      'species',
      'not_a_species',
    ],
    [
      'target_species on the ID path',
      { id: 'ENSG00000139618', target_species: 'not_a_target' },
      'target_species',
      'not_a_target',
    ],
    [
      'name given as both species and target_species',
      { id: 'ENSG00000139618', species: 'not_a_species', target_species: 'not_a_species' },
      'species',
      'not_a_species',
    ],
  ])('maps an unknown %s to invalid_species', async (_label, args, field, name) => {
    rejectWith(unknownSpecies(name));
    const result = await runToolContract(ensemblGetHomology, args);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'invalid_species', recovery: { hint: recovery('invalid_species') } },
      },
    });
    expect(recovery('invalid_species')).toContain('ensembl_list_species');
    const text = contentText(result);
    expect(text).toContain(`Error: ${field} "${name}"`);
    expect(text).toContain('(reason invalid_species)');
    expect(http.calls).toHaveLength(1);
  });

  it('keeps the bare species-name envelope for an unknown symbol as not_found', async () => {
    // Ensembl answers an unknown symbol with {"error":"<species>"} on HTTP 400.
    rejectWith('homo_sapiens');
    const result = await runToolContract(ensemblGetHomology, { symbol: 'NOTAGENEXYZ' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32001,
        data: { reason: 'not_found', recovery: { hint: recovery('not_found') } },
      },
    });
    expect(http.calls).toHaveLength(1);
  });

  it('maps an empty data array for an unknown ID to not_found (#40)', async () => {
    // Ensembl answers an ID it does not hold in the source species with HTTP 200 {"data":[]}.
    http.route({ match: HOMOLOGY, respond: () => Response.json({ data: [] }) });
    routeArchive(null);
    const result = await runToolContract(ensemblGetHomology, { id: 'ENSG99999999999' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32001,
        data: { reason: 'not_found', recovery: { hint: recovery('not_found') } },
      },
    });
    const text = contentText(result);
    expect(text).toContain('Gene ID "ENSG99999999999" not found in homo_sapiens');
    expect(text).toContain('(reason not_found)');
    // Check the source species before the archive (#98).
    expect(http.calls.map((c) => new URL(c.request.url).pathname)).toEqual([
      '/homology/id/homo_sapiens/ENSG99999999999',
      '/lookup/id/ENSG99999999999',
      '/archive/id',
    ]);
  });

  describe('retired stable IDs (issue #98)', () => {
    const archiveEntry = (id: string, isCurrent: string) => ({
      id,
      is_current: isCurrent,
      latest: `${id}.7`,
      release: isCurrent ? '116' : '112',
      version: 7,
      type: 'Gene',
      assembly: 'GRCh38',
      peptide: null,
      possible_replacement: isCurrent ? [] : [{ score: 0.99, stable_id: 'ENSG00000241860' }],
    });

    it('names the release and replacement of a retired ID on both surfaces', async () => {
      http.route({ match: HOMOLOGY, respond: () => Response.json({ data: [] }) });
      routeArchive([archiveEntry('ENSG00000238009', '')]);
      const result = await runToolContract(ensemblGetHomology, { id: 'ENSG00000238009' });
      const message =
        'ENSG00000238009 is retired: last seen in Ensembl release 112 as ENSG00000238009.7. Possible replacement: ENSG00000241860 (score 0.99).';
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
            recovery: {
              hint: "Retry with ENSG00000241860, the replacement Ensembl's ID mapping proposes, after confirming it is the intended feature.",
            },
          },
        },
      });
      expect(readMarkdownText(contentText(result))).toContain(message);
    });

    it("routes a retired transcript's replacement to the gene ID this tool takes", async () => {
      http.route({ match: HOMOLOGY, respond: () => Response.json({ data: [] }) });
      routeArchive([
        {
          ...archiveEntry('ENST00000000001', ''),
          type: 'Transcript',
          possible_replacement: [{ score: 0.97, stable_id: 'ENST00000000002' }],
        },
      ]);
      const result = await runToolContract(ensemblGetHomology, { id: 'ENST00000000001' });
      const hint =
        "Ensembl's archive records this ID as object_type Transcript, and its ID mapping proposes ENST00000000002 in its place; confirm it is the intended feature. This tool takes a gene ID: look ENST00000000002 up with ensembl_lookup_gene and pass its parentGeneId as id.";
      expect(result.structuredContent).toMatchObject({
        error: {
          message:
            'ENST00000000001 is retired: last seen in Ensembl release 112 as ENST00000000001.7. Possible replacement: ENST00000000002 (score 0.97).',
          data: {
            reason: 'not_found',
            retired: { objectType: 'Transcript' },
            recovery: { hint },
          },
        },
      });
      expect(readMarkdownText(contentText(result))).toContain(hint);
    });

    it("keeps today's message for a current ID of another species", async () => {
      http.route({ match: HOMOLOGY, respond: () => Response.json({ data: [] }) });
      routeArchive([archiveEntry('ENSMUSG00000059552', '1')]);
      const result = await runToolContract(ensemblGetHomology, { id: 'ENSMUSG00000059552' });
      const { error } = result.structuredContent as {
        error: { message: string; data: Record<string, unknown> };
      };
      expect(error).toMatchObject({
        message: 'Gene ID "ENSMUSG00000059552" not found in homo_sapiens.',
        data: { reason: 'not_found', recovery: { hint: recovery('not_found') } },
      });
      expect(error.data).not.toHaveProperty('retired');
    });
  });

  /** Mirrors Ensembl: a versioned stable ID answers {"data":[]}, the bare one its own entry. */
  const routeVersionAware = () =>
    http.route({
      match: HOMOLOGY,
      respond: (request) => {
        const id = new URL(request.url).pathname.split('/').pop() ?? '';
        if (/^ENS\w*\.\d+$/i.test(id)) return Response.json({ data: [] });
        return Response.json({
          data: [
            {
              id,
              homologies: [
                {
                  type: 'ortholog_one2one',
                  target: { id: 'ENSMUSG00000041147', species: 'mus_musculus', perc_id: 58.6 },
                },
              ],
            },
          ],
        });
      },
    });

  it.each([
    ['ENSG00000139618.17', 'ENSG00000139618'],
    ['ensg00000139618.19', 'ensg00000139618'],
    ['ENSMUSG00000041147.4', 'ENSMUSG00000041147'],
  ])('strips the version from %s before the request (#41)', async (submitted, bare) => {
    routeVersionAware();
    const result = await runToolContract(ensemblGetHomology, {
      id: submitted,
      target_species: 'mus_musculus',
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      queryId: bare,
      totalCount: 1,
      homologs: [{ targetId: 'ENSMUSG00000041147', targetSpecies: 'mus_musculus' }],
    });
    expect(contentText(result)).toContain(`## Homologs of ${bare} (homo_sapiens)`);
    expect(http.calls).toHaveLength(2);
    expect(http.calls[0]?.request.url).toBe(
      `https://rest.ensembl.org/homology/id/homo_sapiens/${bare}?type=orthologues&sequence=none&target_species=mus_musculus`,
    );
  });

  it.each([
    ['a dotted non-ENS ID', 'arabidopsis_thaliana', 'AT3G52430.1'],
    ['an ENS ID whose number is not 11 digits', 'homo_sapiens', 'ENSG0013961.17'],
  ])('forwards %s unchanged (#41)', async (_label, species, id) => {
    routeVersionAware();
    await runToolContract(ensemblGetHomology, { id, species });
    expect(http.calls[0]?.request.url).toBe(
      `https://rest.ensembl.org/homology/id/${species}/${id}?type=orthologues&sequence=none`,
    );
  });

  it('checks a long ID for a version suffix in linear time (#41)', async () => {
    // An unbroken uppercase run after ENS never reaches the digits, so every start fails.
    http.route({ match: HOMOLOGY, respond: () => Response.json({ data: [] }) });
    const cpuMicros = async (size: number) => {
      const id = `ENS${'A'.repeat(size)}.1`;
      const start = process.threadCpuUsage();
      const result = await runToolContract(ensemblGetHomology, { id });
      const used = process.threadCpuUsage(start);
      expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });
      return used.user + used.system;
    };
    await cpuMicros(5_000); // warm-up
    const small = await cpuMicros(5_000);
    const large = await cpuMicros(320_000);
    // 64x the input: linear stays near 64x, quadratic would be ~4096x.
    expect(large / Math.max(small, 1)).toBeLessThan(256);
    expect(large).toBeLessThan(250_000);
  });

  it('keeps an empty success with its notice for a known gene with no homologs (#40)', async () => {
    http.route({
      match: HOMOLOGY,
      respond: () => Response.json({ data: [{ id: 'ENSG00000139618', homologies: [] }] }),
    });
    const result = await runToolContract(ensemblGetHomology, {
      id: 'ENSG00000139618',
      target_species: 'saccharomyces_cerevisiae',
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      homologs: [],
      totalCount: 0,
      queryId: 'ENSG00000139618',
      querySpecies: 'homo_sapiens',
      queryType: 'orthologues',
      notice:
        'No orthologues found for "ENSG00000139618" in homo_sapiens targeting ' +
        'saccharomyces_cerevisiae. Try type=all or remove the target_species filter.',
    });
    const { notice } = result.structuredContent as { notice: string };
    const lines = contentText(result).split('\n');
    expect(lines).toContain('No homologs found.');
    expect(lines).toContain(`> ${escapeMarkdownInline(notice)}`);
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/homology/id/homo_sapiens/ENSG00000139618?type=orthologues&sequence=none&target_species=saccharomyces_cerevisiae',
    );
  });

  it('suggests only type=all for no homologs when no target_species was set', async () => {
    http.route({
      match: HOMOLOGY,
      respond: () => Response.json({ data: [{ id: 'ENSG00000139618', homologies: [] }] }),
    });
    const result = await runToolContract(ensemblGetHomology, { id: 'ENSG00000139618' });

    expect(result.structuredContent).toMatchObject({
      homologs: [],
      notice: 'No orthologues found for "ENSG00000139618" in homo_sapiens. Try type=all.',
    });
    expect(contentText(result)).not.toContain('target_species');
  });

  /** Upstream URLs of the homology requests the call sent, in order. */
  const homologyUrls = () =>
    http.calls
      .map((call) => new URL(call.request.url))
      .filter((url) => url.origin === 'https://rest.ensembl.org')
      .filter((url) => url.pathname.startsWith('/homology/'))
      .map(String);
  const membershipReads = () =>
    http.calls.filter(
      (call) => new URL(call.request.url).pathname === '/info/compara/species_sets/PROTEIN_TREES',
    ).length;

  it('sends one homology request when the target is in the source species’ comparison (#55)', async () => {
    http.route({
      match: HOMOLOGY,
      respond: () =>
        Response.json({
          data: [
            {
              id: TP53_ID,
              homologies: [
                {
                  type: 'ortholog_one2many',
                  taxonomy_level: 'Bilateria',
                  target: { id: 'FBgn0039044', species: 'drosophila_melanogaster' },
                },
              ],
            },
          ],
        }),
    });
    for (const args of [
      { id: TP53_ID, target_species: 'drosophila_melanogaster' },
      { id: TP53_ID },
    ]) {
      const result = await runToolContract(ensemblGetHomology, args);
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        homologs: [{ targetId: 'FBgn0039044', taxonomyLevel: 'Bilateria' }],
      });
      expect(String((result.structuredContent as { notice?: string }).notice)).not.toContain(
        'pan-taxonomic',
      );
    }
    expect(homologyUrls()).toEqual([
      `https://rest.ensembl.org/homology/id/homo_sapiens/${TP53_ID}?type=orthologues&sequence=none&target_species=drosophila_melanogaster`,
      `https://rest.ensembl.org/homology/id/homo_sapiens/${TP53_ID}?type=orthologues&sequence=none`,
    ]);
    expect(membershipReads()).toBe(0);
  });

  describe('target outside the source species’ comparison (#55)', () => {
    const FLY_GENE = 'FBgn0039044';
    const HUMAN_TARGETS = ['ENSG00000078900', 'ENSG00000141510', 'ENSG00000073282'];
    const PAN_NOTICE =
      "homo_sapiens is outside the homology comparison Ensembl runs for drosophila_melanogaster, so this answer comes from Ensembl's pan-taxonomic comparison (pan_homology), whose taxonomyLevel can name a broader clade than the two species' last common ancestor.";
    const ensemblUrl = (request: Request) => {
      const url = new URL(request.url);
      return url.origin === 'https://rest.ensembl.org' ? url : undefined;
    };

    beforeEach(() => {
      http.route(
        {
          match: (request) =>
            ensemblUrl(request)?.pathname === '/info/compara/species_sets/PROTEIN_TREES',
          respond: () =>
            Response.json([
              {
                species_set_group: 'collection-default',
                method: 'PROTEIN_TREES',
                species_set: ['drosophila_melanogaster', 'homo_sapiens', 'arabidopsis_thaliana'],
              },
            ]),
        },
        {
          // The source's own comparison misses the target; the pan-taxonomic one answers.
          match: (request) => ensemblUrl(request)?.pathname.startsWith('/homology/') === true,
          respond: (request) => {
            const params = new URL(request.url).searchParams;
            if (params.get('compara') !== 'pan_homology') {
              const target = params.get('target_species');
              return Response.json(
                { error: `Could not find a GenomeDB named '${target}'` },
                { status: 400 },
              );
            }
            // A gene outside the pan-taxonomic trees answers no data.
            if (params.get('target_species') === 'arabidopsis_thaliana') {
              return Response.json({ data: [] });
            }
            return Response.json({
              data: [
                {
                  id: FLY_GENE,
                  homologies: HUMAN_TARGETS.map((id) => ({
                    type: 'ortholog_one2many',
                    taxonomy_level: 'Metazoa',
                    target: { id, species: 'homo_sapiens', perc_id: 14.7583 },
                  })),
                },
              ],
            });
          },
        },
      );
    });

    it.each([
      ['id', { id: FLY_GENE }, `/homology/id/drosophila_melanogaster/${FLY_GENE}`],
      ['symbol', { symbol: 'p53' }, '/homology/symbol/drosophila_melanogaster/p53'],
    ])(
      'answers by %s from the pan-taxonomic comparison with its notice on both surfaces',
      async (_mode, args, path) => {
        const result = await runToolContract(ensemblGetHomology, {
          ...args,
          species: 'drosophila_melanogaster',
          target_species: 'homo_sapiens',
        });

        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          queryId: FLY_GENE,
          querySpecies: 'drosophila_melanogaster',
          totalCount: 3,
          notice: expect.stringMatching(/^homo_sapiens is outside the homology comparison/),
        });
        const { homologs, notice } = result.structuredContent as {
          homologs: Array<{ targetId: string }>;
          notice: string;
        };
        expect(homologs.map((h) => h.targetId)).toEqual(HUMAN_TARGETS);
        expect(notice.startsWith(`${PAN_NOTICE} `)).toBe(true);
        const lines = contentText(result).split('\n');
        expect(lines).toContain('### ENSG00000141510');
        expect(lines).toContain('**Last common ancestor:** Metazoa');
        expect(lines).toContain(`> ${escapeMarkdownInline(notice)}`);
        expect(homologyUrls()).toEqual([
          `https://rest.ensembl.org${path}?type=orthologues&sequence=none&target_species=homo_sapiens`,
          `https://rest.ensembl.org${path}?type=orthologues&sequence=none&target_species=homo_sapiens&compara=pan_homology`,
        ]);
        expect(membershipReads()).toBe(1);
      },
    );

    it('composes the pan-taxonomic notice with the cap guidance', async () => {
      const result = await runToolContract(ensemblGetHomology, {
        id: FLY_GENE,
        species: 'drosophila_melanogaster',
        target_species: 'homo_sapiens',
        max_results: 1,
      });
      expect(result.structuredContent).toMatchObject({ truncated: true, shown: 1, cap: 1 });
      const { notice } = result.structuredContent as { notice: string };
      expect(
        notice.startsWith(
          `${PAN_NOTICE} Showing 1 of 3 homologs from offset 0. Call again with offset 1 (nextOffset) for the next page`,
        ),
      ).toBe(true);
      expect(contentText(result).split('\n')).toContain(`> ${escapeMarkdownInline(notice)}`);
    });

    it('pages the pan-taxonomic answer, composing its notice, the continuation, and missing names (#64)', async () => {
      const result = await runToolContract(ensemblGetHomology, {
        id: FLY_GENE,
        species: 'drosophila_melanogaster',
        target_species: 'homo_sapiens',
        max_results: 1,
        offset: 1,
      });
      expect(result.structuredContent).toMatchObject({
        totalCount: 3,
        nextOffset: 2,
        truncated: true,
        shown: 1,
        cap: 1,
        notice: `${PAN_NOTICE} Showing 1 of 3 homologs from offset 1. Call again with offset 2 (nextOffset) for the next page, or set max_results to 0 for every remaining homolog. Target symbols are unavailable for 1 returned homologs: lookup failed, exhausted its budget, or supplied no name. All homologs are retained; use ensembl_lookup_gene with their targetId to look up missing names.`,
      });
      const { homologs, notice } = result.structuredContent as {
        homologs: Array<{ targetId: string }>;
        notice: string;
      };
      expect(homologs.map((h) => h.targetId)).toEqual([HUMAN_TARGETS[1]]);
      const lines = contentText(result).split('\n');
      expect(lines).toContain('**Next offset:** 2');
      expect(lines).toContain(`> ${escapeMarkdownInline(notice)}`);
      // Paging is local: Ensembl is asked for the whole set, once per comparison.
      expect(homologyUrls()).toEqual([
        `https://rest.ensembl.org/homology/id/drosophila_melanogaster/${FLY_GENE}?type=orthologues&sequence=none&target_species=homo_sapiens`,
        `https://rest.ensembl.org/homology/id/drosophila_melanogaster/${FLY_GENE}?type=orthologues&sequence=none&target_species=homo_sapiens&compara=pan_homology`,
      ]);
    });

    it('composes the pan-taxonomic notice with the past-end notice (#64)', async () => {
      const result = await runToolContract(ensemblGetHomology, {
        id: FLY_GENE,
        species: 'drosophila_melanogaster',
        target_species: 'homo_sapiens',
        offset: 3,
      });
      expect(result.structuredContent).toMatchObject({
        homologs: [],
        totalCount: 3,
        notice: `${PAN_NOTICE} No homologs returned: offset 3 is at or past the end of the 3 matching homologs. Request an offset below 3, or omit offset for the first page.`,
      });
      expect(result.structuredContent).not.toHaveProperty('nextOffset');
    });

    it('answers an empty pan-taxonomic result as no homologs, not as an unknown gene', async () => {
      const result = await runToolContract(ensemblGetHomology, {
        id: FLY_GENE,
        species: 'drosophila_melanogaster',
        target_species: 'arabidopsis_thaliana',
      });

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        homologs: [],
        totalCount: 0,
        queryId: FLY_GENE,
        notice:
          "arabidopsis_thaliana is outside the homology comparison Ensembl runs for drosophila_melanogaster, so this answer comes from Ensembl's pan-taxonomic comparison (pan_homology), whose taxonomyLevel can name a broader clade than the two species' last common ancestor. " +
          `No orthologues found for "${FLY_GENE}" in drosophila_melanogaster targeting arabidopsis_thaliana. Try type=all or remove the target_species filter.`,
      });
    });

    it('fails target_not_compared with its recovery when a species is outside that comparison', async () => {
      const result = await runToolContract(ensemblGetHomology, {
        id: FLY_GENE,
        species: 'drosophila_melanogaster',
        target_species: 'rattus_norvegicus',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: {
            reason: 'target_not_compared',
            recovery: { hint: recovery('target_not_compared') },
          },
        },
      });
      const text = contentText(result);
      expect(text).toContain(
        "Error: rattus_norvegicus is outside the homology comparison Ensembl runs for drosophila_melanogaster, and Ensembl's pan-taxonomic comparison does not list rattus_norvegicus among its species, which it names in Ensembl's internal form (homo_sapiens).",
      );
      expect(text).toContain(`Recovery: ${recovery('target_not_compared')}`);
      expect(text).toContain('(reason target_not_compared');
      expect(homologyUrls()).toHaveLength(1);
      expect(membershipReads()).toBe(1);
    });

    it('still maps an unknown target_species to invalid_species with one request', async () => {
      http.reset();
      rejectWith("Can not find internal name for species 'not_a_species'");
      const result = await runToolContract(ensemblGetHomology, {
        id: FLY_GENE,
        species: 'drosophila_melanogaster',
        target_species: 'not_a_species',
      });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_species' } },
      });
      expect(http.calls).toHaveLength(1);
    });
  });

  it('describes percId and percPos over the target protein’s length (#54)', () => {
    const row = ensemblGetHomology.output.shape.homologs.element.shape;
    for (const field of [row.percId, row.percPos]) {
      expect(field.description).toContain("target protein's length");
      expect(field.description).not.toContain('between the query and target');
    }
    expect(row.percId.description).toContain(
      "identical positions divided by the target protein's length",
    );
    expect(ensemblGetHomology.description).toContain("over the target protein's length");
  });

  it('ranks paralogues by the target-side percId each row shows, not the source side (#99)', async () => {
    /** One /homology/id row as Ensembl sends it with sequence=none. */
    const raw = (id: string, targetPercId: number, sourcePercId: number) => ({
      type: 'other_paralog',
      taxonomy_level: 'Bilateria',
      method_link_type: 'ENSEMBL_PARALOGUES',
      source: { id: EGFR_ID, species: 'homo_sapiens', perc_id: sourcePercId, perc_pos: 30 },
      target: { id, species: 'homo_sapiens', perc_id: targetPercId, perc_pos: 30 },
    });
    http.route({
      match: HOMOLOGY,
      respond: () =>
        Response.json({
          data: [
            {
              id: EGFR_ID,
              homologies: [
                raw(LTK, 18.4028, 13.1405),
                raw(ERBB3, 37.4814, 41.5702),
                raw(ERBB4, 48.0122, 51.9008),
                raw(ERBB2, 48.9243, 50.7438),
              ],
            },
          ],
        }),
    });
    const result = await runToolContract(ensemblGetHomology, { id: EGFR_ID, type: 'paralogues' });

    const { homologs } = result.structuredContent as { homologs: HomologyEntry[] };
    // By the source side, ERBB4 (51.9008) would lead.
    expect(homologs.map((h) => [h.targetId, h.percId])).toEqual([
      [ERBB2, 48.9243],
      [ERBB4, 48.0122],
      [ERBB3, 37.4814],
      [LTK, 18.4028],
    ]);
    const text = contentText(result);
    expect(text.indexOf(`### ${ERBB2}`)).toBeLessThan(text.indexOf(`### ${ERBB4}`));
    expect(homologyUrls()).toEqual([
      `https://rest.ensembl.org/homology/id/homo_sapiens/${EGFR_ID}?type=paralogues&sequence=none`,
    ]);
  });

  it('describes the paralogue ranking and the homology types Ensembl assigns (#99)', () => {
    const { description } = ensemblGetHomology;
    const inputShape = ensemblGetHomology.input.shape;
    const outputShape = ensemblGetHomology.output.shape;
    const typeDescription = outputShape.homologs.element.shape.type.description!;
    for (const type of [
      'ortholog_one2one',
      'ortholog_one2many',
      'ortholog_many2many',
      'within_species_paralog',
      'other_paralog',
      'gene_split',
      'homoeolog_one2one',
      'homoeolog_one2many',
      'homoeolog_many2many',
    ]) {
      expect(typeDescription).toContain(type);
      expect(description).toContain(type);
    }
    expect(inputShape.type.description).toContain('homoeologs');
    for (const text of [description, typeDescription]) {
      expect(text).not.toContain('paralog_many2many');
      expect(text).not.toContain('or similar');
    }
    for (const text of [
      description,
      inputShape.offset.description!,
      outputShape.homologs.description!,
    ]) {
      expect(text).toContain('Paralogues are ranked by percId, highest first');
      expect(text).toContain("orthologues keep Ensembl's order");
      expect(text).not.toContain('closest relatives');
    }
    expect(description).toContain('not a relatedness ranking');
    expect(description).toContain(
      'With type=all, paralogue rows are ranked among themselves and every other row, orthologue or homoeologue, keeps its position.',
    );
  });

  it('classifies a long echoed rejection in linear time', async () => {
    const unit = 'can not find internal name for specie ';
    const cpuMicros = async (size: number) => {
      const error = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      http.route({
        match: HOMOLOGY,
        once: true,
        respond: () => Response.json({ error }, { status: 400 }),
      });
      const start = process.threadCpuUsage();
      const result = await runToolContract(ensemblGetHomology, { id: 'ENSG00000139618' });
      const used = process.threadCpuUsage(start);
      // Unrecognized: a ValidationError with no declared reason.
      expect(result.structuredContent).toMatchObject({ error: { code: -32007 } });
      return used.user + used.system;
    };
    await cpuMicros(5_000); // warm-up
    const small = await cpuMicros(5_000);
    const large = await cpuMicros(320_000);
    // 64x the input: linear stays near 64x, quadratic would be ~4096x.
    expect(large / Math.max(small, 1)).toBeLessThan(256);
    expect(large).toBeLessThan(250_000);
  });

  describe('multi-gene symbol disambiguation and trimmed target_species (#75)', () => {
    const LOOKUP_SYMBOL = /^https:\/\/rest\.ensembl\.org\/lookup\/symbol\//;
    const LOOKUP_ID = 'https://rest.ensembl.org/lookup/id';

    // Captured from live rest.ensembl.org /homology/symbol/homo_sapiens/PKD2
    const prkd2Entry = {
      id: 'ENSG00000105287',
      homologies: [
        {
          type: 'ortholog_one2one',
          taxonomy_level: 'Euarchontoglires',
          target: {
            id: 'ENSMUSG00000041187',
            species: 'mus_musculus',
            protein_id: 'ENSMUSP00000131192',
            perc_id: 95.5429,
            perc_pos: 97.4857,
          },
        },
      ],
    };
    const pkd2Entry = {
      id: 'ENSG00000118762',
      homologies: [
        {
          type: 'ortholog_one2one',
          taxonomy_level: 'Euarchontoglires',
          target: {
            id: 'ENSMUSG00000034462',
            species: 'mus_musculus',
            protein_id: 'ENSMUSP00000084041',
            perc_id: 90.3727,
            perc_pos: 93.9959,
          },
        },
      ],
    };
    // Captured from live rest.ensembl.org /homology/symbol/homo_sapiens/MDR1 (mouse + yeast)
    const tbc1d9Mouse = {
      id: 'ENSG00000109436',
      homologies: [
        {
          type: 'ortholog_one2one',
          taxonomy_level: 'Eutheria',
          target: {
            id: 'ENSMUSG00000031709',
            species: 'mus_musculus',
            protein_id: 'ENSMUSP00000091093',
            perc_id: 96.0443,
            perc_pos: 97.3101,
          },
        },
      ],
    };
    const abcb1Mouse = {
      id: 'ENSG00000085563',
      homologies: [
        {
          type: 'ortholog_one2many',
          taxonomy_level: 'Euarchontoglires',
          target: {
            id: 'ENSMUSG00000040584',
            species: 'mus_musculus',
            protein_id: 'ENSMUSP00000041204',
            perc_id: 87.5392,
            perc_pos: 93.5737,
          },
        },
        {
          type: 'ortholog_one2many',
          taxonomy_level: 'Euarchontoglires',
          target: {
            id: 'ENSMUSG00000028970',
            species: 'mus_musculus',
            protein_id: 'ENSMUSP00000009058',
            perc_id: 80.7994,
            perc_pos: 90.674,
          },
        },
      ],
    };
    const abcb1Yeast = {
      id: 'ENSG00000085563',
      homologies: [
        {
          type: 'ortholog_many2many',
          taxonomy_level: 'Opisthokonta',
          target: {
            id: 'YPL270W',
            species: 'saccharomyces_cerevisiae',
            protein_id: 'YPL270W',
            perc_id: 25.2264,
            perc_pos: 44.3726,
          },
        },
      ],
    };
    const tbc1d9Empty = { id: 'ENSG00000109436', homologies: [] };

    it.each([
      ['PRKD2 first', [prkd2Entry, pkd2Entry]],
      ['PKD2 first', [pkd2Entry, prkd2Entry]],
    ])(
      'resolves PKD2 to ENSG00000118762 in %s order (2 upstream calls before target enrichment)',
      async (_label, data) => {
        http.reset();
        http.route(
          { match: HOMOLOGY, respond: () => Response.json({ data }) },
          {
            match: LOOKUP_SYMBOL,
            respond: () =>
              Response.json({
                id: 'ENSG00000118762',
                display_name: 'PKD2',
                object_type: 'Gene',
                version: 10,
              }),
          },
          {
            match: LOOKUP_ID,
            respond: () =>
              Response.json({
                ENSMUSG00000034462: { id: 'ENSMUSG00000034462', display_name: 'Pkd2' },
              }),
          },
        );
        const result = await runToolContract(ensemblGetHomology, {
          symbol: 'PKD2',
          target_species: 'mus_musculus',
        });
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          queryId: 'ENSG00000118762',
          totalCount: 1,
          homologs: [
            {
              targetId: 'ENSMUSG00000034462',
              targetSymbol: 'Pkd2',
              targetProteinId: 'ENSMUSP00000084041',
              targetSpecies: 'mus_musculus',
              percId: 90.3727,
              percPos: 93.9959,
            },
          ],
        });
        const text = contentText(result);
        expect(text).toContain('## Homologs of ENSG00000118762 (homo_sapiens)');
        expect(text).toContain('### ENSMUSG00000034462');
        expect(text).toContain('**Gene symbol:** Pkd2');
        // 1 homology + 1 /lookup/symbol + 1 target-symbol enrichment
        expect(http.calls.map((c) => new URL(c.request.url).pathname)).toEqual([
          '/homology/symbol/homo_sapiens/PKD2',
          '/lookup/symbol/homo_sapiens/PKD2',
          '/lookup/id',
        ]);
      },
    );

    it.each([
      ['TBC1D9 first (mouse)', [tbc1d9Mouse, abcb1Mouse], 'mus_musculus'],
      ['ABCB1 first (mouse)', [abcb1Mouse, tbc1d9Mouse], 'mus_musculus'],
      [
        'ABCB1 first with empty TBC1D9 (yeast)',
        [abcb1Yeast, tbc1d9Empty],
        'saccharomyces_cerevisiae',
      ],
    ])(
      'fails ambiguous_symbol (-32007) for MDR1 in %s order with sorted candidates and declared recovery',
      async (_label, data, target) => {
        http.reset();
        http.route(
          { match: HOMOLOGY, respond: () => Response.json({ data }) },
          {
            match: LOOKUP_SYMBOL,
            respond: () =>
              Response.json({ error: 'No valid lookup found for symbol MDR1' }, { status: 400 }),
          },
          {
            match: LOOKUP_ID,
            respond: () =>
              Response.json({
                ENSG00000085563: { id: 'ENSG00000085563', display_name: 'ABCB1' },
                ENSG00000109436: { id: 'ENSG00000109436', display_name: 'TBC1D9' },
              }),
          },
        );
        const result = await runToolContract(ensemblGetHomology, {
          symbol: 'MDR1',
          target_species: target,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: {
              reason: 'ambiguous_symbol',
              candidates: [
                { id: 'ENSG00000085563', displayName: 'ABCB1' },
                { id: 'ENSG00000109436', displayName: 'TBC1D9' },
              ],
              recovery: { hint: recovery('ambiguous_symbol') },
            },
          },
        });
        const text = contentText(result);
        expect(text).toContain('ABCB1 (ENSG00000085563), TBC1D9 (ENSG00000109436)');
        expect(text).toContain(`Recovery: ${recovery('ambiguous_symbol')}`);
        expect(text).toContain('(reason ambiguous_symbol');
        expect(http.calls.map((c) => new URL(c.request.url).pathname)).toEqual([
          '/homology/symbol/homo_sapiens/MDR1',
          '/lookup/symbol/homo_sapiens/MDR1',
          '/lookup/id',
        ]);
      },
    );

    it('degrades candidate names to bare sorted IDs when POST /lookup/id fails', async () => {
      http.reset();
      http.route(
        { match: HOMOLOGY, respond: () => Response.json({ data: [tbc1d9Mouse, abcb1Mouse] }) },
        {
          match: LOOKUP_SYMBOL,
          respond: () =>
            Response.json({ error: 'No valid lookup found for symbol MDR1' }, { status: 400 }),
        },
        {
          match: LOOKUP_ID,
          respond: () => Response.json({ error: 'Service Unavailable' }, { status: 503 }),
        },
      );
      const result = await runToolContract(ensemblGetHomology, {
        symbol: 'MDR1',
        target_species: 'mus_musculus',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: {
            reason: 'ambiguous_symbol',
            candidates: [{ id: 'ENSG00000085563' }, { id: 'ENSG00000109436' }],
            recovery: { hint: recovery('ambiguous_symbol') },
          },
        },
      });
      expect(contentText(result)).toContain('ENSG00000085563, ENSG00000109436');
      expect(http.calls).toHaveLength(3);
    });

    it.each([
      ['HER2', 'ENSG00000141736', 'ENSMUSG00000062312', 'ENSMUSP00000053897'],
      ['GPR172A', 'ENSG00000185803', 'ENSMUSG00000022560', 'ENSMUSP00000023220'],
    ])(
      'makes no disambiguation request for single-gene symbol %s',
      async (symbol, sourceId, targetId, proteinId) => {
        http.reset();
        http.route(
          {
            match: HOMOLOGY,
            respond: () =>
              Response.json({
                data: [
                  {
                    id: sourceId,
                    homologies: [
                      {
                        type: 'ortholog_one2one',
                        taxonomy_level: 'Euarchontoglires',
                        target: { id: targetId, species: 'mus_musculus', protein_id: proteinId },
                      },
                    ],
                  },
                ],
              }),
          },
          { match: LOOKUP_ID, respond: () => Response.json({}) },
        );
        const result = await runToolContract(ensemblGetHomology, {
          symbol,
          target_species: 'mus_musculus',
        });
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({
          queryId: sourceId,
          totalCount: 1,
          homologs: [{ targetId, targetProteinId: proteinId }],
        });
        expect(http.calls.map((c) => new URL(c.request.url).pathname)).toEqual([
          `/homology/symbol/homo_sapiens/${symbol}`,
          '/lookup/id',
        ]);
      },
    );

    it('propagates a non-miss /lookup/symbol outage instead of reporting ambiguous_symbol', async () => {
      vi.useFakeTimers();
      try {
        http.reset();
        http.route(
          { match: HOMOLOGY, respond: () => Response.json({ data: [prkd2Entry, pkd2Entry] }) },
          {
            match: LOOKUP_SYMBOL,
            respond: () => Response.json({ error: 'Service Unavailable' }, { status: 503 }),
          },
        );
        const pending = runToolContract(ensemblGetHomology, {
          symbol: 'PKD2',
          target_species: 'mus_musculus',
        });
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: -32000 },
        });
        expect(
          (result.structuredContent as { error?: { data?: { reason?: string } } }).error?.data
            ?.reason,
        ).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('never lets a symbol containing "not found" hijack ambiguous_symbol into not_found', async () => {
      http.reset();
      http.route(
        { match: HOMOLOGY, respond: () => Response.json({ data: [tbc1d9Mouse, abcb1Mouse] }) },
        {
          match: LOOKUP_SYMBOL,
          respond: () =>
            Response.json({ error: 'No valid lookup found for symbol not found' }, { status: 400 }),
        },
        {
          match: LOOKUP_ID,
          respond: () =>
            Response.json({
              ENSG00000085563: { id: 'ENSG00000085563', display_name: 'ABCB1' },
              ENSG00000109436: { id: 'ENSG00000109436', display_name: 'TBC1D9' },
            }),
        },
      );
      const result = await runToolContract(ensemblGetHomology, {
        symbol: 'not found',
        target_species: 'mus_musculus',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: {
            reason: 'ambiguous_symbol',
            recovery: { hint: recovery('ambiguous_symbol') },
          },
        },
      });
    });

    it('trims target_species in upstream requests and omits whitespace-only target_species', async () => {
      http.reset();
      http.route(
        { match: HOMOLOGY, respond: () => Response.json({ data: [pkd2Entry] }) },
        { match: LOOKUP_ID, respond: () => Response.json({}) },
      );
      await runToolContract(ensemblGetHomology, {
        id: 'ENSG00000118762',
        target_species: ' mus_musculus ',
      });
      await runToolContract(ensemblGetHomology, {
        id: 'ENSG00000118762',
        target_species: '   ',
      });
      expect(homologyUrls()).toEqual([
        'https://rest.ensembl.org/homology/id/homo_sapiens/ENSG00000118762?type=orthologues&sequence=none&target_species=mus_musculus',
        'https://rest.ensembl.org/homology/id/homo_sapiens/ENSG00000118762?type=orthologues&sequence=none',
      ]);
    });

    it('documents ambiguous_symbol and retry by id on the symbol input', () => {
      const desc = ensemblGetHomology.input.shape.symbol.description ?? '';
      expect(desc).toContain('ambiguous_symbol');
      expect(desc).toContain('id');
    });
  });
});
