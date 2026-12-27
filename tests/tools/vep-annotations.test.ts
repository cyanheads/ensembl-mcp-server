/**
 * @fileoverview VEP coordinate, identifier and feature annotations through both tool surfaces.
 * @module tests/tools/vep-annotations.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ensemblPredictVariant } from '@/mcp-server/tools/definitions/predict-variant.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

let http: ReturnType<typeof createFetchMock>;
beforeEach(() => {
  http = createFetchMock();
  http.install();
  initEnsemblService({} as AppConfig, createInMemoryStorage());
});
afterEach(() => http.restore());
const vep = (...rows: unknown[]) =>
  http.route({ match: /\/vep\//, respond: () => Response.json(rows) });
const paths = () =>
  http.calls.map(({ request }) => decodeURIComponent(new URL(request.url).pathname));
async function predict(variant: string, options = {}) {
  const result = await runToolContract(ensemblPredictVariant, { variant, ...options });
  const text = readMarkdownText(
    result.content?.map((b) => (b.type === 'text' ? b.text : '')).join('\n') ?? '',
  );
  return { text, output: result.structuredContent };
}
it('preserves every position in an ambiguous HGVS response', async () => {
  vep({ start: 1, end: 1, seq_region_name: '17' }, { start: 2, end: 2, seq_region_name: 'X' });
  const { output, text } = await predict('BRAF:p.Val600Glu');
  expect(paths()).toEqual(['/vep/homo_sapiens/hgvs/BRAF:p.Val600Glu']);
  expect(output).toMatchObject({ totalCount: 2, results: [{ start: 1 }, { start: 2 }] });
  expect(text).toContain('17:1');
  expect(text).toContain('X:2');
});

it('keeps sparse regulatory and motif rows, zero scores and explicit N', async () => {
  vep({
    regulatory_feature_consequences: [
      {
        regulatory_feature_id: 'ENSR4_94M4GZ',
        biotype: 'enhancer',
        variant_allele: 'A',
        impact: 'MODIFIER',
        consequence_terms: ['regulatory_region_variant'],
      },
    ],
    motif_feature_consequences: [
      {
        motif_feature_id: 'ENSM1',
        motif_name: 'ENSPFM1',
        motif_pos: 9,
        transcription_factors: ['CTCF'],
        high_inf_pos: 'N',
        motif_score_change: 0,
      },
      { high_inf_pos: 'Y' },
      { high_inf_pos: '?' },
    ],
  });
  const { output, text } = await predict('rs12740374');
  expect(output).toMatchObject({
    results: [
      {
        regulatoryConsequencesTotal: 1,
        regulatoryConsequences: [
          {
            regulatoryFeatureId: 'ENSR4_94M4GZ',
            biotype: 'enhancer',
            variantAllele: 'A',
            impact: 'MODIFIER',
            consequenceTerms: ['regulatory_region_variant'],
          },
        ],
        motifConsequencesTotal: 3,
        motifConsequences: [
          {
            motifFeatureId: 'ENSM1',
            motifName: 'ENSPFM1',
            motifPosition: 9,
            transcriptionFactors: ['CTCF'],
            highInformationPosition: false,
            motifScoreChange: 0,
          },
          { highInformationPosition: true },
          {},
        ],
      },
    ],
  });
  expect(output).not.toHaveProperty('results.0.motifConsequences.2.highInformationPosition');
  for (const token of [
    'enhancer',
    'ENSR4_94M4GZ',
    'MODIFIER',
    'regulatory_region_variant',
    'ENSM1',
    'ENSPFM1',
    'CTCF',
    'false',
    'true',
    'score change: 0',
    'position: 9',
  ])
    expect(text).toContain(token);
});
it('preserves numeric echoes, synonyms and all alternates', async () => {
  const rcv = Array.from({ length: 79 }, (_, i) => `RCV${i}`);
  const vcf = ['7-140753336-A-C', '7-140753336-A-G', '7-140753336-A-T'];
  vep({
    input: 164757.0001,
    vcf_string: vcf,
    colocated_variants: [
      {
        var_synonyms: {
          ClinVar: [...rcv, 'VCV000013961'],
          OMIM: [164757.001],
          HbVar: [226],
          Other: ['x'],
        },
      },
      {},
    ],
  });
  const { output, text } = await predict('164757.0001');
  expect(paths()).toEqual(['/vep/homo_sapiens/id/164757.0001']);
  expect(output).toMatchObject({
    results: [
      {
        input: '164757.0001',
        vcfStrings: vcf,
        colocatedVariants: [
          {
            synonyms: {
              ClinVar: ['VCV000013961', ...rcv],
              OMIM: ['164757.0010'],
              HbVar: ['226'],
              Other: ['x'],
            },
          },
          {},
        ],
      },
    ],
  });
  expect(output).not.toHaveProperty('results.0.colocatedVariants.1.synonyms');
  for (const token of [
    ...vcf,
    ...rcv,
    'VCV000013961',
    '164757.0010',
    '226',
    '164757.0001',
    'whole',
  ])
    expect(text).toContain(token);
});
it('rejects a wrong anchor before VEP', async () => {
  http.route(
    {
      match: /\/sequence\//,
      respond: () => Response.json({ seq: 'C', id: 'chromosome:GRCh38:17:7674220:7674220:1' }),
    },
    {
      match: /\/info\//,
      respond: () =>
        Response.json({
          default_coord_system_version: 'GRCh38',
          assembly_name: 'GRCh38',
          length: 83257441,
        }),
    },
  );
  vep({});
  const { output, text } = await predict('17-7674220-A-AT');
  expect(output).toMatchObject({ error: { data: { reason: 'invalid_notation' } } });
  expect(text).toContain('REF A differs from the forward reference C');
  expect(paths()).not.toContainEqual(expect.stringContaining('/vep/'));
});

it.each([
  ['COSV56056643', 'COSMIC_MUTATION'],
  ['COSM476', 'COSMIC_MUTATION'],
  ['CM112509', 'HGMD_MUTATION'],
])('keeps %s as position only', async (variant, allele_string) => {
  vep({
    input: variant,
    allele_string,
    vcf_string: '7-140753336-A-N',
    most_severe_consequence: '?',
    seq_region_name: '7',
    start: 140753336,
    end: 140753336,
    colocated_variants: [{ id: 'rs113488022' }],
  });
  const { output, text } = await predict(variant);
  expect(output).toMatchObject({
    results: [{ positionOnly: true, start: 140753336, colocatedVariants: [{ id: 'rs113488022' }] }],
    notice: expect.stringContaining('variation'),
  });
  for (const key of ['mostSevereConsequence', 'vcfStrings', 'alleleString'])
    expect(output).not.toHaveProperty(`results.0.${key}`);
  expect(text).not.toContain('7-140753336-A-N');
  for (const token of ['7:140753336', 'rs113488022', 'ensembl_query_region', 'region+allele'])
    expect(text).toContain(token);
});
it.each(['VCV000013961.1', 'VCV13961', 'BAD_NOTATION'])(
  'returns a species-specific miss for %s',
  async (variant) => {
    http.route({
      match: /\/id\//,
      respond: () =>
        Response.json({ error: `No variant found with ID ${variant}` }, { status: 400 }),
    });
    const { output, text } = await predict(variant);
    expect(output).toMatchObject({ error: { data: { reason: 'not_found' } } });
    expect(text).toContain(`${variant} not found for homo_sapiens`);
    expect(text).not.toContain('dbSNP');
  },
);
it.each([undefined, 1, 0, 11])(
  'limits feature lists independently per record with limit %s',
  async (max_regulatory_consequences) => {
    const rows = Array.from({ length: 11 }, (_, i) => ({ motif_feature_id: `M${i}` }));
    vep(
      { motif_feature_consequences: rows, regulatory_feature_consequences: [{}, {}] },
      { motif_feature_consequences: [{ motif_feature_id: 'M12' }] },
      {},
    );
    const { output, text } = await predict('rs334', { max_regulatory_consequences });
    const n = max_regulatory_consequences === undefined ? 10 : max_regulatory_consequences || 11;
    expect(output).toMatchObject({
      results: [
        {
          motifConsequencesTotal: 11,
          motifConsequences: expect.arrayContaining([{ motifFeatureId: `M${n - 1}` }]),
          regulatoryConsequencesTotal: 2,
        },
        { motifConsequencesTotal: 1, motifConsequences: [{ motifFeatureId: 'M12' }] },
        {},
      ],
    });
    expect(output).toHaveProperty('results.0.motifConsequences.length', n);
    expect(output).toHaveProperty('results.0.regulatoryConsequences.length', n === 1 ? 1 : 2);
    expect(output).not.toHaveProperty('results.2.motifConsequencesTotal');
    expect(output).not.toHaveProperty('truncated');
    expect(text.includes('max_regulatory_consequences')).toBe(n < 11);
    expect(text).toContain(n < 11 ? `Motif consequences (${n} of 11)` : 'Motif consequences (11)');
  },
);

const assembly = {
  default_coord_system_version: 'GRCh38',
  coord_system_versions: ['GRCh38', 'GRCh37'],
};
const chromosome = {
  length: 83257441,
  is_chromosome: 1,
  assembly_name: 'GRCh38',
  synonyms: [{ name: 'NC_000017.11' }],
};
function reference(
  metadata = chromosome,
  seq = 'C',
  id = 'chromosome:GRCh38:17:7674220:7674220:1',
) {
  http.route(
    { match: /\/info\/assembly\/homo_sapiens$/, respond: () => Response.json(assembly) },
    { match: /\/info\/assembly\/homo_sapiens\//, respond: () => Response.json(metadata) },
    { match: /\/sequence\//, respond: () => Response.json({ seq, id }) },
  );
}
it.each([
  ['17-7674220-C-T', '7674220:7674220:1/T'],
  ['chr17:007674220:c:t', '7674220:7674220:1/T'],
  ['nc_000017.11:7674219:C:T', '7674220:7674220:1/T'],
  ['NC_000017.11:7674219:1:T', '7674220:7674220:1/T'],
  ['NC_000017.11:7674219:C:', '7674220:7674220:1/-'],
  ['NC_000017.11:7674220::T', '7674221:7674220:1/T'],
  ['17-7674220-C-CT', '7674221:7674220:1/T'],
  ['17-7674220-C-TC', '7674220:7674219:1/T'],
])('reads full REF before sending %s', async (variant, sent) => {
  reference();
  vep({ vcf_string: '17-7674220-C-T' });
  const { output, text } = await predict(variant);
  expect(paths().at(-1)).toBe(`/vep/homo_sapiens/region/17:${sent}`);
  expect(http.calls.at(-1)?.request.url).toContain('vcf_string=1');
  expect(output).toMatchObject({ results: [{ vcfStrings: ['17-7674220-C-T'] }] });
  expect(text).toContain('17-7674220-C-T');
});
it.each([
  '17-0-C-T',
  '17:2:A:A',
  '17-9007199254740991-AC-T',
  '17:1:A:',
  '17:1:1:T',
  'NC_000017.11:0::T',
  'NC_000017:1:C:T',
  'NC_000017.11:9007199254740991::T',
  'NC_000017.11:123:10000001:T',
  '17-1-C-T/G',
  '17:1:C:T/G',
])('rejects %s locally', async (variant) => {
  const { output, text } = await predict(variant);
  expect(output).toMatchObject({ error: { data: { reason: 'invalid_notation' } } });
  expect(text).toContain('invalid_notation');
  expect(paths()).toEqual([]);
});
it.each([
  ['NC_000017.10:7674219:C:T', {}, 'invalid_notation'],
  ['NC_000017.11:7674219:C:T', { assembly: 'GRCh37' }, 'invalid_assembly'],
  ['NC_000017.11:7674219:1:C', {}, 'invalid_notation'],
  ['NC_000017.11:83257441:1:T', {}, 'not_found'],
] as const)('does not predict unverified %s with %o', async (variant, opts, reason) => {
  reference();
  const { output, text } = await predict(variant, opts);
  expect(output).toMatchObject({ error: { data: { reason } } });
  expect(text).toContain(reason);
  expect(paths()).not.toContainEqual(expect.stringContaining('/vep/'));
});
it.each(['N', ''])('fails closed on unknown or incomplete reference %s', async (seq) => {
  reference(chromosome, seq);
  const { output, text } = await predict('17-7674220-C-T');
  expect(output).toMatchObject({ error: { data: { reason: 'assembly_check_failed' } } });
  expect(text).toContain('assembly_check_failed');
  expect(paths()).not.toContainEqual(expect.stringContaining('/vep/'));
});

it('checks the complete anchored REF on GRCh37 before mapping and reversing the changed base', async () => {
  reference({ ...chromosome, assembly_name: 'GRCh37' }, 'GAT', 'chromosome:GRCh37:17:100:102:1');
  http.route({
    match: /\/map\//,
    respond: () =>
      Response.json({
        mappings: [
          {
            original: { seq_region_name: '17', start: 101, end: 101, strand: 1 },
            mapped: { seq_region_name: '17', start: 201, end: 201, strand: -1 },
          },
        ],
      }),
  });
  vep({ vcf_string: '17-201-T-G' });
  const { output, text } = await predict('17-100-GAT-GCT', { assembly: 'hg19' });
  expect(paths().slice(-3)).toEqual([
    '/sequence/region/homo_sapiens/17:100..102:1',
    '/map/homo_sapiens/GRCh37/17:101..101/GRCh38',
    '/vep/homo_sapiens/region/17:201:201:1/G',
  ]);
  expect(http.calls.at(-3)?.request.url).toContain('coord_system_version=GRCh37');
  expect(output).toMatchObject({ notice: expect.stringContaining('reverse strand') });
  expect(text).toContain('17-201-T-G');
});
it('propagates cancellation during the reference read without making a prediction', async () => {
  const ac = new AbortController();
  http.route({
    match: /\/sequence\//,
    respond: (request) =>
      new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {
          once: true,
        });
        ac.abort(new DOMException('Caller cancelled', 'AbortError'));
      }),
  });
  reference();
  const ctx = createMockContext({ errors: ensemblPredictVariant.errors, signal: ac.signal });
  await expect(
    ensemblPredictVariant.handler(
      ensemblPredictVariant.input.parse({ variant: '17-7674220-C-T' }),
      ctx,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(paths().at(-1)).toContain('/sequence/');
});
it.each([
  { assembly_name: 'GRCh37' },
  { is_chromosome: 0 },
  { synonyms: [{ name: 'NC_000017.110' }] },
])('rejects a stale or ambiguous SPDI reference %o', async (metadata) => {
  reference({ ...chromosome, ...metadata });
  const { output, text } = await predict('NC_000017.11:7674219:C:T');
  expect(output).toMatchObject({ error: { data: { reason: 'invalid_notation' } } });
  expect(text).toContain('exact chromosome accession');
  expect(paths().at(-1)).toContain('/NC_000017.11');
});
it('keeps all recovery instructions when every limit applies', async () => {
  vep({
    regulatory_feature_consequences: [{}, {}],
    transcript_consequences: [{}, {}],
    colocated_variants: [{ pubmed: [1, 2] }],
  });
  const { output, text } = await predict('vcv000013961', {
    max_regulatory_consequences: 1,
    max_transcript_consequences: 1,
    max_pubmed_ids_per_variant: 1,
  });
  expect(paths()).toEqual(['/vep/homo_sapiens/id/vcv000013961']);
  expect(output).toMatchObject({
    truncated: true,
    shown: 1,
    cap: 1,
    notice: expect.stringContaining('max_regulatory_consequences'),
  });
  for (const term of [
    'max_regulatory_consequences',
    'max_transcript_consequences',
    'max_pubmed_ids_per_variant',
    'whole dbSNP record',
  ])
    expect(text).toContain(term);
});
