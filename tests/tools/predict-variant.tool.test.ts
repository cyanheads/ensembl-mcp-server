/**
 * @fileoverview Tests for the ensembl_predict_variant tool.
 * @module tests/tools/predict-variant.tool.test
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensemblPredictVariant } from '@/mcp-server/tools/definitions/predict-variant.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import type { VepRecord } from '@/services/ensembl/normalize-vep.js';
import { MOUSE_ASSEMBLY } from '../helpers/mouse-assembly.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const mockPredictVariantHgvs = vi.fn();
const mockPredictVariantRegion = vi.fn();
const mockPredictVariantId = vi.fn();
const mockCheckMitochondrionAlias = vi.fn();
const mockGetRegionInfo = vi.fn();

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
            predictVariantHgvs: mockPredictVariantHgvs,
            predictVariantRegion: mockPredictVariantRegion,
            predictVariantId: mockPredictVariantId,
            checkMitochondrionAlias: mockCheckMitochondrionAlias,
            getRegionInfo: mockGetRegionInfo,
          },
  };
});

const missenseResult: VepRecord = {
  input: 'ENST00000380152.8:c.2T>A',
  chromosome: '13',
  start: 32316462,
  end: 32316462,
  assemblyName: 'GRCh38',
  mostSevereConsequence: 'missense_variant',
  transcriptConsequences: [
    {
      transcriptId: 'ENST00000380152',
      geneId: 'ENSG00000139618',
      geneSymbol: 'BRCA2',
      consequenceTerms: ['missense_variant'],
      impact: 'MODERATE',
      biotype: 'protein_coding',
      hgvsc: 'ENST00000380152.8:c.2T>A',
      hgvsp: 'ENSP00000369497.3:p.Met1Thr',
      aminoAcids: 'M/T',
      sift: { prediction: 'deleterious', score: 0.01 },
      polyphen: { prediction: 'probably_damaging', score: 0.998 },
    },
  ],
  colocatedVariants: [
    {
      id: 'rs1799950',
      alleleString: 'T/A',
      clinicalSignificance: ['pathogenic'],
      pubmed: [12345678],
    },
  ],
};

const regionResult: VepRecord = {
  input: '1:65568:65568:1/T',
  chromosome: '1',
  start: 65568,
  end: 65568,
  mostSevereConsequence: 'synonymous_variant',
  transcriptConsequences: [
    {
      transcriptId: 'ENST00000641515',
      geneId: 'ENSG00000186092',
      geneSymbol: 'OR4F5',
      consequenceTerms: ['synonymous_variant'],
      impact: 'LOW',
    },
  ],
  colocatedVariants: [],
};

// Mirrors the live /vep/homo_sapiens/id/rs334 response shape (HBB / missense / MODERATE).
const rsIdResult: VepRecord = {
  input: 'rs334',
  chromosome: '11',
  start: 5227002,
  end: 5227002,
  assemblyName: 'GRCh38',
  mostSevereConsequence: 'missense_variant',
  transcriptConsequences: [
    {
      transcriptId: 'ENST00000335295',
      geneId: 'ENSG00000244734',
      geneSymbol: 'HBB',
      consequenceTerms: ['missense_variant'],
      impact: 'MODERATE',
      biotype: 'protein_coding',
      aminoAcids: 'E/V',
    },
  ],
  colocatedVariants: [{ id: 'rs334', alleleString: 'T/A' }],
};

// High-cardinality record mirroring the rs334 field-test evidence: 66 transcript
// consequences and one colocated variant carrying 119 PubMed IDs (issue #15).
const highCardinalityResult: VepRecord = {
  input: 'rs334',
  chromosome: '11',
  start: 5227002,
  end: 5227002,
  assemblyName: 'GRCh38',
  mostSevereConsequence: 'missense_variant',
  transcriptConsequences: Array.from({ length: 66 }, (_, i) => ({
    transcriptId: `ENST00000${300000 + i}`,
    geneId: 'ENSG00000244734',
    geneSymbol: 'HBB',
    consequenceTerms: ['missense_variant'],
    impact: 'MODERATE',
  })),
  colocatedVariants: [
    {
      id: 'rs334',
      alleleString: 'T/A',
      pubmed: Array.from({ length: 119 }, (_, i) => 1000 + i),
    },
  ],
};

describe('ensemblPredictVariant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('processes HGVS notation via predictVariantHgvs', async () => {
    mockPredictVariantHgvs.mockResolvedValueOnce([missenseResult]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({
      variant: 'ENST00000380152.8:c.2T>A',
    });
    const result = await ensemblPredictVariant.handler(input, ctx);
    expect(result.results).toHaveLength(1);
    expect(result.totalCount).toBe(1);
    expect(result.results[0]!.mostSevereConsequence).toBe('missense_variant');
  });

  it('processes region+allele format via predictVariantRegion', async () => {
    mockPredictVariantRegion.mockResolvedValueOnce([regionResult]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({
      variant: '1:65568:65568:1/T',
    });
    const result = await ensemblPredictVariant.handler(input, ctx);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.mostSevereConsequence).toBe('synonymous_variant');
    expect(mockPredictVariantRegion).toHaveBeenCalledWith(
      '1',
      65568,
      65568,
      1,
      'T',
      'homo_sapiens',
      expect.anything(),
    );
  });

  it('routes a dbSNP rsID to predictVariantId (issue #11)', async () => {
    mockPredictVariantId.mockResolvedValueOnce([rsIdResult]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({ variant: 'rs334' });
    const result = await ensemblPredictVariant.handler(input, ctx);
    expect(mockPredictVariantId).toHaveBeenCalledWith('rs334', 'homo_sapiens', expect.anything());
    // An rsID must not be misrouted to the HGVS or region endpoints.
    expect(mockPredictVariantHgvs).not.toHaveBeenCalled();
    expect(mockPredictVariantRegion).not.toHaveBeenCalled();
    expect(result.results).toHaveLength(1);
    const tc = result.results[0]!.transcriptConsequences[0]!;
    expect(tc.geneSymbol).toBe('HBB');
    expect(tc.consequenceTerms).toContain('missense_variant');
    expect(tc.impact).toBe('MODERATE');
  });

  it('routes uppercase RS-prefixed identifiers to predictVariantId (issue #11)', async () => {
    mockPredictVariantId.mockResolvedValueOnce([rsIdResult]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({ variant: 'RS334' });
    await ensemblPredictVariant.handler(input, ctx);
    expect(mockPredictVariantId).toHaveBeenCalledWith('RS334', 'homo_sapiens', expect.anything());
  });

  it('keeps HGVS input on the HGVS endpoint, not the rsID endpoint (issue #11 routing)', async () => {
    mockPredictVariantHgvs.mockResolvedValueOnce([missenseResult]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    await ensemblPredictVariant.handler(
      ensemblPredictVariant.input.parse({ variant: 'ENST00000380152.8:c.2T>A' }),
      ctx,
    );
    expect(mockPredictVariantHgvs).toHaveBeenCalledTimes(1);
    expect(mockPredictVariantId).not.toHaveBeenCalled();
  });

  it('throws not_found for an unknown rsID naming the species (issues #11, #84)', async () => {
    mockPredictVariantId.mockRejectedValueOnce(
      new Error("No variant found with ID 'rs99999999999'"),
    );
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({ variant: 'rs99999999999' });
    await expect(ensemblPredictVariant.handler(input, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('not found in dbSNP for homo_sapiens'),
      data: { reason: 'not_found' },
    });

    mockPredictVariantId.mockRejectedValueOnce(
      new Error("No variant found with ID 'rs99999999999'"),
    );
    const mouseResult = await runToolContract(ensemblPredictVariant, {
      variant: 'rs99999999999',
      species: 'mus_musculus',
    });
    expect(mouseResult.isError).toBe(true);
    expect(mouseResult.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('not found in dbSNP for mus_musculus'),
        data: { reason: 'not_found' },
      },
    });
    const text = (mouseResult.content ?? [])
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain('not found in dbSNP for mus_musculus');
  });

  it('defaults species to homo_sapiens', () => {
    const input = ensemblPredictVariant.input.parse({ variant: '13:g.32316462T>A' });
    expect(input.species).toBe('homo_sapiens');
  });

  it('throws invalid_notation on malformed HGVS', async () => {
    mockPredictVariantHgvs.mockRejectedValueOnce(
      new Error('invalid HGVS notation malformed input'),
    );
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({
      variant: 'ENST00000380152.8:c.BAD_NOTATION',
    });
    await expect(ensemblPredictVariant.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_notation' },
    });
  });

  it('throws not_found when variant position is outside known regions', async () => {
    mockPredictVariantHgvs.mockRejectedValueOnce(new Error('not found outside annotated region'));
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({ variant: '99:g.1T>A' });
    await expect(ensemblPredictVariant.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('returns empty results when VEP returns nothing', async () => {
    mockPredictVariantHgvs.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    const input = ensemblPredictVariant.input.parse({ variant: '1:g.1A>T' });
    const result = await ensemblPredictVariant.handler(input, ctx);
    expect(result.totalCount).toBe(0);
    expect(result.results).toHaveLength(0);
  });

  it('formats VEP result with consequence, impact, SIFT, PolyPhen, and colocated variants', () => {
    const output = { querySpecies: 'homo_sapiens', results: [missenseResult], totalCount: 1 };
    const blocks = ensemblPredictVariant.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('missense_variant');
    expect(text).toContain('MODERATE');
    expect(text).toContain('BRCA2');
    expect(text).toContain('ENSG00000139618');
    expect(text).toContain('rs1799950');
    expect(text).toContain('pathogenic');
    expect(text).toContain('SIFT');
    expect(text).toContain('PolyPhen');
    expect(text).toContain('12345678');
  });

  it('formats empty VEP results gracefully', () => {
    const blocks = ensemblPredictVariant.format!({
      querySpecies: 'homo_sapiens',
      results: [],
      totalCount: 0,
    });
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('No VEP results');
  });

  it('formats region+allele result', () => {
    const output = { querySpecies: 'homo_sapiens', results: [regionResult], totalCount: 1 };
    const blocks = ensemblPredictVariant.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('synonymous_variant');
    expect(text).toContain('OR4F5');
  });

  it('formats sparse VEP result (minimal fields) without crash', () => {
    const sparseResult: VepRecord = {
      transcriptConsequences: [],
      colocatedVariants: [],
    };
    const blocks = ensemblPredictVariant.format!({
      querySpecies: 'homo_sapiens',
      results: [sparseResult],
      totalCount: 1,
    });
    expect(blocks[0]!.type).toBe('text');
  });

  describe('result shaping (issue #15)', () => {
    it('caps transcript consequences to the default (10) and reports the true total', async () => {
      mockPredictVariantId.mockResolvedValueOnce([highCardinalityResult]);
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
      const input = ensemblPredictVariant.input.parse({ variant: 'rs334' });
      const result = await ensemblPredictVariant.handler(input, ctx);
      expect(result.results[0]!.transcriptConsequences).toHaveLength(10);
      expect(result.results[0]!.transcriptConsequencesTotal).toBe(66);
    });

    it('returns every transcript consequence when max_transcript_consequences is 0', async () => {
      mockPredictVariantId.mockResolvedValueOnce([highCardinalityResult]);
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
      const input = ensemblPredictVariant.input.parse({
        variant: 'rs334',
        max_transcript_consequences: 0,
      });
      const result = await ensemblPredictVariant.handler(input, ctx);
      expect(result.results[0]!.transcriptConsequences).toHaveLength(66);
      expect(result.results[0]!.transcriptConsequencesTotal).toBe(66);
    });

    it('caps colocated PubMed IDs to the default (10) and reports the true pubmedTotal', async () => {
      mockPredictVariantId.mockResolvedValueOnce([highCardinalityResult]);
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
      const input = ensemblPredictVariant.input.parse({ variant: 'rs334' });
      const result = await ensemblPredictVariant.handler(input, ctx);
      const cv = result.results[0]!.colocatedVariants[0]!;
      expect(cv.pubmed).toHaveLength(10);
      expect(cv.pubmedTotal).toBe(119);
    });

    it('returns every PubMed ID when include_all_colocated_pubmed is true', async () => {
      mockPredictVariantId.mockResolvedValueOnce([highCardinalityResult]);
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
      const input = ensemblPredictVariant.input.parse({
        variant: 'rs334',
        include_all_colocated_pubmed: true,
      });
      const result = await ensemblPredictVariant.handler(input, ctx);
      expect(result.results[0]!.colocatedVariants[0]!.pubmed).toHaveLength(119);
    });

    it('returns every PubMed ID when max_pubmed_ids_per_variant is 0', async () => {
      mockPredictVariantId.mockResolvedValueOnce([highCardinalityResult]);
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
      const input = ensemblPredictVariant.input.parse({
        variant: 'rs334',
        max_pubmed_ids_per_variant: 0,
      });
      const result = await ensemblPredictVariant.handler(input, ctx);
      expect(result.results[0]!.colocatedVariants[0]!.pubmed).toHaveLength(119);
    });

    it('composes both cap disclosures into a single notice when both trip', async () => {
      mockPredictVariantId.mockResolvedValueOnce([highCardinalityResult]);
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
      const input = ensemblPredictVariant.input.parse({ variant: 'rs334' });
      await ensemblPredictVariant.handler(input, ctx);
      const { notice, truncated, shown, cap } = getEnrichment(ctx) as {
        notice?: string;
        truncated?: boolean;
        shown?: number;
        cap?: number;
      };
      // One notice carries both fragments (ctx.enrich.notice is last-wins).
      expect(notice).toContain('10 of 66 transcript consequences');
      expect(notice).toContain('capped PubMed IDs to 10');
      expect(truncated).toBe(true);
      expect(shown).toBe(10);
      expect(cap).toBe(10);
    });

    it('emits no truncation notice when nothing is capped', async () => {
      mockPredictVariantHgvs.mockResolvedValueOnce([missenseResult]);
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
      const input = ensemblPredictVariant.input.parse({ variant: 'ENST00000380152.8:c.2T>A' });
      await ensemblPredictVariant.handler(input, ctx);
      const { truncated, notice } = getEnrichment(ctx) as {
        truncated?: boolean;
        notice?: string;
      };
      expect(truncated).toBeUndefined();
      expect(notice).toBeUndefined();
    });

    it('renders shown-of-total counts in the text output', () => {
      const output = {
        querySpecies: 'homo_sapiens',
        results: [
          {
            ...highCardinalityResult,
            transcriptConsequences: highCardinalityResult.transcriptConsequences.slice(0, 10),
            transcriptConsequencesTotal: 66,
            colocatedVariants: [
              {
                ...highCardinalityResult.colocatedVariants[0]!,
                pubmed: highCardinalityResult.colocatedVariants[0]!.pubmed!.slice(0, 10),
                pubmedTotal: 119,
              },
            ],
          },
        ],
        totalCount: 1,
      };
      const text = (ensemblPredictVariant.format!(output)[0] as { type: 'text'; text: string })
        .text;
      expect(text).toContain('Transcript consequences (10 of 66)');
      expect(text).toContain('showing 10 of 119');
    });
  });

  it('surfaces the declared recovery hint on a not_found error (issue #16)', async () => {
    mockPredictVariantId.mockRejectedValueOnce(
      new Error("No variant found with ID 'rs99999999999'"),
    );
    const result = await runToolContract(ensemblPredictVariant, { variant: 'rs99999999999' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'not_found',
          recovery: {
            hint: ensemblPredictVariant.errors!.find((e) => e.reason === 'not_found')!.recovery,
          },
        },
      },
    });
  });
});

describe('ensemblPredictVariant blank identifiers (issue #22)', () => {
  const calls = () =>
    mockPredictVariantHgvs.mock.calls.length +
    mockPredictVariantRegion.mock.calls.length +
    mockPredictVariantId.mock.calls.length;

  it.each([
    ['variant', { variant: '' }],
    ['variant', { variant: '   ' }],
    ['species', { variant: 'rs334', species: '\t' }],
    ['species', { variant: 'rs334', species: '  ' }],
  ])('rejects a blank %s as invalid_arguments before any request', async (_field, args) => {
    mockPredictVariantHgvs.mockClear();
    mockPredictVariantRegion.mockClear();
    mockPredictVariantId.mockClear();
    const result = await runToolContract(ensemblPredictVariant, args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32602, data: { reason: 'invalid_arguments' } },
    });
    expect(calls()).toBe(0);
  });

  it('still defaults an omitted species to homo_sapiens', () => {
    expect(ensemblPredictVariant.input.parse({ variant: 'rs334' }).species).toBe('homo_sapiens');
  });
});

describe('ensemblPredictVariant through EnsemblService (issues #34, #37)', () => {
  const VEP = /^https:\/\/rest\.ensembl\.org\/vep\//;
  const ASSEMBLY = /^https:\/\/rest\.ensembl\.org\/info\/assembly\//;
  let http: FetchMockHarness;

  const vepCalls = () => http.calls.filter((c) => VEP.test(c.request.url));
  const allowInRangeAssembly = (length = 200_000_000) =>
    http.route({
      match: ASSEMBLY,
      respond: () => Response.json({ length, assembly_name: 'GRCh38' }),
    });

  beforeEach(() => {
    upstream.real = true;
    // Strict: an unrouted request throws, so an unexpected upstream call fails the test.
    http = createFetchMock();
    http.install();
    initEnsemblService({} as AppConfig, createInMemoryStorage());
  });

  afterEach(() => {
    http.restore();
    upstream.real = false;
  });

  const recovery = (reason: string) =>
    ensemblPredictVariant.errors!.find((e) => e.reason === reason)!.recovery;

  /** Concatenated text of every `content[]` block — what a `content`-only client reads. */
  const contentText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.content ?? [])
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');

  const rejectWith = (error: string) =>
    http.route({ match: VEP, respond: () => Response.json({ error }, { status: 400 }) });

  /** The GET region URL the service builds for `region` (chr:start:end:strand) and `allele`. */
  const regionUrl = (region: string, allele: string) =>
    `https://rest.ensembl.org/vep/homo_sapiens/region/${encodeURIComponent(region)}/${encodeURIComponent(allele)}?hgvs=1&canonical=1&mane=1&vcf_string=1`;

  it.each([
    [
      'an allele that matches the reference',
      '7:140753336:140753336:1/A',
      'request for consequence of [A] matches reference [A]',
      'invalid_notation',
      -32007,
    ],
    [
      'an allele that is not a base or SO term',
      '7:140753336:140753336:1/Z',
      'Allele must be A,T,G,C or SO term [got: Z]',
      'invalid_notation',
      -32007,
    ],
    [
      'a sequence region the assembly lacks',
      '1000:100:100:1/A',
      'No slice found for location 1000',
      'not_found',
      -32001,
    ],
  ])(
    'maps the region+allele rejection of %s to its declared reason',
    async (_label, variant, error, reason, code) => {
      http.route({
        match: ASSEMBLY,
        respond: (req) =>
          req.url.endsWith('/1000')
            ? Response.json({ error: 'No slice found for location 1000' }, { status: 400 })
            : Response.json({ length: 200_000_000, assembly_name: 'GRCh38' }),
      });
      rejectWith(error);
      const result = await runToolContract(ensemblPredictVariant, { variant });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code, data: { reason, recovery: { hint: recovery(reason) } } },
      });
      const text = contentText(result);
      expect(readMarkdownText(text)).toContain(error);
      expect(readMarkdownText(text)).toContain(`Recovery: ${recovery(reason)}`);
      expect(text).toContain(`(reason ${reason})`);
      // A 400 input rejection is answered once, never retried as an outage.
      expect(vepCalls()).toHaveLength(1);
      expect(vepCalls()[0]?.request.url).toBe(
        `https://rest.ensembl.org/vep/homo_sapiens/region/${encodeURIComponent(variant.split('/')[0]!)}/${variant.split('/')[1]}?hgvs=1&canonical=1&mane=1&vcf_string=1`,
      );
    },
  );

  it.each([
    ['region+allele', '7:140753336:140753336:1/T', '/region/'],
    ['HGVS', 'ENST00000380152.8:c.2T>A', '/hgvs/'],
    ['rsID', 'rs334', '/id/'],
  ])('maps an unknown species on the %s path to invalid_species', async (_path, variant, route) => {
    http.route({
      match: ASSEMBLY,
      respond: () =>
        Response.json(
          { error: "Can not find internal name for species 'not_a_species'" },
          { status: 400 },
        ),
    });
    rejectWith("Can not find internal name for species 'not_a_species'");
    const result = await runToolContract(ensemblPredictVariant, {
      variant,
      species: 'not_a_species',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'invalid_species', recovery: { hint: recovery('invalid_species') } },
      },
    });
    expect(recovery('invalid_species')).toContain('ensembl_list_species');
    const text = contentText(result);
    expect(text).toContain('not_a_species');
    expect(text).toContain('(reason invalid_species)');
    expect(vepCalls()).toHaveLength(1);
    expect(vepCalls()[0]?.request.url).toContain(`/vep/not_a_species${route}`);
  });

  it('classifies a long echoed rejection in linear time', async () => {
    allowInRangeAssembly();
    // Fragments of every pattern the region path and the service test, none completed.
    const unit = 'matches referenc allele must b no slice foun internal name for specie ';
    const cpuMicros = async (size: number) => {
      const error = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      http.route({
        match: VEP,
        once: true,
        respond: () => Response.json({ error }, { status: 400 }),
      });
      const start = process.threadCpuUsage();
      const result = await runToolContract(ensemblPredictVariant, {
        variant: '7:140753336:140753336:1/T',
      });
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

  /*
   * HBB at GRCh38 11:5227002 (rs334, HbS), trimmed from live VEP records to the fields
   * read. HBB is on the reverse strand, so transcript and protein HGVS records report
   * strand -1 while every colocated variant reports strand 1.
   */
  const HGMD = {
    id: 'CD830010',
    allele_string: 'HGMD_MUTATION',
    strand: 1,
    start: 5227002,
    end: 5227002,
  };
  const RS334 = {
    id: 'rs334',
    allele_string: 'T/A/C/G',
    strand: 1,
    start: 5227002,
    end: 5227002,
    clin_sig: ['not_provided', 'likely_benign', 'pathogenic', 'other', 'protective'],
    clin_sig_ref_allele: 'T',
    clin_sig_allele: 'A:other;A:pathogenic;G:other;A:protective;A:not_provided;G:likely_benign',
  };
  const RS63749819 = {
    id: 'rs63749819',
    allele_string: 'T/-',
    strand: 1,
    start: 5227002,
    end: 5227002,
    clin_sig: ['pathogenic'],
    clin_sig_ref_allele: 'T',
    clin_sig_allele: ':pathogenic',
  };
  const GLU7VAL = {
    consequence_terms: ['missense_variant'],
    impact: 'MODERATE',
    hgvsc: 'ENST00000335295.4:c.20A>T',
    hgvsp: 'ENSP00000333994.3:p.Glu7Val',
    amino_acids: 'E/V',
    sift_prediction: 'deleterious_low_confidence',
    sift_score: 0,
  };
  const GLU7FS = {
    consequence_terms: ['frameshift_variant'],
    impact: 'HIGH',
    hgvsc: 'ENST00000335295.4:c.20del',
    hgvsp: 'ENSP00000333994.3:p.Glu7GlyfsTer13',
  };
  /** The canonical HBB consequence (strand -1) beside an overlapping lncRNA one (strand 1). */
  const hbbConsequences = (allele: string, hbb: Record<string, unknown>) => [
    {
      transcript_id: 'ENST00000335295',
      gene_id: 'ENSG00000244734',
      gene_symbol: 'HBB',
      variant_allele: allele,
      strand: -1,
      canonical: 1,
      mane_select: 'NM_000518.5',
      biotype: 'protein_coding',
      ...hbb,
    },
    {
      transcript_id: 'ENST00000759072',
      gene_id: 'ENSG00000298932',
      variant_allele: allele,
      strand: 1,
      canonical: 1,
      consequence_terms: ['intron_variant', 'non_coding_transcript_variant'],
      impact: 'MODIFIER',
      biotype: 'lncRNA',
    },
  ];
  const hbbRecord = <const T extends Record<string, unknown>>(fields: T) => ({
    seq_region_name: '11',
    start: 5227002,
    end: 5227002,
    assembly_name: 'GRCh38',
    ...fields,
  });

  type Structured = {
    notice?: string;
    results: (VepRecord & { strand?: number; transcriptConsequencesTotal?: number })[];
  };

  describe('record and colocated strands (issue #61)', () => {
    it.each([
      {
        label: 'transcript HGVS',
        variant: 'ENST00000335295.4:c.20A>T',
        route: '/hgvs/',
        strand: -1,
        colocated: [HGMD, RS334],
        byAllele: {
          A: ['other', 'pathogenic', 'protective', 'not_provided'],
          G: ['other', 'likely_benign'],
        },
        record: hbbRecord({
          input: 'ENST00000335295.4:c.20A>T',
          allele_string: 'A/T',
          strand: -1,
          most_severe_consequence: 'missense_variant',
          transcript_consequences: hbbConsequences('T', GLU7VAL),
          colocated_variants: [HGMD, RS334],
        }),
      },
      {
        label: 'protein HGVS',
        variant: 'ENSP00000333994.3:p.Glu7Val',
        route: '/hgvs/',
        strand: -1,
        colocated: [HGMD, RS334],
        byAllele: {
          A: ['other', 'pathogenic', 'protective', 'not_provided'],
          G: ['other', 'likely_benign'],
        },
        record: hbbRecord({
          input: 'ENSP00000333994.3:p.Glu7Val',
          allele_string: 'A/T',
          strand: -1,
          most_severe_consequence: 'missense_variant',
          transcript_consequences: hbbConsequences('T', GLU7VAL),
          colocated_variants: [HGMD, RS334],
        }),
      },
      {
        label: 'reverse-strand deletion',
        variant: 'ENST00000335295.4:c.20del',
        route: '/hgvs/',
        strand: -1,
        colocated: [HGMD, RS63749819],
        byAllele: { '-': ['pathogenic'] },
        record: hbbRecord({
          input: 'ENST00000335295.4:c.20del',
          allele_string: 'A/-',
          strand: -1,
          most_severe_consequence: 'frameshift_variant',
          transcript_consequences: hbbConsequences('-', GLU7FS),
          colocated_variants: [HGMD, RS63749819],
        }),
      },
      {
        label: 'region',
        variant: '11:5227002:5227002:1/A',
        route: '/region/',
        strand: 1,
        colocated: [HGMD, RS334],
        byAllele: {
          A: ['other', 'pathogenic', 'protective', 'not_provided'],
          G: ['other', 'likely_benign'],
        },
        record: hbbRecord({
          input: '11 5227002 5227002 T/A 1',
          allele_string: 'T/A',
          strand: 1,
          most_severe_consequence: 'missense_variant',
          transcript_consequences: hbbConsequences('A', GLU7VAL),
          colocated_variants: [HGMD, RS334],
        }),
      },
      {
        label: 'rsID',
        variant: 'rs334',
        route: '/id/',
        strand: 1,
        colocated: [HGMD, RS334],
        byAllele: {
          A: ['other', 'pathogenic', 'protective', 'not_provided'],
          G: ['other', 'likely_benign'],
        },
        record: hbbRecord({
          input: 'rs334',
          allele_string: 'T/A/C/G',
          strand: 1,
          most_severe_consequence: 'missense_variant',
          transcript_consequences: hbbConsequences('A', GLU7VAL),
          colocated_variants: [HGMD, RS334],
        }),
      },
    ])(
      'exposes the reported strands for $label input and passes alleles through',
      async ({ variant, route, strand, colocated, byAllele, record }) => {
        if (route === '/region/') allowInRangeAssembly();
        http.route({ match: VEP, respond: () => Response.json([record]) });
        const result = await runToolContract(ensemblPredictVariant, { variant });

        expect(result.isError).toBeUndefined();
        expect(vepCalls()[0]?.request.url).toContain(route);
        const structured = result.structuredContent as Structured;
        const out = structured.results[0]!;
        expect(out).toMatchObject({ strand, alleleString: record.allele_string });
        expect(out.transcriptConsequences.map((tc) => tc.variantAllele)).toEqual(
          record.transcript_consequences.map((tc) => tc.variant_allele),
        );
        expect(out.colocatedVariants.map((cv) => [cv.id, cv.alleleString, cv.strand])).toEqual(
          colocated.map((cv) => [cv.id, cv.allele_string, 1]),
        );

        // Clinical terms stay on the colocated record that annotates them, keyed as Ensembl keys them.
        const clinical = (o: object) => Object.keys(o).filter((key) => /clinical/i.test(key));
        expect(clinical(out)).toEqual([]);
        for (const tc of out.transcriptConsequences) expect(clinical(tc)).toEqual([]);
        expect(out.colocatedVariants.at(-1)?.clinicalSignificanceByAllele).toEqual(byAllele);

        const text = readMarkdownText(contentText(result));
        expect(text).toContain(`Strand: ${strand}`);
        for (const cv of colocated)
          expect(text).toContain(`${cv.id} (${cv.allele_string}, strand 1)`);

        if (strand === -1) {
          const ids = colocated.map((cv) => cv.id).join(', ');
          expect(structured.notice).toBe(
            `Strands differ: ${record.input} (strand -1) vs colocated ${ids} (strand 1). Reverse-complement one side before matching variantAllele or alleleString against a colocated alleleString or clinicalSignificanceByAllele key.`,
          );
          expect(text).toContain(structured.notice);
        } else {
          expect(structured.notice).toBeUndefined();
        }
      },
    );

    it('raises no strand notice for a reverse-strand record without colocated variants', async () => {
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            hbbRecord({
              input: 'ENST00000335295.4:c.19_20delinsTT',
              allele_string: 'GA/TT',
              strand: -1,
              end: 5227003,
              most_severe_consequence: 'missense_variant',
              transcript_consequences: hbbConsequences('TT', {
                consequence_terms: ['missense_variant'],
                hgvsc: 'ENST00000335295.4:c.19_20delinsTT',
                hgvsp: 'ENSP00000333994.3:p.Glu7Leu',
              }),
            }),
          ]),
      });
      const result = await runToolContract(ensemblPredictVariant, {
        variant: 'ENST00000335295.4:c.19_20delinsTT',
      });

      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as Structured;
      expect(structured.results[0]).toMatchObject({ strand: -1, colocatedVariants: [] });
      expect(structured.notice).toBeUndefined();
      expect(readMarkdownText(contentText(result))).toContain('Strand: -1');
    });
  });

  describe('reverse-strand region input (issue #66)', () => {
    /** Answers each URL in `answers`; any other request is a 400 the tool cannot classify. */
    const respondFrom = (answers: Map<string, unknown>) => {
      allowInRangeAssembly();
      http.route({
        match: VEP,
        respond: (request) =>
          answers.has(request.url)
            ? Response.json(answers.get(request.url))
            : Response.json({ error: `unrouted ${request.url}` }, { status: 400 }),
      });
    };

    const resultsOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.structuredContent as Structured).results;

    it('answers 11:5227002:5227002:-1/T exactly as 1/A (HBB p.Glu7Val)', async () => {
      respondFrom(
        new Map<string, unknown>([
          [
            regionUrl('11:5227002:5227002:1', 'A'),
            [
              hbbRecord({
                input: '11 5227002 5227002 T/A 1',
                allele_string: 'T/A',
                strand: 1,
                most_severe_consequence: 'missense_variant',
                transcript_consequences: hbbConsequences('A', GLU7VAL),
                colocated_variants: [HGMD, RS334],
              }),
            ],
          ],
          // What GET makes of strand -1: minus-strand reference, forward-scored allele.
          [
            regionUrl('11:5227002:5227002:-1', 'T'),
            [
              hbbRecord({
                input: '11 5227002 5227002 A/T 1',
                allele_string: 'A/T',
                strand: 1,
                most_severe_consequence: 'synonymous_variant',
                transcript_consequences: hbbConsequences('T', {
                  consequence_terms: ['synonymous_variant'],
                  impact: 'LOW',
                  hgvsp: 'ENSP00000333994.3:p.Glu7=',
                  amino_acids: 'E',
                }),
                colocated_variants: [HGMD],
              }),
            ],
          ],
        ]),
      );

      const reverse = await runToolContract(ensemblPredictVariant, {
        variant: '11:5227002:5227002:-1/T',
      });
      const forward = await runToolContract(ensemblPredictVariant, {
        variant: '11:5227002:5227002:1/A',
      });

      expect(reverse.isError).toBeUndefined();
      expect(resultsOf(reverse)).toEqual(resultsOf(forward));
      expect(resultsOf(reverse)).toMatchObject([
        { mostSevereConsequence: 'missense_variant', colocatedVariants: [{}, { id: 'rs334' }] },
      ]);
      expect(vepCalls().map((call) => call.request.url)).toEqual([
        regionUrl('11:5227002:5227002:1', 'A'),
        regionUrl('11:5227002:5227002:1', 'A'),
      ]);
      const notice = (reverse.structuredContent as Structured).notice;
      expect(notice).toBe(
        'Converted the reverse-strand input to the forward strand before calling Ensembl: sent 11:5227002:5227002:1/A for 11:5227002:5227002:-1/T. Response alleles read on the forward strand.',
      );
      expect(readMarkdownText(contentText(reverse))).toContain(notice);
      expect((forward.structuredContent as Structured).notice).toBeUndefined();
    });

    it.each([
      [
        'a multi-base allele',
        '11:5227002:5227003:-1/TT',
        '11:5227002:5227003:1',
        'AA',
        '11 5227002 5227003 TC/AA 1',
        'TC/AA',
      ],
      [
        'an insertion',
        '11:5227003:5227002:-1/C',
        '11:5227003:5227002:1',
        'G',
        '11 5227003 5227002 -/G 1',
        '-/G',
      ],
      [
        'a deletion',
        '11:5227002:5227002:-1/-',
        '11:5227002:5227002:1',
        '-',
        '11 5227002 5227002 T/- 1',
        'T/-',
      ],
      [
        'a structural-variant duplication',
        '11:5227000:5228000:-1/DUP',
        '11:5227000:5228000:1',
        'DUP',
        '11 5227000 5228000 DUP 1',
        'duplication',
      ],
      [
        'a structural-variant deletion',
        '11:5227000:5228000:-1/DEL',
        '11:5227000:5228000:1',
        'DEL',
        '11 5227000 5228000 DEL 1',
        'deletion',
      ],
      [
        'a lowercase allele',
        '11:5227002:5227002:-1/t',
        '11:5227002:5227002:1',
        'A',
        '11 5227002 5227002 T/A 1',
        'T/A',
      ],
      [
        'a mixed-case multi-base allele',
        '11:5227002:5227004:-1/aAt',
        '11:5227002:5227004:1',
        'ATT',
        '11 5227002 5227004 TCA/ATT 1',
        'TCA/ATT',
      ],
    ])(
      'sends %s as its forward-strand equivalent',
      async (_label, variant, region, allele, echo, alleleString) => {
        respondFrom(
          new Map([
            [
              regionUrl(region, allele),
              [hbbRecord({ input: echo, allele_string: alleleString, strand: 1 })],
            ],
          ]),
        );
        const reverse = await runToolContract(ensemblPredictVariant, { variant });
        const forward = await runToolContract(ensemblPredictVariant, {
          variant: `${region}/${allele}`,
        });

        expect(reverse.isError).toBeUndefined();
        expect(vepCalls()[0]?.request.url).toBe(regionUrl(region, allele));
        expect(resultsOf(reverse)).toEqual(resultsOf(forward));
        expect(resultsOf(reverse)).toMatchObject([{ alleleString, strand: 1 }]);
        expect((reverse.structuredContent as Structured).notice).toContain(
          `sent ${region}/${allele} for ${variant}.`,
        );
      },
    );

    it.each([
      ['11:5227002:5227002:1/a', '11:5227002:5227002:1', 'a'],
      ['11:5227002:5227003:1/AA', '11:5227002:5227003:1', 'AA'],
      ['11:5227000:5228000:1/DUP', '11:5227000:5228000:1', 'DUP'],
    ])('sends strand-1 input %s unchanged, with no notice', async (variant, region, allele) => {
      respondFrom(new Map([[regionUrl(region, allele), [hbbRecord({ strand: 1 })]]]));
      const result = await runToolContract(ensemblPredictVariant, { variant });

      expect(result.isError).toBeUndefined();
      expect(vepCalls().map((call) => call.request.url)).toEqual([regionUrl(region, allele)]);
      expect((result.structuredContent as Structured).notice).toBeUndefined();
    });

    it('names the forward request when the forward allele matches the reference', async () => {
      allowInRangeAssembly();
      http.route({
        match: VEP,
        respond: (request) =>
          Response.json(
            {
              error:
                request.url === regionUrl('11:5227002:5227002:1', 'T')
                  ? 'request for consequence of [T] matches reference [T]'
                  : `unrouted ${request.url}`,
            },
            { status: 400 },
          ),
      });
      const result = await runToolContract(ensemblPredictVariant, {
        variant: '11:5227002:5227002:-1/A',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_notation', recovery: { hint: recovery('invalid_notation') } },
        },
      });
      const message = (result.structuredContent as { error: { message: string } }).error.message;
      expect(message).toContain(
        'Invalid region+allele notation "11:5227002:5227002:-1/A" (sent as 11:5227002:5227002:1/T): request for consequence of [T] matches reference [T]',
      );
      expect(readMarkdownText(contentText(result))).toContain('(sent as 11:5227002:5227002:1/T)');
      expect(vepCalls().map((call) => call.request.url)).toEqual([
        regionUrl('11:5227002:5227002:1', 'T'),
      ]);
    });
  });

  describe('dash-range region spelling, optional strand, and local validation (issue #71)', () => {
    const hgvsUrl = (notation: string) =>
      `https://rest.ensembl.org/vep/homo_sapiens/hgvs/${encodeURIComponent(notation)}?hgvs=1&canonical=1&mane=1&vcf_string=1`;

    it.each([
      ['dash-range forward', '11:5227002-5227002:1/A', '11:5227002:5227002:1', 'A'],
      ['colon-range forward', '11:5227002:5227002:1/A', '11:5227002:5227002:1', 'A'],
      ['dash-range omitted strand', '11:5227002-5227002/A', '11:5227002:5227002:1', 'A'],
      ['colon-range omitted strand', '11:5227002:5227002/A', '11:5227002:5227002:1', 'A'],
      ['chr-prefixed dash-range', 'chr11:5227002-5227002:1/A', 'chr11:5227002:5227002:1', 'A'],
      [
        'lowercase allele preserved on dash strand 1',
        '11:5227002-5227002:1/a',
        '11:5227002:5227002:1',
        'a',
      ],
      [
        'lowercase allele preserved on omitted strand',
        '11:5227002-5227002/a',
        '11:5227002:5227002:1',
        'a',
      ],
      ['dash insertion (start === end + 1)', '11:5227003-5227002:1/A', '11:5227003:5227002:1', 'A'],
      ['dash insertion omitted strand', '11:5227003-5227002/A', '11:5227003:5227002:1', 'A'],
      ['dash multi-base deletion', '11:5227002-5227004:1/-', '11:5227002:5227004:1', '-'],
      ['mitochondrial chromosome', 'MT:100-100:1/C', 'MT:100:100:1', 'C'],
      ['dotted contig name', 'KI270728.1:100-100:1/A', 'KI270728.1:100:100:1', 'A'],
      [
        'underscored contig name',
        'CHR_HSCHR6_MHC_APD_CTG1:100-100:1/A',
        'CHR_HSCHR6_MHC_APD_CTG1:100:100:1',
        'A',
      ],
      ['hyphenated contig name', 'HLA-A-CTG1:100-200:1/A', 'HLA-A-CTG1:100:200:1', 'A'],
    ])(
      'routes %s (%s) to /region/ with no notice',
      async (_label, variant, expectedRegion, expectedAllele) => {
        const record = hbbRecord({
          input: '11 5227002 5227002 T/A 1',
          allele_string: 'T/A',
          strand: 1,
          most_severe_consequence: 'missense_variant',
          transcript_consequences: hbbConsequences('A', GLU7VAL),
          colocated_variants: [HGMD, RS334],
        });
        allowInRangeAssembly();
        http.route({ match: VEP, respond: () => Response.json([record]) });

        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBeUndefined();
        expect(vepCalls().map((c) => c.request.url)).toEqual([
          regionUrl(expectedRegion, expectedAllele),
        ]);
        const structured = result.structuredContent as Structured;
        expect(structured.results).toHaveLength(1);
        expect(structured.results[0]!.mostSevereConsequence).toBe('missense_variant');
        expect(structured.notice).toBeUndefined();
        expect(readMarkdownText(contentText(result))).toContain('missense_variant');
      },
    );

    it.each([
      ['dash reverse-strand SNV', '11:5227002-5227002:-1/T', '11:5227002:5227002:1', 'A'],
      ['dash reverse-strand insertion', '11:5227003-5227002:-1/T', '11:5227003:5227002:1', 'A'],
      ['dash reverse-strand deletion', '11:5227002-5227004:-1/-', '11:5227002:5227004:1', '-'],
      ['dash reverse-strand SV term', '11:5227000-5228000:-1/DUP', '11:5227000:5228000:1', 'DUP'],
    ])(
      'normalizes %s (%s) to forward strand with notice',
      async (_label, variant, expectedRegion, expectedAllele) => {
        allowInRangeAssembly();
        http.route({
          match: VEP,
          respond: () => Response.json([hbbRecord({ allele_string: 'T/A', strand: 1 })]),
        });
        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBeUndefined();
        expect(vepCalls().map((c) => c.request.url)).toEqual([
          regionUrl(expectedRegion, expectedAllele),
        ]);
        const expectedNotice = `Converted the reverse-strand input to the forward strand before calling Ensembl: sent ${expectedRegion}/${expectedAllele} for ${variant}. Response alleles read on the forward strand.`;
        expect((result.structuredContent as Structured).notice).toBe(expectedNotice);
        expect(readMarkdownText(contentText(result))).toContain(expectedNotice);
      },
    );

    it('returns empty-result notice on both surfaces for an empty dash-range response', async () => {
      allowInRangeAssembly();
      http.route({ match: VEP, respond: () => Response.json([]) });
      const result = await runToolContract(ensemblPredictVariant, {
        variant: '11:5227002-5227002/A',
      });
      expect(result.isError).toBeUndefined();
      expect(vepCalls()).toHaveLength(1);
      const structured = result.structuredContent as Structured & { totalCount: number };
      expect(structured.totalCount).toBe(0);
      expect(structured.notice).toContain('No VEP results for "11:5227002-5227002/A"');
      expect(readMarkdownText(contentText(result))).toContain('No VEP results returned');
    });

    it.each([
      ['dash reversed range (start > end + 1)', '11:5227010-5227002:1/A'],
      ['colon reversed range (start > end + 1)', '11:5227010:5227002:1/A'],
      ['dash reversed range without strand', '11:5227010-5227002/A'],
      ['colon reversed range without strand', '11:5227010:5227002/A'],
      ['dash zero start', '11:0-5227002:1/A'],
      ['colon zero start', '11:0:5227002:1/A'],
      ['dash zero end', '11:1-0:1/A'],
      ['colon zero end', '11:1:0:1/A'],
      ['dash negative start', '11:-5-10:1/A'],
      ['dash negative end', '11:5--10:1/A'],
      ['colon negative start', '11:-5:10:1/A'],
      ['colon negative end', '11:5:-10:1/A'],
      ['unsafe integer bound', '11:9007199254740992-9007199254740992:1/A'],
      ['dash non-numeric start', '11:abc-5227002:1/A'],
      ['colon non-numeric start', '11:abc:5227002:1/A'],
      ['dash non-numeric end', '11:5227002-abc:1/A'],
      ['colon non-numeric end', '11:5227002:abc:1/A'],
      ['dash invalid strand 2', '11:5227002-5227002:2/A'],
      ['colon invalid strand 2', '11:5227002:5227002:2/A'],
      ['dash invalid strand +1', '11:5227002-5227002:+1/A'],
      ['dash invalid strand 0', '11:5227002-5227002:0/A'],
      ['dash empty strand', '11:5227002-5227002:/A'],
      ['dash empty allele with strand', '11:5227002-5227002:1/'],
      ['colon empty allele with strand', '11:5227002:5227002:1/'],
      ['dash empty allele without strand', '11:5227002-5227002/'],
      ['colon empty allele without strand', '11:5227002:5227002/'],
      ['missing chromosome on dash form', ':5227002-5227002:1/A'],
      ['extra colon segments before slash', '11:5227002:5227002:1:2/A'],
    ])(
      'rejects %s (%s) locally as invalid_notation with 0 upstream requests',
      async (_label, variant) => {
        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBe(true);
        expect(http.calls).toHaveLength(0);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: {
              reason: 'invalid_notation',
              recovery: { hint: recovery('invalid_notation') },
            },
          },
        });
        const message = (result.structuredContent as { error: { message: string } }).error.message;
        expect(message).toContain('chr:start-end[:strand]/allele');
        expect(message).toContain('chr:start:end[:strand]/allele');
        const text = contentText(result);
        expect(readMarkdownText(text)).toContain('chr:start-end[:strand]/allele');
        expect(readMarkdownText(text)).toContain(`Recovery: ${recovery('invalid_notation')}`);
        expect(text).toContain('(reason invalid_notation)');
      },
    );

    it.each([
      'ENST00000380152.8:c.2T>A',
      'ENST00000380152.8:c.100-5A>G',
      '13:g.32316462T>A',
      '13:g.32316462-32316465del',
      'ENSP00000333994.3:p.Glu7Val',
      'ENSP00000333994.3:p.Glu7-Val8del',
      'NR_000001.1:n.10-20del',
      'NC_012920.1:m.10-20del',
      'ENST00000380152.8:r.10-20del',
      'ENST123:c.junk',
    ])('never captures HGVS notation %s on the region route', async (variant) => {
      http.route({
        match: VEP,
        respond: () => Response.json([hbbRecord({ input: variant, strand: 1 })]),
      });
      const result = await runToolContract(ensemblPredictVariant, { variant });
      expect(result.isError).toBeUndefined();
      expect(http.calls.map((c) => c.request.url)).toEqual([hgvsUrl(variant)]);
    });

    it('distinguishes region alleles from explicit REF/ALT and SPDI in the input guidance', () => {
      const { variant, species } = ensemblPredictVariant.input.shape;
      expect(variant.description).toContain('start <= end + 1');
      expect(variant.description).toContain('DUP');
      expect(variant.description).toContain('MtDNA');
      expect(variant.description).toContain('mitochondrion_genome');
      expect(variant.description).toContain('chr prefix');
      expect(variant.description).toContain('REF/ALT and SPDI');
      expect(species.description).toContain('non-human');
      expect(ensemblPredictVariant.description).toContain('transcript version');
    });

    it('documents both region spellings and default strand across tool, input, and recovery descriptions', () => {
      expect(ensemblPredictVariant.description).toContain('chr:start-end[:strand]/allele');
      expect(ensemblPredictVariant.description).toContain('chr:start:end[:strand]/allele');
      expect(ensemblPredictVariant.input.shape.variant.description).toContain(
        'chr:start-end[:strand]/allele',
      );
      expect(ensemblPredictVariant.input.shape.variant.description).toContain(
        'chr:start:end[:strand]/allele',
      );
      const invalidRecovery = recovery('invalid_notation');
      expect(invalidRecovery).toContain('chr:start-end[:strand]/allele');
      expect(invalidRecovery).toContain('chr:start:end[:strand]/allele');
    });
  });

  describe('single alternate allele and slash rejection (issue #80)', () => {
    it.each([
      ['colon range two alleles', '11:5227002:5227002/A/G'],
      ['dash range trailing invalid allele', '11:5227002-5227002/A/ZZ'],
      ['dash range trailing empty slash', '11:5227002-5227002/A/'],
      ['dash range double slash', '11:5227002-5227002/A//G'],
      ['dash range forward REF/ALT', '11:5227002-5227002:1/T/A'],
      ['dash range reverse slash alleles', '11:5227002-5227002:-1/T/C'],
      ['colon range reverse slash alleles', '11:5227002:5227002:-1/T/C'],
      ['HGVS transcript slash', 'ENST00000380152.8:c.2T>A/G'],
      ['HGVS transcript dash+slash', 'ENST00000380152.8:c.100-5A>G/T'],
      ['HGVS transcript mosaic double slash', 'ENST00000380152.8:c.[2T>A//2T>C]'],
      ['HGVS genomic slash', '13:g.32316462T>A/G'],
      ['HGVS genomic del slash', '13:g.32316462-32316465del/A'],
      ['HGVS protein del slash', 'ENSP00000333994.3:p.Glu7-Val8del/A'],
      ['HGVS non-coding slash', 'NR_000001.1:n.10-20del/A'],
      ['HGVS mitochondrial slash', 'NC_012920.1:m.10-20del/A'],
      ['HGVS RNA slash', 'ENST00000380152.8:r.10-20del/A'],
      ['rsID slash', 'rs334/G'],
      ['bare chr:pos/allele without range', '11:5227002/A'],
    ])(
      'rejects %s (%s) locally as invalid_notation with 0 upstream requests',
      async (_label, variant) => {
        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBe(true);
        expect(http.calls).toHaveLength(0);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: {
              reason: 'invalid_notation',
              recovery: { hint: recovery('invalid_notation') },
            },
          },
        });
        const message = (result.structuredContent as { error: { message: string } }).error.message;
        expect(message).toContain('one call per alternate allele');
        expect(message).toContain('REF/ALT');
        const text = readMarkdownText(contentText(result));
        expect(text).toContain('one call per alternate allele');
        expect(text).toContain('REF/ALT');
      },
    );
  });

  describe('mitochondrial alias check on region+allele input (issue #78)', () => {
    const ASSEMBLY_INFO = /^https:\/\/rest\.ensembl\.org\/info\/assembly\//;

    it.each([
      ['chrM:100-100/T', 'chrM', 'MT:100-100/T'],
      ['chrM:100:100/T', 'chrM', 'MT:100:100/T'],
      ['M:100-100/T', 'M', 'MT:100-100/T'],
      ['chrM:100-100:-1/A', 'chrM', 'MT:100-100:-1/A'],
      ['m:100-100/T', 'm', 'MT:100-100/T'],
    ])(
      'rejects human %s as invalid_notation naming %s -> %s with 0 VEP requests',
      async (variant, chr, suggested) => {
        http.route({
          match: `https://rest.ensembl.org/info/assembly/homo_sapiens/${chr}?synonyms=1`,
          respond: () =>
            Response.json({
              assembly_name: 'GRCh38',
              length: 250000,
              synonyms: [{ dbname: 'INSDC', name: 'HSCHR5_10_CTG1' }],
            }),
        });
        http.route({
          match: 'https://rest.ensembl.org/info/assembly/homo_sapiens',
          respond: () => Response.json({ top_level_region: [{ name: '1' }, { name: 'MT' }] }),
        });

        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: {
              reason: 'invalid_notation',
              recovery: { hint: recovery('invalid_notation') },
            },
          },
        });
        const message = (result.structuredContent as { error: { message: string } }).error.message;
        expect(message).toContain('MT');
        expect(message).toContain(suggested);
        expect(readMarkdownText(contentText(result))).toContain(suggested);
        expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
      },
    );

    it.each([
      [
        'human CHRM',
        'homo_sapiens',
        'CHRM:100-100/T',
        'CHRM',
        16569,
        'GRCh38',
        [{ dbname: 'UCSC', name: 'chrM' }],
      ],
      [
        'Drosophila chrM',
        'drosophila_melanogaster',
        'chrM:100-100/T',
        'chrM',
        19524,
        'BDGP6.46',
        [
          { dbname: 'UCSC', name: 'chrM' },
          { dbname: 'INSDC', name: 'mitochondrion_genome' },
        ],
      ],
      [
        'Drosophila M',
        'drosophila_melanogaster',
        'M:100-100/T',
        'M',
        19524,
        'BDGP6.46',
        [{ dbname: 'INSDC', name: 'mitochondrion_genome' }],
      ],
    ])(
      'forwards resolving %s to VEP and reuses the seeded region-info cache (0 extra assembly calls)',
      async (_label, species, variant, chr, length, assemblyName, synonyms) => {
        http.route({
          match: `https://rest.ensembl.org/info/assembly/${species}/${chr}?synonyms=1`,
          respond: () => Response.json({ assembly_name: assemblyName, length, synonyms }),
        });
        http.route({
          match: VEP,
          respond: () =>
            Response.json([
              {
                input: `${chr} 100 100 G/T 1`,
                seq_region_name: 'MT',
                start: 100,
                end: 100,
                strand: 1,
                assembly_name: assemblyName,
                allele_string: 'G/T',
                most_severe_consequence: 'upstream_gene_variant',
                transcript_consequences: [],
              },
            ]),
        });

        const first = await runToolContract(ensemblPredictVariant, { variant, species });
        expect(first.isError).toBeUndefined();
        // 1 ?synonyms=1 call (seeds regionInfo cache) + 1 VEP call = 2 total; no separate /info/assembly call.
        expect(http.calls).toHaveLength(2);
        expect(http.calls[0]?.request.url).toContain('?synonyms=1');
        expect(http.calls[1]?.request.url).toContain(`/vep/${species}/region/`);

        // Second call uses both caches: 1 VEP call only.
        const second = await runToolContract(ensemblPredictVariant, { variant, species });
        expect(second.isError).toBeUndefined();
        expect(http.calls).toHaveLength(3);
      },
    );

    it('maps an unknown species on chrM/M region+allele to invalid_species with 0 VEP calls', async () => {
      http.route({
        match: ASSEMBLY_INFO,
        respond: () =>
          Response.json(
            { error: "Can not find internal name for species 'not_a_species'" },
            { status: 400 },
          ),
      });
      const result = await runToolContract(ensemblPredictVariant, {
        variant: 'chrM:100-100/T',
        species: 'not_a_species',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_species' } },
      });
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
    });

    it('routes chrM:g.100G>T directly to HGVS with 0 /info/assembly requests', async () => {
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            {
              input: 'chrM:g.100G>T',
              seq_region_name: 'MT',
              start: 100,
              end: 100,
              strand: 1,
              assembly_name: 'GRCh38',
              allele_string: 'G/T',
              most_severe_consequence: 'upstream_gene_variant',
              transcript_consequences: [],
            },
          ]),
      });
      const result = await runToolContract(ensemblPredictVariant, { variant: 'chrM:g.100G>T' });
      expect(result.isError).toBeUndefined();
      expect(http.calls).toHaveLength(1);
      expect(http.calls[0]?.request.url).toContain('/vep/homo_sapiens/hgvs/');
    });

    it.each(['MT:100-100/T', 'mt:100-100/T', 'chrMT:100-100/T', '17:100-100/T'])(
      'makes no ?synonyms=1 request for %s',
      async (variant) => {
        http.route({
          match: ASSEMBLY_INFO,
          respond: () => Response.json({ length: 16569, assembly_name: 'GRCh38' }),
        });
        http.route({
          match: VEP,
          respond: () => Response.json([hbbRecord({ strand: 1 })]),
        });
        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBeUndefined();
        expect(http.calls.some((c) => c.request.url.includes('synonyms=1'))).toBe(false);
      },
    );

    it('propagates caller cancellation directly during checkMitochondrionAlias with 0 VEP calls', async () => {
      const ac = new AbortController();
      let fetchAborted = false;
      http.route({
        match: ASSEMBLY_INFO,
        respond: (request) =>
          new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener(
              'abort',
              () => {
                fetchAborted = true;
                reject(request.signal.reason);
              },
              { once: true },
            );
            ac.abort(new DOMException('Cancelled by caller', 'AbortError'));
          }),
      });

      const ctx = createMockContext({
        errors: ensemblPredictVariant.errors,
        signal: ac.signal,
      });
      const input = ensemblPredictVariant.input.parse({ variant: 'chrM:100-100/T' });
      await expect(ensemblPredictVariant.handler(input, ctx)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(fetchAborted).toBe(true);
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
    });
  });

  describe('mitochondrial alias check on HGVS input (issue #92)', () => {
    const ASSEMBLY_INFO = /^https:\/\/rest\.ensembl\.org\/info\/assembly\//;

    it.each([
      ['homo_sapiens', 'M:g.3243_3244insC', 'M', 'HSCHR14_9_CTG1', 'MT', 'MT:g.3243_3244insC'],
      ['homo_sapiens', 'm:g.100_101insA', 'm', 'HG2526_HG2573_PATCH', 'MT', 'MT:g.100_101insA'],
      ['homo_sapiens', 'M:m.3243A>G', 'M', 'HSCHR14_9_CTG1', 'MT', 'MT:m.3243A>G'],
      ['mus_musculus', 'M:g.100_101insA', 'M', 'GL456394.1', 'MT', 'MT:g.100_101insA'],
      ['caenorhabditis_elegans', 'M:g.100_101insA', 'M', 'II', 'MtDNA', 'MtDNA:g.100_101insA'],
    ])(
      'rejects %s %s as invalid_notation naming the mitochondrion with 0 VEP requests',
      async (species, variant, name, landsOn, mitochondrion, suggested) => {
        http.route({
          match: `https://rest.ensembl.org/info/assembly/${species}/${name}?synonyms=1`,
          respond: () =>
            Response.json({
              assembly_name: 'assembly',
              length: 250000,
              synonyms: [{ dbname: 'INSDC', name: landsOn }],
            }),
        });
        http.route({
          match: `https://rest.ensembl.org/info/assembly/${species}`,
          respond: () =>
            Response.json({ top_level_region: [{ name: 'I' }, { name: mitochondrion }] }),
        });

        const result = await runToolContract(ensemblPredictVariant, { variant, species });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32007,
            data: { reason: 'invalid_notation', recovery: { hint: recovery('invalid_notation') } },
          },
        });
        const message = (result.structuredContent as { error: { message: string } }).error.message;
        expect(message).toBe(
          `Ensembl does not resolve ${name} to the mitochondrion for ${species}: it answers with an unrelated sequence region or none. Name it ${mitochondrion} (${suggested}).`,
        );
        expect(readMarkdownText(contentText(result))).toContain(
          `Name it ${mitochondrion} (${suggested})`,
        );
        expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
        expect(http.calls).toHaveLength(2);
      },
    );

    it.each([
      'chrM:g.3243_3244insC',
      'chrm:m.3243A>G',
      'CHRM:m.3243A>G',
      'MT:m.3243A>G',
      'Mt:g.100_101insA',
      'MtDNA:g.100_101insA',
      'M',
    ])('forwards %s to VEP with 0 /info/assembly requests', async (variant) => {
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            {
              input: variant,
              seq_region_name: 'MT',
              start: 3243,
              end: 3243,
              strand: 1,
              assembly_name: 'GRCh38',
              allele_string: 'A/G',
              most_severe_consequence: 'non_coding_transcript_exon_variant',
              transcript_consequences: [],
            },
          ]),
      });
      const result = await runToolContract(ensemblPredictVariant, { variant });
      expect(result.isError).toBeUndefined();
      expect(http.calls).toHaveLength(1);
      expect(http.calls[0]?.request.url).toContain(
        variant === 'M' ? '/vep/homo_sapiens/id/M?' : '/vep/homo_sapiens/hgvs/',
      );
      expect(http.calls.some((c) => ASSEMBLY_INFO.test(c.request.url))).toBe(false);
    });

    /** Dog's ROS_Cfam_1.0 lists 1–38, X, Y, and unplaced contigs: no mitochondrion. */
    it('says when none of the species reference regions is named as a mitochondrion, offering neither MT nor a mitochondrial gene as a sure route', async () => {
      const species = 'canis_lupus_familiaris';
      http.route({
        match: `https://rest.ensembl.org/info/assembly/${species}/M?synonyms=1`,
        respond: () => Response.json({ error: 'No slice found for location M' }, { status: 400 }),
      });
      http.route({
        match: `https://rest.ensembl.org/info/assembly/${species}`,
        respond: () =>
          Response.json({
            default_coord_system_version: 'ROS_Cfam_1.0',
            top_level_region: [{ name: '1' }, { name: 'X' }, { name: 'JAAUVH010000259.1' }],
          }),
      });
      const result = await runToolContract(ensemblPredictVariant, {
        variant: 'M:g.100_101insA',
        species,
      });
      const hint =
        "The species' assembly may hold no mitochondrial sequence, or name it otherwise: where it holds one, ensembl_lookup_gene reports its name as the chromosome of a mitochondrially encoded gene.";
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_notation', recovery: { hint } } },
      });
      const message = (result.structuredContent as { error: { message: string } }).error.message;
      expect(message).toBe(
        `Ensembl does not resolve M to the mitochondrion for ${species}: it answers with an unrelated sequence region or none. None of the reference regions Ensembl lists for ${species} is named as a mitochondrion (such as MT, Mito, MtDNA, or mitochondrion_genome). ${hint}`,
      );
      expect(readMarkdownText(contentText(result))).toContain(message);
      expect(contentText(result)).not.toContain('in vertebrates');
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
    });

    it('forwards Drosophila M:g.2000T>C once /info/assembly resolves M, and the upstream failure names mitochondrion_genome', async () => {
      const species = 'drosophila_melanogaster';
      http.route({
        match: `https://rest.ensembl.org/info/assembly/${species}/M?synonyms=1`,
        respond: () =>
          Response.json({
            assembly_name: 'BDGP6.54',
            length: 19524,
            synonyms: [
              { dbname: 'UCSC', name: 'chrM' },
              { dbname: 'INSDC', name: 'mitochondrion_genome' },
            ],
          }),
      });
      rejectWith(
        "Unable to parse HGVS notation 'M:g.2000T>C': No-existent seq_region [M] in coord system [1]",
      );
      const result = await runToolContract(ensemblPredictVariant, {
        variant: 'M:g.2000T>C',
        species,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_notation', recovery: { hint: recovery('invalid_notation') } },
        },
      });
      expect(recovery('invalid_notation')).toContain('mitochondrion_genome in Drosophila');
      const text = readMarkdownText(contentText(result));
      expect(text).toContain('No-existent seq_region [M]');
      expect(text).toContain(`Recovery: ${recovery('invalid_notation')}`);
      expect(http.calls.map((c) => new URL(c.request.url).pathname)).toEqual([
        `/info/assembly/${species}/M`,
        `/vep/${species}/hgvs/M%3Ag.2000T%3EC`,
      ]);
    });

    it('maps an unknown species on M HGVS to invalid_species with 0 VEP calls', async () => {
      http.route({
        match: ASSEMBLY_INFO,
        respond: () =>
          Response.json(
            { error: "Can not find internal name for species 'not_a_species'" },
            { status: 400 },
          ),
      });
      const result = await runToolContract(ensemblPredictVariant, {
        variant: 'M:g.3243_3244insC',
        species: 'not_a_species',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: -32007, data: { reason: 'invalid_species' } },
      });
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
    });

    it('propagates caller cancellation during the M HGVS check with 0 VEP calls', async () => {
      const ac = new AbortController();
      http.route({
        match: ASSEMBLY_INFO,
        respond: (request) =>
          new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
            ac.abort(new DOMException('Cancelled by caller', 'AbortError'));
          }),
      });
      const ctx = createMockContext({ errors: ensemblPredictVariant.errors, signal: ac.signal });
      const input = ensemblPredictVariant.input.parse({ variant: 'M:g.3243_3244insC' });
      await expect(ensemblPredictVariant.handler(input, ctx)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
    });

    it('describes the bare-M HGVS check on the tool, input, and error contract', () => {
      const invalid = ensemblPredictVariant.errors!.find((e) => e.reason === 'invalid_notation')!;
      for (const text of [
        ensemblPredictVariant.description,
        ensemblPredictVariant.input.shape.variant.description,
        invalid.when,
      ])
        expect(text).toContain('M in HGVS');
      expect(invalid.recovery).not.toContain('region+allele queries');
      expect(invalid.recovery).toContain('For mitochondrial variants');
    });
  });

  describe('region+allele bounds check (issue #79)', () => {
    const ASSEMBLY_INFO = /^https:\/\/rest\.ensembl\.org\/info\/assembly\//;

    it.each([
      ['17:999999999-999999998/G', '17', 83257441, '83,257,441', 'GRCh38'],
      ['17:83257442-83257442/G', '17', 83257441, '83,257,441', 'GRCh38'],
      ['17:999999999-999999999/G', '17', 83257441, '83,257,441', 'GRCh38'],
      ['chr17:83257442-83257442/G', 'chr17', 83257441, '83,257,441', 'GRCh38'],
      ['17:83257442-83257442:-1/C', '17', 83257441, '83,257,441', 'GRCh38'],
      ['MT:16570-16570/T', 'MT', 16569, '16,569', 'GRCh38'],
    ])(
      'rejects out-of-bounds %s as not_found with 0 VEP calls',
      async (variant, chr, length, formattedLength, assemblyName) => {
        http.route({
          match: `https://rest.ensembl.org/info/assembly/homo_sapiens/${chr}`,
          respond: () => Response.json({ length, assembly_name: assemblyName }),
        });

        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: -32001,
            data: { reason: 'not_found', recovery: { hint: recovery('not_found') } },
          },
        });
        const message = (result.structuredContent as { error: { message: string } }).error.message;
        expect(message).toContain(chr);
        expect(message).toContain(formattedLength);
        expect(message).toContain(assemblyName);
        const text = readMarkdownText(contentText(result));
        expect(text).toContain(formattedLength);
        expect(text).toContain(assemblyName);
        expect(http.calls).toHaveLength(1);
        expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
      },
    );

    it('omits assembly text cleanly in out-of-bounds error when assembly_name is absent', async () => {
      http.route({
        match: 'https://rest.ensembl.org/info/assembly/homo_sapiens/MT',
        respond: () => Response.json({ length: 16569 }),
      });
      const result = await runToolContract(ensemblPredictVariant, { variant: 'MT:16570-16570/T' });
      expect(result.isError).toBe(true);
      const message = (result.structuredContent as { error: { message: string } }).error.message;
      expect(message).toBe('Variant position MT:16570 is beyond the end of MT (length 16,569 bp).');
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
    });

    it('emits a bound notice when a variant starts in range and ends past the chromosome end, composed with strand and cap notices', async () => {
      http.route({
        match: 'https://rest.ensembl.org/info/assembly/homo_sapiens/MT',
        respond: () => Response.json({ length: 16569, assembly_name: 'GRCh38' }),
      });
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            {
              input: 'MT 16560 16580 CATCACGATGNNNNNNNNNNN/- 1',
              seq_region_name: 'MT',
              start: 16560,
              end: 16580,
              strand: 1,
              assembly_name: 'GRCh38',
              allele_string: 'CATCACGATGNNNNNNNNNNN/-',
              most_severe_consequence: 'upstream_gene_variant',
              transcript_consequences: [
                {
                  transcript_id: 'ENST00000361381',
                  gene_id: 'ENSG00000198886',
                  gene_symbol: 'MT-ND4',
                  consequence_terms: ['downstream_gene_variant'],
                  impact: 'MODIFIER',
                  variant_allele: '-',
                },
                {
                  transcript_id: 'ENST00000361567',
                  gene_id: 'ENSG00000198786',
                  gene_symbol: 'MT-ND5',
                  consequence_terms: ['downstream_gene_variant'],
                  impact: 'MODIFIER',
                  variant_allele: '-',
                },
              ],
            },
          ]),
      });

      const result = await runToolContract(ensemblPredictVariant, {
        variant: 'MT:16560-16580:-1/-',
        max_transcript_consequences: 1,
      });
      expect(result.isError).toBeUndefined();
      const notice = (result.structuredContent as Structured).notice ?? '';
      expect(notice).toContain('Converted the reverse-strand input');
      expect(notice).toContain('MT:16560-16580');
      expect(notice).toContain('16,569');
      expect(notice).toContain('GRCh38');
      expect(notice).toContain('Showing 1 of 2 transcript consequences');
      // Strand notice first, then bound notice, then cap notice.
      expect(notice.indexOf('Converted the reverse-strand')).toBeLessThan(
        notice.indexOf('MT:16560-16580'),
      );
      expect(notice.indexOf('MT:16560-16580')).toBeLessThan(notice.indexOf('Showing 1 of 2'));
      expect(readMarkdownText(contentText(result))).toContain(notice);
    });

    it('forwards a terminal insertion directly after the last base (17:83257442-83257441/G) with no bound notice', async () => {
      http.route({
        match: 'https://rest.ensembl.org/info/assembly/homo_sapiens/17',
        respond: () => Response.json({ length: 83257441, assembly_name: 'GRCh38' }),
      });
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            {
              input: '17 83257442 83257441 -/G 1',
              seq_region_name: '17',
              start: 83257442,
              end: 83257441,
              strand: 1,
              assembly_name: 'GRCh38',
              allele_string: '-/G',
              most_severe_consequence: 'intergenic_variant',
            },
          ]),
      });

      const result = await runToolContract(ensemblPredictVariant, {
        variant: '17:83257442-83257441/G',
      });
      expect(result.isError).toBeUndefined();
      expect((result.structuredContent as Structured).notice).toBeUndefined();
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(true);
    });

    it('forwards an in-range N-reference position with no bound notice', async () => {
      http.route({
        match: 'https://rest.ensembl.org/info/assembly/homo_sapiens/17',
        respond: () => Response.json({ length: 83257441, assembly_name: 'GRCh38' }),
      });
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            {
              input: '17 100 100 N/G 1',
              seq_region_name: '17',
              start: 100,
              end: 100,
              strand: 1,
              assembly_name: 'GRCh38',
              allele_string: 'N/G',
              most_severe_consequence: 'intergenic_variant',
            },
          ]),
      });

      const result = await runToolContract(ensemblPredictVariant, { variant: '17:100-100/G' });
      expect(result.isError).toBeUndefined();
      expect((result.structuredContent as Structured).notice).toBeUndefined();
    });

    it('degrades cleanly when /info/assembly fails and never caches the failure', async () => {
      let assemblyCalls = 0;
      http.route({
        match: ASSEMBLY_INFO,
        respond: () => {
          assemblyCalls++;
          return assemblyCalls === 1
            ? Response.json({ error: 'service down' }, { status: 503 })
            : Response.json({ length: 83257441, assembly_name: 'GRCh38' });
        },
      });
      http.route({
        match: VEP,
        respond: () => Response.json([hbbRecord({ seq_region_name: '17', strand: 1 })]),
      });

      const first = await runToolContract(ensemblPredictVariant, { variant: '17:100-100/G' });
      expect(first.isError).toBeUndefined();
      expect((first.structuredContent as Structured).notice).toBeUndefined();
      expect(assemblyCalls).toBe(1);

      // Failure was not cached: a second call retries /info/assembly and then caches the success.
      const second = await runToolContract(ensemblPredictVariant, { variant: '17:100-100/G' });
      expect(second.isError).toBeUndefined();
      expect(assemblyCalls).toBe(2);

      // Third call hits the cached region info (0 extra assembly requests).
      const third = await runToolContract(ensemblPredictVariant, { variant: '17:200-200/G' });
      expect(third.isError).toBeUndefined();
      expect(assemblyCalls).toBe(2);
    });

    it('propagates caller cancellation directly during getRegionInfo with 0 VEP calls', async () => {
      const ac = new AbortController();
      let fetchAborted = false;
      http.route({
        match: ASSEMBLY_INFO,
        respond: (request) =>
          new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener(
              'abort',
              () => {
                fetchAborted = true;
                reject(request.signal.reason);
              },
              { once: true },
            );
            ac.abort(new DOMException('Cancelled by caller', 'AbortError'));
          }),
      });

      const ctx = createMockContext({
        errors: ensemblPredictVariant.errors,
        signal: ac.signal,
      });
      const input = ensemblPredictVariant.input.parse({ variant: '17:100-100/G' });
      await expect(ensemblPredictVariant.handler(input, ctx)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(fetchAborted).toBe(true);
      expect(http.calls.some((c) => VEP.test(c.request.url))).toBe(false);
    });
  });

  describe('stale HGVS transcript and protein version notice (issue #81)', () => {
    const brca2VepPayload = (inputEcho: string) => [
      {
        input: inputEcho,
        seq_region_name: '13',
        start: 32316462,
        end: 32316462,
        strand: 1,
        assembly_name: 'GRCh38',
        allele_string: 'T/A',
        most_severe_consequence: 'start_lost',
        transcript_consequences: [
          {
            transcript_id: 'ENST00000345108',
            gene_id: 'ENSG00000189167',
            gene_symbol: 'ZAR1L',
            consequence_terms: ['upstream_gene_variant'],
            impact: 'MODIFIER',
            variant_allele: 'A',
          },
          {
            transcript_id: 'ENST00000380152',
            gene_id: 'ENSG00000139618',
            gene_symbol: 'BRCA2',
            consequence_terms: ['start_lost'],
            impact: 'HIGH',
            variant_allele: 'A',
            canonical: 1,
            hgvsc: 'ENST00000380152.8:c.2T>A',
            hgvsp: 'ENSP00000369497.3:p.Met1?',
          },
          {
            transcript_id: 'ENST00000470094',
            gene_id: 'ENSG00000139618',
            gene_symbol: 'BRCA2',
            consequence_terms: ['start_lost'],
            impact: 'HIGH',
            variant_allele: 'A',
            hgvsc: 'ENST00000470094.2:c.2T>A',
            hgvsp: 'ENSP00000434898.2:p.Met1?',
          },
          {
            transcript_id: 'ENST00000700199',
            gene_id: 'ENSG00000139618',
            gene_symbol: 'BRCA2',
            consequence_terms: ['non_coding_transcript_exon_variant'],
            impact: 'MODIFIER',
            variant_allele: 'A',
            hgvsc: 'ENST00000700199.1:n.126T>A',
          },
        ],
      },
    ];

    it.each([
      [
        'protein HGVS stale version',
        'ENSP00000369497.2:p.Met1Lys',
        'ENSP00000369497.2',
        'ENSP00000369497.3',
      ],
      [
        'transcript HGVS older version',
        'ENST00000380152.7:c.2T>A',
        'ENST00000380152.7',
        'ENST00000380152.8',
      ],
      [
        'transcript HGVS future version',
        'ENST00000380152.99:c.2T>A',
        'ENST00000380152.99',
        'ENST00000380152.8',
      ],
      [
        'lowercase transcript HGVS',
        'enst00000380152.7:c.2T>A',
        'enst00000380152.7',
        'ENST00000380152.8',
      ],
      [
        'non-coding transcript (:n.)',
        'ENST00000700199.2:n.126T>A',
        'ENST00000700199.2',
        'ENST00000700199.1',
      ],
    ])(
      'emits a version discrepancy notice for %s on both output surfaces with 1 upstream request',
      async (_label, variant, submittedVer, returnedVer) => {
        http.route({ match: VEP, respond: () => Response.json(brca2VepPayload(variant)) });

        const result = await runToolContract(ensemblPredictVariant, { variant });
        expect(result.isError).toBeUndefined();
        expect(http.calls).toHaveLength(1);
        const notice = (result.structuredContent as Structured).notice ?? '';
        expect(notice).toContain(submittedVer);
        expect(notice).toContain(returnedVer);
        expect(notice).toContain('returned version');
        expect(readMarkdownText(contentText(result))).toContain(notice);
      },
    );

    it('detects version discrepancy even when max_transcript_consequences=1 excludes the matching row, placing it before cap guidance', async () => {
      const variant = 'ENST00000470094.1:c.2T>A';
      http.route({ match: VEP, respond: () => Response.json(brca2VepPayload(variant)) });

      const result = await runToolContract(ensemblPredictVariant, {
        variant,
        max_transcript_consequences: 1,
      });
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as Structured;
      // The page holds only the canonical row (ENST00000380152); ENST00000470094 was capped out.
      expect(structured.results[0]!.transcriptConsequences).toHaveLength(1);
      expect(structured.results[0]!.transcriptConsequences[0]!.transcriptId).toBe(
        'ENST00000380152',
      );
      const notice = structured.notice ?? '';
      expect(notice).toContain('ENST00000470094.1');
      expect(notice).toContain('ENST00000470094.2');
      expect(notice).toContain('Showing 1 of 4 transcript consequences');
      expect(notice.indexOf('ENST00000470094.1')).toBeLessThan(notice.indexOf('Showing 1 of 4'));
      expect(readMarkdownText(contentText(result))).toContain(notice);
    });

    it('deduplicates the version notice across multi-record VEP responses and covers non-human Ensembl IDs', async () => {
      const variant = 'ENSMUST00000000001.1:c.10A>G';
      const rec = {
        input: variant,
        seq_region_name: '3',
        start: 108107280,
        end: 108107280,
        strand: 1,
        allele_string: 'A/G',
        most_severe_consequence: 'missense_variant',
        transcript_consequences: [
          {
            transcript_id: 'ENSMUST00000000001',
            consequence_terms: ['missense_variant'],
            hgvsc: 'ENSMUST00000000001.2:c.10A>G',
          },
          {
            transcript_id: 'ENSMUST00000000001',
            consequence_terms: ['missense_variant'],
            hgvsc: 'ENSMUST00000000001.2:c.10A>G',
          },
        ],
      };
      http.route({ match: VEP, respond: () => Response.json([rec, rec]) });

      const result = await runToolContract(ensemblPredictVariant, {
        variant,
        species: 'mus_musculus',
      });
      const notice = (result.structuredContent as Structured).notice ?? '';
      expect(notice).toContain('ENSMUST00000000001.1');
      expect(notice).toContain('ENSMUST00000000001.2');
      // Emitted once, not repeated per record or per consequence.
      expect(notice.split('ENSMUST00000000001.1').length - 1).toBe(1);
    });

    it('places the version notice after strand notices and before cap notices', async () => {
      const variant = 'ENST00000335295.3:c.20A>T';
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            hbbRecord({
              input: variant,
              allele_string: 'A/T',
              strand: -1,
              most_severe_consequence: 'missense_variant',
              transcript_consequences: hbbConsequences('T', GLU7VAL),
              colocated_variants: [HGMD, RS334],
            }),
          ]),
      });

      const result = await runToolContract(ensemblPredictVariant, {
        variant,
        max_transcript_consequences: 1,
      });
      const notice = (result.structuredContent as Structured).notice ?? '';
      const iStrand = notice.indexOf('Strands differ:');
      const iVersion = notice.indexOf('ENST00000335295.3');
      const iCap = notice.indexOf('Showing 1 of 2');
      expect(iStrand).toBeGreaterThanOrEqual(0);
      expect(iVersion).toBeGreaterThan(iStrand);
      expect(iCap).toBeGreaterThan(iVersion);
    });

    it.each([
      ['matching version', 'ENST00000380152.8:c.2T>A'],
      ['unversioned transcript', 'ENST00000380152:c.2T>A'],
      ['non-Ensembl transcript', 'NM_000059.3:c.2T>A'],
      ['Ensembl gene ID', 'ENSG00000139618.1:g.10A>T'],
      ['queried transcript has no hgvsc (other isoform differs)', 'ENST00000345108.1:c.-4508T>A'],
    ])('emits no version notice for %s (%s)', async (_label, variant) => {
      http.route({ match: VEP, respond: () => Response.json(brca2VepPayload(variant)) });

      const result = await runToolContract(ensemblPredictVariant, { variant });
      expect(result.isError).toBeUndefined();
      expect((result.structuredContent as Structured).notice).toBeUndefined();
    });
  });

  describe('accurate cap-notice recovery composition (issue #86)', () => {
    const rawHighCardinality = [
      {
        input: 'rs334',
        seq_region_name: '11',
        start: 5227002,
        end: 5227002,
        strand: 1,
        assembly_name: 'GRCh38',
        allele_string: 'T/A/C/G',
        most_severe_consequence: 'missense_variant',
        transcript_consequences: Array.from({ length: 66 }, (_, i) => ({
          transcript_id: `ENST00000${300000 + i}`,
          gene_id: 'ENSG00000244734',
          gene_symbol: 'HBB',
          consequence_terms: ['missense_variant'],
          impact: 'MODERATE',
        })),
        colocated_variants: [
          { id: 'CD830010', allele_string: 'HGMD_MUTATION', strand: 1 },
          {
            id: 'rs334',
            allele_string: 'T/A/C/G',
            strand: 1,
            pubmed: Array.from({ length: 119 }, (_, i) => 1000 + i),
          },
        ],
      },
    ];

    it('requires both overrides with "and" when both consequences and PubMed IDs are capped', async () => {
      http.route({ match: VEP, respond: () => Response.json(rawHighCardinality) });
      const result = await runToolContract(ensemblPredictVariant, { variant: 'rs334' });
      const notice = (result.structuredContent as Structured).notice ?? '';
      expect(notice).toContain('Showing 10 of 66 transcript consequences');
      expect(notice).toContain('capped PubMed IDs to 10 per colocated variant');
      expect(notice).toContain('max_transcript_consequences');
      expect(notice).toContain('max_pubmed_ids_per_variant');
      expect(notice).toContain('include_all_colocated_pubmed');
      expect(notice).toMatch(/max_transcript_consequences.*and.*max_pubmed_ids_per_variant/);
      expect(readMarkdownText(contentText(result))).toContain(notice);
    });

    it.each([
      ['include_all_colocated_pubmed=true', { include_all_colocated_pubmed: true }],
      ['max_pubmed_ids_per_variant=0', { max_pubmed_ids_per_variant: 0 }],
      ['max_pubmed_ids_per_variant=119', { max_pubmed_ids_per_variant: 119 }],
    ])(
      'recommends only max_transcript_consequences when PubMed is uncapped via %s',
      async (_label, overrides) => {
        http.route({ match: VEP, respond: () => Response.json(rawHighCardinality) });
        const result = await runToolContract(ensemblPredictVariant, {
          variant: 'rs334',
          ...overrides,
        });
        const notice = (result.structuredContent as Structured).notice ?? '';
        expect(notice).toContain('Showing 10 of 66 transcript consequences');
        expect(notice).toContain('max_transcript_consequences');
        expect(notice).not.toContain('max_pubmed_ids_per_variant');
        expect(notice).not.toContain('include_all_colocated_pubmed');
        expect(notice).not.toContain('PubMed');
        expect(readMarkdownText(contentText(result))).toContain(notice);
      },
    );

    it.each([
      ['max_transcript_consequences=0', { max_transcript_consequences: 0 }],
      ['max_transcript_consequences=66', { max_transcript_consequences: 66 }],
    ])(
      'recommends only PubMed overrides when consequences are uncapped via %s',
      async (_label, overrides) => {
        http.route({ match: VEP, respond: () => Response.json(rawHighCardinality) });
        const result = await runToolContract(ensemblPredictVariant, {
          variant: 'rs334',
          ...overrides,
        });
        const notice = (result.structuredContent as Structured).notice ?? '';
        expect(notice).toContain('Capped PubMed IDs to 10 per colocated variant');
        expect(notice).toContain('max_pubmed_ids_per_variant');
        expect(notice).toContain('include_all_colocated_pubmed');
        expect(notice).not.toContain('max_transcript_consequences');
        expect(readMarkdownText(contentText(result))).toContain(notice);
      },
    );

    it.each([
      [
        'max_transcript_consequences=0 + max_pubmed_ids_per_variant=0',
        { max_transcript_consequences: 0, max_pubmed_ids_per_variant: 0 },
      ],
      [
        'max_transcript_consequences=0 + include_all_colocated_pubmed=true',
        { max_transcript_consequences: 0, include_all_colocated_pubmed: true },
      ],
    ])(
      'returns every consequence and PubMed ID with no cap notice under %s',
      async (_label, overrides) => {
        http.route({ match: VEP, respond: () => Response.json(rawHighCardinality) });
        const result = await runToolContract(ensemblPredictVariant, {
          variant: 'rs334',
          ...overrides,
        });
        const structured = result.structuredContent as Structured;
        expect(structured.results[0]!.transcriptConsequences).toHaveLength(66);
        expect(structured.results[0]!.colocatedVariants[1]!.pubmed).toHaveLength(119);
        expect(structured.notice).toBeUndefined();
      },
    );

    it('composes cap guidance accurately across multi-record VEP responses', async () => {
      const multiRecord = [
        {
          input: 'rs334',
          seq_region_name: '11',
          start: 5227002,
          end: 5227002,
          strand: 1,
          transcript_consequences: Array.from({ length: 12 }, (_, i) => ({
            transcript_id: `ENST00000${100000 + i}`,
            consequence_terms: ['missense_variant'],
          })),
          colocated_variants: [{ id: 'rs1', pubmed: [1, 2] }],
        },
        {
          input: 'rs334',
          seq_region_name: '11',
          start: 5227003,
          end: 5227003,
          strand: 1,
          transcript_consequences: [
            { transcript_id: 'ENST00000900000', consequence_terms: ['intron_variant'] },
          ],
          colocated_variants: [
            { id: 'rs2', pubmed: Array.from({ length: 15 }, (_, i) => 2000 + i) },
          ],
        },
      ];
      http.route({ match: VEP, respond: () => Response.json(multiRecord) });

      const both = await runToolContract(ensemblPredictVariant, { variant: 'rs334' });
      const bothNotice = (both.structuredContent as Structured).notice ?? '';
      expect(bothNotice).toContain('Showing 11 of 13 transcript consequences');
      expect(bothNotice).toMatch(/max_transcript_consequences.*and.*max_pubmed_ids_per_variant/);

      const pubmedOnly = await runToolContract(ensemblPredictVariant, {
        variant: 'rs334',
        max_transcript_consequences: 0,
      });
      const pubmedNotice = (pubmedOnly.structuredContent as Structured).notice ?? '';
      expect(pubmedNotice).toContain('max_pubmed_ids_per_variant');
      expect(pubmedNotice).not.toContain('max_transcript_consequences');
    });
  });

  describe('consequence order before the cap (issue #93)', () => {
    type Row = { transcriptId?: string; variantAllele?: string };
    const rowKeys = (rows: Row[]) => rows.map((tc) => `${tc.transcriptId}/${tc.variantAllele}`);
    /** Transcript IDs in the order their `#### gene — transcript` headings appear in raw content[]. */
    const headingOrder = (text: string) =>
      [...text.matchAll(/^#### .* — (ENST\d+)$/gm)].map((m) => m[1]);

    /** BRAF transcripts at GRCh38 7:140753336 in Ensembl's order (release 116), with impact. */
    const BRAF: [string, string][] = [
      ['ENST00000288602', 'MODERATE'],
      ['ENST00000479537', 'MODERATE'],
      ['ENST00000496384', 'MODERATE'],
      ['ENST00000497784', 'MODIFIER'],
      ['ENST00000642228', 'MODIFIER'],
      ['ENST00000642875', 'MODIFIER'],
      ['ENST00000644120', 'MODIFIER'],
      ['ENST00000644650', 'MODERATE'],
      ['ENST00000644905', 'MODIFIER'],
      ['ENST00000644969', 'MODERATE'],
      ['ENST00000646730', 'MODIFIER'],
      ['ENST00000646891', 'MODERATE'],
      ['ENST00000647434', 'MODIFIER'],
      ['ENST00000867090', 'MODIFIER'],
      ['ENST00000867091', 'MODERATE'],
      ['ENST00000867092', 'MODIFIER'],
      ['ENST00000912600', 'MODERATE'],
      ['ENST00000912601', 'MODERATE'],
      ['ENST00000944245', 'MODERATE'],
      ['ENST00000995708', 'MODIFIER'],
      ['ENST00000995709', 'MODERATE'],
      ['ENST00001080709', 'MODIFIER'],
      ['ENST00001139502', 'MODERATE'],
      ['ENST00001139503', 'MODERATE'],
    ];
    /** One row per transcript and allele, alleles interleaved per transcript as Ensembl sends them. */
    const brafRecord = (
      input: string,
      strand: number,
      alleleString: string,
      alleles: string[],
    ) => ({
      input,
      seq_region_name: '7',
      start: 140753336,
      end: 140753336,
      strand,
      assembly_name: 'GRCh38',
      allele_string: alleleString,
      most_severe_consequence: 'missense_variant',
      transcript_consequences: BRAF.flatMap(([transcript_id, impact]) =>
        alleles.map((variant_allele) => ({
          transcript_id,
          gene_id: 'ENSG00000157764',
          gene_symbol: 'BRAF',
          variant_allele,
          impact,
          consequence_terms: [impact === 'MODERATE' ? 'missense_variant' : 'intron_variant'],
          ...(transcript_id === 'ENST00000646891' && {
            canonical: 1,
            mane_select: 'NM_004333.6',
          }),
        })),
      ),
    });

    it.each([
      {
        variant: 'rs113488022',
        record: brafRecord('rs113488022', 1, 'A/C/G/T', ['C', 'G', 'T']),
        total: 72,
        page: [
          'ENST00000646891/C',
          'ENST00000646891/G',
          'ENST00000646891/T',
          'ENST00000288602/C',
          'ENST00000288602/G',
          'ENST00000288602/T',
          'ENST00000479537/C',
          'ENST00000479537/G',
          'ENST00000479537/T',
          'ENST00000496384/C',
        ],
      },
      {
        variant: 'ENST00000646891.2:c.1799T>A',
        record: brafRecord('ENST00000646891.2:c.1799T>A', -1, 'T/A', ['A']),
        total: 24,
        page: [
          'ENST00000646891/A',
          'ENST00000288602/A',
          'ENST00000479537/A',
          'ENST00000496384/A',
          'ENST00000644650/A',
          'ENST00000644969/A',
          'ENST00000867091/A',
          'ENST00000912600/A',
          'ENST00000912601/A',
          'ENST00000944245/A',
        ],
      },
    ])(
      'leads $variant with the MANE Select rows past the default cap, on both surfaces',
      async ({ variant, record, total, page }) => {
        http.route({ match: VEP, respond: () => Response.json([record]) });

        const capped = await runToolContract(ensemblPredictVariant, { variant });
        expect(capped.isError).toBeUndefined();
        const cappedOut = (capped.structuredContent as Structured).results[0]!;
        expect(rowKeys(cappedOut.transcriptConsequences)).toEqual(page);
        expect(cappedOut.transcriptConsequencesTotal).toBe(total);
        expect(cappedOut.transcriptConsequences[0]).toMatchObject({
          canonical: true,
          maneSelect: 'NM_004333.6',
        });
        expect(headingOrder(contentText(capped))).toEqual(page.map((key) => key.split('/')[0]));
        expect(readMarkdownText(contentText(capped))).toContain(
          `Transcript consequences (10 of ${total})`,
        );
        expect((capped.structuredContent as Structured).notice).toContain(
          `Showing 10 of ${total} transcript consequences`,
        );

        const all = await runToolContract(ensemblPredictVariant, {
          variant,
          max_transcript_consequences: 0,
        });
        const allOut = (all.structuredContent as Structured).results[0]!;
        expect(allOut.transcriptConsequences).toHaveLength(total);
        expect(allOut.transcriptConsequencesTotal).toBe(total);
        expect(rowKeys(allOut.transcriptConsequences).slice(0, 10)).toEqual(page);
        // Reordered, never dropped or duplicated.
        expect(rowKeys(allOut.transcriptConsequences).toSorted()).toEqual(
          rowKeys(
            record.transcript_consequences.map((tc) => ({
              transcriptId: tc.transcript_id,
              variantAllele: tc.variant_allele,
            })),
          ).toSorted(),
        );
      },
    );

    it('describes a per-record cap that can omit primary transcripts', () => {
      const description =
        ensemblPredictVariant.output.shape.results.element.shape.transcriptConsequences.description;
      expect(description).toContain('leading rows per record');
      expect(description).toContain('omit primary transcripts');
      expect(description).toContain('transcriptConsequencesTotal');
      expect(description).toContain('max_transcript_consequences to 0');
    });

    it("leads rs334 with HBB's MANE rows, then canonical rows up to the cap", async () => {
      /** The HBB locus at GRCh38 11:5227002 in Ensembl's order: [transcript, impact, canonical, MANE]. */
      const locus: [string, string, boolean, string?][] = [
        ['ENST00000335295', 'MODERATE', true, 'NM_000518.5'],
        ['ENST00000380315', 'MODERATE', false],
        ['ENST00000408104', 'MODIFIER', true],
        ['ENST00000475226', 'MODIFIER', false],
        ['ENST00000485743', 'MODERATE', false],
        ['ENST00000633227', 'MODERATE', false],
        ['ENST00000644706', 'MODIFIER', true],
        ['ENST00000647020', 'MODERATE', false],
        ['ENST00000759072', 'MODIFIER', true],
        ['ENST00000883533', 'MODERATE', false],
        ...Array.from({ length: 12 }, (_, i): [string, string, boolean] => [
          `ENST00001${98717 + i}`,
          'MODERATE',
          false,
        ]),
      ];
      const record = hbbRecord({
        input: 'rs334',
        strand: 1,
        allele_string: 'T/A/C/G',
        most_severe_consequence: 'missense_variant',
        transcript_consequences: locus.flatMap(([transcript_id, impact, canonical, mane]) =>
          ['A', 'C', 'G'].map((variant_allele) => ({
            transcript_id,
            ...(transcript_id === 'ENST00000759072' && { gene_id: 'ENSG00000298932' }),
            variant_allele,
            impact,
            consequence_terms: ['missense_variant'],
            ...(canonical && { canonical: 1 }),
            ...(mane && { mane_select: mane }),
          })),
        ),
      });
      http.route({ match: VEP, respond: () => Response.json([record]) });

      const result = await runToolContract(ensemblPredictVariant, { variant: 'rs334' });
      const out = (result.structuredContent as Structured).results[0]!;
      expect(out.transcriptConsequencesTotal).toBe(66);
      expect(rowKeys(out.transcriptConsequences)).toEqual([
        'ENST00000335295/A',
        'ENST00000335295/C',
        'ENST00000335295/G',
        'ENST00000408104/A',
        'ENST00000408104/C',
        'ENST00000408104/G',
        'ENST00000644706/A',
        'ENST00000644706/C',
        'ENST00000644706/G',
        'ENST00000759072/A',
      ]);

      const nine = await runToolContract(ensemblPredictVariant, {
        variant: 'rs334',
        max_transcript_consequences: 9,
      });
      const all = await runToolContract(ensemblPredictVariant, {
        variant: 'rs334',
        max_transcript_consequences: 0,
      });
      const full = (all.structuredContent as Structured).results[0]!;
      const limited = (nine.structuredContent as Structured).results[0]!;
      expect(full.transcriptConsequences).toHaveLength(66);
      expect(rowKeys(full.transcriptConsequences).slice(9, 12)).toEqual([
        'ENST00000759072/A',
        'ENST00000759072/C',
        'ENST00000759072/G',
      ]);
      expect(limited.transcriptConsequencesTotal).toBe(66);
      expect(full.transcriptConsequences[9]?.geneId).toBe('ENSG00000298932');
      expect(limited.transcriptConsequences.map((row) => row.geneId)).not.toContain(
        'ENSG00000298932',
      );
      expect(limited.transcriptConsequences).toEqual(full.transcriptConsequences.slice(0, 9));
      expect(out.transcriptConsequences).toEqual(full.transcriptConsequences.slice(0, 10));
      expect(headingOrder(contentText(nine))).toEqual(headingOrder(contentText(all)).slice(0, 9));
      expect(readMarkdownText(contentText(nine))).toContain('Transcript consequences (9 of 66)');
    });

    it('sorts by MANE Select, then canonical, then impact, keeping ties in Ensembl order', async () => {
      // [transcript, impact, canonical, MANE], scrambled so every key and every tie is exercised.
      const rows: [string, string | undefined, boolean, string?][] = [
        ['ENST00000000001', 'MODIFIER', false],
        ['ENST00000000002', 'HIGH', false],
        ['ENST00000000003', 'MODIFIER', true],
        ['ENST00000000004', undefined, false],
        ['ENST00000000005', 'MODERATE', true, 'NM_000005.1'],
        ['ENST00000000006', 'HIGH', true],
        ['ENST00000000007', 'LOW', false],
        ['ENST00000000008', 'MODERATE', false],
        ['ENST00000000009', 'MODERATE', true, 'NM_000009.1'],
        ['ENST00000000010', 'HIGH', false],
        ['ENST00000000011', 'LOW', false, 'NM_000011.1'],
        ['ENST00000000012', 'UNRANKED', false],
      ];
      const order = [
        // MANE Select, canonical first within it, then by impact.
        'ENST00000000005',
        'ENST00000000009',
        'ENST00000000011',
        // Canonical without MANE: HIGH before MODIFIER.
        'ENST00000000006',
        'ENST00000000003',
        // The rest by impact; HIGH ties and no-impact ties keep Ensembl's order.
        'ENST00000000002',
        'ENST00000000010',
        'ENST00000000008',
        'ENST00000000007',
        'ENST00000000001',
        'ENST00000000004',
        'ENST00000000012',
      ];
      const record = hbbRecord({
        input: 'rs334',
        strand: 1,
        transcript_consequences: rows.map(([transcript_id, impact, canonical, mane]) => ({
          transcript_id,
          variant_allele: 'A',
          consequence_terms: ['missense_variant'],
          ...(impact && { impact }),
          ...(canonical && { canonical: 1 }),
          ...(mane && { mane_select: mane }),
        })),
      });
      http.route({ match: VEP, respond: () => Response.json([record]) });

      const all = await runToolContract(ensemblPredictVariant, {
        variant: 'rs334',
        max_transcript_consequences: 0,
      });
      const allOut = (all.structuredContent as Structured).results[0]!;
      expect(allOut.transcriptConsequences.map((tc) => tc.transcriptId)).toEqual(order);
      expect(headingOrder(contentText(all))).toEqual(order);
      expect((all.structuredContent as Structured).notice).toBeUndefined();

      const capped = await runToolContract(ensemblPredictVariant, {
        variant: 'rs334',
        max_transcript_consequences: 5,
      });
      const cappedStructured = capped.structuredContent as Structured & {
        truncated?: boolean;
        shown?: number;
        cap?: number;
      };
      const cappedOut = cappedStructured.results[0]!;
      expect(cappedOut.transcriptConsequences.map((tc) => tc.transcriptId)).toEqual(
        order.slice(0, 5),
      );
      expect(cappedOut.transcriptConsequencesTotal).toBe(12);
      expect(cappedStructured).toMatchObject({ truncated: true, shown: 5, cap: 5 });
      expect(cappedStructured.notice).toBe(
        'Showing 5 of 12 transcript consequences. Set max_transcript_consequences to 0 to return all transcript consequences.',
      );
    });

    it('orders each record of a multi-record response on its own', async () => {
      const record = (input: string, start: number, ids: string[], lead: string) =>
        hbbRecord({
          input,
          start,
          end: start,
          strand: 1,
          transcript_consequences: ids.map((transcript_id) => ({
            transcript_id,
            variant_allele: 'A',
            consequence_terms: ['intron_variant'],
            impact: 'MODIFIER',
            ...(transcript_id === lead && { canonical: 1 }),
          })),
        });
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            record('rs1', 100, ['ENST00000000021', 'ENST00000000022'], 'ENST00000000022'),
            record('rs1', 200, ['ENST00000000031', 'ENST00000000032'], 'ENST00000000031'),
          ]),
      });

      const result = await runToolContract(ensemblPredictVariant, {
        variant: 'rs1',
        max_transcript_consequences: 1,
      });
      const structured = result.structuredContent as Structured;
      expect(
        structured.results.map((r) => [
          r.transcriptConsequences.map((tc) => tc.transcriptId),
          r.transcriptConsequencesTotal,
        ]),
      ).toEqual([
        [['ENST00000000022'], 2],
        [['ENST00000000031'], 2],
      ]);
      expect(structured.notice).toContain('Showing 2 of 4 transcript consequences');
    });

    it('leaves the order of a record with no consequences or one consequence alone', async () => {
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            hbbRecord({ input: 'rs1', strand: 1, transcript_consequences: [] }),
            hbbRecord({
              input: 'rs1',
              start: 5227003,
              strand: 1,
              transcript_consequences: [
                { transcript_id: 'ENST00000000041', consequence_terms: ['intron_variant'] },
              ],
            }),
          ]),
      });
      const result = await runToolContract(ensemblPredictVariant, { variant: 'rs1' });
      const structured = result.structuredContent as Structured;
      expect(structured.results.map((r) => r.transcriptConsequences.length)).toEqual([0, 1]);
      expect(structured.results[1]!.transcriptConsequences[0]!.transcriptId).toBe(
        'ENST00000000041',
      );
      expect(structured.notice).toBeUndefined();
    });
  });

  describe('colocated frequencies, somatic flag, and somatic classification (issue #94)', () => {
    const SOMATIC =
      'Melanoma(Tier I - Strong:therapeutic:sensitivity/response);Neoplasm(oncogenicity:Oncogenic);Colorectal Cancer(Tier I - Strong:prognostic:poor outcome);Thyroid Gland Undifferentiated (Anaplastic) Carcinoma(oncogenicity:Oncogenic)';
    const GNOMADE = {
      gnomade: 0.000001369,
      gnomade_sas: 0.00001159,
      gnomade_nfe: 9e-7,
      gnomade_afr: 0,
    };
    const COSMIC_IDS = ['COSV56056643', 'COSV56065204', 'COSV56080151'];
    /** The colocated records at BRAF V600 (7:140753336), trimmed; frequencies keyed `allele`. */
    const brafColocated = (allele: string) => [
      {
        id: 'CM112509',
        allele_string: 'HGMD_MUTATION',
        strand: 1,
        clinvar_somatic_classification: SOMATIC,
      },
      ...COSMIC_IDS.map((id) => ({
        id,
        allele_string: 'COSMIC_MUTATION',
        strand: 1,
        somatic: 1,
        clinvar_somatic_classification: SOMATIC,
      })),
      {
        id: 'rs113488022',
        allele_string: 'A/C/G/T',
        strand: 1,
        clin_sig: ['pathogenic', 'likely_pathogenic'],
        clin_sig_allele: 'T:pathogenic;C:likely_pathogenic',
        clinvar_somatic_classification: SOMATIC,
        frequencies: { [allele]: GNOMADE },
      },
    ];
    const brafRecord = (input: string, strand: number, allele: string) => ({
      input,
      seq_region_name: '7',
      start: 140753336,
      end: 140753336,
      strand,
      assembly_name: 'GRCh38',
      allele_string: strand === 1 ? `A/${allele}` : `T/${allele}`,
      most_severe_consequence: 'missense_variant',
      transcript_consequences: [
        {
          transcript_id: 'ENST00000646891',
          gene_symbol: 'BRAF',
          variant_allele: allele,
          canonical: 1,
          mane_select: 'NM_004333.6',
          impact: 'MODERATE',
          consequence_terms: ['missense_variant'],
        },
      ],
      colocated_variants: brafColocated(allele),
    });
    const FREQUENCY_TEXT = (allele: string) =>
      `Frequencies by record-strand allele — ${allele}: gnomade 0.000001369, gnomade_sas 0.00001159, gnomade_nfe 9e-7, gnomade_afr 0`;
    const count = (text: string, part: string) => text.split(part).length - 1;

    it('returns the frequencies, somatic flags, and somatic classification for rs113488022 on both surfaces', async () => {
      http.route({
        match: VEP,
        respond: () => Response.json([brafRecord('rs113488022', 1, 'T')]),
      });
      const result = await runToolContract(ensemblPredictVariant, { variant: 'rs113488022' });

      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as Structured;
      const colocated = structured.results[0]!.colocatedVariants;
      expect(colocated.map((cv) => cv.id)).toEqual(['CM112509', ...COSMIC_IDS, 'rs113488022']);
      expect(colocated[4]!.frequencies).toEqual({ T: GNOMADE });
      expect(colocated.map((cv) => cv.somatic)).toEqual([undefined, true, true, true, undefined]);
      expect(colocated.every((cv) => cv.clinicalSignificanceSomatic === SOMATIC)).toBe(true);
      // The germline terms stay as Ensembl reports them; the somatic string never merges in.
      expect(colocated[4]!.clinicalSignificance).toEqual(['pathogenic', 'likely_pathogenic']);
      expect(colocated.slice(0, 4).every((cv) => cv.clinicalSignificance === undefined)).toBe(true);
      for (const cv of colocated.slice(0, 4)) expect(cv).not.toHaveProperty('frequencies');
      expect(structured.notice).toBeUndefined();

      const text = readMarkdownText(contentText(result));
      expect(text).toContain(FREQUENCY_TEXT('T'));
      expect(count(text, 'Frequencies by record-strand allele')).toBe(1);
      expect(count(text, 'Somatic: true')).toBe(3);
      expect(count(text, `ClinVar somatic classification at this position: ${SOMATIC}`)).toBe(5);
      for (const id of COSMIC_IDS)
        expect(text).toContain(`${id} (COSMIC_MUTATION, strand 1) | Somatic: true`);
    });

    it('keeps the frequency keys Ensembl sends on a reverse-strand record and says they read on its strand', async () => {
      const variant = 'ENST00000646891.2:c.1799T>A';
      http.route({ match: VEP, respond: () => Response.json([brafRecord(variant, -1, 'A')]) });
      const result = await runToolContract(ensemblPredictVariant, { variant });

      const structured = result.structuredContent as Structured;
      const rs = structured.results[0]!.colocatedVariants[4]!;
      // Keyed A as Ensembl sends it beside A/C/G/T on strand 1: never reverse-complemented to T.
      expect(rs).toMatchObject({ alleleString: 'A/C/G/T', strand: 1 });
      expect(rs.frequencies).toEqual({ A: GNOMADE });
      expect(structured.results[0]!.transcriptConsequences[0]!.variantAllele).toBe('A');
      expect(structured.notice).toBe(
        `Strands differ: ${variant} (strand -1) vs colocated CM112509, ${COSMIC_IDS.join(', ')}, rs113488022 (strand 1). Reverse-complement one side before matching variantAllele or alleleString against a colocated alleleString or clinicalSignificanceByAllele key. Colocated frequencies keys already read on the record's strand and match variantAllele as written.`,
      );
      const text = readMarkdownText(contentText(result));
      expect(text).toContain(structured.notice);
      expect(text).toContain(FREQUENCY_TEXT('A'));
    });

    it('adds no frequency clause when only a same-strand colocated record carries frequencies', async () => {
      const variant = 'ENST00000646891.2:c.1799T>A';
      const record = brafRecord(variant, -1, 'A');
      http.route({
        match: VEP,
        respond: () =>
          Response.json([
            {
              ...record,
              colocated_variants: [
                { id: 'rs1', allele_string: 'T/A', strand: -1, frequencies: { A: { af: 0.1 } } },
                { id: 'rs2', allele_string: 'A/T', strand: 1 },
              ],
            },
          ]),
      });
      const result = await runToolContract(ensemblPredictVariant, { variant });

      const structured = result.structuredContent as Structured;
      expect(structured.results[0]!.colocatedVariants[0]!.frequencies).toEqual({ A: { af: 0.1 } });
      expect(structured.notice).toBe(
        `Strands differ: ${variant} (strand -1) vs colocated rs2 (strand 1). Reverse-complement one side before matching variantAllele or alleleString against a colocated alleleString or clinicalSignificanceByAllele key.`,
      );
    });
  });
});

