/** @fileoverview tests/tools/species-correction.upstream.test.ts — source species on ID misses. */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensemblGetHomology } from '@/mcp-server/tools/definitions/get-homology.tool.js';
import { ensemblPredictVariant } from '@/mcp-server/tools/definitions/predict-variant.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

let http: FetchMockHarness;
beforeEach(() => {
  http = createFetchMock();
  http.install();
  initEnsemblService({} as AppConfig, createInMemoryStorage());
});
afterEach(() => http.restore());

function reply(body: unknown, status = 200) {
  http.route({ match: () => true, once: true, respond: Response.json(body, { status }) });
}
function paths() {
  return http.calls.map((c) => decodeURIComponent(new URL(c.request.url).pathname));
}

const transcript = 'ENSMUST00000108658';
const gene = 'ENSMUSG00000059552';
const human = 'ENSG00000141510';
describe('homology source species', () => {
  it.each([
    [gene, 'homo_sapiens', 'mus_musculus', human],
    [human, 'mus_musculus', 'homo_sapiens', gene],
  ])('corrects %s once without changing filters', async (id, species, source, target) => {
    reply({ data: [] });
    reply({ id, species: source, object_type: 'Gene' });
    reply({ data: [{ id, homologies: [{ target: { id: target, species } }] }] });
    reply({ [target]: { display_name: 'p53' } });
    const result = await runToolContract(ensemblGetHomology, {
      id: `${id}.1`,
      species,
      type: 'all',
      target_species: species,
    });
    expect(paths()).toEqual([
      `/homology/id/${species}/${id}`,
      `/lookup/id/${id}`,
      `/homology/id/${source}/${id}`,
      '/lookup/id',
    ]);
    expect(new URL(http.calls[2]!.request.url).search).toBe(
      `?type=all&sequence=none&target_species=${species}`,
    );
    expect(result.structuredContent).toMatchObject({
      querySpecies: source,
      queryId: id,
      notice: expect.stringContaining(species),
      homologs: [{ targetId: target }],
    });
    const text = readMarkdownText(
      result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'),
    );
    expect(text).toContain(source);
    expect(text).toContain(`instead of ${species}`);
  });
});
const protein = 'ENSMUSP00000104298';
const hgvs = `${transcript}.10:c.10A>T`;
function missing(variant: string, id: string) {
  reply(
    {
      error: `Unable to parse HGVS notation '${variant}': Could not get a Transcript object for '${id}'`,
    },
    400,
  );
}
describe('VEP source species', () => {
  it.each([
    { id: transcript, species: 'mus_musculus', object_type: 'Gene' },
    { id: protein, species: 'mus_musculus', object_type: 'Transcript' },
    { id: transcript, species: 'homo_sapiens', object_type: 'Transcript' },
    { id: transcript, object_type: 'Transcript' },
    { id: transcript, species: 'mus_musculus' },
  ])('retains invalid_notation on insufficient evidence %j', async (record) => {
    missing(hgvs, transcript);
    reply(record);
    const result = await runToolContract(ensemblPredictVariant, { variant: hgvs });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_notation' } },
    });
    expect(paths()).toHaveLength(2);
  });
  it.each(['NM_000001.1:c.10A>T', '13:g.10A>T', `${transcript}:g.10A>T`])(
    'does not correct %s',
    async (variant) => {
      missing(variant, variant.split(':')[0] ?? '');
      const result = await runToolContract(ensemblPredictVariant, { variant });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_notation' } },
      });
      expect(paths()).toHaveLength(1);
    },
  );
  it('keeps a second VEP failure without another correction', async () => {
    missing(hgvs, transcript);
    reply({ id: transcript, species: 'mus_musculus', object_type: 'Transcript' });
    missing(hgvs, transcript);
    const result = await runToolContract(ensemblPredictVariant, { variant: hgvs });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_notation' } },
    });
    expect(paths()).toHaveLength(3);
  });
  it('preserves cancellation during the lookup', async () => {
    const controller = new AbortController();
    missing(hgvs, transcript);
    http.route({
      match: () => true,
      respond: () => {
        controller.abort(new DOMException('stop correction', 'AbortError'));
        throw controller.signal.reason;
      },
    });
    const result = await runToolContract(
      ensemblPredictVariant,
      { variant: hgvs },
      { context: { signal: controller.signal } },
    );
    expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
    expect(paths()).toHaveLength(2);
  });
  it('leaves a successful empty VEP answer alone', async () => {
    reply([]);
    const result = await runToolContract(ensemblPredictVariant, { variant: hgvs });
    expect(result.structuredContent).toMatchObject({ results: [], totalCount: 0 });
    expect(paths()).toEqual([`/vep/homo_sapiens/hgvs/${hgvs}`]);
  });
  it.each([
    [hgvs, transcript, 'Transcript'],
    [`${protein}:p.Met1Val`, protein, 'Translation'],
    ['ensMusT00000108658:c.10A>T', transcript, 'Transcript'],
  ])('retries %s only under the confirmed species', async (variant, id, object_type) => {
    missing(variant, id);
    reply({ id, object_type, species: 'mus_musculus' });
    reply([
      {
        transcript_consequences: [
          { transcript_id: transcript },
          { hgvsc: `${transcript}.11:c.10A>T` },
        ],
      },
    ]);
    const result = await runToolContract(ensemblPredictVariant, {
      variant,
      max_transcript_consequences: 1,
    });
    expect(paths()).toEqual([
      `/vep/homo_sapiens/hgvs/${variant}`,
      `/lookup/id/${id}`,
      `/vep/mus_musculus/hgvs/${variant}`,
    ]);
    expect(result.structuredContent).toMatchObject({
      querySpecies: 'mus_musculus',
      notice: expect.stringContaining('homo_sapiens'),
      truncated: true,
      shown: 1,
    });
    const text = readMarkdownText(
      result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'),
    );
    expect(text).toContain('mus_musculus');
    expect(text).toContain('homo_sapiens');
    if (variant === hgvs) expect(text).toContain(`${transcript}.11`);
  });
});
