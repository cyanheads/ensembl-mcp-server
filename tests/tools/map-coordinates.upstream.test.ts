/**
 * @fileoverview Coordinate mapping from the public tool through the Ensembl HTTP client.
 * @module tests/tools/map-coordinates.upstream.test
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
import { ensemblMapCoordinates as tool } from '@/mcp-server/tools/definitions/map-coordinates.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const species = 'homo_sapiens';
const info = {
  default_coord_system_version: 'GRCh38',
  coord_system_versions: ['GRCh38', 'GRCh37', 'NCBI36'],
  top_level_region: [{ name: 'MT', coord_system: 'chromosome' }],
};
const region = {
  species,
  region: '1:177400-177500:-1',
  from_assembly: 'hg19',
  to_assembly: 'hg38',
};
const transcript = { id: 'ENST00000269305', object_type: 'Transcript', length: 2512 };
const translation = {
  id: 'ENSP00000269305',
  Parent: transcript.id,
  object_type: 'Translation',
  length: 393,
};
const protein = { id: translation.id, coordinate_type: 'protein', start: 187, end: 187 };
const target = {
  gap: 0,
  seq_region_name: '17',
  strand: -1,
  start: 7675053,
  end: 7675053,
  assembly_name: 'GRCh38',
};
const lookup = `/lookup/id/${translation.id}`;
const transcriptPath = `/lookup/id/${transcript.id}`;
const assembly = `/info/assembly/${species}`;
const map = '/map/homo_sapiens/GRCh37/1:177400..177500/GRCh38';
const peptide = '/map/translation/ENSP00000269305/187..187';

let http: FetchMockHarness;
beforeEach(() => {
  http = createFetchMock();
  http.install();
  initEnsemblService({} as AppConfig, createInMemoryStorage());
});
afterEach(() => http.restore());

function route(path: string, data: unknown, status = 200) {
  http.route({
    match: (req) => decodeURIComponent(req.url) === `https://rest.ensembl.org${path}`,
    respond: () => Response.json(data, { status }),
  });
}

function piece(start: number, end: number, strand = 1, chromosome = '1') {
  const original = { start, end, strand: 1, seq_region_name: '1' };
  return { original, mapped: { ...original, strand, seq_region_name: chromosome } };
}

async function call(input: Record<string, unknown>, signal?: AbortSignal) {
  const result = await runToolContract(tool, input, signal ? { context: { signal } } : {});
  const raw = result.content?.map((b) => ('text' in b ? b.text : '')).join('\n') ?? '';
  return { data: result.structuredContent, text: readMarkdownText(raw), raw };
}

async function fails(input: Record<string, unknown>, reason: string) {
  const { raw, data, text } = await call(input);
  const recovery = tool.errors?.find((e) => e.reason === reason)?.recovery;
  expect(data).toMatchObject({ error: { data: { reason, recovery: { hint: recovery } } } });
  expect(raw).toContain(reason);
  expect(text).toContain(String(recovery));
  return raw;
}

describe('assembly intervals', () => {
  it('requests forward positions, handling aliases, leading zeros and a reverse partial alignment', async () => {
    route(assembly, info);
    route(map, { mappings: [piece(177400, 177417)] });
    const { data, text } = await call({
      ...region,
      region: 'homo_sapiens:1:0177400–0177500:−1',
      species: 'mouse',
    });
    expect(data).toMatchObject({
      region: { species, fromAssembly: 'GRCh37', toAssembly: 'GRCh38', strand: -1 },
      mappings: [
        {
          chromosome: '1',
          start: 177400,
          end: 177417,
          strand: -1,
          sourceStart: 177400,
          sourceEnd: 177417,
          assemblyName: 'GRCh38',
        },
      ],
      unmappedBases: 83,
    });
    for (const value of [
      'GRCh37 1:177400-177500:-1',
      '177400-177417 → GRCh38 1:177400-177417:-1',
      'Unmapped bases: 83',
      'hg19',
      'hg38',
    ])
      expect(text).toContain(value);
  });
  it('orders split alignments, composes inversions and counts the union once', async () => {
    route(assembly, info);
    route(map, {
      mappings: [piece(177420, 177425), piece(177400, 177410, -1), piece(177408, 177415)],
    });
    const { data, text } = await call(region);
    expect(data).toMatchObject({
      unmappedBases: 79,
      mappings: [
        { sourceStart: 177400, strand: 1 },
        { sourceStart: 177408, strand: -1 },
        { sourceStart: 177420, strand: -1 },
      ],
    });
    expect(text).toContain('177400-177410:1');
    expect(text).toContain('Unmapped bases: 79');
  });
  it('defaults the source and discloses no alignment', async () => {
    route(assembly, info);
    route('/map/homo_sapiens/GRCh38/1:1..60/GRCh37', { mappings: [] });
    const { data, text } = await call({
      species,
      region: '1:1..60',
      from_assembly: '',
      to_assembly: 'GRCh37.p13',
    });
    expect(data).toMatchObject({
      mappings: [],
      unmappedBases: 60,
      notice: expect.stringContaining('no alignment'),
    });
    expect(text).toContain('no alignment');
    expect(text).toContain('GRCh37.p13');
  });
  it.each(['MT', 'chrM', 'M', 'chrMT'])('checks hg19 on both ends for %s', async (chromosome) => {
    route(assembly, info);
    const input = { ...region, region: `${chromosome}:1-2` };
    await fails(input, 'invalid_assembly');
    await fails({ ...input, from_assembly: 'hg38', to_assembly: 'HG19' }, 'invalid_assembly');
    expect(http.calls).toHaveLength(1);
  });
  it('also checks the chromosome returned on the target', async () => {
    route(assembly, info);
    route('/map/homo_sapiens/GRCh38/1:1..1/GRCh37', { mappings: [piece(1, 1, 1, 'MT')] });
    await fails({ region: '1:1-1', species, to_assembly: 'hg19' }, 'invalid_assembly');
  });
  it('rejects a nonmitochondrial alias', async () => {
    route(assembly, info);
    route(`${assembly}/chrM?synonyms=1`, { synonyms: [{ name: 'other' }] });
    await fails({ species, region: 'chrM:1-1', to_assembly: 'NCBI36' }, 'invalid_region');
  });
  it('preserves the assembly check failure', async () => {
    route(assembly, info);
    route(map, { error: 'unknown registry failure' }, 400);
    vi.useFakeTimers();
    try {
      const pending = fails(region, 'assembly_check_failed');
      await vi.advanceTimersByTimeAsync(40_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });
  it('reports the unknown species', async () => {
    route(assembly, { error: 'Can not find internal name for species' }, 400);
    await fails(region, 'invalid_species');
  });
  it('reports an unknown chromosome', async () => {
    route(assembly, info);
    route(map, { error: "'No slice found for 1'" }, 400);
    await fails(region, 'invalid_region');
  });
});

describe('molecule intervals', () => {
  it('keeps split codons in transcript order and raw gaps separate', async () => {
    route(lookup, translation);
    route(peptide, {
      mappings: [
        target,
        { ...target, start: 7674970, end: 7674971 },
        { gap: 1, start: 2513, end: 3142, strand: 0 },
      ],
    });
    const { data, text } = await call({
      ...protein,
      id: `${translation.id}.4`,
      coordinate_type: ' PROTEIN ',
    });
    expect(data).toMatchObject({
      molecule: { id: translation.id, length: 393 },
      mappings: [{ start: 7675053 }, { start: 7674970 }],
      gaps: [{ start: 2513, end: 3142 }],
    });
    expect(data).not.toHaveProperty('unmappedBases');
    expect(text).toContain('protein 187-187 of 393 residues');
    expect(text).toContain('17:7674970-7674971:-1');
    expect(text).toContain('Gap offsets: 2513-3142');
    expect(text).toContain('transcript bases');
  });
  it('resolves translation from transcript and reports an empty alignment', async () => {
    route(transcriptPath, transcript);
    route(`/sequence/id/${transcript.id}?type=protein`, {
      id: translation.id,
      seq: 'M'.repeat(393),
    });
    route(peptide, { mappings: [] });
    const { data, text } = await call({ ...protein, id: transcript.id });
    expect(data).toMatchObject({
      molecule: { id: translation.id },
      mappings: [],
      notice: expect.stringContaining('no alignment'),
    });
    expect(text).toContain('no alignment');
  });
  it('resolves a parent and validates CDS including its stop codon', async () => {
    route(lookup, translation);
    route(transcriptPath, transcript);
    route(`/sequence/id/${transcript.id}?type=cds`, {
      id: transcript.id,
      seq: 'A'.repeat(1182),
    });
    route(`/map/cds/${transcript.id}/1180..1182?include_original_region=1`, {
      mappings: [
        {
          original: { start: 1180, end: 1182 },
          mapped: { ...target, start: 7669609, end: 7669611 },
        },
      ],
    });
    const input = { ...protein, coordinate_type: 'cds', start: 1180, end: 1182 };
    const { data, text } = await call(input);
    expect(data).toMatchObject({
      molecule: { id: transcript.id, length: 1182 },
      mappings: [{ sourceStart: 1180, sourceEnd: 1182 }],
      unmappedBases: 0,
    });
    expect(text).toContain('1180-1182 → GRCh38 17:7669609-7669611:-1');
    expect(await fails({ ...input, end: 1183 }, 'out_of_range')).toContain('1182 bases');
  });
  it('allows noncoding cDNA and counts unmapped bases from original intervals', async () => {
    route(transcriptPath, { ...transcript, biotype: 'lncRNA' });
    route(`/map/cdna/${transcript.id}/1..3?include_original_region=1`, {
      mappings: [
        { original: { start: 1, end: 1 }, mapped: target },
        { original: { start: 2, end: 3 }, mapped: { gap: 1, start: 2, end: 3 } },
      ],
    });
    const input = { id: transcript.id, coordinate_type: 'cdna', start: 1, end: 3 };
    const { data, text } = await call(input);
    expect(data).toMatchObject({ unmappedBases: 2, mappings: [{ sourceStart: 1, sourceEnd: 1 }] });
    expect(text).toContain('Unmapped bases: 2');
    expect(await fails({ ...input, end: 2513 }, 'out_of_range')).toContain('2512 bases');
  });
  it.each(['protein', 'cds'])(
    'distinguishes confirmed missing %s sequence',
    async (coordinate_type) => {
      route(transcriptPath, transcript);
      route(
        `/sequence/id/${transcript.id}?type=${coordinate_type}`,
        {
          error:
            'No sequences returned, please check the type specified is compatible with the object requested',
        },
        400,
      );
      await fails({ ...protein, id: transcript.id, coordinate_type }, 'type_mismatch');
    },
  );
  it('refuses a gene', async () => {
    route(lookup, { id: 'ENSG00000141510', object_type: 'Gene' });
    await fails(protein, 'type_mismatch');
  });
  it('reports 393 residues without requesting a mapping', async () => {
    route(lookup, translation);
    expect(await fails({ ...protein, start: 390, end: 400 }, 'out_of_range')).toContain(
      'length 393 residues',
    );
    expect(http.calls).toHaveLength(1);
  });
  it('distinguishes an ID miss', async () => {
    route(lookup, { error: "ID 'ENSP00000269305' not found" }, 400);
    await fails(protein, 'not_found');
  });
  it('distinguishes an absent parent from a noncoding transcript', async () => {
    route(lookup, { id: translation.id, object_type: 'Translation' });
    await fails({ ...protein, coordinate_type: 'cdna' }, 'incomplete_mapping');
  });
  it('refuses an unknown object type field', async () => {
    route(lookup, { id: translation.id });
    await fails(protein, 'incomplete_mapping');
  });
  it('refuses malformed alignment data', async () => {
    route(lookup, translation);
    route(peptide, { mappings: [target, { start: 3, end: 4 }] });
    await fails(protein, 'incomplete_mapping');
  });
  it('propagates cancellation', async () => {
    const controller = new AbortController();
    controller.abort(new DOMException('stop mapping', 'AbortError'));
    const { data } = await call(protein, controller.signal);
    expect(data).toMatchObject({ error: { code: JsonRpcErrorCode.RequestCancelled } });
    expect(http.calls).toHaveLength(0);
  });
});

it('rejects mixed, incomplete and reversed inputs before I/O', async () => {
  for (const input of [
    {},
    { ...region, ...protein },
    { id: transcript.id },
    { region: '1:2-3', to_assembly: 'hg19' },
  ])
    await fails(input, 'invalid_input');
  for (const value of ['1:0-1', '1:2-1', 'x', '1:1-9007199254740992'])
    await fails({ ...region, region: value }, 'invalid_region');
  await fails({ ...protein, start: 190 }, 'out_of_range');
  expect(http.calls).toHaveLength(0);
});