describe('ensemblPredictVariant region+allele on another assembly (issue #100)', () => {
  const ASSEMBLY_SPECIES = /^https:\/\/rest\.ensembl\.org\/info\/assembly\/[^/?]+$/;
  const REGION_INFO = /^https:\/\/rest\.ensembl\.org\/info\/assembly\/[^/]+\/[^/?]+(?:\?.*)?$/;
  const MAP = /^https:\/\/rest\.ensembl\.org\/map\//;
  const VEP = /^https:\/\/rest\.ensembl\.org\/vep\//;
  let http: FetchMockHarness;

  beforeEach(() => {
    upstream.real = true;
    // Strict: an unrouted request throws, so an unexpected upstream call fails the test.
    http = createFetchMock();
    http.install();
    initEnsemblService({} as AppConfig, createInMemoryStorage());
  });

  afterEach(() => {
    http.restore();
    upstream.real = false;
  });

  const urls = () => http.calls.map((c) => c.request.url.replace('https://rest.ensembl.org', ''));
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.content ?? []).map((b) => (b as { text?: string }).text ?? '').join('\n');
  const vepPath = (region: string, allele: string) =>
    `/vep/homo_sapiens/region/${encodeURIComponent(region)}/${encodeURIComponent(allele)}?hgvs=1&canonical=1&mane=1&vcf_string=1`;
  const HUMAN_ASSEMBLY = {
    default_coord_system_version: 'GRCh38',
    coord_system_versions: ['GRCh38', 'GRCh37', 'NCBI36', 'NCBI35', 'NCBI34'],
    top_level_region: [{ name: '7' }, { name: '21' }, { name: 'MT' }],
  };
  const piece = (
    chr: string,
    from: [number, number],
    to: [number, number],
    strand: 1 | -1 = 1,
  ) => ({
    original: { seq_region_name: chr, start: from[0], end: from[1], strand: 1 },
    mapped: { seq_region_name: chr, start: to[0], end: to[1], strand },
  });

  /** Routes the species assembly, GRCh37 region lengths, `/map` (as `mappings`), and VEP. */
  const route = (mappings: unknown[] | { error: string }, length = 159_138_663) =>
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(HUMAN_ASSEMBLY) },
      {
        match: REGION_INFO,
        respond: () => Response.json({ length, assembly_name: 'GRCh37' }),
      },
      {
        match: MAP,
        respond: () =>
          Array.isArray(mappings)
            ? Response.json({ mappings })
            : Response.json(mappings, { status: 400 }),
      },
      {
        match: VEP,
        respond: (request) => {
          const [, , , , region = '', allele = ''] = new URL(request.url).pathname
            .split('/')
            .map(decodeURIComponent);
          const [chr, start, end] = region.split(':');
          return Response.json([
            {
              input: `${chr} ${start} ${end} ${allele}`,
              seq_region_name: chr,
              start: Number(start),
              end: Number(end),
              strand: 1,
              assembly_name: 'GRCh38',
              allele_string: `N/${allele}`,
              most_severe_consequence: 'missense_variant',
              transcript_consequences: [],
            },
          ]);
        },
      },
    );

  it.each([
    ['MM10', 'GRCm38', 56788546, 1],
    ['mM39', 'GRCm39', 56741761, 0],
  ] as const)(
    'sends the mapped or default mouse position to VEP for %s',
    async (assembly, name, position, maps) => {
      http.route(
        { match: ASSEMBLY_SPECIES, respond: () => Response.json(MOUSE_ASSEMBLY) },
        {
          match: REGION_INFO,
          respond: () => Response.json({ length: 120_000_000, assembly_name: name }),
        },
        {
          match: MAP,
          respond: () =>
            Response.json({ mappings: [piece('12', [56741761, 56741761], [56788546, 56788546])] }),
        },
        { match: VEP, respond: () => Response.json([]) },
      );
      const result = await runToolContract(ensemblPredictVariant, {
        species: 'mus_musculus',
        variant: '12:56741761-56741761/-',
        assembly,
      });
      const notice = `Read assembly ${assembly} as ${name}, the Ensembl name for the same chromosome coordinates.`;
      expect(noticeOf(result)).toContain(notice);
      expect(readMarkdownText(textOf(result))).toContain(notice);
      expect(urls().filter((url) => url.startsWith('/map/'))).toHaveLength(maps);
      expect(urls().at(-1)).toBe(
        `/vep/mus_musculus/region/12%3A${position}%3A${position}%3A1/-?hgvs=1&canonical=1&mane=1&vcf_string=1`,
      );
    },
  );

  it('accepts mm10 MT but stops before VEP if the position has no mapping', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(MOUSE_ASSEMBLY) },
      {
        match: REGION_INFO,
        respond: () => Response.json({ length: 16299, assembly_name: 'GRCm38' }),
      },
      { match: MAP, respond: () => Response.json({ mappings: [] }) },
    );
    const result = await runToolContract(ensemblPredictVariant, {
      species: 'mus_musculus',
      variant: 'MT:100-100/-',
      assembly: 'mm10',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'unmappable_region' } },
    });
    expect(textOf(result)).toContain('GRCm38 MT:100 does not map to GRCm39');
    expect(urls().at(-1)).toBe('/map/mus_musculus/GRCm38/MT%3A100..100/GRCm39');
  });

  it('maps GRCh37 BRAF V600E to its GRCh38 position before VEP, naming both', async () => {
    route([piece('7', [140453136, 140453136], [140753336, 140753336])]);
    const result = await runToolContract(ensemblPredictVariant, {
      variant: '7:140453136-140453136/T',
      assembly: 'GRCh37',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      results: [{ chromosome: '7', start: 140753336, mostSevereConsequence: 'missense_variant' }],
    });
    const notice =
      'Mapped GRCh37 7:140453136 to GRCh38 7:140753336 before calling VEP, which annotates GRCh38 only: sent 7:140753336:140753336:1/T for 7:140453136-140453136/T. Response positions are on GRCh38 and alleles read on its forward strand.';
    expect(noticeOf(result)).toBe(notice);
    expect(readMarkdownText(textOf(result))).toContain(notice);
    expect(urls()).toEqual([
      '/info/assembly/homo_sapiens',
      '/info/assembly/homo_sapiens/7?coord_system_version=GRCh37',
      '/map/homo_sapiens/GRCh37/7%3A140453136..140453136/GRCh38',
      vepPath('7:140753336:140753336:1', 'T'),
    ]);
  });

  it.each([
    [
      'a reverse-strand placement',
      '21:11000000-11000000/G',
      piece('21', [11000000, 11000000], [10512457, 10512457], -1),
      '21:10512457:10512457:1',
      'C',
      ' (reverse strand) before calling VEP, which annotates GRCh38 only: sent 21:10512457:10512457:1/C for 21:11000000-11000000/G. The reverse-strand placement reverse-complements the allele.',
    ],
    [
      'a -1 input on a reverse-strand placement',
      '21:11000000-11000000:-1/C',
      piece('21', [11000000, 11000000], [10512457, 10512457], -1),
      '21:10512457:10512457:1',
      'C',
      ' (reverse strand) before calling VEP, which annotates GRCh38 only: sent 21:10512457:10512457:1/C for 21:11000000-11000000:-1/C. The -1 input and the reverse-strand placement each reverse-complement the allele.',
    ],
    [
      'a -1 input on a forward placement',
      '21:11000000-11000000:-1/C',
      piece('21', [11000000, 11000000], [10512457, 10512457]),
      '21:10512457:10512457:1',
      'G',
      ' before calling VEP, which annotates GRCh38 only: sent 21:10512457:10512457:1/G for 21:11000000-11000000:-1/C. The -1 input reverse-complements the allele.',
    ],
    [
      'an insertion point on a reverse-strand placement',
      '21:11000001-11000000/AT',
      piece('21', [11000001, 11000000], [10512457, 10512456], -1),
      '21:10512457:10512456:1',
      'AT',
      ' (reverse strand) before calling VEP, which annotates GRCh38 only: sent 21:10512457:10512456:1/AT for 21:11000001-11000000/AT. The reverse-strand placement reverse-complements the allele.',
    ],
  ])('composes the allele through %s', async (_label, variant, mapping, region, allele, tail) => {
    route([mapping]);
    const result = await runToolContract(ensemblPredictVariant, { variant, assembly: 'GRCh37' });
    expect(result.isError).toBeUndefined();
    expect(urls().at(-1)).toBe(vepPath(region, allele));
    expect(noticeOf(result)).toContain(tail);
  });

  it.each([
    [
      'no piece',
      '1:5000-5000/A',
      [],
      "GRCh37 1:5000 does not map to GRCh38: Ensembl's assembly map aligns no GRCh38 sequence to it, and VEP annotates GRCh38 only.",
    ],
    [
      'two pieces',
      '1:1566070-1566080/-',
      [
        piece('1', [1566070, 1566075], [1630690, 1630695]),
        piece('1', [1566076, 1566080], [1630697, 1630701]),
      ],
      'GRCh37 1:1566070-1566080 maps to GRCh38 as 2 pieces (1:1566070-1566075 to 1:1630690-1630695, 1:1566076-1566080 to 1:1630697-1630701) rather than one, and VEP annotates GRCh38 only, one position per call.',
    ],
    [
      'one piece covering part of it',
      '1:1566070-1566080/-',
      [piece('1', [1566076, 1566080], [1630697, 1630701], -1)],
      'GRCh37 1:1566070-1566080 maps to GRCh38 as one piece covering only part of it (1:1566076-1566080 to 1:1630697-1630701 (reverse strand)) rather than one, and VEP annotates GRCh38 only, one position per call.',
    ],
  ])(
    'fails a position that maps as %s as unmappable_region, sending no VEP request',
    async (_label, variant, mappings, message) => {
      route(mappings);
      const result = await runToolContract(ensemblPredictVariant, { variant, assembly: 'GRCh37' });
      const entry = ensemblPredictVariant.errors!.find((e) => e.reason === 'unmappable_region')!;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'unmappable_region', recovery: { hint: entry.recovery } },
        },
      });
      expect(readMarkdownText(textOf(result))).toContain(message);
      expect(http.calls.filter((c) => VEP.test(c.request.url))).toHaveLength(0);
    },
  );

  it('routes an unmappable position to an rsID or transcript HGVS, and says calling each piece annotates only part of it', async () => {
    route([
      piece('1', [1566070, 1566075], [1630690, 1630695]),
      piece('1', [1566076, 1566080], [1630697, 1630701]),
    ]);
    const result = await runToolContract(ensemblPredictVariant, {
      variant: '1:1566070-1566080/-',
      assembly: 'GRCh37',
    });
    const hint =
      'Submit the variant as an rsID or transcript HGVS (ENST…:c.…), which need no coordinate mapping. Calling each piece the error message names annotates only that part of the variant, never the variant as submitted.';
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'unmappable_region', recovery: { hint } } },
    });
    expect(readMarkdownText(textOf(result))).toContain(hint);
    expect(textOf(result)).not.toContain('split');
  });

  it('serves a position past the GRCh38 end of chromosome 13, bounded by the GRCh37 length', async () => {
    route([piece('13', [114500000, 114500000], [113797027, 113797027])], 115_169_878);
    const result = await runToolContract(ensemblPredictVariant, {
      variant: '13:114500000-114500000/A',
      assembly: 'GRCh37',
    });
    expect(result.isError).toBeUndefined();
    expect(urls().at(-1)).toBe(vepPath('13:113797027:113797027:1', 'A'));
  });

  it('maps a chr-prefixed name, which /map reads only without the prefix', async () => {
    http.route({
      match: (request: Request) => request.url.includes('/map/homo_sapiens/GRCh37/chr7'),
      respond: () =>
        Response.json(
          { error: "'No slice found for chr7 on coord_system chromosome and assembly GRCh37'" },
          { status: 400 },
        ),
    });
    route([piece('7', [140453136, 140453136], [140753336, 140753336])]);
    const result = await runToolContract(ensemblPredictVariant, {
      variant: 'chr7:140453136-140453136/T',
      assembly: 'hg19',
    });
    expect(result.isError).toBeUndefined();
    expect(noticeOf(result)).toContain(
      'Read assembly hg19 as GRCh37, the Ensembl name for the same chromosome coordinates. Mapped GRCh37 chr7:140453136 to GRCh38 7:140753336',
    );
    expect(urls().slice(2)).toEqual([
      '/map/homo_sapiens/GRCh37/chr7%3A140453136..140453136/GRCh38',
      '/map/homo_sapiens/GRCh37/7%3A140453136..140453136/GRCh38',
      vepPath('7:140753336:140753336:1', 'T'),
    ]);
  });

  it('fails a name /map does not know on that assembly as not_found', async () => {
    route({ error: "'No slice found for foo on coord_system chromosome and assembly GRCh37'" });
    const result = await runToolContract(ensemblPredictVariant, {
      variant: 'foo:1-1/A',
      assembly: 'GRCh37',
    });
    expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });
    expect(textOf(result)).toContain('Variant location not found on GRCh37');
  });

  it.each([
    [
      'T2T-CHM13',
      '7:140453136-140453136/T',
      'Assembly "T2T-CHM13" is not one Ensembl serves homo_sapiens coordinates on',
    ],
    ['hg19', 'chrM:100-100/T', "Assembly hg19 cannot be read for chrM: hg19's chrM (16,571 bp)"],
  ])(
    'fails assembly %s with %s as invalid_assembly after the one assembly read',
    async (assembly, variant, message) => {
      route([]);
      const result = await runToolContract(ensemblPredictVariant, { variant, assembly });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_assembly' } },
      });
      expect(textOf(result)).toContain(message);
      expect(urls()).toEqual(['/info/assembly/homo_sapiens']);
    },
  );

  it('reads the default assembly named explicitly as no assembly: no map, the VEP request it sent before', async () => {
    route([]);
    const result = await runToolContract(ensemblPredictVariant, {
      variant: '7:140753336-140753336/T',
      assembly: 'grch38',
    });
    expect(noticeOf(result)).toBeUndefined();
    expect(urls()).toEqual([
      '/info/assembly/homo_sapiens',
      '/info/assembly/homo_sapiens/7',
      vepPath('7:140753336:140753336:1', 'T'),
    ]);
  });

  it.each([
    ['HGVS', 'ENST00000288602.11:c.1799T>A', '/vep/homo_sapiens/hgvs/'],
    ['genomic HGVS', '7:g.140753336A>T', '/vep/homo_sapiens/hgvs/'],
    ['an rsID', 'rs113488022', '/vep/homo_sapiens/id/'],
  ])(
    'leaves assembly unused for %s, saying so, with no assembly read',
    async (_label, variant, path) => {
      http.route({ match: VEP, respond: () => Response.json([]) });
      const result = await runToolContract(ensemblPredictVariant, { variant, assembly: 'GRCh37' });
      expect(noticeOf(result)).toContain(
        'assembly GRCh37 was not used: it applies to region+allele and chromosome REF/ALT input. Ensembl reads HGVS (a genomic g. position included) and variant identifiers on the default assembly of the species.',
      );
      expect(urls()).toHaveLength(1);
      expect(urls()[0]).toContain(path);
    },
  );
});

