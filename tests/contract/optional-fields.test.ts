/**
 * @fileoverview Empty optional form values pass through the framework before the handler.
 * @module tests/contract/optional-fields
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { ensemblGetHomology } from '@/mcp-server/tools/definitions/get-homology.tool.js';
import { ensemblGetSequence } from '@/mcp-server/tools/definitions/get-sequence.tool.js';
import { ensemblListSpecies } from '@/mcp-server/tools/definitions/list-species.tool.js';
import { ensemblPredictVariant } from '@/mcp-server/tools/definitions/predict-variant.tool.js';
import { ensemblQueryRegion } from '@/mcp-server/tools/definitions/query-region.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';

const homology = (fields: Record<string, string>) =>
  runToolContract(ensemblGetHomology, { symbol: 'TP53', ...fields });

describe('empty optional form fields', () => {
  it.each([
    [
      'division',
      'EnsemblVertebrates',
      (fields) => runToolContract(ensemblListSpecies, { nameContains: 'mouse', ...fields }),
    ],
    [
      'species',
      'homo_sapiens',
      (fields) =>
        runToolContract(ensemblQueryRegion, {
          region: 'homo_sapiens:17:7650000-7700000',
          ...fields,
        }),
    ],
    ['species', 'homo_sapiens', homology],
    ['type', 'orthologues', homology],
    [
      'species',
      'homo_sapiens',
      (fields) => runToolContract(ensemblPredictVariant, { variant: 'rs334', ...fields }),
    ],
    [
      'type',
      'genomic',
      (fields) => runToolContract(ensemblGetSequence, { id: 'ENSG00000141510', ...fields }),
    ],
  ] satisfies [string, string, typeof homology][])(
    'treats an empty %s as omitted, with %s accepted explicitly (case %#)',
    async (field, value, call) => {
      const http = createFetchMock([
        {
          match: /\/info\/species/,
          respond: Response.json({ species: [{ name: 'mus_musculus', common_name: 'mouse' }] }),
        },
        {
          match: /\/info\/assembly\/homo_sapiens\//,
          respond: Response.json({ length: 83257441, assembly_name: 'GRCh38' }),
        },
        {
          match: /\/info\/assembly\/homo_sapiens$/,
          respond: Response.json({
            default_coord_system_version: 'GRCh38',
            top_level_region: [{ name: '17' }],
          }),
        },
        { match: /\/overlap\/region\/homo_sapiens\//, respond: Response.json([]) },
        {
          match: /\/homology\/symbol\/homo_sapiens\/TP53\?type=orthologues/,
          respond: Response.json({ data: [{ id: 'ENSG00000141510', homologies: [] }] }),
        },
        {
          match: /\/vep\/homo_sapiens\/id\/rs334\?/,
          respond: Response.json([
            { input: 'rs334', seq_region_name: '11', start: 5227002, end: 5227002 },
          ]),
        },
        {
          match: /\/sequence\/id\/ENSG00000141510\?type=genomic/,
          respond: Response.json({ id: 'ENSG00000141510', seq: 'CAT' }),
        },
      ]);
      initEnsemblService({} as AppConfig, createInMemoryStorage());
      http.install();
      try {
        const omitted = await call({});
        expect(omitted.isError).toBeUndefined();
        expect(omitted.structuredContent).toBeDefined();
        expect(omitted.content).not.toHaveLength(0);
        const blank = await call({ [field]: '' });
        expect(blank.structuredContent).toEqual(omitted.structuredContent);
        expect(blank.content).toEqual(omitted.content);
        expect((await call({ [field]: value })).isError).toBeUndefined();
        const requests = http.calls.length;
        for (const bad of field === 'species' ? ['  '] : ['  ', 'not-a-valid-option']) {
          expect((await call({ [field]: bad })).structuredContent).toMatchObject({
            error: { code: -32602, data: { reason: 'invalid_arguments' } },
          });
        }
        expect(http.calls).toHaveLength(requests);
      } finally {
        http.restore();
      }
    },
  );
});
