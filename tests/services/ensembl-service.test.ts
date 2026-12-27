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
import { ensemblGetPhenotypes } from '@/mcp-server/tools/definitions/get-phenotypes.tool.js';
import { ensemblGetSequence } from '@/mcp-server/tools/definitions/get-sequence.tool.js';
import { ensemblGetXrefs } from '@/mcp-server/tools/definitions/get-xrefs.tool.js';
import { ensemblListSpecies } from '@/mcp-server/tools/definitions/list-species.tool.js';
import { ensemblLookupGene } from '@/mcp-server/tools/definitions/lookup-gene.tool.js';
import { ensemblMapCoordinates } from '@/mcp-server/tools/definitions/map-coordinates.tool.js';
import { ensemblPredictVariant } from '@/mcp-server/tools/definitions/predict-variant.tool.js';
import { ensemblQueryRegion } from '@/mcp-server/tools/definitions/query-region.tool.js';
import {
  ENSEMBL_ATTEMPT_TIMEOUT_MS,
  ENSEMBL_CALL_DEADLINE_MS,
  getEnsemblService,
  initEnsemblService,
  REGION_INFO_CACHE_MAX,
  SECONDARY_READ_BUDGET_MS,
} from '@/services/ensembl/ensembl-service.js';
import { RETIRED_GENE, RETIRED_TRANSCRIPT } from '../helpers/archive-entries.js';
import { EXTERNAL_DBS, EXTERNAL_DBS_URL } from '../helpers/external-dbs.js';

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
  [
    'ensembl_map_coordinates (region)',
    ensemblMapCoordinates,
    { species: 'homo_sapiens', region: '17:1-2', to_assembly: 'GRCh37' },
  ],
  ['ensembl_get_phenotypes (gene)', ensemblGetPhenotypes, { id: 'ENSG00000001626' }],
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
      coord_system_versions: [version],
      assembly_accession: 'GCA_000001405.29',
      top_level_region: [{ name: '1', coord_system: 'chromosome' }],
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

  describe('reads on another assembly (issue #100)', () => {
    const urls = () => mockFetch.mock.calls.map((c) => c[0] as string);
    const HUMAN_VERSIONS = ['GRCh38', 'GRCh37', 'NCBI36', 'NCBI35', 'NCBI34'];
    const HUMAN_ASSEMBLY = {
      assembly_name: 'GRCh38.p14',
      default_coord_system_version: 'GRCh38',
      coord_system_versions: HUMAN_VERSIONS,
      top_level_region: [
        { name: '13', coord_system: 'chromosome' },
        { name: 'MT', coord_system: 'chromosome' },
      ],
    };
    const mapCoords = (seq_region_name: string, start: number, end: number, strand: number) => ({
      seq_region_name,
      start,
      end,
      strand,
      coord_system: 'chromosome',
    });
    /** `/map`'s answer for BRAF V600E's GRCh37 position (Ensembl 116). */
    const MAP_BRAF = {
      mappings: [
        {
          original: { ...mapCoords('7', 140453136, 140453136, 1), assembly: 'GRCh37' },
          mapped: { ...mapCoords('7', 140753336, 140753336, 1), assembly: 'GRCh38' },
        },
      ],
    };
    const BRAF_SEGMENT = {
      original: { start: 140453136, end: 140453136 },
      mapped: { chromosome: '7', start: 140753336, end: 140753336, strand: 1 },
    };
    const CHR7_REFUSED = {
      error: "'No slice found for chr7 on coord_system chromosome and assembly GRCh37'",
    };

    describe('one /info/assembly/{species} read', () => {
      it('serves the default name, the versions, and the reference regions from one request', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse(HUMAN_ASSEMBLY));
        const service = getEnsemblService();
        const ctx = createMockContext();
        expect(await service.getAssemblyNames('homo_sapiens', ctx)).toEqual({
          defaultName: 'GRCh38',
          versions: HUMAN_VERSIONS,
        });
        expect(await service.getDefaultAssemblyName('homo_sapiens', ctx)).toBe('GRCh38');
        expect([...(await service.getReferenceRegions('homo_sapiens', ctx))]).toEqual(['13', 'MT']);
        expect(await service.getAssemblyNames('homo_sapiens', ctx)).toMatchObject({
          defaultName: 'GRCh38',
        });
        expect(urls()).toEqual(['https://rest.ensembl.org/info/assembly/homo_sapiens']);
      });

      it('drops an answer listing no coordinate system versions once the assembly check needs them', async () => {
        const { coord_system_versions: _versions, ...noVersions } = HUMAN_ASSEMBLY;
        mockFetch
          .mockResolvedValueOnce(jsonResponse(noVersions))
          .mockResolvedValueOnce(jsonResponse(HUMAN_ASSEMBLY));
        const service = getEnsemblService();
        const ctx = createMockContext();
        expect(await service.getDefaultAssemblyName('homo_sapiens', ctx)).toBe('GRCh38');
        await expect(service.getAssemblyNames('homo_sapiens', ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { expected: 'assembly_object' },
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(await service.getAssemblyNames('homo_sapiens', ctx)).toEqual({
          defaultName: 'GRCh38',
          versions: HUMAN_VERSIONS,
        });
        expect(await service.getAssemblyNames('homo_sapiens', ctx)).toMatchObject({
          defaultName: 'GRCh38',
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      it('reads only non-empty string names from the lists, and a list of another type as empty', async () => {
        mockFetch
          .mockResolvedValueOnce(
            jsonResponse({
              default_coord_system_version: 'GRCh38',
              coord_system_versions: ['GRCh38', 7, '', null, 'GRCh37'],
              top_level_region: [{ name: '13' }, { name: 5 }, null, {}, { name: '' }],
            }),
          )
          .mockResolvedValueOnce(
            jsonResponse({
              default_coord_system_version: 'GRCm39',
              coord_system_versions: 'GRCm39',
              top_level_region: { name: '1' },
            }),
          );
        const service = getEnsemblService();
        const ctx = createMockContext();
        expect(await service.getAssemblyNames('homo_sapiens', ctx)).toEqual({
          defaultName: 'GRCh38',
          versions: ['GRCh38', 'GRCh37'],
        });
        expect([...(await service.getReferenceRegions('homo_sapiens', ctx))]).toEqual(['13']);
        expect([...(await service.getReferenceRegions('mus_musculus', ctx))]).toEqual([]);
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });
    });

    it('sends coord_system_version last on /sequence/region and /overlap/region, and nothing for the default', async () => {
      mockFetch.mockImplementation(async (url: string) =>
        url.includes('/sequence/')
          ? jsonResponse({ id: 'chromosome:GRCh37:7:140453130:140453140:1', seq: 'GATTTCACTGT' })
          : jsonResponse([]),
      );
      const service = getEnsemblService();
      const ctx = createMockContext();
      const region = '7:140453130..140453140';
      await service.getSequenceByRegion(
        'homo_sapiens',
        region,
        { mask: 'soft', assembly: 'GRCh37' },
        ctx,
      );
      await service.getSequenceByRegion('homo_sapiens', region, { assembly: 'GRCh37' }, ctx);
      await service.getSequenceByRegion('homo_sapiens', region, { mask: 'soft' }, ctx);
      await service.queryRegion(
        'homo_sapiens',
        '13:1-2',
        ['gene'],
        'protein_coding',
        ctx,
        'GRCh37',
      );
      await service.queryRegion('homo_sapiens', '13:1-2', ['gene'], undefined, ctx, 'NCBI36');
      await service.queryRegion('homo_sapiens', '13:1-2', ['gene'], undefined, ctx);
      expect(urls()).toEqual([
        'https://rest.ensembl.org/sequence/region/homo_sapiens/7%3A140453130..140453140?mask=soft&coord_system_version=GRCh37',
        'https://rest.ensembl.org/sequence/region/homo_sapiens/7%3A140453130..140453140?coord_system_version=GRCh37',
        'https://rest.ensembl.org/sequence/region/homo_sapiens/7%3A140453130..140453140?mask=soft',
        'https://rest.ensembl.org/overlap/region/homo_sapiens/13%3A1-2?feature=gene&biotype=protein_coding&coord_system_version=GRCh37',
        'https://rest.ensembl.org/overlap/region/homo_sapiens/13%3A1-2?feature=gene&coord_system_version=NCBI36',
        'https://rest.ensembl.org/overlap/region/homo_sapiens/13%3A1-2?feature=gene',
      ]);
    });

    it('reads region info on each assembly apart, caching each under its own key', async () => {
      mockFetch.mockImplementation(async (url: string) =>
        jsonResponse(
          url.endsWith('coord_system_version=GRCh37')
            ? { length: 115169878, assembly_name: 'GRCh37' }
            : { length: 114364328, assembly_name: 'GRCh38' },
        ),
      );
      const service = getEnsemblService();
      const ctx = createMockContext();
      for (let round = 0; round < 2; round++) {
        expect(await service.getRegionInfo('homo_sapiens', '13', ctx)).toEqual({
          length: 114364328,
          assemblyName: 'GRCh38',
        });
        expect(await service.getRegionInfo('homo_sapiens', '13', ctx, 'GRCh37')).toEqual({
          length: 115169878,
          assemblyName: 'GRCh37',
        });
      }
      expect(urls()).toEqual([
        'https://rest.ensembl.org/info/assembly/homo_sapiens/13',
        'https://rest.ensembl.org/info/assembly/homo_sapiens/13?coord_system_version=GRCh37',
      ]);
    });

    describe('checkMitochondrionAlias on another assembly', () => {
      it('asks on that assembly and skips the reference-region name lookup Ensembl answers for the default only', async () => {
        mockFetch.mockResolvedValueOnce(
          jsonResponse({ error: 'No slice found for location chrM' }, 400),
        );
        const service = getEnsemblService();
        const ctx = createMockContext();
        expect(
          await service.checkMitochondrionAlias('homo_sapiens', 'chrM', ctx, 'GRCh37'),
        ).toEqual({ resolves: false, mitochondrion: { kind: 'unknown' } });
        expect(
          await service.checkMitochondrionAlias('homo_sapiens', 'chrM', ctx, 'GRCh37'),
        ).toEqual({ resolves: false, mitochondrion: { kind: 'unknown' } });
        expect(urls()).toEqual([
          'https://rest.ensembl.org/info/assembly/homo_sapiens/chrM?synonyms=1&coord_system_version=GRCh37',
        ]);
      });

      it('keeps a verdict per assembly and seeds region info under the assembly it was read on', async () => {
        const answer = (assembly_name: string, length: number) =>
          jsonResponse({
            assembly_name,
            length,
            synonyms: [{ dbname: 'INSDC', name: 'mitochondrion_genome' }],
          });
        mockFetch
          .mockResolvedValueOnce(answer('BDGP5', 19517))
          .mockResolvedValueOnce(answer('BDGP6.54', 19524))
          .mockResolvedValueOnce(jsonResponse({ length: 19524, assembly_name: 'BDGP6.54' }));
        const service = getEnsemblService();
        const ctx = createMockContext();
        const fly = 'drosophila_melanogaster';
        expect(await service.checkMitochondrionAlias(fly, 'chrM', ctx, 'BDGP5')).toEqual({
          resolves: true,
        });
        expect(await service.getRegionInfo(fly, 'chrM', ctx, 'BDGP5')).toEqual({
          length: 19517,
          assemblyName: 'BDGP5',
        });
        expect(await service.checkMitochondrionAlias(fly, 'chrM', ctx)).toEqual({ resolves: true });
        expect(await service.getRegionInfo(fly, 'chrM', ctx)).toEqual({
          length: 19524,
          assemblyName: 'BDGP6.54',
        });
        expect(urls()).toEqual([
          'https://rest.ensembl.org/info/assembly/drosophila_melanogaster/chrM?synonyms=1&coord_system_version=BDGP5',
          'https://rest.ensembl.org/info/assembly/drosophila_melanogaster/chrM?synonyms=1',
        ]);
      });
    });

    describe('mapRegion', () => {
      const map = (chromosome: string, start: number, end: number, ctx = createMockContext()) =>
        getEnsemblService().mapRegion(
          'homo_sapiens',
          'GRCh37',
          { chromosome, start, end },
          'GRCh38',
          ctx,
        );

      it('builds the /map URL and reads each segment', async () => {
        mockFetch.mockResolvedValueOnce(jsonResponse(MAP_BRAF));
        expect(await map('7', 140453136, 140453136)).toEqual([BRAF_SEGMENT]);
        expect(urls()).toEqual([
          'https://rest.ensembl.org/map/homo_sapiens/GRCh37/7%3A140453136..140453136/GRCh38',
        ]);
      });

      it('reads an insertion point on a reverse-strand piece, several pieces, and none as Ensembl gives them', async () => {
        mockFetch
          .mockResolvedValueOnce(
            jsonResponse({
              mappings: [
                {
                  original: mapCoords('21', 11000001, 11000000, 1),
                  mapped: mapCoords('21', 10512457, 10512456, -1),
                },
              ],
            }),
          )
          .mockResolvedValueOnce(
            jsonResponse({
              mappings: [
                {
                  original: mapCoords('1', 1566070, 1566075, 1),
                  mapped: mapCoords('1', 1630690, 1630695, 1),
                },
                {
                  original: mapCoords('1', 1566076, 1566080, 1),
                  mapped: mapCoords('1', 1630697, 1630701, 1),
                },
              ],
            }),
          )
          .mockResolvedValueOnce(jsonResponse({ mappings: [] }));
        expect(await map('21', 11000001, 11000000)).toEqual([
          {
            original: { start: 11000001, end: 11000000 },
            mapped: { chromosome: '21', start: 10512457, end: 10512456, strand: -1 },
          },
        ]);
        expect(await map('1', 1566070, 1566080)).toEqual([
          {
            original: { start: 1566070, end: 1566075 },
            mapped: { chromosome: '1', start: 1630690, end: 1630695, strand: 1 },
          },
          {
            original: { start: 1566076, end: 1566080 },
            mapped: { chromosome: '1', start: 1630697, end: 1630701, strand: 1 },
          },
        ]);
        expect(await map('1', 5000, 5000)).toEqual([]);
      });

      it.each(['chr7', 'CHR7', 'Chr7'])(
        'asks again without the prefix when /map refuses %s, which every other endpoint takes',
        async (name) => {
          mockFetch
            .mockResolvedValueOnce(jsonResponse(CHR7_REFUSED, 400))
            .mockResolvedValueOnce(jsonResponse(MAP_BRAF));
          expect(await map(name, 140453136, 140453136)).toEqual([BRAF_SEGMENT]);
          expect(urls()).toEqual([
            `https://rest.ensembl.org/map/homo_sapiens/GRCh37/${name}%3A140453136..140453136/GRCh38`,
            'https://rest.ensembl.org/map/homo_sapiens/GRCh37/7%3A140453136..140453136/GRCh38',
          ]);
        },
      );

      it.each([
        ['an unprefixed name /map refuses', 'foo', CHR7_REFUSED],
        ['the bare prefix', 'chr', CHR7_REFUSED],
      ])('fails %s after one request', async (_label, name, body) => {
        mockFetch.mockResolvedValue(jsonResponse(body, 400));
        await expect(map(name, 1, 2)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['{}', {}],
        ['mappings that is not a list', { mappings: {} }],
        ['a mapping with no original', { mappings: [{ mapped: MAP_BRAF.mappings[0]!.mapped }] }],
        [
          'a strand of 0',
          {
            mappings: [
              { original: MAP_BRAF.mappings[0]!.original, mapped: mapCoords('7', 1, 1, 0) },
            ],
          },
        ],
        [
          'a non-integer start',
          {
            mappings: [
              {
                original: MAP_BRAF.mappings[0]!.original,
                mapped: { ...mapCoords('7', 1, 1, 1), start: '1' },
              },
            ],
          },
        ],
      ])('rejects %s as an unexpected shape', async (_label, body) => {
        mockFetch.mockResolvedValueOnce(jsonResponse(body));
        await expect(map('7', 1, 1)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { expected: 'map_response' },
        });
      });

      describe('as a side read', () => {
        beforeEach(() => {
          vi.useFakeTimers();
        });

        afterEach(() => {
          vi.useRealTimers();
        });

        const side = (chromosome: string, ctx = createMockContext()) =>
          getEnsemblService().mapRegion(
            'homo_sapiens',
            'GRCh37',
            { chromosome, start: '140453136', end: '140453136' },
            'GRCh38',
            ctx,
            { sideRead: true },
          );

        it('answers like the primary read, the chr retry included', async () => {
          mockFetch
            .mockResolvedValueOnce(jsonResponse(CHR7_REFUSED, 400))
            .mockResolvedValueOnce(jsonResponse(MAP_BRAF));
          await expect(side('chr7')).resolves.toEqual([BRAF_SEGMENT]);
          expect(mockFetch).toHaveBeenCalledTimes(2);
        });

        it.each([
          ['a refusal', () => jsonResponse(CHR7_REFUSED, 400)],
          ['an outage, without retrying it', () => htmlPage()],
          ['a malformed body', () => jsonResponse({ mappings: 'none' })],
        ])('answers undefined for %s after one request', async (_label, response) => {
          mockFetch.mockImplementation(async () => response());
          const read = track(side('7'));
          await vi.runAllTimersAsync();
          await read.done;
          expect(read.state.error).toBeUndefined();
          expect(read.state.value).toBeUndefined();
          expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        it(`answers undefined for a stalled read after ${SECONDARY_READ_BUDGET_MS} ms, the chr retry sharing one budget`, async () => {
          mockFetch
            .mockResolvedValueOnce(jsonResponse(CHR7_REFUSED, 400))
            .mockImplementation(stalledFetch);
          const { state, done } = track(side('chr7'));
          await vi.advanceTimersByTimeAsync(SECONDARY_READ_BUDGET_MS - 1);
          expect(state.settledAt).toBeUndefined();
          await vi.advanceTimersByTimeAsync(1);
          await done;
          expect(state.settledAt).toBe(SECONDARY_READ_BUDGET_MS);
          expect(state.value).toBeUndefined();
          expect(mockFetch).toHaveBeenCalledTimes(2);
          expect(vi.getTimerCount()).toBe(0);
        });

        it('rethrows the caller cancellation untouched', async () => {
          mockFetch.mockImplementation(stalledFetch);
          const caller = new AbortController();
          const { state, done } = track(side('7', createMockContext({ signal: caller.signal })));
          await vi.advanceTimersByTimeAsync(500);
          caller.abort();
          await vi.advanceTimersByTimeAsync(0);
          await done;
          expect(state.settledAt).toBe(500);
          expect(state.error).toBe(caller.signal.reason);
        });
      });
    });

    describe('lookupSpeciesById as a side read', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it(`answers undefined for a stalled read after ${SECONDARY_READ_BUDGET_MS} ms, and for a record naming no species`, async () => {
        mockFetch.mockImplementationOnce(stalledFetch);
        const stalled = track(
          getEnsemblService().lookupSpeciesById('ENSE00001439224', createMockContext()),
        );
        await vi.advanceTimersByTimeAsync(SECONDARY_READ_BUDGET_MS);
        await stalled.done;
        expect(stalled.state.settledAt).toBe(SECONDARY_READ_BUDGET_MS);
        expect(stalled.state.value).toBeUndefined();

        mockFetch.mockResolvedValueOnce(
          jsonResponse({ id: 'ENSE00001439224', object_type: 'Exon' }),
        );
        await expect(
          getEnsemblService().lookupSpeciesById('ENSE00001439224', createMockContext()),
        ).resolves.toBeUndefined();
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });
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

  describe('VEP colocated frequencies and somatic fields (issue #94)', () => {
    const SOMATIC =
      'Melanoma(Tier I - Strong:therapeutic:sensitivity/response);Neoplasm(oncogenicity:Oncogenic)';

    it('maps frequencies, the somatic flag, and the ClinVar somatic classification as sent', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          {
            input: 'rs113488022',
            allele_string: 'A/C/G/T',
            strand: 1,
            colocated_variants: [
              {
                id: 'CM112509',
                allele_string: 'HGMD_MUTATION',
                strand: 1,
                clinvar_somatic_classification: SOMATIC,
              },
              {
                id: 'COSV56056643',
                allele_string: 'COSMIC_MUTATION',
                strand: 1,
                somatic: 1,
                clinvar_somatic_classification: SOMATIC,
              },
              {
                id: 'rs113488022',
                allele_string: 'A/C/G/T',
                strand: 1,
                clinvar_somatic_classification: SOMATIC,
                frequencies: {
                  T: {
                    gnomade: 0.000001369,
                    gnomade_sas: 0.00001159,
                    gnomade_nfe: 9e-7,
                    gnomade_afr: 0,
                  },
                },
              },
            ],
          },
        ]),
      );
      const [record] = await getEnsemblService().predictVariantId(
        'rs113488022',
        'homo_sapiens',
        createMockContext(),
      );

      expect(record?.colocatedVariants).toEqual([
        {
          id: 'CM112509',
          alleleString: 'HGMD_MUTATION',
          strand: 1,
          clinicalSignificanceSomatic: SOMATIC,
        },
        {
          id: 'COSV56056643',
          alleleString: 'COSMIC_MUTATION',
          strand: 1,
          somatic: true,
          clinicalSignificanceSomatic: SOMATIC,
        },
        {
          id: 'rs113488022',
          alleleString: 'A/C/G/T',
          strand: 1,
          clinicalSignificanceSomatic: SOMATIC,
          frequencies: {
            T: { gnomade: 0.000001369, gnomade_sas: 0.00001159, gnomade_nfe: 9e-7, gnomade_afr: 0 },
          },
        },
      ]);
      // The somatic classification never merges into the germline terms.
      for (const cv of record?.colocatedVariants ?? []) {
        expect(cv).not.toHaveProperty('clinicalSignificance');
      }
    });

    it.each([
      ['empty frequencies', { frequencies: {} }],
      ['an allele with no populations', { frequencies: { A: {} } }],
      ['an allele whose value is not an object', { frequencies: { A: 0.5, G: null, C: [0.1] } }],
      ['populations that are not numbers', { frequencies: { A: { af: '0.1', gnomade: null } } }],
      ['frequencies that are not an object', { frequencies: 'A:0.1' }],
      ['somatic 0', { somatic: 0 }],
      ['an empty somatic classification', { clinvar_somatic_classification: '' }],
    ])('omits the field for %s', async (_label, fields) => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([{ input: 'rs334', colocated_variants: [{ id: 'rs334', ...fields }] }]),
      );
      const [record] = await getEnsemblService().predictVariantId(
        'rs334',
        'homo_sapiens',
        createMockContext(),
      );
      expect(record?.colocatedVariants).toEqual([{ id: 'rs334' }]);
    });

    it('keeps the numeric populations of each allele and drops the rest', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          {
            input: 'rs334',
            colocated_variants: [
              {
                id: 'rs334',
                frequencies: {
                  A: { af: 0.0274, gnomadg_afr: 0.04356, note: 'x' },
                  G: { gnomade: 0.000006 },
                  C: { af: null },
                },
              },
            ],
          },
        ]),
      );
      const [record] = await getEnsemblService().predictVariantId(
        'rs334',
        'homo_sapiens',
        createMockContext(),
      );
      expect(record?.colocatedVariants[0]?.frequencies).toEqual({
        A: { af: 0.0274, gnomadg_afr: 0.04356 },
        G: { gnomade: 0.000006 },
      });
    });
  });

  describe('getSequenceById expand params (issue #13)', () => {
    const seqBody = { id: 'ENSG00000139618', seq: 'ACGTACGT', molecule: 'dna' };

    it('appends expand_5prime/expand_3prime for genomic stable-ID lookups', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(seqBody));
      const ctx = createMockContext();
      await getEnsemblService().getSequenceById(
        'ENSG00000139618',
        'genomic',
        { expand5prime: 10, expand3prime: 10 },
        ctx,
      );

      const url = mockFetch.mock.calls[0]?.[0] as string;
      expect(url).toContain('/sequence/id/ENSG00000139618');
      expect(url).toContain('type=genomic');
      expect(url).toContain('expand_5prime=10');
      expect(url).toContain('expand_3prime=10');
    });

    it('omits expand params when both are zero', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(seqBody));
      const ctx = createMockContext();
      await getEnsemblService().getSequenceById(
        'ENSG00000139618',
        'genomic',
        { expand5prime: 0, expand3prime: 0 },
        ctx,
      );

      const url = mockFetch.mock.calls[0]?.[0] as string;
      expect(url).toContain('type=genomic');
      expect(url).not.toContain('expand_5prime');
      expect(url).not.toContain('expand_3prime');
    });

    it('does not append expand params for non-genomic types', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'ENST00000380152', seq: 'MPEEK' }));
      const ctx = createMockContext();
      await getEnsemblService().getSequenceById(
        'ENST00000380152',
        'protein',
        { expand5prime: 10, expand3prime: 10 },
        ctx,
      );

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
        {},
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
        {},
        ctx,
      );
      expect(region).toMatchObject({ type: 'genomic', molecule: 'dna' });
      const bare = await getEnsemblService().getSequenceById('ENST00000380152', 'cdna', {}, ctx);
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
        { expand5prime: 10, expand3prime: 10 },
        ctx,
      );

      // The colon in the region is percent-encoded on the wire; decode to assert the path shape.
      const url = decodeURIComponent(mockFetch.mock.calls[0]?.[0] as string);
      expect(url).toContain('/sequence/region/homo_sapiens/13:32315086-32315100');
      expect(url).toContain('expand_5prime=10');
      expect(url).toContain('expand_3prime=10');
    });
  });

  describe('sequence masking parameters (issue #96)', () => {
    const urlOf = () => mockFetch.mock.calls[0]?.[0] as string;

    it.each([
      [{}, 'type=genomic'],
      [{ mask: 'soft' }, 'type=genomic&mask=soft'],
      [{ mask: 'hard' }, 'type=genomic&mask=hard'],
      [{ mask: 'features' }, 'type=genomic&mask_feature=1'],
      [
        { expand5prime: 20, expand3prime: 5, mask: 'features' },
        'type=genomic&expand_5prime=20&expand_3prime=5&mask_feature=1',
      ],
    ] as const)('sends options %j to /sequence/id as %s', async (options, query) => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'ENST00000269305', seq: 'ACGTacgt' }));
      const record = await getEnsemblService().getSequenceById(
        'ENST00000269305',
        'genomic',
        options,
        createMockContext(),
      );
      expect(urlOf()).toBe(`https://rest.ensembl.org/sequence/id/ENST00000269305?${query}`);
      expect(record.seq).toBe('ACGTacgt');
    });

    it.each([
      [{}, ''],
      [{ mask: 'soft' }, '?mask=soft'],
      [{ mask: 'hard' }, '?mask=hard'],
      [{ expand5prime: 5, mask: 'hard' }, '?expand_5prime=5&mask=hard'],
    ] as const)('sends options %j to /sequence/region as %j', async (options, query) => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ id: 'chromosome:GRCh38:17:7687235:7687305:1', seq: 'AAGCTTccca' }),
      );
      await getEnsemblService().getSequenceByRegion(
        'homo_sapiens',
        '17:7687235-7687305',
        options,
        createMockContext(),
      );
      expect(urlOf()).toBe(
        `https://rest.ensembl.org/sequence/region/homo_sapiens/17%3A7687235-7687305${query}`,
      );
    });
  });

  describe('lookupTranscript as a side read (issue #96)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const transcript = {
      id: 'ENST00000269305',
      object_type: 'Transcript',
      Parent: 'ENSG00000141510',
    };
    const check = (ctx = createMockContext()) =>
      getEnsemblService().lookupTranscript('ENST00000269305', ctx, { sideRead: true });

    it('answers like the primary read', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(transcript));
      await expect(check()).resolves.toMatchObject({
        kind: 'transcript',
        transcript: { id: 'ENST00000269305', parentGeneId: 'ENSG00000141510' },
      });
    });

    it('answers undefined after one attempt, where the primary read retries the same failure', async () => {
      mockFetch.mockResolvedValue(htmlPage());
      const side = track(check());
      await vi.runAllTimersAsync();
      await side.done;
      expect(side.state.error).toBeUndefined();
      expect(side.state.value).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);

      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(htmlPage()).mockResolvedValueOnce(jsonResponse(transcript));
      const primary = track(
        getEnsemblService().lookupTranscript('ENST00000269305', createMockContext()),
      );
      await vi.runAllTimersAsync();
      await primary.done;
      expect(primary.state.value).toMatchObject({ kind: 'transcript' });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it(`answers undefined for a stalled read after ${SECONDARY_READ_BUDGET_MS} ms`, async () => {
      mockFetch.mockImplementation(stalledFetch);
      const { state, done } = track(check());
      await vi.advanceTimersByTimeAsync(SECONDARY_READ_BUDGET_MS - 1);
      expect(state.settledAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(state.settledAt).toBe(SECONDARY_READ_BUDGET_MS);
      expect(state.error).toBeUndefined();
      expect(state.value).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("stays inside the call's remaining deadline, and sends nothing once it is spent", async () => {
      const ctx = createMockContext();
      // The call's first request starts its deadline.
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'ENST00000269305', seq: 'ACGT' }));
      await getEnsemblService().getSequenceById('ENST00000269305', 'cdna', {}, ctx);

      vi.advanceTimersByTime(ENSEMBL_CALL_DEADLINE_MS - 1_000);
      mockFetch.mockImplementation(stalledFetch);
      const late = track(check(ctx));
      await vi.advanceTimersByTimeAsync(1_000);
      await late.done;
      expect(late.state.settledAt).toBe(1_000);
      expect(late.state.value).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(2);

      const spent = track(check(ctx));
      await vi.advanceTimersByTimeAsync(0);
      await spent.done;
      expect(spent.state.error).toBeUndefined();
      expect(spent.state.value).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('rethrows the caller cancellation untouched', async () => {
      mockFetch.mockImplementation(stalledFetch);
      const caller = new AbortController();
      const { state, done } = track(check(createMockContext({ signal: caller.signal })));
      await vi.advanceTimersByTimeAsync(500);
      caller.abort();
      await vi.advanceTimersByTimeAsync(0);
      await done;
      expect(state.settledAt).toBe(500);
      expect(state.error).toBe(caller.signal.reason);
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

    it.each([
      ['120', 120],
      ['Sun, 27 Dec 2026 12:02:00 GMT', 120],
      ['31.5', 32],
    ])(
      'reports a long Retry-After %s as seconds without retrying early',
      async (header, seconds) => {
        vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
        mockFetch.mockImplementation(() =>
          Promise.resolve(new Response(null, { status: 429, headers: { 'Retry-After': header } })),
        );
        const { error } = await settle(lookup());
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { retryAfter: seconds },
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      },
    );

    it('leaves an unrelated VEP 400 alone even when it mentions --assembly', async () => {
      const error = 'No assembly version specified, use --assembly [version]';
      mockFetch.mockResolvedValue(jsonResponse({ error }, 400));
      const result = await runToolContract(ensemblPredictVariant, { variant: 'rs334' });
      expect(errorOf(result)).toMatchObject({ code: -32007, message: error });
      expect(errorOf(result).data?.reason).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    const mismatch =
      'ERROR: Assembly version specified by --assembly (GRCh38) and assembly version in coord_system table (GRCz11) do not match';
    const assemblyInfo = {
      default_coord_system_version: 'GRCh38',
      coord_system_versions: ['GRCh37', 'GRCh38'],
      top_level_region: [{ name: 'MT' }],
    };

    function expectUnavailable(result: ToolResult, reason: string, status: number) {
      const hint = 'Retry the same request in a minute or two.';
      expect(errorOf(result)).toMatchObject({
        code: -32000,
        data: { reason, status, retryAttempts: 4, recovery: { hint } },
      });
      const text = JSON.stringify(result.content);
      expect(text).toContain(`(reason ${reason})`);
      expect(text).toContain(hint);
    }

    it.each([
      [ensemblPredictVariant, { variant: 'M:g.3243_3244insC' }, '/M?synonyms=1', 404],
      [ensemblQueryRegion, { region: 'homo_sapiens:M:1-20' }, '/M?synonyms=1', 400],
      [ensemblGetSequence, { species: 'homo_sapiens', id: 'M:1-20' }, '/M?synonyms=1', 400],
      [ensemblPredictVariant, { variant: '7:10-10/T', assembly: 'GRCh37' }, '', 400],
      [ensemblQueryRegion, { region: 'homo_sapiens:7:1-20', assembly: 'GRCh37' }, '', 404],
      [ensemblGetSequence, { species: 'homo_sapiens', id: '7:1-20', assembly: 'GRCh37' }, '', 404],
    ] as const)(
      'stops at a failed assembly check without caching it %#',
      async (def, args, path, status) => {
        const error = status === 404 ? 'page not found' : 'gateway fault';
        mockFetch.mockResolvedValue(jsonResponse({ error }, status));
        const { value } = await settle(runTool(def, args));
        expectUnavailable(value!, 'assembly_check_failed', status);
        expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(
          Array(4).fill(`https://rest.ensembl.org/info/assembly/homo_sapiens${path}`),
        );
        mockFetch.mockResolvedValueOnce(jsonResponse(assemblyInfo));
        mockFetch.mockResolvedValueOnce(
          jsonResponse({ synonyms: [{ name: 'MT' }], length: 16569 }),
        );
        const service = getEnsemblService();
        const ctx = createMockContext();
        expect(await service.getAssemblyNames('homo_sapiens', ctx)).toMatchObject({
          defaultName: 'GRCh38',
        });
        expect(await service.checkMitochondrionAlias('homo_sapiens', 'M', ctx)).toEqual({
          resolves: true,
        });
        expect(mockFetch).toHaveBeenCalledTimes(6);
      },
    );

    it.each([
      [400, 'Something else broke'],
      [404, 'page not found'],
    ])(
      'retries a failed required map on HTTP %i without stripping chr or reaching VEP',
      async (status, error) => {
        mockFetch
          .mockResolvedValueOnce(jsonResponse(assemblyInfo))
          .mockResolvedValueOnce(jsonResponse({ length: 1000 }))
          .mockResolvedValue(jsonResponse({ error }, status));
        const { value } = await settle(
          runToolContract(ensemblPredictVariant, {
            variant: 'chr7:10-10/T',
            assembly: 'GRCh37',
          }),
        );
        expectUnavailable(value!, 'assembly_check_failed', status);
        expect(mockFetch.mock.calls.slice(2).map(([url]) => url)).toEqual(
          Array(4).fill('https://rest.ensembl.org/map/homo_sapiens/GRCh37/chr7%3A10..10/GRCh38'),
        );
      },
    );

    it.each(['5:934396-934396/T', 'rs334', 'MT:g.100_101insA'])(
      'reports a VEP assembly mismatch for %s without blaming the caller',
      async (variant) => {
        const error =
          variant === 'rs334'
            ? mismatch
            : `${mismatch.replace('GRCh38', 'GRCm39')}\n\n You can use --offline at /src/VEP.pm line 133.`;
        mockFetch.mockImplementation(async (url: string) =>
          url.includes('/vep/') ? jsonResponse({ error }, 400) : jsonResponse({ length: 1000000 }),
        );
        const { value } = await settle(runToolContract(ensemblPredictVariant, { variant }));
        expectUnavailable(value!, 'vep_assembly_mismatch', 400);
        expect(JSON.stringify(value)).not.toContain('--assembly');
        expect(mockFetch.mock.calls.filter(([url]) => url.includes('/vep/'))).toHaveLength(4);
      },
    );

    it('recovers after repeated VEP assembly mismatches', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ error: mismatch }, 400))
        .mockResolvedValueOnce(jsonResponse({ error: mismatch }, 400))
        .mockResolvedValueOnce(jsonResponse([]));
      const { value } = await settle(
        getEnsemblService().predictVariantId('rs334', 'human', createMockContext()),
      );
      expect(value).toEqual([]);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('cancels VEP during backoff after an assembly mismatch', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ error: mismatch }, 400));
      const caller = new AbortController();
      const ctx = createMockContext({ signal: caller.signal });
      const { state, done } = track(getEnsemblService().predictVariantId('rs334', 'human', ctx));
      await vi.advanceTimersByTimeAsync(500);
      caller.abort();
      await vi.runAllTimersAsync();
      await done;
      expect(state.error).toBe(caller.signal.reason);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([200, 403, 500])('preserves the assembly fallback on HTTP %i', async (status) => {
      mockFetch.mockResolvedValue(jsonResponse({ error: 'gateway fault' }, status));
      const { error } = await settle(
        getEnsemblService().getAssemblyNames('human', createMockContext()),
      );
      expect(error).toMatchObject({ code: status === 500 ? -32000 : -32007 });
      expect((error as McpError).data?.reason).toBeUndefined();
    });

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
      // One lookup attempt; a miss adds its one archive read (issue #98), which fails here too.
      const urls = mockFetch.mock.calls.map(([url]) => url as string);
      expect(urls.filter((url) => url !== 'https://rest.ensembl.org/archive/id')).toHaveLength(1);
      expect(urls.length - 1).toBe(code === -32001 ? 1 : 0);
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
        (id: string) => getEnsemblService().getSequenceById(id, 'cdna', {}, createMockContext()),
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

  describe('stable-ID archive through the secondary read (issue #98)', () => {
    const ARCHIVE_URL = 'https://rest.ensembl.org/archive/id';
    const CURRENT_GENE = {
      id: 'ENSG00000141510',
      latest: 'ENSG00000141510.21',
      peptide: null,
      possible_replacement: [],
      version: 21,
      release: '116',
      assembly: 'GRCh38',
      type: 'Gene',
      is_current: '1',
    };
    const GENE_RECORD = {
      objectType: 'Gene',
      lastRelease: 112,
      latest: 'ENSG00000238009.7',
      possibleReplacements: [{ id: 'ENSG00000241860', score: 0.99 }],
    };
    const archiveCalls = () => mockFetch.mock.calls.filter(([url]) => url === ARCHIVE_URL);
    const sentIds = (call: unknown[]) =>
      (JSON.parse(String((call[1] as RequestInit).body)) as { id: string[] }).id;

    it('sends one POST of the distinct unversioned IDs and keys each retired record by the ID as given', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([RETIRED_GENE, RETIRED_TRANSCRIPT, CURRENT_GENE]),
      );
      const retired = await getEnsemblService().getRetiredIds(
        [
          'ENSG00000238009.5',
          'ENSG00000238009',
          'ENST00000610542',
          'ENSG00000141510',
          'ENSG99999999999',
        ],
        createMockContext(),
      );
      expect([...retired]).toEqual([
        ['ENSG00000238009.5', GENE_RECORD],
        ['ENSG00000238009', GENE_RECORD],
        [
          'ENST00000610542',
          {
            objectType: 'Transcript',
            lastRelease: 110,
            latest: 'ENST00000610542.1',
            possibleReplacements: [],
          },
        ],
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(ARCHIVE_URL);
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({
        id: ['ENSG00000238009', 'ENST00000610542', 'ENSG00000141510', 'ENSG99999999999'],
      });
    });

    it('answers no record when the archive knows none of the IDs (null)', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(null));
      const retired = await getEnsemblService().getRetiredIds(
        ['ENSG99999999999'],
        createMockContext(),
      );
      expect(retired.size).toBe(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('keeps several replacements in Ensembl order and skips each entry missing a stated field', async () => {
      const replaced = {
        ...RETIRED_GENE,
        id: 'ENSG00000000001',
        possible_replacement: [
          { stable_id: 'ENSG00000000002', score: 0.6 },
          { stable_id: 'ENSG00000000003', score: 0.85 },
        ],
      };
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          replaced,
          { ...RETIRED_GENE, id: 'X1', possible_replacement: undefined },
          { ...RETIRED_GENE, id: 'X2', release: 'latest' },
          { ...RETIRED_GENE, id: 'X3', release: '0' },
          { ...RETIRED_GENE, id: 'X4', latest: '' },
          { ...RETIRED_GENE, id: 'X5', possible_replacement: [{ stable_id: 'ENSG1', score: '1' }] },
          { ...RETIRED_GENE, id: 'X6', possible_replacement: [{ score: 0.5 }] },
          { ...RETIRED_GENE, id: 'X7', is_current: '1' },
          { ...RETIRED_GENE, id: 'X8', is_current: undefined },
          { ...RETIRED_GENE, id: 7 },
          { ...RETIRED_GENE, id: 'X9', type: undefined },
          { ...RETIRED_GENE, id: 'X10', type: '' },
        ]),
      );
      const retired = await getEnsemblService().getRetiredIds(
        ['ENSG00000000001', 'X1', 'X2', 'X3', 'X4', 'X5', 'X6', 'X7', 'X8', '7', 'X9', 'X10'],
        createMockContext(),
      );
      expect([...retired]).toEqual([
        [
          'ENSG00000000001',
          {
            objectType: 'Gene',
            lastRelease: 112,
            latest: 'ENSG00000238009.7',
            possibleReplacements: [
              { id: 'ENSG00000000002', score: 0.6 },
              { id: 'ENSG00000000003', score: 0.85 },
            ],
          },
        ],
      ]);
    });

    it.each([
      ['an HTTP 503 envelope', () => jsonResponse({ error: 'Service Unavailable' }, 503)],
      ['an HTML outage page', () => htmlPage()],
      ['an HTTP 400 error envelope', () => jsonResponse({ error: 'Bad request body' }, 400)],
      ['an object body', () => jsonResponse({ ENSG00000238009: RETIRED_GENE })],
      ['a list holding a non-object', () => jsonResponse([RETIRED_GENE, 'ENSG00000238009'])],
      [
        'a body that is not JSON',
        () =>
          ({
            status: 200,
            ok: true,
            headers: { get: () => null },
            text: async () => '[{',
          }) as unknown as Response,
      ],
    ])(
      'answers no record after one attempt when the archive returns %s',
      async (_label, answer) => {
        mockFetch.mockResolvedValueOnce(answer());
        const retired = await getEnsemblService().getRetiredIds(
          ['ENSG00000238009'],
          createMockContext(),
        );
        expect(retired.size).toBe(0);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      },
    );

    it('answers no record after one attempt when the transport fails', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
      const retired = await getEnsemblService().getRetiredIds(
        ['ENSG00000238009'],
        createMockContext(),
      );
      expect(retired.size).toBe(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('bounds a stalled archive read by SECONDARY_READ_BUDGET_MS, then answers no record', async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockImplementation(stalledFetch);
        const tracked = track(
          getEnsemblService().getRetiredIds(['ENSG00000238009'], createMockContext()),
        );
        await vi.advanceTimersByTimeAsync(SECONDARY_READ_BUDGET_MS - 1);
        expect(tracked.state.settledAt).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        await tracked.done;
        expect(tracked.state.settledAt).toBe(SECONDARY_READ_BUDGET_MS);
        expect(tracked.state.error).toBeUndefined();
        expect(tracked.state.value?.size).toBe(0);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("caps the read's budget at the call's remaining deadline and sends nothing once it is spent", async () => {
      vi.useFakeTimers();
      try {
        const service = getEnsemblService();
        const ctx = createMockContext();
        // The call's first request starts its deadline.
        mockFetch.mockResolvedValueOnce(jsonResponse([]));
        await service.getXrefsById('ENSG00000139618', undefined, ctx);
        await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS - 3_000);

        mockFetch.mockImplementation(stalledFetch);
        const capped = track(service.getRetiredIds(['ENSG00000238009'], ctx));
        await vi.advanceTimersByTimeAsync(3_000);
        await capped.done;
        expect(capped.state.settledAt).toBe(3_000);
        expect(capped.state.value?.size).toBe(0);
        expect(archiveCalls()).toHaveLength(1);

        const spent = await service.getRetiredIds(['ENSG00000238009'], ctx);
        expect(spent.size).toBe(0);
        expect(archiveCalls()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('propagates caller cancellation instead of answering no record', async () => {
      const caller = new AbortController();
      mockFetch.mockImplementation(stalledFetch);
      const pending = getEnsemblService().getRetiredIds(
        ['ENSG00000238009'],
        createMockContext({ signal: caller.signal }),
      );
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
      caller.abort(new DOMException('cancelled', 'AbortError'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

      const aborted = new AbortController();
      aborted.abort(new DOMException('cancelled', 'AbortError'));
      await expect(
        getEnsemblService().getRetiredIds(
          ['ENSG00000238009'],
          createMockContext({ signal: aborted.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    /** Each stable-ID method, a URL pattern for its own request, and how Ensembl misses the ID. */
    const MISS_SITES = [
      [
        'lookupGeneById',
        (id: string) => getEnsemblService().lookupGeneById(id, false, createMockContext()),
      ],
      [
        'lookupGeneOnly',
        (id: string) => getEnsemblService().lookupGeneOnly(id, createMockContext()),
      ],
      [
        'lookupTranscript',
        (id: string) => getEnsemblService().lookupTranscript(id, createMockContext()),
      ],
      [
        'getSequenceById',
        (id: string) => getEnsemblService().getSequenceById(id, 'genomic', {}, createMockContext()),
      ],
      [
        'getXrefsById',
        (id: string) => getEnsemblService().getXrefsById(id, undefined, createMockContext()),
      ],
    ] as const;

    /** Ensembl's miss for every stable-ID endpoint but homology: HTTP 400 naming the ID. */
    const missFor = (id: string) => jsonResponse({ error: `ID '${id}' not found` }, 400);

    it.each(MISS_SITES)(
      '%s fails a retired ID as NotFound with the archive record beside its message',
      async (_name, call) => {
        mockFetch
          .mockResolvedValueOnce(missFor('ENSG00000238009'))
          .mockResolvedValueOnce(jsonResponse([RETIRED_GENE]));
        await expect(call('ENSG00000238009.6')).rejects.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          message: "ID 'ENSG00000238009' not found",
          data: { retired: GENE_RECORD },
        });
        expect(archiveCalls().map(sentIds)).toEqual([['ENSG00000238009']]);
      },
    );

    it.each(MISS_SITES)(
      '%s keeps the plain NotFound when the archive holds the ID as current or knows none',
      async (_name, call) => {
        for (const archive of [[CURRENT_GENE], null]) {
          mockFetch
            .mockResolvedValueOnce(missFor('ENSG00000141510'))
            .mockResolvedValueOnce(jsonResponse(archive));
          const error = await call('ENSG00000141510').catch((err: unknown) => err);
          expect(error).toMatchObject({ code: JsonRpcErrorCode.NotFound });
          expect((error as McpError).data?.retired).toBeUndefined();
        }
        expect(archiveCalls()).toHaveLength(2);
      },
    );

    it.each(MISS_SITES)(
      '%s sends no archive read for an error that is not a miss',
      async (_name, call) => {
        mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'Lookup refused' }, 400));
        await expect(call('ENSG00000238009')).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
        });
        expect(archiveCalls()).toHaveLength(0);
      },
    );

    it('getHomologyById attaches the record to its own miss, and none to a current ID of another species', async () => {
      const byId = (id: string) =>
        getEnsemblService().getHomologyById(
          id,
          'homo_sapiens',
          'orthologues',
          undefined,
          createMockContext(),
        );
      mockFetch
        .mockResolvedValueOnce(jsonResponse({ data: [] }))
        .mockResolvedValueOnce(jsonResponse({ error: "ID 'ENSG00000238009' not found" }, 400))
        .mockResolvedValueOnce(jsonResponse([RETIRED_GENE]));
      await expect(byId('ENSG00000238009')).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: 'Gene ID "ENSG00000238009" not found in homo_sapiens.',
        data: { reason: 'not_found', retired: GENE_RECORD },
      });

      mockFetch
        .mockResolvedValueOnce(jsonResponse({ data: [] }))
        // Without a confirmed species the archive can still establish that the ID is current.
        .mockResolvedValueOnce(jsonResponse({ id: 'ENSMUSG00000059552', object_type: 'Gene' }))
        .mockResolvedValueOnce(
          jsonResponse([{ ...CURRENT_GENE, id: 'ENSMUSG00000059552', assembly: 'GRCm39' }]),
        );
      const error = await byId('ENSMUSG00000059552').catch((err: unknown) => err);
      expect(error).toMatchObject({
        message: 'Gene ID "ENSMUSG00000059552" not found in homo_sapiens.',
        data: { reason: 'not_found' },
      });
      expect((error as McpError).data?.retired).toBeUndefined();
      expect(archiveCalls().map(sentIds)).toEqual([['ENSG00000238009'], ['ENSMUSG00000059552']]);
    });

    it('lookupGenesBatch reads the archive once for its misses and never for found IDs', async () => {
      const service = getEnsemblService();
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse({
            ENSG00000141510: { id: 'ENSG00000141510', object_type: 'Gene' },
            ENSG00000238009: null,
            ENSG99999999999: null,
          }),
        )
        .mockResolvedValueOnce(jsonResponse([RETIRED_GENE]));
      const entries = await service.lookupGenesBatch(
        ['ENSG00000141510', 'ENSG00000238009.7', 'ENSG99999999999'],
        false,
        createMockContext(),
      );
      expect(entries.get('ENSG00000238009.7')).toEqual({ kind: 'not_found', retired: GENE_RECORD });
      expect(entries.get('ENSG99999999999')).toEqual({ kind: 'not_found' });
      expect(archiveCalls().map(sentIds)).toEqual([['ENSG00000238009', 'ENSG99999999999']]);

      mockFetch.mockResolvedValueOnce(
        jsonResponse({ ENSG00000141510: { id: 'ENSG00000141510', object_type: 'Gene' } }),
      );
      await service.lookupGenesBatch(['ENSG00000141510'], false, createMockContext());
      expect(archiveCalls()).toHaveLength(1);
    });
  });

  describe('side-read failure logging', () => {
    type MockCtx = ReturnType<typeof createMockContext>;
    /** What a side read logged, without the per-request debug line every request writes. */
    const logged = (ctx: MockCtx) =>
      (
        ctx.log as unknown as { calls: Array<{ level: string; msg: string; data?: unknown }> }
      ).calls.filter((c) => c.msg !== 'Ensembl request');

    /** Each side read an operator needs to see fail, as its caller starts it. */
    const WARNING_READS = [
      [
        'Ensembl stable-ID archive read',
        (ctx: MockCtx) => getEnsemblService().getRetiredIds(['ENSG00000238009'], ctx),
      ],
      [
        'Ensembl external database list read',
        (ctx: MockCtx) => getEnsemblService().matchExternalDb('UniProtKB/Swiss-Prot', ctx),
      ],
      [
        'Ensembl region info lookup',
        (ctx: MockCtx) => getEnsemblService().getRegionInfo('homo_sapiens', '1', ctx),
      ],
      [
        'Ensembl species lookup by ID',
        (ctx: MockCtx) => getEnsemblService().lookupSpeciesById('ENSE00001439224', ctx),
      ],
      [
        'Ensembl assembly map',
        (ctx: MockCtx) =>
          getEnsemblService().mapRegion(
            'homo_sapiens',
            'GRCh37',
            { chromosome: '7', start: '140453136', end: '140453136' },
            'GRCh38',
            ctx,
            { sideRead: true },
          ),
      ],
      [
        'Ensembl transcript check',
        (ctx: MockCtx) =>
          getEnsemblService().lookupTranscript('ENST00000380152', ctx, { sideRead: true }),
      ],
    ] as const;

    it.each(WARNING_READS)('logs a failed %s at warning', async (operation, read) => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'Service Unavailable' }, 503));
      const ctx = createMockContext();
      await read(ctx);
      expect(logged(ctx)).toEqual([
        { level: 'warning', msg: `${operation} failed`, data: { error: expect.any(String) } },
      ]);
    });

    it('logs a side read skipped on a spent call deadline at warning, sending nothing', async () => {
      vi.useFakeTimers();
      try {
        const ctx = createMockContext();
        mockFetch.mockResolvedValueOnce(jsonResponse([]));
        await getEnsemblService().getXrefsById('ENSG00000139618', undefined, ctx);
        await vi.advanceTimersByTimeAsync(ENSEMBL_CALL_DEADLINE_MS);
        await getEnsemblService().getRetiredIds(['ENSG00000238009'], ctx);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(logged(ctx)).toEqual([
          {
            level: 'warning',
            msg: 'Ensembl stable-ID archive read skipped: call deadline exhausted',
            data: undefined,
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a failed homolog name lookup at debug, whose budget running out is routine', async () => {
      mockFetch.mockResolvedValueOnce(htmlPage());
      const ctx = createMockContext();
      const names = await getEnsemblService().getHomologyTargetSymbols(['ENSMUSG00000041147'], ctx);
      expect(names.size).toBe(0);
      expect(logged(ctx)).toEqual([
        {
          level: 'debug',
          msg: 'Ensembl homology symbol enrichment failed',
          data: { error: expect.any(String) },
        },
      ]);
    });

    it('logs nothing new when the caller cancels a side read', async () => {
      const caller = new AbortController();
      const ctx = createMockContext({ signal: caller.signal });
      mockFetch.mockImplementation(stalledFetch);
      const pending = getEnsemblService().getRetiredIds(['ENSG00000238009'], ctx);
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
      caller.abort(new DOMException('cancelled', 'AbortError'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(logged(ctx)).toEqual([]);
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

  describe('matchExternalDb against the external database list (issue #95)', () => {
    const listReads = () =>
      mockFetch.mock.calls.filter(([url]) => String(url) === EXTERNAL_DBS_URL).length;
    const match = (dbname: string, ctx = createMockContext()) =>
      getEnsemblService().matchExternalDb(dbname, ctx);
    const SWISSPROT = { kind: 'exact', name: 'Uniprot/SWISSPROT' };
    const TO_SWISSPROT = { kind: 'mapped', name: 'Uniprot/SWISSPROT' };
    const NO_MATCH = { kind: 'unknown', containing: [], containingCount: 0 };

    it.each([
      ['an internal name as Ensembl spells it', 'Uniprot/SWISSPROT', SWISSPROT],
      ['an internal name in another case', 'uniprot/swissprot', SWISSPROT],
      ['a repeated internal name in another case', 'pfam', { kind: 'exact', name: 'PFAM' }],
      ['the display name', 'UniProtKB/Swiss-Prot', TO_SWISSPROT],
      ['the internal name with a space', 'Uniprot SWISSPROT', TO_SWISSPROT],
      ['the internal name with an underscore', 'Uniprot_SWISSPROT', TO_SWISSPROT],
      ['a display name with a space', 'hgnc symbol', { kind: 'mapped', name: 'HGNC' }],
      ['one name Ensembl lists seven times', 'P-FAM', { kind: 'mapped', name: 'PFAM' }],
      [
        'a display name four internal names share',
        'European Nucleotide Archive',
        { kind: 'ambiguous', names: ['EMBL', 'EMBLBANK_GENE', 'ENA_GENE', 'ENA_TRANSCRIPT'] },
      ],
      [
        'a fragment eleven names contain',
        'UniProtKB',
        {
          kind: 'unknown',
          containing: [
            'GOA',
            'SP_SL',
            'UniProtKB-KW',
            'UniProtKB_all',
            'Uniprot/GCRP',
            'Uniprot/GCRP_gene',
            'Uniprot/SPTREMBL',
            'Uniprot/SWISSPROT',
            'Uniprot/Varsplic',
            'Uniprot_gn',
          ],
          containingCount: 11,
        },
      ],
      ['a name no entry contains', 'NotADb', NO_MATCH],
      ['punctuation alone', '/-_ ', NO_MATCH],
    ])('matches %s', async (_case, dbname, expected) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(EXTERNAL_DBS));
      expect(await match(dbname)).toEqual(expected);
      expect(listReads()).toBe(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('reads the list once per process and answers later calls from it', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(EXTERNAL_DBS));
      expect(await match('UniProtKB/Swiss-Prot')).toEqual(TO_SWISSPROT);
      expect(await match('NotADb')).toEqual(NO_MATCH);
      expect(await match('hgnc')).toEqual({ kind: 'exact', name: 'HGNC' });
      expect(listReads()).toBe(1);
    });

    it.each([
      ['an HTTP 503 envelope', () => jsonResponse({ error: 'Service Unavailable' }, 503)],
      ['an empty list', () => jsonResponse([])],
      ['a row without a name', () => jsonResponse([{ display_name: 'HGNC Symbol' }])],
      ['an object body', () => jsonResponse({ HGNC: 'HGNC Symbol' })],
    ])('answers undefined after one attempt for %s, keeps nothing', async (_label, answer) => {
      mockFetch.mockResolvedValueOnce(answer());
      expect(await match('UniProtKB/Swiss-Prot')).toBeUndefined();
      expect(listReads()).toBe(1);

      mockFetch.mockResolvedValueOnce(jsonResponse(EXTERNAL_DBS));
      expect(await match('UniProtKB/Swiss-Prot')).toEqual(TO_SWISSPROT);
      expect(listReads()).toBe(2);
      expect(await match('Uniprot SWISSPROT')).toEqual(TO_SWISSPROT);
      expect(listReads()).toBe(2);
    });

    it('keeps the list a concurrent call read when its own read fails after that', async () => {
      let answerFirst: (response: Response) => void = () => {};
      mockFetch
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              answerFirst = resolve;
            }),
        )
        .mockResolvedValueOnce(jsonResponse(EXTERNAL_DBS));
      const slow = match('UniProtKB/Swiss-Prot');
      await vi.waitFor(() => expect(listReads()).toBe(1));
      expect(await match('Uniprot SWISSPROT')).toEqual(TO_SWISSPROT);

      answerFirst(jsonResponse({ error: 'Service Unavailable' }, 503));
      expect(await slow).toEqual(TO_SWISSPROT);
      expect(await match('hgnc')).toEqual({ kind: 'exact', name: 'HGNC' });
      expect(listReads()).toBe(2);
    });

    it('propagates caller cancellation instead of answering undefined', async () => {
      const caller = new AbortController();
      mockFetch.mockImplementation(stalledFetch);
      const pending = match('UniProtKB/Swiss-Prot', createMockContext({ signal: caller.signal }));
      await vi.waitFor(() => expect(listReads()).toBe(1));
      caller.abort(new DOMException('cancelled', 'AbortError'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(listReads()).toBe(1);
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
      'gallus_gallus/chrM': { status: 400, body: { error: 'No slice found for location chrM' } },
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
      gallus_gallus: [],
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
      expect(check).toEqual({
        resolves: false,
        mitochondrion: { kind: 'named', name: mitochondrion },
      });
      expect(paths()).toEqual([
        `/info/assembly/${species}/${name}?synonyms=1`,
        `/info/assembly/${species}`,
      ]);
    });

    /** Plasmodium's mitochondrion is Pf3D7_MIT_v3, a name the recognizer does not read as one. */
    it('reports none named when the reference regions were read and none is named as a mitochondrion', async () => {
      const check = await getEnsemblService().checkMitochondrionAlias(
        'plasmodium_falciparum',
        'chrM',
        createMockContext(),
      );
      expect(check).toEqual({ resolves: false, mitochondrion: { kind: 'none_named' } });
    });

    it('reports unknown when the assembly answer lists no reference region at all', async () => {
      const check = await getEnsemblService().checkMitochondrionAlias(
        'gallus_gallus',
        'chrM',
        createMockContext(),
      );
      expect(check).toEqual({ resolves: false, mitochondrion: { kind: 'unknown' } });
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
        expect(await pending).toEqual({ resolves: false, mitochondrion: { kind: 'unknown' } });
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
    it.each([
      [{ id: 'ENSG00000139618' }, {}],
      [{ symbol: 'BRCA2' }, { id: '' }],
      [{ id: 'ENSG00000139618' }, { id: 42 }],
      [{ symbol: 'BRCA2' }, { id: 'ENSG00000139618', homologies: {} }],
      [{ id: 'ENSG00000139618' }, { id: 'ENSG00000139618', homologies: [null] }],
      [{ symbol: 'BRCA2' }, { id: 'ENSG00000139618', homologies: [{ target: {} }] }],
    ])('rejects malformed homology rows before grouping (%#)', async (args, row) => {
      mockFetch.mockResolvedValue(jsonResponse({ data: [row] }));
      const result = await runTool(ensemblGetHomology, args);
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: -32000,
        data: { expected: 'homology_response' },
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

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
        service.getSequenceById('ENST00000380152', 'cdna', {}, ctx),
      ).rejects.toMatchObject({
        code: -32000,
      });
      mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'chromosome:GRCh38:MT:1:10:1' }));
      await expect(
        service.getSequenceByRegion('homo_sapiens', 'MT:1-10', {}, ctx),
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
      const seq = await service.getSequenceById('AT2G18790.1', 'cdna', {}, ctx);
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
      const seq = await service.getSequenceById('ENST00000380152.7', 'cdna', {}, ctx);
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
        {},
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

      const ctx = createMockContext();
      const err = await getEnsemblService()
        .getHomologyBySymbol('MDR1', 'homo_sapiens', 'orthologues', 'mus_musculus', ctx)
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
      // The names only decorate the candidates, so their failure stays at debug.
      const failures = (
        ctx.log as unknown as { calls: Array<{ level: string; msg: string }> }
      ).calls.filter((c) => c.msg.endsWith('failed'));
      expect(failures).toEqual([
        expect.objectContaining({
          level: 'debug',
          msg: 'Ensembl homology candidate name lookup failed',
        }),
      ]);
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
        mitochondrion: { kind: 'named', name: 'MT' },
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

    it('bounds a stalled /info/assembly call by SECONDARY_READ_BUDGET_MS with no retries and returns undefined', async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockImplementation(stalledFetch);
        const tracked = track(
          getEnsemblService().getRegionInfo('homo_sapiens', '17', createMockContext()),
        );
        await vi.advanceTimersByTimeAsync(SECONDARY_READ_BUDGET_MS - 1);
        expect(tracked.state.settledAt).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        await tracked.done;
        expect(tracked.state.settledAt).toBe(SECONDARY_READ_BUDGET_MS);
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
      const seq = await service.getSequenceById('ENST00000380152', 'cdna', {}, ctx);
      expect(seq).not.toHaveProperty('version');
      const species = await service.listSpecies('EnsemblVertebrates', ctx);
      expect(species[0]).not.toHaveProperty('release');
    });
  });
});