describe('ensemblPredictVariant notice composition (issues #61, #66)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** HBB p.Glu7Val as a reverse-strand HGVS input reports it: record strand -1, colocated strand 1. */
  const reverseStrandRecord = (input: string): VepRecord => ({
    input,
    alleleString: 'A/T',
    strand: -1,
    chromosome: '11',
    start: 5227002,
    end: 5227002,
    transcriptConsequences: [
      {
        transcriptId: 'ENST00000335295',
        variantAllele: 'T',
        consequenceTerms: ['missense_variant'],
      },
      { transcriptId: 'ENST00000759072', variantAllele: 'T', consequenceTerms: ['intron_variant'] },
    ],
    colocatedVariants: [
      { id: 'CD830010', alleleString: 'HGMD_MUTATION', strand: 1 },
      { id: 'rs334', alleleString: 'T/A/C/G', strand: 1, pubmed: [1, 2, 3] },
    ],
  });

  const enrichmentOf = (ctx: ReturnType<typeof createMockContext>) =>
    getEnrichment(ctx) as { notice?: string; truncated?: boolean; shown?: number; cap?: number };

  const MISMATCH = 'ENST00000335295.4:c.20A>T (strand -1) vs colocated CD830010, rs334 (strand 1)';
  const NORMALIZED =
    'Converted the reverse-strand input to the forward strand before calling Ensembl: sent 11:5227002:5227002:1/A for 11:5227002:5227002:-1/T.';

  it('joins the strand-mismatch notice and the cap guidance in one notice', async () => {
    mockPredictVariantHgvs.mockResolvedValueOnce([
      reverseStrandRecord('ENST00000335295.4:c.20A>T'),
    ]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    await ensemblPredictVariant.handler(
      ensemblPredictVariant.input.parse({
        variant: 'ENST00000335295.4:c.20A>T',
        max_transcript_consequences: 1,
      }),
      ctx,
    );
    const { notice, truncated, shown, cap } = enrichmentOf(ctx);
    expect(notice).toBe(
      `Strands differ: ${MISMATCH}. Reverse-complement one side before matching variantAllele or alleleString against a colocated alleleString or clinicalSignificanceByAllele key. Showing 1 of 2 transcript consequences. Set max_transcript_consequences to 0 to return all transcript consequences.`,
    );
    expect({ truncated, shown, cap }).toEqual({ truncated: true, shown: 1, cap: 1 });
  });

  it('joins the normalization notice and the empty-result notice', async () => {
    mockPredictVariantRegion.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    await ensemblPredictVariant.handler(
      ensemblPredictVariant.input.parse({ variant: '11:5227002:5227002:-1/T' }),
      ctx,
    );
    expect(mockPredictVariantRegion).toHaveBeenCalledWith(
      '11',
      5227002,
      5227002,
      1,
      'A',
      'homo_sapiens',
      expect.anything(),
    );
    expect(enrichmentOf(ctx).notice).toBe(
      `${NORMALIZED} Response alleles read on the forward strand. No VEP results for "11:5227002:5227002:-1/T". Verify the notation format and that the position falls within an annotated region.`,
    );
  });

  it('joins normalization, strand mismatch, and both cap fragments in one notice', async () => {
    mockPredictVariantRegion.mockResolvedValueOnce([
      reverseStrandRecord('ENST00000335295.4:c.20A>T'),
    ]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    await ensemblPredictVariant.handler(
      ensemblPredictVariant.input.parse({
        variant: '11:5227002:5227002:-1/T',
        max_transcript_consequences: 1,
        max_pubmed_ids_per_variant: 2,
      }),
      ctx,
    );
    const { notice, truncated } = enrichmentOf(ctx);
    expect(notice).toBe(
      `${NORMALIZED} Response alleles read on the forward strand. Strands differ: ${MISMATCH}. Reverse-complement one side before matching variantAllele or alleleString against a colocated alleleString or clinicalSignificanceByAllele key. Showing 1 of 2 transcript consequences; capped PubMed IDs to 2 per colocated variant. Set both max_transcript_consequences to 0 and max_pubmed_ids_per_variant to 0 (or include_all_colocated_pubmed to true) to return the full detail.`,
    );
    expect(truncated).toBe(true);
  });

  it('names every record whose strand differs from a colocated strand', async () => {
    mockPredictVariantHgvs.mockResolvedValueOnce([
      reverseStrandRecord('first'),
      { ...reverseStrandRecord('second'), strand: 1 },
      {
        ...reverseStrandRecord('third'),
        colocatedVariants: [{ strand: 1 }, { id: 'rsX', strand: 2 }, { id: 'rsY', strand: -1 }],
      },
      { ...reverseStrandRecord('fourth'), input: undefined },
    ]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    await ensemblPredictVariant.handler(
      ensemblPredictVariant.input.parse({ variant: 'ENST00000335295.4:c.20A>T' }),
      ctx,
    );
    expect(enrichmentOf(ctx).notice).toContain(
      'Strands differ: first (strand -1) vs colocated CD830010, rs334 (strand 1); third (strand -1) vs colocated an unnamed variant (strand 1), rsX (strand 2); record 4 (strand -1) vs colocated CD830010, rs334 (strand 1).',
    );
  });

  it.each([
    ['the strands agree', { strand: 1 }],
    ['the record reports no strand', { strand: undefined }],
    [
      'no colocated variant reports a strand',
      { colocatedVariants: [{ id: 'rs334', alleleString: 'T/A/C/G' }] },
    ],
  ])('raises no strand notice when %s', async (_label, fields) => {
    mockPredictVariantHgvs.mockResolvedValueOnce([
      { ...reverseStrandRecord('ENST00000335295.4:c.20A>T'), ...fields },
    ]);
    const ctx = createMockContext({ errors: ensemblPredictVariant.errors });
    await ensemblPredictVariant.handler(
      ensemblPredictVariant.input.parse({ variant: 'ENST00000335295.4:c.20A>T' }),
      ctx,
    );
    expect(enrichmentOf(ctx).notice).toBeUndefined();
  });

  it('describes every allele as reading on its own record strand', () => {
    const record = ensemblPredictVariant.output.shape.results.element.shape;
    const consequence = record.transcriptConsequences.element.shape;
    const colocated = record.colocatedVariants.element.shape;
    expect(record.alleleString.description).toContain("record's strand");
    expect(consequence.variantAllele.description).toContain("record's strand");
    expect(consequence.variantAllele.description).toContain(
      "whatever this transcript's own strand",
    );
    expect(colocated.alleleString.description).toContain('its own strand');
    expect(record.strand.description).toContain(
      "its alleleString, every variantAllele, and its colocated variants' frequencies keys",
    );
    expect(colocated.strand.description).toContain(
      'its alleleString and clinicalSignificanceByAllele keys',
    );
    // Frequencies are the exception: Ensembl keys them on the record's strand.
    expect(colocated.frequencies.description).toContain(
      "Allele keys read on the VEP record's strand",
    );
    expect(consequence.variantAllele.description).toContain(
      "colocated frequencies keys already read on the record's strand",
    );
  });
});

describe('ensemblPredictVariant reverse-strand normalization timing (issue #66)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPredictVariantRegion.mockResolvedValue([]);
    mockPredictVariantHgvs.mockResolvedValue([]);
  });

  const BASE = 5_000;
  const PREFIX = '11:5227002:5227002:-1/';

  /** Thread CPU time (µs) per handler call, over a batch holding ~320k characters of input. */
  const perCallMicros = async (variant: string, size: number) => {
    const input = ensemblPredictVariant.input.parse({ variant });
    const ctxs = Array.from({ length: Math.max(1, Math.round((BASE * 64) / size)) }, () =>
      createMockContext({ errors: ensemblPredictVariant.errors }),
    );
    const start = process.threadCpuUsage();
    for (const ctx of ctxs) await ensemblPredictVariant.handler(input, ctx);
    const used = process.threadCpuUsage(start);
    return (used.user + used.system) / ctxs.length;
  };

  it.each([
    ['a long nucleotide run', (n: number) => 'ACGT'.repeat(n / 4)],
    ['a nucleotide run ending in a non-base', (n: number) => `${'ACGT'.repeat(n / 4 - 1)}ACGX`],
    ['a long digit run', (n: number) => '1'.repeat(n)],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['line breaks throughout', (n: number) => `${'  \r\n'.repeat(n / 4)}A`],
  ])(
    'routes and normalizes %s in linear time',
    async (_label, allele) => {
      await perCallMicros(PREFIX + allele(BASE), BASE); // warm-up
      let leastLargest = Number.POSITIVE_INFINITY;
      for (let size = BASE * 2; size <= BASE * 64; size *= 2) {
        let growth = Number.POSITIVE_INFINITY;
        for (let rep = 0; rep < 5; rep++) {
          const small = await perCallMicros(PREFIX + allele(BASE), BASE);
          const large = await perCallMicros(PREFIX + allele(size), size);
          growth = Math.min(growth, large / Math.max(small, 1));
          if (size === BASE * 64) leastLargest = Math.min(leastLargest, large);
        }
        // Linear growth tracks size/BASE; 4x that stays far below quadratic (size/BASE)^2.
        expect(growth).toBeLessThan(4 * (size / BASE));
      }
      expect(leastLargest).toBeLessThan(250_000);
    },
    0,
  );
});

