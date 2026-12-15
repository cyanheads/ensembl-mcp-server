/**
 * @fileoverview Tests for EnsemblService normalization and endpoint routing.
 * Fixtures mirror live rest.ensembl.org response shapes.
 * @module tests/services/ensembl-service.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensemblGetHomology } from '@/mcp-server/tools/definitions/get-homology.tool.js';
import { ensemblGetSequence } from '@/mcp-server/tools/definitions/get-sequence.tool.js';
import { ensemblGetXrefs } from '@/mcp-server/tools/definitions/get-xrefs.tool.js';
import { ensemblListSpecies } from '@/mcp-server/tools/definitions/list-species.tool.js';
import { ensemblLookupGene } from '@/mcp-server/tools/definitions/lookup-gene.tool.js';
import { ensemblPredictVariant } from '@/mcp-server/tools/definitions/predict-variant.tool.js';
import { ensemblQueryRegion } from '@/mcp-server/tools/definitions/query-region.tool.js';
import {
  ENSEMBL_ATTEMPT_TIMEOUT_MS,
  ENSEMBL_CALL_DEADLINE_MS,
  getEnsemblService,
  initEnsemblService,
  REGION_INFO_CACHE_MAX,
  REGION_INFO_TIMEOUT_MS,
} from '@/services/ensembl/ensembl-service.js';

const mockFetch = vi.fn();

/** Build a minimal fetch Response stub carrying a JSON body, matching what fetchJson reads. */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** Rejects with the signal's reason once it aborts — how a real fetch settles an aborted request. */
function onAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** An upstream that accepts the connection and never sends response headers. */
const stalledFetch = (_url: string, init: RequestInit) => onAbort(init.signal!);

/** An upstream that sends its headers at once and then never finishes the body. */
const stalledBodyFetch = async (_url: string, init: RequestInit) =>
  ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    text: () => onAbort(init.signal!),
  }) as unknown as Response;

/** An HTML error page, which fetchJson classifies as a retryable ServiceUnavailable. */
const htmlPage = () =>
  ({
    status: 503,
    ok: false,
    headers: { get: () => null },
    text: async () => '<!DOCTYPE html><html><body>Service Unavailable</body></html>',
  }) as unknown as Response;

/** Settles a promise into a value or an error, recording the fake-clock time it settled at. */
function track<T>(promise: Promise<T>) {
  const startedAt = Date.now();
  const state: { settledAt?: number; value?: T; error?: unknown } = {};
  const done = promise.then(
    (value) => {
      state.settledAt = Date.now() - startedAt;
      state.value = value;
    },
    (error: unknown) => {
      state.settledAt = Date.now() - startedAt;
      state.error = error;
    },
  );
  return { state, done };
}

/** Ensembl's outage envelopes, as its REST server reports a lost database connection. */
const OUTAGE_ENVELOPES = [
  'Could not connect to database homo_sapiens_core_115_38 as user anonymous using ' +
    '[DBI:mysql:database=homo_sapiens_core_115_38;host=mysql-ens-sta-1.ebi.ac.uk;port=4519] ' +
    'as a locator:\nUnknown MySQL server host',
  "DBI connect('database=homo_sapiens_core_115_38;host=mysql-ens-sta-1;port=4519','anonymous',...) " +
    'failed: Too many connections at /nfs/public/release/ensweb/modules/Bio/EnsEMBL/DBSQL/DBConnection.pm line 288.',
];

/** Every tool, on each of its upstream paths. */
const TOOL_CALLS = [
  ['ensembl_lookup_gene (symbol)', ensemblLookupGene, { symbol: 'BRCA2' }],
  ['ensembl_lookup_gene (id)', ensemblLookupGene, { id: 'ENSG00000139618' }],
  ['ensembl_lookup_gene (ids)', ensemblLookupGene, { ids: ['ENSG00000139618'] }],
  ['ensembl_get_sequence (id)', ensemblGetSequence, { id: 'ENSG00000139618' }],
  [
    'ensembl_get_sequence (region)',
    ensemblGetSequence,
    { id: '13:32315086-32315100', species: 'homo_sapiens' },
  ],
  ['ensembl_query_region', ensemblQueryRegion, { species: 'homo_sapiens', region: '13:1-1000' }],
  [
    'ensembl_predict_variant (region)',
    ensemblPredictVariant,
    { variant: '7:140753336:140753336:1/T' },
  ],
  [
    'ensembl_predict_variant (hgvs)',
    ensemblPredictVariant,
    { variant: 'ENST00000380152.8:c.2T>A' },
  ],
  ['ensembl_predict_variant (rsID)', ensemblPredictVariant, { variant: 'rs334' }],
  ['ensembl_get_homology (symbol)', ensemblGetHomology, { symbol: 'BRCA2' }],
  ['ensembl_get_homology (id)', ensemblGetHomology, { id: 'ENSG00000139618' }],
  ['ensembl_get_xrefs', ensemblGetXrefs, { id: 'ENSG00000139618' }],
  ['ensembl_list_species', ensemblListSpecies, {}],
] as const;

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;
const runTool = (def: unknown, args: unknown): Promise<ToolResult> =>
  runToolContract(def as typeof ensemblGetXrefs, args as never);
const errorOf = (result: ToolResult) =>
  (
    result.structuredContent as {
      error: { code: number; message: string; data?: Record<string, unknown> };
    }
  ).error;