describe('ensemblPredictVariant region parser timing (issue #71)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPredictVariantRegion.mockResolvedValue([]);
    mockPredictVariantHgvs.mockResolvedValue([]);
  });

  const BASE = 5_000;

  /** Thread CPU time (µs) per handler call, over a batch holding ~320k characters of input. */
  const perCallMicros = async (variant: string, size: number, expectInvalid: boolean) => {
    const input = ensemblPredictVariant.input.parse({ variant });
    const ctxs = Array.from({ length: Math.max(1, Math.round((BASE * 64) / size)) }, () =>
      createMockContext({ errors: ensemblPredictVariant.errors }),
    );
    const start = process.threadCpuUsage();
    for (const ctx of ctxs) {
      if (expectInvalid) {
        let caught: unknown;
        try {
          await ensemblPredictVariant.handler(input, ctx);
        } catch (err) {
          caught = err;
        }
        expect(caught).toMatchObject({ data: { reason: 'invalid_notation' } });
      } else {
        await ensemblPredictVariant.handler(input, ctx);
      }
    }
    const used = process.threadCpuUsage(start);
    return (used.user + used.system) / ctxs.length;
  };

  it.each([
    [
      'repeated region opener with no slash closer',
      (n: number) => '11:5227002-5227002:1'.repeat(n / 20),
      true,
    ],
    ['long SPDI deletion length', (n: number) => `NC_000017.11:0:${'1'.repeat(n)}:T`, true],
    ['line break after ALT', (n: number) => `17:1:A:${'T'.repeat(n)}\ny`, true],
    ['line breaks in REF', (n: number) => `17:1:${'  \r\n'.repeat(n / 4)}:T`, true],
    ['long colon run before slash', (n: number) => `11${':1'.repeat(n / 2)}/A`, true],
    ['long hyphen run in range', (n: number) => `11:${'1-'.repeat(n / 2)}:1/A`, true],
    [
      'long digit bounds exceeding safe integer',
      (n: number) => `11:${'1'.repeat(n / 2)}-${'2'.repeat(n / 2)}:1/A`,
      true,
    ],
    ['long leading-zero start bound', (n: number) => `11:${'0'.repeat(n - 1)}1-1:1/A`, false],
    [
      'long slash run in allele',
      (n: number) => `11:5227002-5227002:-1/${'A/'.repeat(n / 2)}`,
      true,
    ],
    [
      'long ENS T run before version dot in HGVS',
      (n: number) => `ENS${'T'.repeat(n)}.1:c.1A>T`,
      false,
    ],
    [
      'long version digit run in HGVS',
      (n: number) => `ENST00000380152.${'1'.repeat(n)}:c.1A>T`,
      false,
    ],
    [
      'line-break suffix before slash in non-region',
      (n: number) => `${'§1 x'.repeat(n / 4)}\ny/G`,
      true,
    ],
    [
      'repeated CRLF before slash in non-region',
      (n: number) => `${'  \r\n'.repeat(n / 4)}/G`,
      true,
    ],
    ['line-break suffix in range', (n: number) => `11:${'§1 x'.repeat(n / 4)}\ny-2:1/A`, true],
    [
      'repeated CRLF line breaks in range',
      (n: number) => `11:${'  \r\n'.repeat(n / 4)}-2:1/A`,
      true,
    ],
  ])(
    'parses or rejects %s in linear time',
    async (_label, build, expectInvalid) => {
      await perCallMicros(build(BASE), BASE, expectInvalid); // warm-up
      let leastLargest = Number.POSITIVE_INFINITY;
      for (let size = BASE * 2; size <= BASE * 64; size *= 2) {
        let growth = Number.POSITIVE_INFINITY;
        for (let rep = 0; rep < 5; rep++) {
          const small = await perCallMicros(build(BASE), BASE, expectInvalid);
          const large = await perCallMicros(build(size), size, expectInvalid);
          growth = Math.min(growth, large / Math.max(small, 1));
          if (size === BASE * 64) leastLargest = Math.min(leastLargest, large);
        }
        // Linear growth tracks size/BASE; 4x that stays far below quadratic (size/BASE)^2.
        expect(growth).toBeLessThan(4 * (size / BASE));
      }
      expect(leastLargest).toBeLessThan(250_000);
    },
    0,
  );
});