describe('EnsemblService', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockReset();
    // Any request a test did not script fails loudly instead of resolving undefined.
    mockFetch.mockImplementation(async (url: string) => {
      throw new Error(`Unmocked fetch: ${url}`);
    });
    initEnsemblService({} as AppConfig, createInMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('queryRegion exon normalization (issue #9)', () => {
    // Mirrors the raw /overlap/region/.../feature=exon shape: the same exon id is
    // returned once per parent transcript it belongs to, each row carrying Parent + rank.
    const rawExonOverlap = [
      {
        exon_id: 'ENSE00003856928',
        id: 'ENSE00003856928',
        Parent: 'ENST00000544455',
        rank: 1,
        constitutive: 0,
        ensembl_phase: -1,
        ensembl_end_phase: -1,
        start: 32315086,
        end: 32315145,
        strand: 1,
        seq_region_name: '13',
        feature_type: 'exon',
        assembly_name: 'GRCh38',
        source: 'havana',
        version: 1,
      },
      {
        exon_id: 'ENSE00001484009',
        id: 'ENSE00001484009',
        Parent: 'ENST00000544455',
        rank: 2,
        start: 32316422,
        end: 32316527,
        strand: 1,
        seq_region_name: '13',
        feature_type: 'exon',
        assembly_name: 'GRCh38',
      },
      {
        exon_id: 'ENSE00001484009',
        id: 'ENSE00001484009',
        Parent: 'ENST00000380152',
        rank: 2,
        start: 32316422,
        end: 32316527,
        strand: 1,
        seq_region_name: '13',
        feature_type: 'exon',
        assembly_name: 'GRCh38',
      },
      {
        exon_id: 'ENSE00001484009',
        id: 'ENSE00001484009',
        Parent: 'ENST00000666593',
        rank: 2,
        start: 32316422,
        end: 32316527,
        strand: 1,
        seq_region_name: '13',
        feature_type: 'exon',
        assembly_name: 'GRCh38',
      },
    ];

    it('surfaces a distinct parent transcript for each repeated exon row', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(rawExonOverlap));
      const ctx = createMockContext();
      const features = await getEnsemblService().queryRegion(
        'homo_sapiens',
        '13:32315086-32317000',
        ['exon'],
        undefined,
        ctx,
      );

      const repeated = features.filter((f) => f.id === 'ENSE00001484009');
      expect(repeated).toHaveLength(3);
      // The repeated exon id is not a duplicate — each row is discriminated by parentId.
      const parents = repeated.map((f) => f.parentId);
      expect(new Set(parents).size).toBe(3);
      expect(parents).toEqual(
        expect.arrayContaining(['ENST00000544455', 'ENST00000380152', 'ENST00000666593']),
      );
      // rank is carried through from the raw payload.
      expect(repeated.every((f) => f.rank === 2)).toBe(true);
    });

    it('maps raw Parent/rank onto parentId/rank', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([rawExonOverlap[0]]));
      const ctx = createMockContext();
      const [feature] = await getEnsemblService().queryRegion(
        'homo_sapiens',
        '13:32315086-32317000',
        ['exon'],
        undefined,
        ctx,
      );
      expect(feature?.parentId).toBe('ENST00000544455');
      expect(feature?.rank).toBe(1);
      expect(feature?.featureType).toBe('exon');
    });
  });

  describe('queryRegion assembly_name mapping (issue #23)', () => {
    it('maps a row assembly_name onto assemblyName and leaves regulatory rows without one', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          {
            id: 'ENSG00000244734',
            feature_type: 'gene',
            seq_region_name: '11',
            start: 5225464,
            end: 5229395,
            strand: -1,
            assembly_name: 'GRCh38',
          },
          {
            id: 'ENSR1_C4ND',
            feature_type: 'regulatory',
            seq_region_name: '1',
            start: 999971,
            end: 1001148,
            strand: 0,
            description: 'promoter',
          },
        ]),
      );
      const [gene, regulatory] = await getEnsemblService().queryRegion(
        'homo_sapiens',
        '11:5225000-5230000',
        ['gene', 'regulatory'],
        undefined,
        createMockContext(),
      );
      expect(gene?.assemblyName).toBe('GRCh38');
      expect(regulatory).not.toHaveProperty('assemblyName');
    });
  });

  describe('getDefaultAssemblyName (issue #23)', () => {
    const assemblyInfo = (version: string, patch: string) => ({
      assembly_name: patch,
      default_coord_system_version: version,
      assembly_accession: 'GCA_000001405.29',
      top_level_region: [],
    });

    it('reads default_coord_system_version, not the patch-level assembly_name', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(assemblyInfo('GRCh38', 'GRCh38.p14')));
      const name = await getEnsemblService().getDefaultAssemblyName(
        'homo_sapiens',
        createMockContext(),
      );
      expect(name).toBe('GRCh38');
      expect(mockFetch.mock.calls[0]?.[0]).toBe(
        'https://rest.ensembl.org/info/assembly/homo_sapiens',
      );
    });

    it('caches per species for the process — one request per species ever queried', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(assemblyInfo('GRCh38', 'GRCh38.p14')))
        .mockResolvedValueOnce(jsonResponse(assemblyInfo('GRCm39', 'GRCm39')));
      const service = getEnsemblService();
      const ctx = createMockContext();
      expect(await service.getDefaultAssemblyName('homo_sapiens', ctx)).toBe('GRCh38');
      expect(await service.getDefaultAssemblyName('homo_sapiens', ctx)).toBe('GRCh38');
      expect(await service.getDefaultAssemblyName('mus_musculus', ctx)).toBe('GRCm39');
      expect(await service.getDefaultAssemblyName('mus_musculus', ctx)).toBe('GRCm39');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('does not cache a failed lookup — the next call asks again', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({ error: "Can not find internal name for species 'x'" }),
        )
        .mockResolvedValueOnce(jsonResponse(assemblyInfo('GRCh37', 'GRCh37.p13')));
      const service = getEnsemblService();
      const ctx = createMockContext();
      await expect(service.getDefaultAssemblyName('homo_sapiens', ctx)).rejects.toThrow(
        'Can not find internal name',
      );
      expect(await service.getDefaultAssemblyName('homo_sapiens', ctx)).toBe('GRCh37');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('fails, uncached, when the response carries no default_coord_system_version', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ assembly_name: 'GRCh38.p14' }))
        .mockResolvedValueOnce(jsonResponse(assemblyInfo('GRCh38', 'GRCh38.p14')));
      const service = getEnsemblService();
      const ctx = createMockContext();
      await expect(service.getDefaultAssemblyName('homo_sapiens', ctx)).rejects.toThrow(
        'default_coord_system_version',
      );
      expect(await service.getDefaultAssemblyName('homo_sapiens', ctx)).toBe('GRCh38');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('predictVariantId (issue #11)', () => {
    it('hits the VEP /id endpoint and normalizes the record', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          {
            id: 'rs334',
            input: 'rs334',
            most_severe_consequence: 'missense_variant',
            seq_region_name: '11',
            start: 5227002,
            end: 5227002,
            assembly_name: 'GRCh38',
            transcript_consequences: [
              {
                gene_symbol: 'HBB',
                consequence_terms: ['missense_variant'],
                impact: 'MODERATE',
                amino_acids: 'E/V',
              },
            ],
            colocated_variants: [{ id: 'rs334', allele_string: 'T/A' }],
          },
        ]),
      );
      const ctx = createMockContext();
      const records = await getEnsemblService().predictVariantId('rs334', 'homo_sapiens', ctx);

      const calledUrl = mockFetch.mock.calls[0]?.[0] as string;
      expect(calledUrl).toContain('/vep/homo_sapiens/id/rs334');
      expect(records).toHaveLength(1);
      expect(records[0]?.mostSevereConsequence).toBe('missense_variant');
      expect(records[0]?.transcriptConsequences[0]?.geneSymbol).toBe('HBB');
      expect(records[0]?.transcriptConsequences[0]?.impact).toBe('MODERATE');
    });
  });

  describe('VEP strands (issue #61)', () => {
    it('keeps the record and colocated strands Ensembl reports', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          {
            input: 'ENST00000335295.4:c.20A>T',
            allele_string: 'A/T',
            strand: -1,
            transcript_consequences: [
              { transcript_id: 'ENST00000335295', variant_allele: 'T', strand: -1 },
              { transcript_id: 'ENST00000759072', variant_allele: 'T', strand: 1 },
            ],
            colocated_variants: [
              { id: 'CD830010', allele_string: 'HGMD_MUTATION', strand: 1 },
              { id: 'rs334', allele_string: 'T/A/C/G', strand: 1 },
            ],
          },
        ]),
      );
      const [record] = await getEnsemblService().predictVariantHgvs(
        'ENST00000335295.4:c.20A>T',
        'homo_sapiens',
        createMockContext(),
      );

      expect(record).toMatchObject({ alleleString: 'A/T', strand: -1 });
      expect(record?.transcriptConsequences.map((tc) => tc.variantAllele)).toEqual(['T', 'T']);
      expect(record?.colocatedVariants).toEqual([
        { id: 'CD830010', alleleString: 'HGMD_MUTATION', strand: 1 },
        { id: 'rs334', alleleString: 'T/A/C/G', strand: 1 },
      ]);
    });

    it('omits strand where Ensembl reports none', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          { input: 'rs334', allele_string: 'T/A', colocated_variants: [{ id: 'rs334' }] },
        ]),
      );
      const [record] = await getEnsemblService().predictVariantId(
        'rs334',
        'homo_sapiens',
        createMockContext(),
      );

      expect(record).not.toHaveProperty('strand');
      expect(record?.colocatedVariants).toEqual([{ id: 'rs334' }]);
    });
  });

  describe('getSequenceById expand params (issue #13)', () => {
    const seqBody = { id: 'ENSG00000139618', seq: 'ACGTACGT', molecule: 'dna' };

    it('appends expand_5prime/expand_3prime for genomic stable-ID lookups', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(seqBody));
      const ctx = createMockContext();
      await getEnsemblService().getSequenceById('ENSG00000139618', 'genomic', 10, 10, ctx);

      const url = mockFetch.mock.calls[0]?.[0] as string;
      expect(url).toContain('/sequence/id/ENSG00000139618');
      expect(url).toContain('type=genomic');
      expect(url).toContain('expand_5prime=10');
      expect(url).toContain('expand_3prime=10');
    });

    it('omits expand params when both are zero', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(seqBody));
      const ctx = createMockContext();
      await getEnsemblService().getSequenceById('ENSG00000139618', 'genomic', 0, 0, ctx);

      const url = mockFetch.mock.calls[0]?.[0] as string;
      expect(url).toContain('type=genomic');
      expect(url).not.toContain('expand_5prime');
      expect(url).not.toContain('expand_3prime');
    });

    it('does not append expand params for non-genomic types', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'ENST00000380152', seq: 'MPEEK' }));
      const ctx = createMockContext();
      await getEnsemblService().getSequenceById('ENST00000380152', 'protein', 10, 10, ctx);

      const url = mockFetch.mock.calls[0]?.[0] as string;
      expect(url).toContain('type=protein');
      expect(url).not.toContain('expand_5prime');
      expect(url).not.toContain('expand_3prime');
    });
  });

  describe('sequence molecule (issue #30)', () => {
    it('carries the molecule Ensembl returned, not the requested type', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ id: 'ENSP00000369497', molecule: 'protein', seq: 'MPIGSKERPT' }),
      );
      const record = await getEnsemblService().getSequenceById(
        'ENSP00000369497',
        'cdna',
        0,
        0,
        createMockContext(),
      );
      expect(record).toMatchObject({ type: 'cdna', molecule: 'protein', length: 10 });
    });

    it('carries the region molecule and omits it when Ensembl sends none', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({ id: 'chromosome:GRCh38:MT:1:4:1', molecule: 'dna', seq: 'GATC' }),
        )
        .mockResolvedValueOnce(jsonResponse({ id: 'ENST00000380152', seq: 'ACGT' }));
      const ctx = createMockContext();
      const region = await getEnsemblService().getSequenceByRegion(
        'homo_sapiens',
        'MT:1-4',
        0,
        0,
        ctx,
      );
      expect(region).toMatchObject({ type: 'genomic', molecule: 'dna' });
      const bare = await getEnsemblService().getSequenceById('ENST00000380152', 'cdna', 0, 0, ctx);
      expect(bare).not.toHaveProperty('molecule');
    });
  });

  describe('getSequenceByRegion (issue #14)', () => {
    it('builds a /sequence/region/ URL and honors expand params', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ id: 'chromosome:GRCh38:13', seq: 'ACGTACGT' }),
      );
      const ctx = createMockContext();
      await getEnsemblService().getSequenceByRegion(
        'homo_sapiens',
        '13:32315086-32315100',
        10,
        10,
        ctx,
      );

      // The colon in the region is percent-encoded on the wire; decode to assert the path shape.
      const url = decodeURIComponent(mockFetch.mock.calls[0]?.[0] as string);
      expect(url).toContain('/sequence/region/homo_sapiens/13:32315086-32315100');
      expect(url).toContain('expand_5prime=10');
      expect(url).toContain('expand_3prime=10');
    });
  });

  describe('error envelope classification (issue #34)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Runs a call to settlement, advancing the fake clock through every retry backoff. */
    async function settle<T>(promise: Promise<T>) {
      const tracked = track(promise);
      await vi.runAllTimersAsync();
      await tracked.done;
      return tracked.state;
    }

    const lookup = () =>
      getEnsemblService().lookupGeneById('ENSG00000139618', false, createMockContext());

    it.each(OUTAGE_ENVELOPES)(
      'maps a database-outage envelope to a retried ServiceUnavailable that omits the upstream text: %#',
      async (error) => {
        mockFetch.mockResolvedValue(jsonResponse({ error }, 400));
        const { error: thrown } = await settle(lookup());

        expect(thrown).toBeInstanceOf(McpError);
        const mcpError = thrown as McpError;
        expect(mcpError.code).toBe(-32000);
        expect(mcpError.message).toBe(
          'Ensembl is temporarily unavailable: its REST server lost its database connection. (failed after 4 attempts)',
        );
        expect(mcpError.data).toMatchObject({
          status: 400,
          retryAttempts: 4,
          recovery: { hint: expect.stringContaining('Retry the call') },
        });
        expect(mockFetch).toHaveBeenCalledTimes(4);
        const surface = JSON.stringify({ message: mcpError.message, data: mcpError.data });
        for (const leak of ['mysql', 'MySQL', 'DBI', 'homo_sapiens_core', '/nfs/', 'anonymous']) {
          expect(surface).not.toContain(leak);
        }
      },
    );

    it('succeeds when a retry after a database outage gets an answer', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ error: OUTAGE_ENVELOPES[0] }, 400))
        .mockResolvedValueOnce(jsonResponse({ id: 'ENSG00000139618', display_name: 'BRCA2' }));
      const { value, error } = await settle(lookup());
      expect(error).toBeUndefined();
      expect(value).toMatchObject({
        kind: 'gene',
        gene: { id: 'ENSG00000139618', displayName: 'BRCA2' },
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it.each([
      [
        'an unrecognized 400 envelope',
        400,
        'request for consequence of [A] matches reference [A]',
        -32007,
      ],
      ['an unrecognized 200 envelope', 200, 'Something unexpected happened', -32007],
      ['an unrecognized 404 envelope', 404, 'Something unexpected happened', -32001],
      ['a not-found message on a 400', 400, "ID 'ENSG99999999999' not found", -32001],
      ['a not-found message on a 500', 500, "ID 'ENSG99999999999' not found", -32001],
      ['an invalid message on a 500', 500, 'Invalid requested region 13:abc', -32007],
    ])('keeps Ensembl’s message, unretried, for %s', async (_label, status, error, code) => {
      mockFetch.mockResolvedValue(jsonResponse({ error }, status));
      const { error: thrown } = await settle(lookup());
      expect(thrown).toBeInstanceOf(McpError);
      expect(thrown).toMatchObject({ code, message: error });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('maps an unrecognized 5xx envelope to a retried ServiceUnavailable', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ error: 'Something went wrong upstream' }, 500));
      const { error: thrown } = await settle(lookup());
      expect(thrown).toMatchObject({
        code: -32000,
        message: 'Ensembl API returned HTTP 500. (failed after 4 attempts)',
        data: { status: 500, retryAttempts: 4 },
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it.each(TOOL_CALLS)(
      '%s reports an outage as a reasonless ServiceUnavailable with the retry hint',
      async (_label, def, args) => {
        mockFetch.mockResolvedValue(jsonResponse({ error: OUTAGE_ENVELOPES[1] }, 400));
        const { value: result } = await settle(runTool(def, args));
        const error = errorOf(result!);
        expect(error.code).toBe(-32000);
        expect(error.data?.reason).toBeUndefined();
        expect(error.data).toMatchObject({
          recovery: { hint: expect.stringContaining('Ensembl outage') },
        });
        const text = JSON.stringify(result);
        expect(text).not.toContain('DBI');
        expect(text).not.toContain('DBConnection');
      },
    );

    /** An uncaught Perl die inside Ensembl, as its REST server returns it (ensembl-rest#610). */
    const PERL_CRASH =
      'Can\'t call method "close" on unblessed reference at /nfs/public/ro/ensweb/live/rest/' +
      'www_110/ensembl-io/modules/Bio/EnsEMBL/IO/TabixParser.pm line 121.\n';

    it('maps an envelope carrying a Perl source location to a retried ServiceUnavailable without it', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ error: PERL_CRASH }, 400));
      const { error: thrown } = await settle(lookup());
      expect(thrown).toMatchObject({ code: -32000, data: { status: 400, retryAttempts: 4 } });
      expect(mockFetch).toHaveBeenCalledTimes(4);
      const surface = JSON.stringify({
        message: (thrown as McpError).message,
        data: (thrown as McpError).data,
      });
      for (const leak of ['/nfs/', '.pm line', 'TabixParser', 'unblessed']) {
        expect(surface).not.toContain(leak);
      }
    });

    it.each(TOOL_CALLS)(
      '%s reports an Ensembl-internal crash without a reason or its source path',
      async (_label, def, args) => {
        mockFetch.mockResolvedValue(jsonResponse({ error: PERL_CRASH }, 400));
        const { value: result } = await settle(runTool(def, args));
        const error = errorOf(result!);
        expect(error.code).toBe(-32000);
        expect(error.data?.reason).toBeUndefined();
        const text = JSON.stringify(result);
        expect(text).not.toContain('/nfs/');
        expect(text).not.toContain('TabixParser');
      },
    );

    it.each(TOOL_CALLS)(
      '%s reports a body that is not JSON as a reasonless ServiceUnavailable, never an input error',
      async (_label, def, args) => {
        mockFetch.mockResolvedValue({
          status: 200,
          ok: true,
          headers: { get: () => null },
          text: async () => '{"id":"ENSG0000013',
        } as unknown as Response);
        const { value: result } = await settle(runTool(def, args));
        const error = errorOf(result!);
        expect(error.code).toBe(-32000);
        expect(error.data?.reason).toBeUndefined();
      },
    );

    it('classifies a long adversarial envelope in linear time', async () => {
      // A near-miss of every pattern the envelope is tested against, none of them matching.
      const unit = 'could not connect to databas DBI connec not foun invali at /nfs/x lin ';
      const cpuMicros = async (size: number) => {
        const error = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
        mockFetch.mockResolvedValueOnce(jsonResponse({ error }, 400));
        const start = process.threadCpuUsage();
        const { error: thrown } = await settle(lookup());
        const used = process.threadCpuUsage(start);
        expect(thrown).toMatchObject({ code: -32007 });
        return used.user + used.system;
      };
      await cpuMicros(5_000); // warm-up
      const small = await cpuMicros(5_000);
      const large = await cpuMicros(320_000);
      // 64x the input: linear stays near 64x, quadratic would be ~4096x.
      expect(large / Math.max(small, 1)).toBeLessThan(256);
      expect(large).toBeLessThan(250_000);
    });
  });

  describe('per-attempt timeout and call deadline (issue #38)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const lookup = (ctx = createMockContext()) =>
      getEnsemblService().lookupGeneById('ENSG00000139618', false, ctx);

    /** The upper bound of withRetry's first backoff: 1000 ms base with 25% jitter. */
    const FIRST_BACKOFF_MAX = 1_250;

    it('pins the measured bounds', () => {
      expect(ENSEMBL_ATTEMPT_TIMEOUT_MS).toBe(180_000);
      expect(ENSEMBL_CALL_DEADLINE_MS).toBe(240_000);
    });

    it.each([
      ['never sends headers', stalledFetch],
      ['sends headers, then stalls the body', stalledBodyFetch],
    ])(
      'bounds an upstream that %s: retried at the attempt timeout, failed at the deadline',
      async (_label, stall) => {
        mockFetch.mockImplementation(stall);
        const { state, done } = track(lookup());

        await vi.advanceTimersByTimeAsync(ENSEMBL_ATTEMPT_TIMEOUT_MS - 1);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        const firstSignal = (mockFetch.mock.calls[0]![1] as RequestInit).signal!;
        expect(firstSignal.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(firstSignal.aborted).toBe(true);
        expect((firstSignal.reason as DOMException).name).toBe('TimeoutError');

        await vi.advanceTimersByTimeAsync(FIRST_BACKOFF_MAX);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(state.settledAt).toBeUndefined();

        const elapsed = ENSEMBL_ATTEMPT_TIMEOUT_MS + FIRST_BACKOFF_MAX;
        await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS - elapsed - 1);
        expect(state.settledAt).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1);
        await done;
        expect(state.settledAt).toBe(ENSEMBL_CALL_DEADLINE_MS);
        expect(state.error).toBeInstanceOf(McpError);
        expect(state.error).toMatchObject({
          code: -32004,
          data: {
            reason: 'retry_deadline_exceeded',
            deadlineMs: ENSEMBL_CALL_DEADLINE_MS,
            retryAttempts: 2,
          },
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('surfaces the attempt Timeout when it ends the last attempt before the deadline', async () => {
      // Three fast failures spend ~7 s of backoff; the fourth attempt stalls until its own timer.
      mockFetch
        .mockResolvedValueOnce(htmlPage())
        .mockResolvedValueOnce(htmlPage())
        .mockResolvedValueOnce(htmlPage())
        .mockImplementationOnce(stalledFetch);
      const { state, done } = track(lookup());
      await vi.runAllTimersAsync();
      await done;

      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(state.error).toMatchObject({
        code: -32004,
        message: 'Ensembl did not respond within 180s. (failed after 4 attempts)',
        data: { timeoutMs: ENSEMBL_ATTEMPT_TIMEOUT_MS, retryAttempts: 4 },
      });
      expect(state.settledAt).toBeLessThan(ENSEMBL_CALL_DEADLINE_MS);
      expect(state.settledAt).toBeGreaterThanOrEqual(ENSEMBL_ATTEMPT_TIMEOUT_MS);
    });

    it('returns the retry’s answer after an attempt times out', async () => {
      mockFetch
        .mockImplementationOnce(stalledBodyFetch)
        .mockResolvedValueOnce(jsonResponse({ id: 'ENSG00000139618', display_name: 'BRCA2' }));
      const { state, done } = track(lookup());
      await vi.advanceTimersByTimeAsync(ENSEMBL_ATTEMPT_TIMEOUT_MS + FIRST_BACKOFF_MAX);
      await done;
      expect(state.error).toBeUndefined();
      expect(state.value).toMatchObject({ kind: 'gene', gene: { displayName: 'BRCA2' } });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('leaves a normal response unaffected and no timer armed', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ id: 'ENSG00000139618', display_name: 'BRCA2' }),
      );
      const { state, done } = track(lookup());
      await vi.advanceTimersByTimeAsync(0);
      await done;
      expect(state.value).toMatchObject({ kind: 'gene', gene: { displayName: 'BRCA2' } });
      expect(state.settledAt).toBe(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ends at once, unretried and not as a timeout, when the caller cancels mid-request', async () => {
      mockFetch.mockImplementation(stalledFetch);
      const caller = new AbortController();
      const { state, done } = track(lookup(createMockContext({ signal: caller.signal })));

      await vi.advanceTimersByTimeAsync(5_000);
      caller.abort();
      await vi.advanceTimersByTimeAsync(0);
      await done;

      expect(state.settledAt).toBe(5_000);
      expect(state.error).toBe(caller.signal.reason);
      expect((state.error as DOMException).name).toBe('AbortError');
      await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ends at once, unretried, when the caller cancels mid-backoff', async () => {
      mockFetch.mockResolvedValue(htmlPage());
      const caller = new AbortController();
      const { state, done } = track(lookup(createMockContext({ signal: caller.signal })));

      await vi.advanceTimersByTimeAsync(500); // inside the first 750-1250 ms backoff
      expect(mockFetch).toHaveBeenCalledTimes(1);
      caller.abort();
      await vi.advanceTimersByTimeAsync(0);
      await done;

      expect(state.settledAt).toBe(500);
      expect(state.error).toBe(caller.signal.reason);
      await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('reports a cancelled tool call as RequestCancelled, not Timeout', async () => {
      mockFetch.mockImplementation(stalledFetch);
      const caller = new AbortController();
      const { state, done } = track(
        runToolContract(
          ensemblLookupGene,
          { id: 'ENSG00000139618' },
          { context: { signal: caller.signal } },
        ),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      caller.abort();
      await vi.advanceTimersByTimeAsync(0);
      await done;
      expect(state.settledAt).toBe(5_000);
      expect(errorOf(state.value!).code).toBe(-32011);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each(TOOL_CALLS)(
      '%s reports a stalled upstream as the deadline Timeout, never an input reason',
      async (_label, def, args) => {
        mockFetch.mockImplementation(stalledFetch);
        const { state, done } = track(runTool(def, args));
        await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS);
        await done;
        expect(state.settledAt).toBe(ENSEMBL_CALL_DEADLINE_MS);
        const error = errorOf(state.value!);
        expect(error.code).toBe(-32004);
        expect(error.data?.reason).toBe('retry_deadline_exceeded');
        expect(error.message).toContain('Ensembl request exceeded its 240000ms retry deadline');
      },
    );

    /** Answers after `ms` of fake time, or rejects as a real fetch does once its signal aborts. */
    const answerAfter = (ms: number, body: unknown) => (_url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(jsonResponse(body)), ms);
        init.signal!.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(init.signal!.reason);
          },
          { once: true },
        );
      });

    it('bounds a tool call by one deadline across all of its upstream requests', async () => {
      // A symbol that misses, then an xref, then the candidate lookup: three requests, each
      // well inside the attempt timeout, that together outlast the call deadline.
      mockFetch
        .mockImplementationOnce(
          answerAfter(100_000, { error: 'No valid lookup found for symbol HER2' }),
        )
        .mockImplementationOnce(answerAfter(100_000, [{ id: 'ENSG00000141736', type: 'gene' }]))
        .mockImplementationOnce(
          answerAfter(100_000, {
            ENSG00000141736: { id: 'ENSG00000141736', display_name: 'ERBB2' },
          }),
        );
      const { state, done } = track(runTool(ensemblLookupGene, { symbol: 'HER2' }));
      await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS);
      await done;

      expect(state.settledAt).toBe(ENSEMBL_CALL_DEADLINE_MS);
      const error = errorOf(state.value!);
      expect(error.code).toBe(-32004);
      expect(error.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        deadlineMs: ENSEMBL_CALL_DEADLINE_MS,
      });
      expect(error.message).toContain('Ensembl request exceeded its 240000ms retry deadline');
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('reports an unreachable upstream without its host name', async () => {
      mockFetch.mockRejectedValue(
        Object.assign(new Error('getaddrinfo ENOTFOUND ensembl-mirror.internal.example'), {
          code: 'ENOTFOUND',
        }),
      );
      const { state, done } = track(lookup());
      await vi.runAllTimersAsync();
      await done;
      expect(state.error).toMatchObject({ code: -32000, data: { retryAttempts: 4 } });
      expect(mockFetch).toHaveBeenCalledTimes(4);
      const surface = JSON.stringify({
        message: (state.error as McpError).message,
        data: (state.error as McpError).data,
      });
      expect(surface).not.toContain('ensembl-mirror.internal.example');
    });
  });

  describe('alias resolution (issue #20)', () => {
    const assemblyInfo = (...regions: string[]) => ({
      default_coord_system_version: 'GRCh38',
      top_level_region: regions.map((name) => ({ name, coord_system: 'chromosome' })),
    });
    const rawGene = (id: string, seq_region_name: string) => ({
      id,
      display_name: id,
      seq_region_name,
    });

    /** Route by path; each xref symbol maps to the IDs given. */
    function routeEnsembl(xrefs: Record<string, string[]>, regions: Record<string, string>) {
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.startsWith('/xrefs/symbol/')) {
          const symbol = decodeURIComponent(path.split('/')[4]!);
          return jsonResponse((xrefs[symbol] ?? []).map((id) => ({ id, type: 'gene' })));
        }
        if (path === '/lookup/id') {
          const { ids } = JSON.parse(init!.body as string) as { ids: string[] };
          return jsonResponse(
            Object.fromEntries(
              ids.map((id) => [id, regions[id] ? rawGene(id, regions[id]) : null]),
            ),
          );
        }
        if (path.startsWith('/info/assembly/')) return jsonResponse(assemblyInfo('1', '7', '8'));
        throw new Error(`Unmocked fetch: ${url}`);
      });
    }

    const paths = () => mockFetch.mock.calls.map((c) => new URL(c[0] as string).pathname);

    it('builds the gene-only xref URL and drops LRG and duplicate IDs', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          { id: 'ENSG00000141736', type: 'gene' },
          { id: 'LRG_724', type: 'gene' },
          { id: 'ENSG00000141736', type: 'gene' },
        ]),
      );
      const ids = await getEnsemblService().getGeneIdsBySymbol(
        'HER2/neu',
        'homo_sapiens',
        createMockContext(),
      );
      expect(ids).toEqual(['ENSG00000141736']);
      expect(mockFetch.mock.calls[0]?.[0]).toBe(
        'https://rest.ensembl.org/xrefs/symbol/homo_sapiens/HER2%2Fneu?object_type=gene',
      );
    });

    it('returns gene IDs in a stable order whatever order Ensembl lists them in', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          { type: 'gene', id: 'ENSG00000109436' },
          { id: 'ENSG00000085563', type: 'gene' },
        ]),
      );
      const ids = await getEnsemblService().getGeneIdsBySymbol(
        'MDR1',
        'homo_sapiens',
        createMockContext(),
      );
      expect(ids).toEqual(['ENSG00000085563', 'ENSG00000109436']);
    });

    it('does not cache an assembly answer that lists no reference regions', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ default_coord_system_version: 'GRCh38' }))
        .mockResolvedValueOnce(jsonResponse(assemblyInfo('1', '8')));
      const service = getEnsemblService();
      const ctx = createMockContext();
      expect([...(await service.getReferenceRegions('homo_sapiens', ctx))]).toEqual([]);
      expect([...(await service.getReferenceRegions('homo_sapiens', ctx))]).toEqual(['1', '8']);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('caches reference regions per species and never caches a failure', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ error: 'Something went wrong upstream' }))
        .mockResolvedValueOnce(jsonResponse(assemblyInfo('1', '2', 'X')))
        .mockResolvedValueOnce(jsonResponse(assemblyInfo('I', 'II')));
      const service = getEnsemblService();
      const ctx = createMockContext();
      await expect(service.getReferenceRegions('homo_sapiens', ctx)).rejects.toThrow();
      expect([...(await service.getReferenceRegions('homo_sapiens', ctx))]).toEqual([
        '1',
        '2',
        'X',
      ]);
      await service.getReferenceRegions('homo_sapiens', ctx);
      expect([...(await service.getReferenceRegions('caenorhabditis_elegans', ctx))]).toEqual([
        'I',
        'II',
      ]);
      expect(paths()).toEqual([
        '/info/assembly/homo_sapiens',
        '/info/assembly/homo_sapiens',
        '/info/assembly/caenorhabditis_elegans',
      ]);
    });

    it('sends no candidate lookup when no symbol has an xref gene', async () => {
      routeEnsembl({}, {});
      const result = await getEnsemblService().resolveSymbolAliases(
        ['NOPE_A', 'NOPE_B'],
        'homo_sapiens',
        false,
        createMockContext(),
      );
      expect([...result.values()]).toEqual([{ kind: 'none' }, { kind: 'none' }]);
      expect(paths().filter((p) => p === '/lookup/id')).toHaveLength(0);
    });

    it('resolves several symbols with one candidate lookup and one assembly fetch', async () => {
      routeEnsembl(
        {
          GPR172A: ['ENSG00000185803', 'ENSG00000285112'],
          MDR1: ['ENSG00000085563', 'ENSG00000109436'],
          // Two names for one gene: the shared ID is sent once.
          PAR1: ['ENSG00000185803'],
          GONE: ['ENSG00000000404'],
        },
        {
          ENSG00000185803: '8',
          ENSG00000285112: 'HG2419_PATCH',
          ENSG00000085563: '7',
          ENSG00000109436: '1',
        },
      );
      const result = await getEnsemblService().resolveSymbolAliases(
        ['GPR172A', 'MDR1', 'PAR1', 'GONE'],
        'homo_sapiens',
        false,
        createMockContext(),
      );
      expect(result.get('GPR172A')).toMatchObject({
        kind: 'gene',
        gene: { id: 'ENSG00000185803' },
      });
      expect(result.get('MDR1')).toMatchObject({
        kind: 'ambiguous',
        candidates: [{ id: 'ENSG00000085563' }, { id: 'ENSG00000109436' }],
      });
      expect(result.get('PAR1')).toMatchObject({ kind: 'gene', gene: { id: 'ENSG00000185803' } });
      // An xref ID /lookup/id answers null for (retired or not a gene) resolves to nothing.
      expect(result.get('GONE')).toEqual({ kind: 'none' });

      const lookupCalls = mockFetch.mock.calls.filter(
        (c) => new URL(c[0] as string).pathname === '/lookup/id',
      );
      expect(lookupCalls).toHaveLength(1);
      const { ids } = JSON.parse((lookupCalls[0]![1] as RequestInit).body as string) as {
        ids: string[];
      };
      expect(ids.sort()).toEqual(
        [
          'ENSG00000000404',
          'ENSG00000085563',
          'ENSG00000109436',
          'ENSG00000185803',
          'ENSG00000285112',
        ].sort(),
      );
      expect(paths().filter((p) => p.startsWith('/info/assembly/'))).toHaveLength(1);
    });

    it('keeps every candidate when the reference regions cannot be read', async () => {
      routeEnsembl(
        {
          GPR172A: ['ENSG00000185803', 'ENSG00000285112'],
          MDR1: ['ENSG00000085563', 'ENSG00000109436'],
        },
        {
          ENSG00000185803: '8',
          ENSG00000285112: 'HG2419_PATCH',
          ENSG00000085563: '7',
          ENSG00000109436: '1',
        },
      );
      const routed = mockFetch.getMockImplementation()!;
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) =>
        new URL(url).pathname.startsWith('/info/assembly/') ? htmlPage() : routed(url, init),
      );
      vi.useFakeTimers();
      try {
        const pending = getEnsemblService().resolveSymbolAliases(
          ['GPR172A', 'MDR1'],
          'homo_sapiens',
          false,
          createMockContext(),
        );
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.get('GPR172A')).toMatchObject({
          kind: 'ambiguous',
          candidates: [{ id: 'ENSG00000185803' }, { id: 'ENSG00000285112' }],
        });
        expect(result.get('MDR1')).toMatchObject({
          kind: 'ambiguous',
          candidates: [{ id: 'ENSG00000085563' }, { id: 'ENSG00000109436' }],
        });
        // One read for the call, retried as any request is, not one per symbol.
        const assemblyReads = paths().filter((p) => p.startsWith('/info/assembly/'));
        expect(new Set(assemblyReads)).toEqual(new Set(['/info/assembly/homo_sapiens']));
        expect(assemblyReads.length).toBeLessThanOrEqual(4);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('stable-ID version suffix (issue #41)', () => {
    const gene = { id: 'ENSG00000139618', display_name: 'BRCA2', seq_region_name: '13' };
    const urls = () => mockFetch.mock.calls.map((c) => c[0] as string);

    /** Every service method that sends a caller's stable ID upstream, with the URL it builds. */
    const SITES = [
      [
        'lookupGeneById',
        (id: string) => getEnsemblService().lookupGeneById(id, false, createMockContext()),
        gene,
        (id: string) => `https://rest.ensembl.org/lookup/id/${id}`,
      ],
      [
        'lookupGeneOnly',
        (id: string) => getEnsemblService().lookupGeneOnly(id, createMockContext()),
        { ...gene, object_type: 'Gene' },
        (id: string) => `https://rest.ensembl.org/lookup/id/${id}?expand=1&mane=1`,
      ],
      [
        'lookupTranscript',
        (id: string) => getEnsemblService().lookupTranscript(id, createMockContext()),
        { id: 'ENST00000380152', object_type: 'Transcript', Parent: 'ENSG00000139618' },
        (id: string) => `https://rest.ensembl.org/lookup/id/${id}`,
      ],
      [
        'lookupSpeciesById',
        (id: string) => getEnsemblService().lookupSpeciesById(id, createMockContext()),
        { id: 'ENSE00001439224', object_type: 'Exon', species: 'homo_sapiens' },
        (id: string) => `https://rest.ensembl.org/lookup/id/${id}`,
      ],
      [
        'getSequenceById',
        (id: string) => getEnsemblService().getSequenceById(id, 'cdna', 0, 0, createMockContext()),
        { id: 'ENST00000380152', seq: 'ACGT', molecule: 'dna' },
        (id: string) => `https://rest.ensembl.org/sequence/id/${id}?type=cdna`,
      ],
      [
        'getXrefsById',
        (id: string) => getEnsemblService().getXrefsById(id, undefined, createMockContext()),
        [],
        (id: string) => `https://rest.ensembl.org/xrefs/id/${id}`,
      ],
      [
        'getHomologyById',
        (id: string) =>
          getEnsemblService().getHomologyById(
            id,
            'homo_sapiens',
            'orthologues',
            undefined,
            createMockContext(),
          ),
        { data: [{ id: 'ENSG00000139618', homologies: [] }] },
        (id: string) =>
          `https://rest.ensembl.org/homology/id/homo_sapiens/${id}?type=orthologues&sequence=none`,
      ],
    ] as const;

    it.each(SITES)(
      '%s drops the version from an Ensembl stable ID',
      async (_m, call, body, url) => {
        for (const id of ['ENSG00000139618.19', 'ensg00000139618.2', 'LRG_1t1.1', 'LRG_1p1.12']) {
          mockFetch.mockResolvedValueOnce(jsonResponse(body));
          await call(id);
        }
        expect(urls()).toEqual([
          url('ENSG00000139618'),
          url('ensg00000139618'),
          url('LRG_1t1'),
          url('LRG_1p1'),
        ]);
      },
    );

    it.each(SITES)('%s forwards other IDs unchanged', async (_m, call, body, url) => {
      // Non-ENS (where .1 is part of the ID), unversioned, a short number, a bare dot, an
      // unversioned LRG transcript, and an LRG ID missing its gene number.
      const ids = [
        'AT3G52430.1',
        'ENSG00000139618',
        'ENSG0013961.17',
        'ENSG00000139618.',
        'LRG_1t1',
        'LRG_t1.1',
      ];
      for (const id of ids) {
        mockFetch.mockResolvedValueOnce(jsonResponse(body));
        await call(id);
      }
      expect(urls()).toEqual(ids.map((id) => url(encodeURIComponent(id))));
    });

    it('lookupGenesBatch sends each stable ID once, unversioned, keyed back by the submitted ID', async () => {
      mockFetch.mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        const { ids } = JSON.parse(init!.body as string) as { ids: string[] };
        // Ensembl keys the answer by the ID as sent, and answers a versioned one null.
        return jsonResponse(
          Object.fromEntries(ids.map((id) => [id, id === 'ENSG00000139618' ? gene : null])),
        );
      });
      const result = await getEnsemblService().lookupGenesBatch(
        ['ENSG00000139618.19', 'ENSG00000139618', 'ENSG00000139618.3', 'AT3G52430.1'],
        false,
        createMockContext(),
      );
      const { ids } = JSON.parse((mockFetch.mock.calls[0]![1] as RequestInit).body as string) as {
        ids: string[];
      };
      expect(ids).toEqual(['ENSG00000139618', 'AT3G52430.1']);
      expect([...result.keys()]).toEqual([
        'ENSG00000139618.19',
        'ENSG00000139618',
        'ENSG00000139618.3',
        'AT3G52430.1',
      ]);
      expect(result.get('ENSG00000139618.3')).toMatchObject({
        kind: 'gene',
        gene: { id: 'ENSG00000139618' },
      });
      expect(result.get('AT3G52430.1')).toEqual({ kind: 'not_found' });
    });

    describe('version-suffix pattern cost over a caller-sized ID (timing)', () => {
      /**
       * Least thread-CPU microseconds per call across five batches of `batch` lookups, so a
       * small input is timed over enough calls to rise above the clock's resolution.
       */
      async function cpuPerCall(id: string, batch: number): Promise<number> {
        let least = Number.POSITIVE_INFINITY;
        for (let rep = 0; rep < 5; rep++) {
          const ctx = createMockContext();
          const start = process.threadCpuUsage();
          for (let i = 0; i < batch; i++) await getEnsemblService().lookupTranscript(id, ctx);
          const used = process.threadCpuUsage(start);
          least = Math.min(least, (used.user + used.system) / batch);
          mockFetch.mockClear();
        }
        return least;
      }

      /**
       * Each shape grows 64x from its baseline. Bun's regex engine changes mode past ~80k
       * characters on some shapes, so the line-break shapes stop at 64k and the digit run,
       * which never changes mode, carries the 5k -> 320k span.
       */
      const SHAPES = [
        // The LRG branch's worst case: each run backtracks into a class it is disjoint from.
        [
          'a long digit run',
          (n: number) => {
            const run = '1'.repeat(n / 3);
            return `LRG_${run}t${run}.${run}x`;
          },
          5_000,
        ],
        [
          'one long line ending in a break',
          (n: number) => `LRG_1t1.1${'§1 x'.repeat(n / 4)}\ny`,
          1_000,
        ],
        ['breaks throughout', (n: number) => `LRG_1t1.1${'  \r\n'.repeat(n / 4)}`, 1_000],
      ] as const;

      it.each(SHAPES)('stays linear over %s', { timeout: 0 }, async (_shape, make, base) => {
        mockFetch.mockImplementation(async () =>
          jsonResponse({ id: 'LRG_1t1', object_type: 'Transcript', Parent: 'LRG_1' }),
        );
        const batchFor = (size: number) => Math.max(1, Math.round((64 * base) / size));
        await cpuPerCall(make(base), batchFor(base)); // warm-up
        let atLargest = 0;
        for (let size = base * 2; size <= base * 64; size *= 2) {
          // The baseline is timed again beside each size; the least growth across the pairs counts.
          let growth = Number.POSITIVE_INFINITY;
          for (let pair = 0; pair < 3; pair++) {
            const baseline = await cpuPerCall(make(base), batchFor(base));
            atLargest = await cpuPerCall(make(size), batchFor(size));
            growth = Math.min(growth, atLargest / Math.max(baseline, 1));
          }
          // Linear with 4x slack: under 256 across the full 64x span, where quadratic nears 4096.
          expect(growth).toBeLessThan(4 * (size / base));
        }
        expect(atLargest).toBeLessThan(100_000);
      });
    });
  });

  describe('cross-division homology (issue #55)', () => {
    const FLY_GENE = 'FBgn0039044';
    const HUMAN_TARGETS = ['ENSG00000078900', 'ENSG00000141510', 'ENSG00000073282'];
    const PAN_SET_URL =
      'https://rest.ensembl.org/info/compara/species_sets/PROTEIN_TREES?compara=pan_homology';
    const ID_URL = `https://rest.ensembl.org/homology/id/drosophila_melanogaster/${FLY_GENE}`;
    const SYMBOL_URL = 'https://rest.ensembl.org/homology/symbol/drosophila_melanogaster/p53';
    /** What the pan-taxonomic comparison answers for the fly gene, as rest.ensembl.org does. */
    const flyRows = {
      data: [
        {
          id: FLY_GENE,
          homologies: HUMAN_TARGETS.map((id) => ({
            type: 'ortholog_one2many',
            taxonomy_level: 'Metazoa',
            target: { id, species: 'homo_sapiens', perc_id: 14.7583, perc_pos: 29.2621 },
          })),
        },
      ],
    };
    const panSet = (
      members = [
        'drosophila_melanogaster',
        'homo_sapiens',
        'plasmodium_falciparum',
        'arabidopsis_thaliana',
      ],
    ) => [
      { species_set_group: 'collection-default', method: 'PROTEIN_TREES', species_set: members },
    ];

    /**
     * Mirrors rest.ensembl.org: a source's own comparison answers a target outside it with a
     * GenomeDB miss, the pan-taxonomic comparison answers `panRows`, and the species-set
     * endpoint answers through `members`.
     */
    function routeCompara(
      members: (signal: AbortSignal) => Promise<Response> | Response = () => jsonResponse(panSet()),
      panRows: unknown = flyRows,
    ) {
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        const { origin, pathname, searchParams } = new URL(url);
        if (origin !== 'https://rest.ensembl.org') throw new Error(`Unmocked fetch: ${url}`);
        if (pathname === '/info/compara/species_sets/PROTEIN_TREES') return members(init!.signal!);
        if (pathname.startsWith('/homology/')) {
          if (searchParams.get('compara') === 'pan_homology') return jsonResponse(panRows);
          const target = searchParams.get('target_species');
          return jsonResponse({ error: `Could not find a GenomeDB named '${target}'` }, 400);
        }
        throw new Error(`Unmocked fetch: ${url}`);
      });
    }

    const urls = () => mockFetch.mock.calls.map((c) => c[0] as string);
    const membershipReads = () => urls().filter((url) => url === PAN_SET_URL).length;
    const byId = (
      target: string | undefined,
      species = 'drosophila_melanogaster',
      ctx = createMockContext(),
    ) => getEnsemblService().getHomologyById(FLY_GENE, species, 'orthologues', target, ctx);

    it.each([
      ['getHomologyById', () => byId('homo_sapiens'), ID_URL],
      [
        'getHomologyBySymbol',
        () =>
          getEnsemblService().getHomologyBySymbol(
            'p53',
            'drosophila_melanogaster',
            'orthologues',
            'homo_sapiens',
            createMockContext(),
          ),
        SYMBOL_URL,
      ],
    ] as const)(
      '%s repeats a GenomeDB miss on the pan-taxonomic comparison when both species are in it',
      async (_method, call, base) => {
        routeCompara();
        const result = await call();
        expect(result.comparison).toBe('pan_homology');
        expect(result.resolvedQueryId).toBe(FLY_GENE);
        expect(result.homologs.map((h) => h.targetId)).toEqual(HUMAN_TARGETS);
        expect(result.homologs[1]).toEqual({
          targetId: 'ENSG00000141510',
          targetSpecies: 'homo_sapiens',
          type: 'ortholog_one2many',
          percId: 14.7583,
          percPos: 29.2621,
          taxonomyLevel: 'Metazoa',
        });
        expect(urls()).toEqual([
          `${base}?type=orthologues&sequence=none&target_species=homo_sapiens`,
          PAN_SET_URL,
          `${base}?type=orthologues&sequence=none&target_species=homo_sapiens&compara=pan_homology`,
        ]);
      },
    );

    it('answers no homologs when the pan-taxonomic comparison has no tree for the gene', async () => {
      routeCompara(undefined, { data: [] });
      const result = await byId('arabidopsis_thaliana');
      expect(result).toEqual({ homologs: [], comparison: 'pan_homology' });
      expect(urls().at(-1)).toBe(
        `${ID_URL}?type=orthologues&sequence=none&target_species=arabidopsis_thaliana&compara=pan_homology`,
      );
    });

    it('checks membership without regard to case and sends the target as given', async () => {
      routeCompara();
      const result = await byId('Homo_Sapiens');
      expect(result.comparison).toBe('pan_homology');
      expect(urls().at(-1)).toBe(
        `${ID_URL}?type=orthologues&sequence=none&target_species=Homo_Sapiens&compara=pan_homology`,
      );
    });

    it.each([
      [
        'target',
        'rattus_norvegicus',
        'drosophila_melanogaster',
        "rattus_norvegicus is outside the homology comparison Ensembl runs for drosophila_melanogaster, and Ensembl's pan-taxonomic comparison does not list rattus_norvegicus among its species, which it names in Ensembl's internal form (homo_sapiens).",
      ],
      [
        'source',
        'homo_sapiens',
        'caenorhabditis_briggsae',
        "homo_sapiens is outside the homology comparison Ensembl runs for caenorhabditis_briggsae, and Ensembl's pan-taxonomic comparison does not list caenorhabditis_briggsae among its species, which it names in Ensembl's internal form (homo_sapiens). To reach homo_sapiens, omit target_species to find this gene's ortholog in a species that comparison holds (caenorhabditis_elegans for a Caenorhabditis gene), then query from that ortholog.",
      ],
    ])(
      'fails target_not_compared with no pan request when the %s is outside the pan-taxonomic comparison',
      async (_side, target, species, message) => {
        routeCompara();
        const error = await byId(target, species).catch((err: unknown) => err);
        expect(error).toBeInstanceOf(McpError);
        expect(error).toMatchObject({ code: -32007, data: { reason: 'target_not_compared' } });
        expect((error as McpError).message).toBe(message);
        expect(urls()).toEqual([
          `https://rest.ensembl.org/homology/id/${species}/${FLY_GENE}?type=orthologues&sequence=none&target_species=${target}`,
          PAN_SET_URL,
        ]);
      },
    );

    it('reads the membership once for the process', async () => {
      routeCompara();
      await byId('homo_sapiens');
      await expect(byId('rattus_norvegicus')).rejects.toMatchObject({
        data: { reason: 'target_not_compared' },
      });
      await byId('arabidopsis_thaliana');
      expect(membershipReads()).toBe(1);
      expect(urls()).toHaveLength(6);
    });

    it.each([
      ['an error envelope', () => jsonResponse({ error: 'Something went wrong upstream' }, 400)],
      ['a set listing no species', () => jsonResponse(panSet([]))],
    ])(
      'degrades a failed membership read (%s) to target_not_compared and keeps nothing',
      async (_label, failure) => {
        let reads = 0;
        routeCompara(() => (++reads === 1 ? failure() : jsonResponse(panSet())));
        const error = await byId('homo_sapiens').catch((err: unknown) => err);
        expect(error).toMatchObject({ code: -32007, data: { reason: 'target_not_compared' } });
        expect((error as McpError).message).toBe(
          "homo_sapiens is outside the homology comparison Ensembl runs for drosophila_melanogaster, and the species list of Ensembl's pan-taxonomic comparison could not be read, so the pair was not tried there; retrying later may answer it.",
        );
        expect(await byId('homo_sapiens')).toMatchObject({ comparison: 'pan_homology' });
        expect(membershipReads()).toBe(2);
      },
    );

    it('sends one request for an answer, an unknown species, or no target_species', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(flyRows))
        .mockResolvedValueOnce(
          jsonResponse({ error: "Can not find internal name for species 'not_a_species'" }, 400),
        )
        .mockResolvedValueOnce(jsonResponse(flyRows));
      expect(await byId('caenorhabditis_elegans')).not.toHaveProperty('comparison');
      await expect(byId('not_a_species')).rejects.toThrow(
        "Can not find internal name for species 'not_a_species'",
      );
      expect(await byId(undefined)).not.toHaveProperty('comparison');
      expect(urls()).toEqual([
        `${ID_URL}?type=orthologues&sequence=none&target_species=caenorhabditis_elegans`,
        `${ID_URL}?type=orthologues&sequence=none&target_species=not_a_species`,
        `${ID_URL}?type=orthologues&sequence=none`,
      ]);
    });

    describe('one membership read shared by concurrent calls', () => {
      /** Species-set requests, by their signals; each answers after `ms` unless aborted first. */
      const reads: AbortSignal[] = [];

      beforeEach(() => {
        vi.useFakeTimers();
        reads.length = 0;
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      const membersAfter = (ms: number) => (signal: AbortSignal) => {
        reads.push(signal);
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(jsonResponse(panSet())), ms);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      };
      const stop = () => new DOMException('Caller stopped', 'AbortError');

      it('answers every waiting call, and one caller cancelling fails only that call', async () => {
        routeCompara(membersAfter(1_000));
        const caller = new AbortController();
        const cancelled = track(
          byId('homo_sapiens', undefined, createMockContext({ signal: caller.signal })),
        );
        const waiting = track(byId('arabidopsis_thaliana'));
        await vi.advanceTimersByTimeAsync(500);
        caller.abort(stop());
        await vi.advanceTimersByTimeAsync(0);
        expect(cancelled.state.settledAt).toBe(500);
        expect(cancelled.state.error).toMatchObject({
          name: 'AbortError',
          message: 'Caller stopped',
        });
        expect(reads[0]?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(500);
        await Promise.all([cancelled.done, waiting.done]);
        expect(waiting.state.settledAt).toBe(1_000);
        expect(waiting.state.value).toMatchObject({ comparison: 'pan_homology' });
        expect(reads).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('stops the read when its last caller cancels, and the next call reads again', async () => {
        routeCompara(membersAfter(1_000));
        const caller = new AbortController();
        const cancelled = track(
          byId('homo_sapiens', undefined, createMockContext({ signal: caller.signal })),
        );
        await vi.advanceTimersByTimeAsync(500);
        caller.abort(stop());
        await vi.advanceTimersByTimeAsync(0);
        await cancelled.done;
        expect(cancelled.state.error).toMatchObject({ name: 'AbortError' });
        expect(reads[0]?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);

        const next = track(byId('homo_sapiens'));
        await vi.advanceTimersByTimeAsync(1_000);
        await next.done;
        expect(next.state.value).toMatchObject({ comparison: 'pan_homology' });
        expect(reads).toHaveLength(2);
      });

      it('bounds the wait by the call deadline and degrades to target_not_compared', async () => {
        // The source's comparison takes 170 s to answer its miss; the membership read stalls.
        mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          const { pathname } = new URL(url);
          if (pathname === '/info/compara/species_sets/PROTEIN_TREES') {
            reads.push(init!.signal!);
            return onAbort(init!.signal!);
          }
          await new Promise((resolve) => setTimeout(resolve, 170_000));
          return jsonResponse({ error: "Could not find a GenomeDB named 'homo_sapiens'" }, 400);
        });
        const call = track(byId('homo_sapiens'));
        await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS - 1);
        expect(call.state.settledAt).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        await call.done;
        expect(call.state.settledAt).toBe(ENSEMBL_CALL_DEADLINE_MS);
        expect(call.state.error).toMatchObject({
          code: -32007,
          data: { reason: 'target_not_compared' },
        });
        expect(reads).toHaveLength(1);
        expect(reads[0]?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('reports a call cancelled during the read as RequestCancelled', async () => {
        routeCompara(membersAfter(1_000));
        const caller = new AbortController();
        const result = track(
          runToolContract(
            ensemblGetHomology,
            { id: FLY_GENE, species: 'drosophila_melanogaster', target_species: 'homo_sapiens' },
            { context: { signal: caller.signal } },
          ),
        );
        await vi.advanceTimersByTimeAsync(500);
        caller.abort(stop());
        await vi.advanceTimersByTimeAsync(0);
        await result.done;
        expect(errorOf(result.state.value!).code).toBe(-32011);
        expect(reads[0]?.aborted).toBe(true);
        expect(urls()).toEqual([
          `${ID_URL}?type=orthologues&sequence=none&target_species=homo_sapiens`,
          PAN_SET_URL,
        ]);
      });
    });
  });

  describe('canonical transcript without a version (issue #56)', () => {
    /** Ensembl builds canonical_transcript as `<id>.<version>`, leaving the version empty when there is none. */
    it.each([
      ['FBtr0084360.', 'FBtr0084360'],
      ['AT2G18790.1.', 'AT2G18790.1'],
      ['YFL039C_mRNA.', 'YFL039C_mRNA'],
      ['ENST00000269305.9', 'ENST00000269305.9'],
      ['ENST00000269305', 'ENST00000269305'],
      ['X..', 'X.'],
    ])('maps canonical_transcript %j to %j', async (canonical_transcript, expected) => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'G', canonical_transcript }));
      const found = await getEnsemblService().lookupGeneById('G', false, createMockContext());
      expect(found).toMatchObject({ kind: 'gene', gene: { canonicalTranscript: expected } });
    });
  });

  describe('xref provenance (issue #59)', () => {
    const go = {
      dbname: 'GO',
      db_display_name: 'GO',
      primary_id: 'GO:0000978',
      display_id: 'GO:0000978',
      description: 'RNA polymerase II cis-regulatory region sequence-specific DNA binding',
      synonyms: [],
      version: '0',
    };
    const base = {
      dbname: 'GO',
      dbDisplayName: 'GO',
      primaryId: 'GO:0000978',
      displayId: 'GO:0000978',
      description: go.description,
    };

    it.each([
      [
        'a projection',
        {
          ...go,
          db_display_name: 'Projected GO',
          info_type: 'PROJECTION',
          info_text: 'from mus_musculus translation ENSMUSP00000104298',
          linkage_types: ['IEA'],
        },
        {
          ...base,
          dbDisplayName: 'Projected GO',
          infoType: 'PROJECTION',
          infoText: 'from mus_musculus translation ENSMUSP00000104298',
          linkageTypes: ['IEA'],
        },
      ],
      [
        'several evidence codes',
        { ...go, info_type: 'DIRECT', info_text: 'UniProt', linkage_types: ['IEA', 'IDA', 'IMP'] },
        { ...base, infoType: 'DIRECT', infoText: 'UniProt', linkageTypes: ['IEA', 'IDA', 'IMP'] },
      ],
      [
        'a blank info_text and no linkage_types',
        { ...go, info_type: 'DEPENDENT', info_text: '' },
        { ...base, infoType: 'DEPENDENT' },
      ],
      [
        'an empty linkage_types',
        { ...go, info_type: 'DIRECT', linkage_types: [] },
        { ...base, infoType: 'DIRECT' },
      ],
      ['none of the three', go, base],
    ])('carries %s', async (_case, raw, expected) => {
      mockFetch.mockResolvedValueOnce(jsonResponse([raw]));
      const xrefs = await getEnsemblService().getXrefsById(
        'ENST00000269305',
        'GO',
        createMockContext(),
      );
      expect(xrefs).toEqual([expected]);
    });
  });

  describe('mitochondrion alias check (issue #39)', () => {
    /** What /info/assembly/{species}/{name}?synonyms=1 answers, mirroring rest.ensembl.org. */
    const RESOLVED: Record<string, { status?: number; body: unknown }> = {
      // An unrelated patch scaffold; which one varies between calls, never the mitochondrion.
      'homo_sapiens/chrM': {
        body: {
          coordinate_system: 'scaffold',
          length: 140567,
          synonyms: [
            { dbname: 'INSDC', name: 'MU273394.1' },
            { dbname: 'UCSC', name: 'chrX_MU273394v1_fix' },
          ],
        },
      },
      'homo_sapiens/CHRM': {
        body: {
          coordinate_system: 'chromosome',
          length: 16569,
          synonyms: [
            { dbname: 'UCSC', name: 'chrM' },
            { dbname: 'RefSeq_genomic', name: 'NC_012920.1' },
          ],
        },
      },
      'drosophila_melanogaster/M': {
        body: {
          coordinate_system: 'primary_assembly',
          length: 19524,
          synonyms: [
            { dbname: 'INSDC_submitted_name', name: 'mitochondrion_genome' },
            { dbname: 'GenBank', name: 'chrM' },
          ],
        },
      },
      'apis_mellifera/M': {
        body: {
          coordinate_system: 'primary_assembly',
          length: 16343,
          synonyms: [
            { dbname: 'GenBank', name: 'MT' },
            { dbname: 'INSDC', name: 'CM009947.2' },
          ],
        },
      },
      'caenorhabditis_elegans/chrM': {
        body: {
          coordinate_system: 'contig',
          length: 36355,
          synonyms: [{ dbname: 'wormbase_id', name: 'M01F1' }],
        },
      },
      'plasmodium_falciparum/chrM': {
        body: { synonyms: [{ dbname: 'BRC4_Community_Symbol', name: 'MAL1' }] },
      },
      'danio_rerio/chrM': { status: 400, body: { error: 'No slice found for location chrM' } },
      'not_a_species/chrM': {
        status: 400,
        body: { error: "Can not find internal name for species 'not_a_species'" },
      },
    };
    const TOP_LEVEL: Record<string, string[]> = {
      homo_sapiens: ['1', '13', 'X', 'MT', 'KI270757.1'],
      caenorhabditis_elegans: ['I', 'II', 'X', 'MtDNA'],
      danio_rerio: ['1', 'MT'],
      plasmodium_falciparum: ['Pf3D7_01_v3', 'Pf3D7_MIT_v3'],
    };

    beforeEach(() => {
      mockFetch.mockImplementation(async (url: string) => {
        const { pathname, search } = new URL(url);
        const [, , , species = '', name] = pathname.split('/').map(decodeURIComponent);
        const answer = name === undefined ? undefined : RESOLVED[`${species}/${name}`];
        if (answer && search === '?synonyms=1') return jsonResponse(answer.body, answer.status);
        if (name === undefined && TOP_LEVEL[species]) {
          return jsonResponse({
            default_coord_system_version: 'X',
            top_level_region: TOP_LEVEL[species].map((n) => ({ name: n, coord_system: 'c' })),
          });
        }
        throw new Error(`Unmocked fetch: ${url}`);
      });
    });

    const paths = () =>
      mockFetch.mock.calls.map((c) => {
        const { pathname, search } = new URL(c[0] as string);
        return pathname + search;
      });

    it.each([
      ['drosophila_melanogaster', 'M'],
      ['apis_mellifera', 'M'],
      ['homo_sapiens', 'CHRM'],
    ])('passes %s %s, which Ensembl resolves to the mitochondrion', async (species, name) => {
      const check = await getEnsemblService().checkMitochondrionAlias(
        species,
        name,
        createMockContext(),
      );
      expect(check).toEqual({ resolves: true });
      expect(paths()).toEqual([`/info/assembly/${species}/${name}?synonyms=1`]);
    });

    it.each([
      ['homo_sapiens', 'chrM', 'MT'],
      ['caenorhabditis_elegans', 'chrM', 'MtDNA'],
      ['danio_rerio', 'chrM', 'MT'],
    ])('fails %s %s and names the mitochondrion %s', async (species, name, mitochondrion) => {
      const check = await getEnsemblService().checkMitochondrionAlias(
        species,
        name,
        createMockContext(),
      );
      expect(check).toEqual({ resolves: false, mitochondrion });
      expect(paths()).toEqual([
        `/info/assembly/${species}/${name}?synonyms=1`,
        `/info/assembly/${species}`,
      ]);
    });

    it('omits the name when no reference region is recognizably the mitochondrion', async () => {
      const check = await getEnsemblService().checkMitochondrionAlias(
        'plasmodium_falciparum',
        'chrM',
        createMockContext(),
      );
      expect(check).toEqual({ resolves: false });
    });

    it('keeps each verdict for the process, keyed by species and spelling', async () => {
      const service = getEnsemblService();
      for (let i = 0; i < 3; i++) {
        await service.checkMitochondrionAlias('homo_sapiens', 'chrM', createMockContext());
        await service.checkMitochondrionAlias('homo_sapiens', 'CHRM', createMockContext());
      }
      expect(paths()).toEqual([
        '/info/assembly/homo_sapiens/chrM?synonyms=1',
        '/info/assembly/homo_sapiens',
        '/info/assembly/homo_sapiens/CHRM?synonyms=1',
      ]);
    });

    it('fails without a name when the reference regions cannot be read', async () => {
      mockFetch.mockImplementation(async (url: string) =>
        url.endsWith('?synonyms=1')
          ? jsonResponse(RESOLVED['homo_sapiens/chrM']!.body)
          : htmlPage(),
      );
      vi.useFakeTimers();
      try {
        const pending = getEnsemblService().checkMitochondrionAlias(
          'homo_sapiens',
          'chrM',
          createMockContext(),
        );
        await vi.runAllTimersAsync();
        expect(await pending).toEqual({ resolves: false });
      } finally {
        vi.useRealTimers();
      }
    });

    it('surfaces an unrecognized species with Ensembl’s message unchanged', async () => {
      await expect(
        getEnsemblService().checkMitochondrionAlias('not_a_species', 'chrM', createMockContext()),
      ).rejects.toThrow("Can not find internal name for species 'not_a_species'");
    });
  });

  describe('lookupGeneById and lookupGenesBatch object types (issue #67)', () => {
    const EXPAND_REFUSAL = { error: 'Expand option only available for Genes and Transcripts' };

    it('keeps the expand refusal when the unexpanded follow-up omits object_type', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(EXPAND_REFUSAL, 400))
        .mockResolvedValueOnce(jsonResponse({ id: 'ENSP00000333994', Parent: 'ENST00000335295' }));
      await expect(
        getEnsemblService().lookupGeneById('ENSP00000333994', true, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: EXPAND_REFUSAL.error,
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('passes a non-expand 400 on lookupGeneById through without a second request', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ error: 'Cannot expand this record today' }, 400),
      );
      await expect(
        getEnsemblService().lookupGeneById('ENSG00000244734', true, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: 'Cannot expand this record today',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('propagates errors and caller cancellation on lookupGeneById unexpanded follow-up', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(EXPAND_REFUSAL, 400))
        .mockResolvedValueOnce(jsonResponse({ error: 'Lookup refused' }, 400));
      await expect(
        getEnsemblService().lookupGeneById('ENSP00000333994', true, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: 'Lookup refused',
      });

      const controller = new AbortController();
      mockFetch
        .mockResolvedValueOnce(jsonResponse(EXPAND_REFUSAL, 400))
        .mockImplementationOnce(() => {
          controller.abort();
          return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      await expect(
        getEnsemblService().lookupGeneById(
          'ENSP00000333994',
          true,
          createMockContext({ signal: controller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('returns an empty Map with zero requests for lookupGenesBatch([])', async () => {
      const result = await getEnsemblService().lookupGenesBatch([], false, createMockContext());
      expect(result.size).toBe(0);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('guards prototype keys in both primary and secondary lookupGenesBatch responses', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({})).mockResolvedValueOnce(jsonResponse({}));
      const result = await getEnsemblService().lookupGenesBatch(
        ['constructor', 'toString'],
        true,
        createMockContext(),
      );
      expect(result.get('constructor')).toEqual({ kind: 'not_found' });
      expect(result.get('toString')).toEqual({ kind: 'not_found' });
    });

    it('deduplicates versioned non-expandable IDs in the secondary POST and attributes both spellings', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ ENSP00000333994: null }))
        .mockResolvedValueOnce(
          jsonResponse({
            ENSP00000333994: {
              id: 'ENSP00000333994',
              object_type: 'Translation',
              Parent: 'ENST00000335295',
            },
          }),
        );
      const result = await getEnsemblService().lookupGenesBatch(
        ['ENSP00000333994.3', 'ENSP00000333994'],
        true,
        createMockContext(),
      );
      const secondBody = JSON.parse((mockFetch.mock.calls[1]![1] as RequestInit).body as string);
      expect(secondBody).toEqual({ ids: ['ENSP00000333994'] });
      expect(result.get('ENSP00000333994.3')).toEqual({
        kind: 'other',
        objectType: 'Translation',
        parentId: 'ENST00000335295',
      });
      expect(result.get('ENSP00000333994')).toEqual({
        kind: 'other',
        objectType: 'Translation',
        parentId: 'ENST00000335295',
      });
    });
  });

  describe('malformed HTTP 200 container validation (issue #85)', () => {
    it.each(TOOL_CALLS)(
      '%s fails unretried as reasonless ServiceUnavailable on HTTP 200 {} (except POST /lookup/id)',
      async (label, def, args) => {
        // POST /lookup/id legitimately returns {} for all-miss batches; covered separately for non-objects.
        if (label === 'ensembl_lookup_gene (ids)') return;
        mockFetch.mockResolvedValue(jsonResponse({}));
        const result = await runTool(def, args);
        expect(result.isError).toBe(true);
        const error = errorOf(result);
        expect(error.code).toBe(-32000);
        expect(error.data?.reason).toBeUndefined();
        // Region+allele VEP sends one optional /info/assembly bounds read before the unretried /vep call.
        const expectedCalls = label === 'ensembl_predict_variant (region)' ? 2 : 1;
        expect(mockFetch).toHaveBeenCalledTimes(expectedCalls);
        if (label === 'ensembl_predict_variant (region)') {
          const vepCalls = mockFetch.mock.calls.filter(([u]) => String(u).includes('/vep/'));
          expect(vepCalls).toHaveLength(1);
        }
      },
    );

    it.each([
      ['[]', []],
      ['null', null],
      ['a string primitive', 'unexpected'],
      ['a numeric primitive', 42],
      ['an entry missing id', { ENSG00000139618: { display_name: 'BRCA2' } }],
      ['an entry that is a primitive', { ENSG00000139618: 'BRCA2' }],
    ])(
      'rejects %s on POST /lookup/id (lookupGenesBatch) unretried as ServiceUnavailable',
      async (_label, payload) => {
        mockFetch.mockResolvedValue(jsonResponse(payload));
        await expect(
          getEnsemblService().lookupGenesBatch(['ENSG00000139618'], false, createMockContext()),
        ).rejects.toMatchObject({ code: -32000 });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['[]', []],
      ['null', null],
      ['a primitive', 'oops'],
      ['an entry missing id', { BRCA2: { display_name: 'BRCA2' } }],
    ])(
      'rejects %s on POST /lookup/symbol (lookupSymbolsBatch) unretried as ServiceUnavailable',
      async (_label, payload) => {
        mockFetch.mockResolvedValue(jsonResponse(payload));
        await expect(
          getEnsemblService().lookupSymbolsBatch(
            ['BRCA2'],
            'homo_sapiens',
            false,
            createMockContext(),
          ),
        ).rejects.toMatchObject({ code: -32000 });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['[]', []],
      ['null', null],
      ['a primitive', 123],
    ])(
      'rejects %s on /info/assembly/{species} (getDefaultAssemblyName & getReferenceRegions) unretried',
      async (_label, payload) => {
        mockFetch.mockResolvedValue(jsonResponse(payload));
        const service = getEnsemblService();
        const ctx = createMockContext();
        await expect(service.getDefaultAssemblyName('homo_sapiens', ctx)).rejects.toMatchObject({
          code: -32000,
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        mockFetch.mockClear();
        await expect(service.getReferenceRegions('homo_sapiens', ctx)).rejects.toMatchObject({
          code: -32000,
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      },
    );

    it('rejects {} on checkMitochondrionAlias as ServiceUnavailable without caching false', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({})).mockResolvedValueOnce(
        jsonResponse({
          coordinate_system: 'chromosome',
          length: 16569,
          assembly_name: 'GRCh38',
          synonyms: [{ dbname: 'UCSC', name: 'chrM' }],
        }),
      );
      const service = getEnsemblService();
      const ctx = createMockContext();
      await expect(
        service.checkMitochondrionAlias('homo_sapiens', 'CHRM', ctx),
      ).rejects.toMatchObject({
        code: -32000,
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      // The malformed response was not cached as false, so the next call succeeds.
      expect(await service.checkMitochondrionAlias('homo_sapiens', 'CHRM', ctx)).toEqual({
        resolves: true,
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('rejects {} on /xrefs/symbol (getGeneIdsBySymbol) unretried as ServiceUnavailable', async () => {
      mockFetch.mockResolvedValue(jsonResponse({}));
      await expect(
        getEnsemblService().getGeneIdsBySymbol('HER2', 'homo_sapiens', createMockContext()),
      ).rejects.toMatchObject({ code: -32000 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('rejects {} on lookupTranscript and missing seq on getSequenceById/Region unretried', async () => {
      const service = getEnsemblService();
      const ctx = createMockContext();
      mockFetch.mockResolvedValueOnce(jsonResponse({}));
      await expect(service.lookupTranscript('ENST00000380152', ctx)).rejects.toMatchObject({
        code: -32000,
      });
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'ENST00000380152' }));
      await expect(
        service.getSequenceById('ENST00000380152', 'cdna', 0, 0, ctx),
      ).rejects.toMatchObject({
        code: -32000,
      });
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'chromosome:GRCh38:MT:1:10:1' }));
      await expect(
        service.getSequenceByRegion('homo_sapiens', 'MT:1-10', 0, 0, ctx),
      ).rejects.toMatchObject({ code: -32000 });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('degrades non-object POST /lookup/id in getHomologyTargetSymbols cleanly without throwing', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([]));
      const names = await getEnsemblService().getHomologyTargetSymbols(
        ['ENSMUSG00000041187'],
        createMockContext(),
      );
      expect(names.size).toBe(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('degrades non-array /info/compara/species_sets in pan_homology to target_not_compared unretried', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({ error: "Could not find a GenomeDB named 'homo_sapiens'" }, 400),
        )
        .mockResolvedValueOnce(jsonResponse({}));
      await expect(
        getEnsemblService().getHomologyById(
          'FBgn0039044',
          'drosophila_melanogaster',
          'orthologues',
          'homo_sapiens',
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: -32007, data: { reason: 'target_not_compared' } });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('keeps valid empty containers and nullable optional fields accepted', async () => {
      const service = getEnsemblService();
      const ctx = createMockContext();

      mockFetch.mockResolvedValueOnce(jsonResponse([]));
      expect(
        await service.queryRegion('homo_sapiens', '17:1-100', ['gene'], undefined, ctx),
      ).toEqual([]);

      mockFetch.mockResolvedValueOnce(jsonResponse({ species: [] }));
      expect(await service.listSpecies(undefined, ctx)).toEqual([]);

      mockFetch.mockResolvedValueOnce(jsonResponse({ data: [] }));
      expect(
        await service.getHomologyBySymbol('TP53', 'homo_sapiens', 'orthologues', undefined, ctx),
      ).toEqual({ homologs: [] });

      mockFetch.mockResolvedValueOnce(jsonResponse({ ENSG99999999999: null }));
      expect(
        (await service.lookupGenesBatch(['ENSG99999999999'], false, ctx)).get('ENSG99999999999'),
      ).toEqual({ kind: 'not_found' });

      mockFetch.mockResolvedValueOnce(jsonResponse({}));
      expect((await service.lookupSymbolsBatch(['NO_SUCH'], 'homo_sapiens', false, ctx)).size).toBe(
        0,
      );

      // Nullable optional fields (desc: null, version: null) from live AT2G18790.1 capture.
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          query: 'AT2G18790.1',
          id: 'AT2G18790.1',
          desc: null,
          molecule: 'dna',
          version: null,
          seq: 'ACGT',
        }),
      );
      const seq = await service.getSequenceById('AT2G18790.1', 'cdna', 0, 0, ctx);
      expect(seq).toEqual({
        id: 'AT2G18790.1',
        type: 'cdna',
        seq: 'ACGT',
        length: 4,
        molecule: 'dna',
      });
    });
  });

  describe('resolved record versions and species release (issue #87)', () => {
    it('propagates numeric version on genes, expanded transcripts, transcripts, and sequences', async () => {
      const service = getEnsemblService();
      const ctx = createMockContext();

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          id: 'ENSG00000141510',
          display_name: 'TP53',
          version: 21,
          object_type: 'Gene',
          Transcript: [
            { id: 'ENST00000269305', is_canonical: 1, version: 9 },
            { id: 'ENST00000413465', is_canonical: 0, version: null },
          ],
        }),
      );
      const gene = await service.lookupGene('TP53', 'homo_sapiens', true, ctx);
      expect(gene.version).toBe(21);
      expect(gene.transcripts?.[0]?.version).toBe(9);
      expect(gene.transcripts?.[1]).not.toHaveProperty('version');

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          id: 'ENST00000380152',
          object_type: 'Transcript',
          Parent: 'ENSG00000139618',
          version: 8,
        }),
      );
      const tx = await service.lookupTranscript('ENST00000380152.7', ctx);
      expect(tx).toMatchObject({
        kind: 'transcript',
        transcript: { id: 'ENST00000380152', version: 8 },
      });

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          query: 'ENST00000380152',
          id: 'ENST00000380152',
          version: 8,
          molecule: 'dna',
          desc: null,
          seq: 'AGAGGCGG',
        }),
      );
      const seq = await service.getSequenceById('ENST00000380152.7', 'cdna', 0, 0, ctx);
      expect(seq).toMatchObject({ id: 'ENST00000380152', version: 8 });
      expect(seq).not.toHaveProperty('description');
    });

    it('omits version when null, absent, or non-numeric and never infers it from the ID', async () => {
      const service = getEnsemblService();
      const ctx = createMockContext();

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          id: 'AT2G18790.1',
          object_type: 'Transcript',
          version: null,
        }),
      );
      const tx = await service.lookupTranscript('AT2G18790.1', ctx);
      expect(tx).toMatchObject({ kind: 'transcript', transcript: { id: 'AT2G18790.1' } });
      expect(
        (tx as { kind: 'transcript'; transcript: Record<string, unknown> }).transcript,
      ).not.toHaveProperty('version');

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          id: 'chromosome:GRCh38:17:7668402:7668420:1',
          molecule: 'dna',
          seq: 'ACGTACGT',
        }),
      );
      const regionSeq = await service.getSequenceByRegion(
        'homo_sapiens',
        '17:7668402-7668420',
        0,
        0,
        ctx,
      );
      expect(regionSeq).not.toHaveProperty('version');

      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          id: 'ENSG00000141510',
          version: '21' as unknown as number,
        }),
      );
      const weirdGene = await service.lookupGene('TP53', 'homo_sapiens', false, ctx);
      expect(weirdGene).not.toHaveProperty('version');
    });

    it('propagates numeric release on SpeciesInfo and omits it when null or absent', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          species: [
            { name: 'homo_sapiens', assembly: 'GRCh38.p14', release: 116 },
            { name: 'arabidopsis_thaliana', assembly: 'TAIR10', release: null },
            { name: 'saccharomyces_cerevisiae', assembly: 'R64-1-1' },
            { name: 'danio_rerio', release: '116' as unknown as number },
          ],
        }),
      );
      const list = await getEnsemblService().listSpecies(undefined, createMockContext());
      expect(list[0]).toMatchObject({ name: 'homo_sapiens', release: 116 });
      expect(list[1]).not.toHaveProperty('release');
      expect(list[2]).not.toHaveProperty('release');
      expect(list[3]).not.toHaveProperty('release');
    });
  });

  describe('multi-gene symbol homology disambiguation (issue #75)', () => {
    const PRKD2_ENTRY = {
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
    const PKD2_ENTRY = {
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
    const ABCB1_ENTRY = {
      id: 'ENSG00000085563',
      homologies: [
        {
          type: 'ortholog_one2many',
          target: { id: 'ENSMUSG00000040584', species: 'mus_musculus' },
        },
        {
          type: 'ortholog_one2many',
          target: { id: 'ENSMUSG00000028970', species: 'mus_musculus' },
        },
      ],
    };
    const TBC1D9_ENTRY = {
      id: 'ENSG00000109436',
      homologies: [
        {
          type: 'ortholog_one2one',
          target: { id: 'ENSMUSG00000031709', species: 'mus_musculus' },
        },
      ],
    };
    const MDR1_CANDIDATE_NAMES = {
      ENSG00000085563: { id: 'ENSG00000085563', display_name: 'ABCB1' },
      ENSG00000109436: { id: 'ENSG00000109436', display_name: 'TBC1D9' },
    };

    it.each([
      ['PRKD2 first (live Ensembl order)', [PRKD2_ENTRY, PKD2_ENTRY]],
      ['PKD2 first (reversed order)', [PKD2_ENTRY, PRKD2_ENTRY]],
    ])('resolves PKD2 to ENSG00000118762 in 2 requests (%s)', async (_label, data) => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ data }))
        .mockResolvedValueOnce(jsonResponse({ id: 'ENSG00000118762', display_name: 'PKD2' }));

      const result = await getEnsemblService().getHomologyBySymbol(
        'PKD2',
        'homo_sapiens',
        'orthologues',
        'mus_musculus',
        createMockContext(),
      );
      expect(result.resolvedQueryId).toBe('ENSG00000118762');
      expect(result.homologs.map((h) => h.targetId)).toEqual(['ENSMUSG00000034462']);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[1]?.[0]).toBe(
        'https://rest.ensembl.org/lookup/symbol/homo_sapiens/PKD2',
      );
    });

    it.each([
      ['TBC1D9 first', [TBC1D9_ENTRY, ABCB1_ENTRY]],
      ['ABCB1 first', [ABCB1_ENTRY, TBC1D9_ENTRY]],
      [
        'second candidate has empty homologies[] (live MDR1 yeast capture)',
        [ABCB1_ENTRY, { id: 'ENSG00000109436', homologies: [] }],
      ],
    ])(
      'fails ambiguous_symbol in 3 requests with deterministically sorted candidates (%s)',
      async (_label, data) => {
        mockFetch
          .mockResolvedValueOnce(jsonResponse({ data }))
          .mockResolvedValueOnce(
            jsonResponse({ error: 'No valid lookup found for symbol MDR1' }, 400),
          )
          .mockResolvedValueOnce(jsonResponse(MDR1_CANDIDATE_NAMES));

        const err = await getEnsemblService()
          .getHomologyBySymbol(
            'MDR1',
            'homo_sapiens',
            'orthologues',
            'mus_musculus',
            createMockContext(),
          )
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(McpError);
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'ambiguous_symbol',
            candidates: [
              { id: 'ENSG00000085563', displayName: 'ABCB1' },
              { id: 'ENSG00000109436', displayName: 'TBC1D9' },
            ],
          },
        });
        expect((err as McpError).message).toContain(
          'ABCB1 (ENSG00000085563), TBC1D9 (ENSG00000109436)',
        );
        expect(mockFetch).toHaveBeenCalledTimes(3);
      },
    );

    it('fails ambiguous_symbol when /lookup/symbol resolves to an ID absent from data[]', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ data: [TBC1D9_ENTRY, ABCB1_ENTRY] }))
        .mockResolvedValueOnce(jsonResponse({ id: 'ENSG00000999999', display_name: 'OTHER' }))
        .mockResolvedValueOnce(jsonResponse(MDR1_CANDIDATE_NAMES));

      await expect(
        getEnsemblService().getHomologyBySymbol(
          'MDR1',
          'homo_sapiens',
          'orthologues',
          'mus_musculus',
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'ambiguous_symbol' },
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('falls back to bare IDs in ambiguous_symbol when candidate-name POST /lookup/id fails', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ data: [TBC1D9_ENTRY, ABCB1_ENTRY] }))
        .mockResolvedValueOnce(
          jsonResponse({ error: 'No valid lookup found for symbol MDR1' }, 400),
        )
        .mockResolvedValueOnce(htmlPage());

      const err = await getEnsemblService()
        .getHomologyBySymbol(
          'MDR1',
          'homo_sapiens',
          'orthologues',
          'mus_musculus',
          createMockContext(),
        )
        .catch((e: unknown) => e);

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'ambiguous_symbol',
          candidates: [{ id: 'ENSG00000085563' }, { id: 'ENSG00000109436' }],
        },
      });
      expect((err as McpError).message).toContain('ENSG00000085563, ENSG00000109436');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('propagates caller cancellation during candidate-name POST /lookup/id', async () => {
      const controller = new AbortController();
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ data: [TBC1D9_ENTRY, ABCB1_ENTRY] }))
        .mockResolvedValueOnce(
          jsonResponse({ error: 'No valid lookup found for symbol MDR1' }, 400),
        )
        .mockImplementationOnce((_url: string, init?: RequestInit) => {
          const signal = init!.signal!;
          queueMicrotask(() => controller.abort());
          return onAbort(signal);
        });

      await expect(
        getEnsemblService().getHomologyBySymbol(
          'MDR1',
          'homo_sapiens',
          'orthologues',
          'mus_musculus',
          createMockContext({ signal: controller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('propagates a non-miss outage on /lookup/symbol as itself, never as ambiguous_symbol', async () => {
      vi.useFakeTimers();
      try {
        mockFetch
          .mockResolvedValueOnce(jsonResponse({ data: [PRKD2_ENTRY, PKD2_ENTRY] }))
          .mockResolvedValue(htmlPage());
        const tracked = track(
          getEnsemblService().getHomologyBySymbol(
            'PKD2',
            'homo_sapiens',
            'orthologues',
            'mus_musculus',
            createMockContext(),
          ),
        );
        await vi.runAllTimersAsync();
        await tracked.done;
        expect(tracked.state.error).toMatchObject({ code: -32000 });
        expect((tracked.state.error as McpError).data?.reason).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('makes zero extra disambiguation requests when data[] has 0 or 1 distinct source gene', async () => {
      const service = getEnsemblService();
      const ctx = createMockContext();
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: 'ENSG00000141736',
              homologies: [{ target: { id: 'ENSMUSG00000020312', species: 'mus_musculus' } }],
            },
          ],
        }),
      );
      const her2 = await service.getHomologyBySymbol(
        'HER2',
        'homo_sapiens',
        'orthologues',
        'mus_musculus',
        ctx,
      );
      expect(her2.resolvedQueryId).toBe('ENSG00000141736');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('applies multi-gene disambiguation after pan_homology fallback', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({ error: "Could not find a GenomeDB named 'arabidopsis_thaliana'" }, 400),
        )
        .mockResolvedValueOnce(
          jsonResponse([{ species_set: ['homo_sapiens', 'arabidopsis_thaliana'] }]),
        )
        .mockResolvedValueOnce(jsonResponse({ data: [PRKD2_ENTRY, PKD2_ENTRY] }))
        .mockResolvedValueOnce(jsonResponse({ id: 'ENSG00000118762', display_name: 'PKD2' }));

      const result = await getEnsemblService().getHomologyBySymbol(
        'PKD2',
        'homo_sapiens',
        'orthologues',
        'arabidopsis_thaliana',
        createMockContext(),
      );
      expect(result.comparison).toBe('pan_homology');
      expect(result.resolvedQueryId).toBe('ENSG00000118762');
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });
  });

  describe('cached bounded getRegionInfo and alias seeding (issues #77, #78, #79)', () => {
    it('fetches and caches length + assemblyName per (species.toLowerCase(), regionName)', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({
            coordinate_system: 'chromosome',
            length: 83257441,
            assembly_name: 'GRCh38',
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            coordinate_system: 'chromosome',
            length: 16569,
            assembly_name: 'GRCh38',
          }),
        );

      const service = getEnsemblService();
      const ctx = createMockContext();
      expect(await service.getRegionInfo('homo_sapiens', 'chr17', ctx)).toEqual({
        length: 83257441,
        assemblyName: 'GRCh38',
      });
      // Case-insensitive species cache hit -> 0 extra fetches.
      expect(await service.getRegionInfo('Homo_Sapiens', 'chr17', ctx)).toEqual({
        length: 83257441,
        assemblyName: 'GRCh38',
      });
      expect(await service.getRegionInfo('homo_sapiens', 'MT', ctx)).toEqual({
        length: 16569,
        assemblyName: 'GRCh38',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[0]?.[0]).toBe(
        'https://rest.ensembl.org/info/assembly/homo_sapiens/chr17',
      );
      expect(mockFetch.mock.calls[1]?.[0]).toBe(
        'https://rest.ensembl.org/info/assembly/homo_sapiens/MT',
      );
    });

    it('keeps regionName case-sensitive so CHRM and chrM never collide in cache', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ length: 16569, assembly_name: 'GRCh38' }))
        .mockResolvedValueOnce(jsonResponse({ length: 140567, assembly_name: 'GRCh38' }));
      const service = getEnsemblService();
      const ctx = createMockContext();
      expect(await service.getRegionInfo('homo_sapiens', 'CHRM', ctx)).toEqual({
        length: 16569,
        assemblyName: 'GRCh38',
      });
      expect(await service.getRegionInfo('homo_sapiens', 'chrM', ctx)).toEqual({
        length: 140567,
        assemblyName: 'GRCh38',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('seeds the regionInfo cache from a resolving checkMitochondrionAlias response (0 extra calls)', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          is_chromosome: 1,
          coordinate_system: 'chromosome',
          length: 16569,
          assembly_name: 'GRCh38',
          synonyms: [{ dbname: 'UCSC', name: 'chrM' }],
        }),
      );
      const service = getEnsemblService();
      const ctx = createMockContext();
      expect(await service.checkMitochondrionAlias('homo_sapiens', 'CHRM', ctx)).toEqual({
        resolves: true,
      });
      expect(await service.getRegionInfo('homo_sapiens', 'CHRM', ctx)).toEqual({
        length: 16569,
        assemblyName: 'GRCh38',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('does not seed regionInfo from a non-resolving checkMitochondrionAlias patch scaffold', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({
            coordinate_system: 'scaffold',
            length: 140567,
            synonyms: [{ dbname: 'INSDC', name: 'MU273394.1' }],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            default_coord_system_version: 'GRCh38',
            top_level_region: [{ name: 'MT' }],
          }),
        )
        .mockResolvedValueOnce(jsonResponse({ length: 16569, assembly_name: 'GRCh38' }));

      const service = getEnsemblService();
      const ctx = createMockContext();
      expect(await service.checkMitochondrionAlias('homo_sapiens', 'chrM', ctx)).toEqual({
        resolves: false,
        mitochondrion: 'MT',
      });
      expect(await service.getRegionInfo('homo_sapiens', 'chrM', ctx)).toEqual({
        length: 16569,
        assemblyName: 'GRCh38',
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['HTTP 503 HTML outage', () => htmlPage()],
      [
        'HTTP 400 error envelope',
        () => jsonResponse({ error: 'No slice found for location bad' }, 400),
      ],
      ['malformed HTTP 200 {}', () => jsonResponse({})],
      ['non-positive length', () => jsonResponse({ length: 0 })],
      ['non-integer length', () => jsonResponse({ length: 12.5 })],
      ['array payload', () => jsonResponse([])],
    ])(
      'degrades %s to undefined with 0 retries and never caches the failure',
      async (_label, response) => {
        mockFetch
          .mockResolvedValueOnce(response())
          .mockResolvedValueOnce(jsonResponse({ length: 16569, assembly_name: 'GRCh38' }));

        const service = getEnsemblService();
        const ctx = createMockContext();
        expect(await service.getRegionInfo('homo_sapiens', 'MT', ctx)).toBeUndefined();
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(await service.getRegionInfo('homo_sapiens', 'MT', ctx)).toEqual({
          length: 16569,
          assemblyName: 'GRCh38',
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
      },
    );

    it('bounds a stalled /info/assembly call by REGION_INFO_TIMEOUT_MS with no retries and returns undefined', async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockImplementation(stalledFetch);
        const tracked = track(
          getEnsemblService().getRegionInfo('homo_sapiens', '17', createMockContext()),
        );
        await vi.advanceTimersByTimeAsync(REGION_INFO_TIMEOUT_MS - 1);
        expect(tracked.state.settledAt).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        await tracked.done;
        expect(tracked.state.settledAt).toBe(REGION_INFO_TIMEOUT_MS);
        expect(tracked.state.error).toBeUndefined();
        expect(tracked.state.value).toBeUndefined();
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('propagates caller cancellation immediately with AbortError and aborts the in-flight fetch', async () => {
      const controller = new AbortController();
      let fetchSignal: AbortSignal | undefined;
      mockFetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
        fetchSignal = init!.signal!;
        queueMicrotask(() => controller.abort());
        return onAbort(fetchSignal);
      });

      await expect(
        getEnsemblService().getRegionInfo(
          'homo_sapiens',
          '17',
          createMockContext({ signal: controller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchSignal?.aborted).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('evicts the least-recently-used entry once REGION_INFO_CACHE_MAX is exceeded', async () => {
      mockFetch.mockImplementation(async (url: string) => {
        const name = decodeURIComponent(new URL(url).pathname.split('/').pop()!);
        return jsonResponse({ length: Number(name.slice(1)) + 100 });
      });
      const service = getEnsemblService();
      const ctx = createMockContext();

      // Fill cache to capacity: r0..r(MAX-1), then touch r0 so r1 becomes the LRU victim.
      for (let i = 0; i < REGION_INFO_CACHE_MAX; i++) {
        await service.getRegionInfo('homo_sapiens', `r${i}`, ctx);
      }
      await service.getRegionInfo('homo_sapiens', 'r0', ctx);
      expect(mockFetch).toHaveBeenCalledTimes(REGION_INFO_CACHE_MAX);

      // Adding one more evicts r1, keeping r0 cached.
      await service.getRegionInfo('homo_sapiens', `r${REGION_INFO_CACHE_MAX}`, ctx);
      expect(mockFetch).toHaveBeenCalledTimes(REGION_INFO_CACHE_MAX + 1);

      await service.getRegionInfo('homo_sapiens', 'r0', ctx);
      expect(mockFetch).toHaveBeenCalledTimes(REGION_INFO_CACHE_MAX + 1);

      await service.getRegionInfo('homo_sapiens', 'r1', ctx);
      expect(mockFetch).toHaveBeenCalledTimes(REGION_INFO_CACHE_MAX + 2);
    });
  });

  describe('integer version/release guards (issue #87)', () => {
    it('omits non-integer float version and release values instead of forwarding floats to int schemas', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({
            id: 'ENSG00000141510',
            object_type: 'Gene',
            version: 21.5,
            Transcript: [{ id: 'ENST00000269305', version: 9.25 }],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            id: 'ENST00000380152',
            object_type: 'Transcript',
            Parent: 'ENSG00000139618',
            version: 8.25,
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            id: 'ENST00000380152',
            seq: 'ACGT',
            molecule: 'cdna',
            version: 8.5,
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            species: [
              {
                name: 'homo_sapiens',
                display_name: 'Human',
                assembly: 'GRCh38',
                taxon_id: '9606',
                division: 'EnsemblVertebrates',
                release: 116.5,
              },
            ],
          }),
        );

      const service = getEnsemblService();
      const ctx = createMockContext();
      const lookup = await service.lookupGeneById('ENSG00000141510', true, ctx);
      expect(lookup.kind).toBe('gene');
      if (lookup.kind === 'gene') {
        expect(lookup.gene).not.toHaveProperty('version');
        expect(lookup.gene.transcripts?.[0]).not.toHaveProperty('version');
      }
      const transcript = await service.lookupTranscript('ENST00000380152', ctx);
      expect(transcript.kind).toBe('transcript');
      if (transcript.kind === 'transcript') {
        expect(transcript.transcript).not.toHaveProperty('version');
      }
      const seq = await service.getSequenceById('ENST00000380152', 'cdna', 0, 0, ctx);
      expect(seq).not.toHaveProperty('version');
      const species = await service.listSpecies('EnsemblVertebrates', ctx);
      expect(species[0]).not.toHaveProperty('release');
    });
  });
});
