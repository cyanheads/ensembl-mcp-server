/**
 * @fileoverview ensembl_get_sequence through the real EnsemblService against a
 * strict fetch fake — the seam that includes URL building, error-envelope
 * mapping, and normalization. Counts every upstream request.
 * @module tests/tools/get-sequence.upstream.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensemblGetSequence } from '@/mcp-server/tools/definitions/get-sequence.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { RETIRED_GENE } from '../helpers/archive-entries.js';
import { MOUSE_ASSEMBLY } from '../helpers/mouse-assembly.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const SEQUENCE_ID = /^https:\/\/rest\.ensembl\.org\/sequence\/id\//;
const SEQUENCE_REGION = /^https:\/\/rest\.ensembl\.org\/sequence\/region\//;

/** Deterministic non-repeating ACGT text, so a mis-sliced window never matches by accident. */
function dna(length: number, seed = 7): string {
  let x = seed;
  let out = '';
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out += 'ACGT'[(x >>> 16) & 3];
  }
  return out;
}

/** Concatenated text of every `content[]` block — what a `content`-only client reads. */
function textOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content ?? [])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

const recoveryFor = (reason: string) =>
  ensemblGetSequence.errors!.find((e) => e.reason === reason)!.recovery;

const ARCHIVE_ID = 'https://rest.ensembl.org/archive/id';

/** Ensembl's `POST /archive/id` a stable-ID miss reads: `entries`, or null when it knows none (issue #98). */
const routeArchive = (entries: unknown[] | null = null) =>
  http.route({ method: 'POST', match: ARCHIVE_ID, respond: () => Response.json(entries) });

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

describe('ensembl_get_sequence upstream requests', () => {
  it('sends a region request with no type parameter when type is omitted', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          id: 'chromosome:GRCh38:13:32315086:32315100:1',
          molecule: 'dna',
          seq: 'AAGCTTTTGTAAGAT',
          query: '13:32315086-32315100',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: '13:32315086-32315100',
      species: 'homo_sapiens',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      type: 'genomic',
      seq: 'AAGCTTTTGTAAGAT',
      length: 15,
    });
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/region/homo_sapiens/13%3A32315086-32315100',
    );
  });

  it('forwards expansion on an explicit genomic region request', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () => Response.json({ id: 'chromosome:GRCh38:13:1:1', seq: dna(35) }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:13:32315086-32315100',
      type: 'genomic',
      expand_5prime: 10,
      expand_3prime: 10,
    });
    expect(result.structuredContent).toMatchObject({ type: 'genomic', length: 35 });
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/region/homo_sapiens/13%3A32315086-32315100?expand_5prime=10&expand_3prime=10',
    );
  });

  it('returns a short protein whole from a transcript ID', async () => {
    const protein = 'MPIGSKERPTFFEIFKTRCNKADLTHGGFKV';
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ id: 'ENSP00000369497', molecule: 'protein', seq: protein }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000380152',
      type: 'protein',
    });
    expect(result.structuredContent).toMatchObject({ type: 'protein', seq: protein, length: 31 });
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/id/ENST00000380152?type=protein',
    );
  });

  it('classifies the gene-ID multiple-sequences rejection as type_mismatch', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () =>
        Response.json(
          {
            error:
              'Requesting a gene and type not equal to "genomic" can result in multiple sequences. 15 sequences detected.',
          },
          { status: 400 },
        ),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENSG00000139618',
      type: 'protein',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'type_mismatch' } },
    });
    expect(http.calls).toHaveLength(1);
  });
});

describe('ensembl_get_sequence region syntax and error mapping', () => {
  const regionRow =
    (seq: string, coordId = 'chromosome:GRCh38:1:1:1:1') =>
    () =>
      Response.json({ id: coordId, molecule: 'dna', seq });

  it.each([
    [
      'a chr-prefixed bare region',
      { id: 'chr13:32315086-32315100', species: 'homo_sapiens' },
      'chromosome:GRCh38:13:32315086:32315100:1',
      false,
    ],
    [
      'a dotted scaffold name',
      { id: 'GL000220.1:1-100', species: 'homo_sapiens' },
      'scaffold:GRCh38:GL000220.1:1:100:1',
      false,
    ],
    [
      'a prefixed dotted scaffold name',
      { id: 'homo_sapiens:GL000220.1:1-100' },
      'scaffold:GRCh38:GL000220.1:1:100:1',
      false,
    ],
    [
      'a zero start',
      { id: '1:0-100', species: 'homo_sapiens' },
      'chromosome:GRCh38:1:1:100:1',
      true,
    ],
    [
      'a single-base region (start equals end)',
      { id: '1:100-100', species: 'homo_sapiens' },
      'chromosome:GRCh38:1:100:100:1',
      false,
    ],
    [
      'zero-padded coordinates in order',
      { id: '1:0900-1000', species: 'homo_sapiens' },
      'chromosome:GRCh38:1:900:1000:1',
      false,
    ],
  ])('forwards %s to the region endpoint unchanged', async (_label, args, coordId, clipped) => {
    http.route({ match: SEQUENCE_REGION, respond: regionRow('ACGT', coordId) });
    const result = await runToolContract(ensemblGetSequence, args);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ type: 'genomic', seq: 'ACGT' });
    if (clipped) {
      expect((result.structuredContent as { notice?: string }).notice).toBe(
        'Ensembl clipped requested region 1:0-100 to 1:1-100 using 1-based coordinates.',
      );
    } else {
      expect(result.structuredContent).not.toHaveProperty('notice');
    }
    expect(http.calls).toHaveLength(1);
    const region = args.id.startsWith('homo_sapiens:')
      ? args.id.slice('homo_sapiens:'.length)
      : args.id;
    expect(http.calls[0]?.request.url).toBe(
      `https://rest.ensembl.org/sequence/region/homo_sapiens/${encodeURIComponent(region)}`,
    );
  });

  it('classifies a region "not found" rejection as not_found', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () => Response.json({ error: 'Region 1:1-100 not found' }, { status: 400 }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: '1:1-100',
      species: 'homo_sapiens',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32001, data: { reason: 'not_found' } },
    });
    expect(http.calls).toHaveLength(1);
  });

  it('classifies an unknown stable ID as not_found', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ error: "ID 'ENSG99999999999' not found" }, { status: 400 }),
    });
    routeArchive(null);
    const result = await runToolContract(ensemblGetSequence, { id: 'ENSG99999999999' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32001,
        message: 'ID ENSG99999999999 not found in Ensembl.',
        data: { reason: 'not_found', recovery: { hint: recoveryFor('not_found') } },
      },
    });
    expect(
      (result.structuredContent as { error: { data: Record<string, unknown> } }).error.data,
    ).not.toHaveProperty('retired');
    // The sequence request, then the archive read every stable-ID miss makes (issue #98).
    expect(http.calls.map((c) => c.request.url)).toEqual([
      'https://rest.ensembl.org/sequence/id/ENSG99999999999?type=genomic',
      ARCHIVE_ID,
    ]);
  });

  it('fails a retired stable ID as not_found naming its release and replacement (issue #98)', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ error: "ID 'ENSG00000238009' not found" }, { status: 400 }),
    });
    routeArchive([RETIRED_GENE]);
    const result = await runToolContract(ensemblGetSequence, { id: 'ENSG00000238009.6' });
    const message =
      'ENSG00000238009.6 is retired: last seen in Ensembl release 112 as ENSG00000238009.7. Possible replacement: ENSG00000241860 (score 0.99).';
    const hint =
      "Retry with ENSG00000241860, the replacement Ensembl's ID mapping proposes, after confirming it is the intended feature.";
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
          recovery: { hint },
        },
      },
    });
    const text = readMarkdownText(textOf(result));
    expect(text).toContain(message);
    expect(text).toContain(hint);
    expect(await http.calls[1]!.request.clone().json()).toEqual({ id: ['ENSG00000238009'] });
  });
});

describe('ensembl_get_sequence region grammar (issues #29, #36)', () => {
  // Recorded from rest.ensembl.org: the forward 21 bp is GGTGGAGCGCGCCGCCACGGA.
  const reverseStrand = {
    id: 'chromosome:GRCh38:1:1000000:1000020:-1',
    molecule: 'dna',
    seq: 'TCCGTGGCGGCGCGCTCCACC',
    query: '1:1000000-1000020:-1',
  };

  it('returns the reverse complement for a :-1 strand suffix on both surfaces', async () => {
    http.route({ match: SEQUENCE_REGION, respond: () => Response.json(reverseStrand) });
    const result = await runToolContract(ensemblGetSequence, {
      id: '1:1000000-1000020:-1',
      species: 'homo_sapiens',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      id: 'chromosome:GRCh38:1:1000000:1000020:-1',
      type: 'genomic',
      seq: 'TCCGTGGCGGCGCGCTCCACC',
      length: 21,
    });
    const text = textOf(result);
    expect(text).toContain('chromosome:GRCh38:1:1000000:1000020:-1');
    expect(text).toContain('TCCGTGGCGGCGCGCTCCACC');
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/region/homo_sapiens/1%3A1000000-1000020%3A-1',
    );
  });

  it.each([
    [
      'a .. separator',
      { id: '1:1000000..1000020', species: 'homo_sapiens' },
      'homo_sapiens',
      '1:1000000..1000020',
    ],
    [
      'an explicit :1 strand',
      { id: '1:1000000-1000020:1', species: 'homo_sapiens' },
      'homo_sapiens',
      '1:1000000-1000020:1',
    ],
    [
      'a prefixed :-1 strand',
      { id: 'homo_sapiens:1:1000000-1000020:-1' },
      'homo_sapiens',
      '1:1000000-1000020:-1',
    ],
    [
      'an upper-case prefixed .. strand form',
      { id: 'HOMO_SAPIENS:chr1:1000000..1000020:-1' },
      'HOMO_SAPIENS',
      'chr1:1000000..1000020:-1',
    ],
  ])('routes %s to the region endpoint unchanged', async (_label, args, species, region) => {
    http.route({ match: SEQUENCE_REGION, respond: () => Response.json(reverseStrand) });
    const result = await runToolContract(ensemblGetSequence, args);
    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.url).toBe(
      `https://rest.ensembl.org/sequence/region/${species}/${encodeURIComponent(region)}`,
    );
  });

  it.each([
    ['a reversed :-1 region', { id: '1:500-100:-1', species: 'homo_sapiens' }, '500', '100'],
    ['a reversed .. region', { id: '1:500..100', species: 'homo_sapiens' }, '500', '100'],
    ['a reversed prefixed strand region', { id: 'homo_sapiens:1:500..100:1' }, '500', '100'],
  ])(
    'rejects %s locally, reading start and end from the parse',
    async (_label, args, start, end) => {
      const result = await runToolContract(ensemblGetSequence, args);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_region', recovery: { hint: recoveryFor('invalid_region') } },
        },
      });
      expect(textOf(result)).toContain(`start ${start} is greater than its end ${end}`);
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each([
    '1:1-5000000.5',
    '1:1,000-2,000',
    'MT:100',
    '1:100-200:+1',
    '1:100-200:0',
    '1:-100',
    ':1-100',
    '1:100_200',
    'homo_sapiens:1:2:100-200',
    'homo-sapiens:1:100-200',
  ])(
    'rejects the colon id %j as invalid_region naming the accepted form, with no request',
    async (id) => {
      const result = await runToolContract(ensemblGetSequence, { id, species: 'homo_sapiens' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_region', recovery: { hint: recoveryFor('invalid_region') } },
        },
      });
      const text = textOf(result);
      expect(readMarkdownText(text)).toContain('[species:]chr:start-end');
      expect(text).toContain('(reason invalid_region)');
      expect(http.calls).toHaveLength(0);
    },
  );

  it('parses a long malformed colon id in linear time, with no request', async () => {
    const unit = 'ab_1:2.c:3-4:5..6:-';
    const cpuMicros = async (size: number) => {
      const id = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const start = process.threadCpuUsage();
      const result = await runToolContract(ensemblGetSequence, { id, species: 'homo_sapiens' });
      const used = process.threadCpuUsage(start);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_region' } },
      });
      return used.user + used.system;
    };
    await cpuMicros(5_000); // warm-up
    const small = await cpuMicros(5_000);
    const large = await cpuMicros(320_000);
    // 64x the input: linear stays near 64x, quadratic would be ~4096x.
    expect(large / Math.max(small, 1)).toBeLessThan(256);
    expect(large).toBeLessThan(250_000);
    expect(http.calls).toHaveLength(0);
  });
});

describe('ensembl_get_sequence species and type rejections (issue #29)', () => {
  const unknownSpecies = () =>
    Response.json(
      { error: "Can not find internal name for species 'homo_sapienz'" },
      { status: 400 },
    );

  it.each([
    ['bare', { id: '1:1-100', species: 'homo_sapienz' }],
    ['prefixed', { id: 'homo_sapienz:1:1-100' }],
  ])('classifies an unknown species on a %s region as invalid_species', async (_form, args) => {
    http.route({ match: SEQUENCE_REGION, respond: unknownSpecies });
    const result = await runToolContract(ensemblGetSequence, args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'invalid_species', recovery: { hint: recoveryFor('invalid_species') } },
      },
    });
    expect(recoveryFor('invalid_species')).toContain('ensembl_list_species');
    const text = textOf(result);
    expect(text).toContain('homo_sapienz');
    expect(text).toContain('(reason invalid_species)');
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/region/homo_sapienz/1%3A1-100',
    );
  });

  it('classifies cds from a non-coding transcript as type_mismatch about a transcript', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () =>
        Response.json(
          {
            error:
              'No sequences returned, please check the type specified is compatible with the object requested',
          },
          { status: 400 },
        ),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000456328',
      type: 'cds',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'type_mismatch', recovery: { hint: recoveryFor('type_mismatch') } },
      },
    });
    const text = textOf(result);
    expect(text).toContain('no cds sequence for ENST00000456328');
    expect(text).toContain('non-coding transcript');
    expect(text).not.toContain('from a gene ID');
    expect(recoveryFor('type_mismatch')).toContain('non-coding transcript has no protein or CDS');
    expect(http.calls).toHaveLength(1);
  });

  it('classifies long echoed rejections in linear time on both paths', async () => {
    const unit = 'no sequences returne can not find internal name for specie not foun ';
    const cpuMicros = async (size: number) => {
      const error = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      http.route(
        {
          match: SEQUENCE_ID,
          once: true,
          respond: () => Response.json({ error }, { status: 400 }),
        },
        {
          match: SEQUENCE_REGION,
          once: true,
          respond: () => Response.json({ error }, { status: 400 }),
        },
      );
      const start = process.threadCpuUsage();
      const byId = await runToolContract(ensemblGetSequence, { id: 'ENST00000456328' });
      const byRegion = await runToolContract(ensemblGetSequence, {
        id: '1:1-100',
        species: 'homo_sapiens',
      });
      const used = process.threadCpuUsage(start);
      // Unrecognized: a ValidationError with no declared reason on either path.
      expect(byId.structuredContent).toMatchObject({ error: { code: -32007 } });
      expect(byRegion.structuredContent).toMatchObject({ error: { code: -32007 } });
      return used.user + used.system;
    };
    await cpuMicros(5_000); // warm-up
    const small = await cpuMicros(5_000);
    const large = await cpuMicros(320_000);
    expect(large / Math.max(small, 1)).toBeLessThan(256);
    expect(large).toBeLessThan(250_000);
  });
});

describe('ensembl_get_sequence protein molecule check (issue #30)', () => {
  // Recorded from rest.ensembl.org: /sequence/id answers every type with the protein.
  const brca2Protein = {
    id: 'ENSP00000369497',
    molecule: 'protein',
    seq: 'MPIGSKERPTFFEIFKTRCNKADLGPISLNWFEELSSEAPPYNSEPAEESEHKNNNYEPN',
    version: 3,
    desc: null,
    query: 'ENSP00000369497',
  };

  it('fails a protein ID requested as the default genomic type with type_mismatch after the request', async () => {
    http.route({ match: SEQUENCE_ID, respond: () => Response.json(brca2Protein) });
    const result = await runToolContract(ensemblGetSequence, { id: 'ENSP00000369497' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'type_mismatch', recovery: { hint: recoveryFor('type_mismatch') } },
      },
    });
    const text = textOf(result);
    expect(text).toContain('ENSP00000369497 is a protein ID');
    expect(text).not.toContain('MPIGSKERPT');
    expect(recoveryFor('type_mismatch')).toContain('a protein ID serves only its protein');
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/id/ENSP00000369497?type=genomic',
    );
  });

  it('serves a protein ID requested as protein unchanged', async () => {
    http.route({ match: SEQUENCE_ID, respond: () => Response.json(brca2Protein) });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENSP00000369497',
      type: 'protein',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      id: 'ENSP00000369497',
      type: 'protein',
      seq: brca2Protein.seq,
    });
    expect(result.structuredContent).not.toHaveProperty('molecule');
  });

  it('serves a transcript ID requested as cds unchanged', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () =>
        Response.json({ id: 'ENST00000380152', molecule: 'dna', seq: 'AGAGGCGGAGCCGCTGTGG' }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000380152',
      type: 'cds',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ type: 'cds', seq: 'AGAGGCGGAGCCGCTGTGG' });
    expect(result.structuredContent).not.toHaveProperty('molecule');
  });
});

describe('ensembl_get_sequence species-prefixed regions (issue #33)', () => {
  // Recorded from rest.ensembl.org /sequence/region/mus_musculus_129s1svimj/1:3000000-3000020.
  const strainRow = {
    id: 'primary_assembly:129S1_SvImJ_v3:1:3000000:3000020:1',
    molecule: 'dna',
    seq: 'CCAGGAACCTGTGTCCTTTTA',
    query: '1:3000000-3000020',
  };

  it('routes a digit-bearing species prefix to region mode', async () => {
    http.route({ match: SEQUENCE_REGION, respond: () => Response.json(strainRow) });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'mus_musculus_129s1svimj:1:3000000-3000020',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      id: 'primary_assembly:129S1_SvImJ_v3:1:3000000:3000020:1',
      seq: 'CCAGGAACCTGTGTCCTTTTA',
      length: 21,
    });
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/region/mus_musculus_129s1svimj/1%3A3000000-3000020',
    );
  });

  it('lets the id species prefix win over the species field', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          id: 'chromosome:GRCm39:1:3000000:3000020:1',
          molecule: 'dna',
          seq: 'NNNNNNNNNNNNNNNNNNNNN',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'mus_musculus:1:3000000-3000020',
      species: 'homo_sapiens',
    });
    expect(result.structuredContent).toMatchObject({ id: 'chromosome:GRCm39:1:3000000:3000020:1' });
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/region/mus_musculus/1%3A3000000-3000020',
    );
  });
});

describe('ensembl_get_sequence versioned stable IDs (issue #41)', () => {
  /** Mirrors Ensembl: /sequence/id answers a versioned stable ID with HTTP 400 not found. */
  const routeSequenceId = () =>
    http.route({
      match: SEQUENCE_ID,
      respond: (request) => {
        const id = decodeURIComponent(new URL(request.url).pathname.split('/').pop() ?? '');
        return /^ENS\w*\.\d+$/i.test(id)
          ? Response.json({ error: `ID '${id}' not found` }, { status: 400 })
          : Response.json({ id, molecule: 'dna', seq: 'ATGCCTATTGGATCC' });
      },
    });

  it('fetches a versioned stable ID unversioned', async () => {
    routeSequenceId();
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000380152.8',
      type: 'cdna',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ id: 'ENST00000380152', type: 'cdna' });
    expect(textOf(result)).toContain('## Sequence: ENST00000380152');
    expect(http.calls.map((c) => c.request.url)).toEqual([
      'https://rest.ensembl.org/sequence/id/ENST00000380152?type=cdna',
    ]);
  });

  it('forwards a non-ENS ID with its dotted suffix unchanged', async () => {
    routeSequenceId();
    await runToolContract(ensemblGetSequence, { id: 'AT3G52430.1', type: 'cdna' });
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/id/AT3G52430.1?type=cdna',
    );
  });

  it('reads a colon id as a region and forwards its dotted chromosome unchanged', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () => Response.json({ error: 'No slice found for location' }, { status: 400 }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000380152.8:1-20',
      species: 'homo_sapiens',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_region' } },
    });
    expect(http.calls.map((c) => c.request.url)).toEqual([
      'https://rest.ensembl.org/sequence/region/homo_sapiens/ENST00000380152.8%3A1-20',
    ]);
  });

  it('keeps not_found for a versioned ID Ensembl does not hold, echoing it as submitted', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ error: "ID 'ENST99999999999' not found" }, { status: 400 }),
    });
    const result = await runToolContract(ensemblGetSequence, { id: 'ENST99999999999.2' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32001,
        data: { reason: 'not_found', recovery: { hint: recoveryFor('not_found') } },
      },
    });
    expect(textOf(result)).toContain('ID ENST99999999999.2 not found in Ensembl.');
    expect(http.calls[0]?.request.url).toBe(
      'https://rest.ensembl.org/sequence/id/ENST99999999999?type=genomic',
    );
  });

  it('states the version handling in the id description and the not_found recovery', () => {
    expect(ensemblGetSequence.input.shape.id.description).toContain('version suffix');
    expect(recoveryFor('not_found')).toContain('version suffix');
  });
});

describe('ensembl_get_sequence mitochondrion names (issue #39)', () => {
  const ASSEMBLY = /^https:\/\/rest\.ensembl\.org\/info\/assembly\//;

  /**
   * The synonyms of the region rest.ensembl.org resolves each M/chrM spelling to (a name
   * absent here answers "No slice found"), and each species' reference regions.
   */
  const RESOLVED: Record<string, string[]> = {
    'homo_sapiens/chrM': ['MU273394.1', 'NW_025791817.1', 'chrX_MU273394v1_fix'],
    'homo_sapiens/m': ['KZ208915.1', 'NW_019805491.1', 'chr15_KZ208915v1_fix'],
    'homo_sapiens/CHRM': ['chrM', 'J01415.2', 'NC_012920.1'],
    'drosophila_melanogaster/chrM': ['KJ947872', 'mitochondrion_genome', 'NC_024511.2', 'chrM'],
    // The same region with chrM left out, so mitochondrion_genome is the only synonym naming it.
    'drosophila_melanogaster/M': ['KJ947872', 'mitochondrion_genome', 'NC_024511.2'],
    'apis_mellifera/M': ['NC_001566', 'MT', 'CM009947.2', 'NC_001566.1'],
    'caenorhabditis_elegans/chrM': ['M01F1'],
    'plasmodium_falciparum/chrM': ['MAL1', 'Pf3D7_01'],
  };
  const TOP_LEVEL: Record<string, string[]> = {
    homo_sapiens: ['1', '13', 'X', 'Y', 'MT', 'KI270757.1'],
    caenorhabditis_elegans: ['I', 'II', 'III', 'IV', 'V', 'X', 'MtDNA'],
    plasmodium_falciparum: ['Pf3D7_01_v3', 'Pf3D7_API_v3', 'Pf3D7_MIT_v3'],
  };

  const routeEnsembl = () =>
    http.route(
      {
        match: ASSEMBLY,
        respond: (request) => {
          const [, , , species = '', name] = new URL(request.url).pathname
            .split('/')
            .map(decodeURIComponent);
          if (species === 'not_a_species') {
            return Response.json(
              { error: `Can not find internal name for species '${species}'` },
              { status: 400 },
            );
          }
          if (name === undefined) {
            return Response.json({
              default_coord_system_version: 'X',
              top_level_region: (TOP_LEVEL[species] ?? []).map((n) => ({ name: n })),
            });
          }
          const synonyms = RESOLVED[`${species}/${name}`];
          return synonyms
            ? Response.json({ synonyms: synonyms.map((n) => ({ dbname: 'INSDC', name: n })) })
            : Response.json({ error: `No slice found for location ${name}` }, { status: 400 });
        },
      },
      {
        match: SEQUENCE_REGION,
        respond: () =>
          Response.json({
            id: 'primary_assembly:BDGP6.54:mitochondrion_genome:1:20:1',
            molecule: 'dna',
            seq: 'AATGAATTGCCTGATAAAAA',
          }),
      },
    );

  const urls = () => http.calls.map((c) => c.request.url.replace('https://rest.ensembl.org', ''));

  it.each([
    [{ id: 'chrM:1-20', species: 'homo_sapiens' }, 'chrM', '(MT:1-20)'],
    [{ id: 'm:1-20:-1', species: 'homo_sapiens' }, 'm', '(MT:1-20:-1)'],
    [{ id: 'homo_sapiens:chrM:1..20' }, 'chrM', '(MT:1..20)'],
  ])(
    'rejects %j, which Ensembl resolves to an unrelated scaffold, naming MT',
    async (args, name, renamed) => {
      routeEnsembl();
      const result = await runToolContract(ensemblGetSequence, args);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'invalid_region', recovery: { hint: recoveryFor('invalid_region') } },
        },
      });
      const text = textOf(result);
      expect(text).toContain(
        `Ensembl does not resolve ${name} to the mitochondrion for homo_sapiens`,
      );
      // The region renamed to the species' mitochondrion, separator and strand kept.
      expect(text).toContain(renamed);
      expect(text).toContain('(reason invalid_region)');
      // The alias check and the reference regions, never the sequence.
      expect(urls()).toEqual([
        `/info/assembly/homo_sapiens/${name}?synonyms=1`,
        '/info/assembly/homo_sapiens',
      ]);
    },
  );

  it('rejects chrM for caenorhabditis_elegans, naming its mitochondrion MtDNA', async () => {
    routeEnsembl();
    const result = await runToolContract(ensemblGetSequence, {
      id: 'chrM:1-20',
      species: 'caenorhabditis_elegans',
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'invalid_region' } },
    });
    expect(textOf(result)).toContain('(MtDNA:1-20)');
    expect(http.calls).toHaveLength(2);
  });

  /** Plasmodium's mitochondrion is Pf3D7_MIT_v3, a name the recognizer does not read as one. */
  it('rejects chrM where no reference region is named as a mitochondrion, saying so instead of offering MT', async () => {
    routeEnsembl();
    const result = await runToolContract(ensemblGetSequence, {
      id: 'chrM:1-20',
      species: 'plasmodium_falciparum',
    });
    const hint =
      "The species' assembly may hold no mitochondrial sequence, or name it otherwise: where it holds one, ensembl_lookup_gene reports its name as the chromosome of a mitochondrially encoded gene.";
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'invalid_region', recovery: { hint } } },
    });
    const text = textOf(result);
    expect(text).toContain(
      'Ensembl does not resolve chrM to the mitochondrion for plasmodium_falciparum: it answers with an unrelated sequence region or none. None of the reference regions Ensembl lists for plasmodium_falciparum is named as a mitochondrion',
    );
    expect(text).not.toContain('in vertebrates');
    expect(http.calls).toHaveLength(2);
  });

  it.each([
    ['drosophila_melanogaster', 'chrM'],
    ['drosophila_melanogaster', 'M'],
    ['apis_mellifera', 'M'],
    ['homo_sapiens', 'CHRM'],
  ])('forwards %s %s, which Ensembl resolves to the mitochondrion', async (species, name) => {
    routeEnsembl();
    const id = `${name}:1-20`;
    const result = await runToolContract(ensemblGetSequence, { id, species });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ seq: 'AATGAATTGCCTGATAAAAA', length: 20 });
    expect(textOf(result)).toContain('AATGAATTGCCTGATAAAAA');
    expect(urls()).toEqual([
      `/info/assembly/${species}/${name}?synonyms=1`,
      `/sequence/region/${species}/${encodeURIComponent(id)}`,
    ]);
  });

  it('asks Ensembl about a spelling once per species', async () => {
    routeEnsembl();
    for (const species of ['homo_sapiens', 'drosophila_melanogaster', 'homo_sapiens']) {
      await runToolContract(ensemblGetSequence, { id: 'chrM:1-20', species });
    }
    await runToolContract(ensemblGetSequence, { id: 'drosophila_melanogaster:chrM:5-9' });
    expect(urls()).toEqual([
      '/info/assembly/homo_sapiens/chrM?synonyms=1',
      '/info/assembly/homo_sapiens',
      '/info/assembly/drosophila_melanogaster/chrM?synonyms=1',
      `/sequence/region/drosophila_melanogaster/${encodeURIComponent('chrM:1-20')}`,
      `/sequence/region/drosophila_melanogaster/${encodeURIComponent('chrM:5-9')}`,
    ]);
  });

  it('checks for a missing species before the mitochondrion name, with no request', async () => {
    const result = await runToolContract(ensemblGetSequence, { id: 'chrM:1-20' });
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'missing_species' } },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('checks for reversed coordinates before the mitochondrion name, with no request', async () => {
    const result = await runToolContract(ensemblGetSequence, {
      id: 'chrM:20-1',
      species: 'homo_sapiens',
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'invalid_region' } },
    });
    expect(textOf(result)).toContain('start 20 is greater than its end 1');
    expect(http.calls).toHaveLength(0);
  });

  it('maps an unknown species on the mitochondrion check to invalid_species', async () => {
    routeEnsembl();
    const result = await runToolContract(ensemblGetSequence, {
      id: 'chrM:1-20',
      species: 'not_a_species',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'invalid_species', recovery: { hint: recoveryFor('invalid_species') } },
      },
    });
    expect(textOf(result)).toContain('Species "not_a_species" not recognized by Ensembl.');
    expect(http.calls).toHaveLength(1);
  });

  it('describes where M and chrM are accepted on every surface', () => {
    for (const surface of [
      recoveryFor('invalid_region'),
      ensemblGetSequence.input.shape.id.description!,
    ]) {
      expect(surface).toContain('MT');
      expect(surface).toContain('MtDNA');
      expect(surface).toContain('chrM');
    }
  });

  it.each(['MT:1-20', 'chrMT:1-20'])('forwards %s unchanged', async (id) => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          id: 'chromosome:GRCh38:MT:1:20:1',
          molecule: 'dna',
          seq: 'GATCACAGGTCTATCACCCT',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, { id, species: 'homo_sapiens' });
    expect(result.structuredContent).toMatchObject({ seq: 'GATCACAGGTCTATCACCCT' });
    expect(http.calls[0]?.request.url).toBe(
      `https://rest.ensembl.org/sequence/region/homo_sapiens/${encodeURIComponent(id)}`,
    );
  });
});

describe('ensembl_get_sequence invalid_region (issue #28)', () => {
  const recovery = () => recoveryFor('invalid_region');

  it.each([
    [
      'an out-of-bounds start',
      { id: '1:250000000-250000100', species: 'homo_sapiens' },
      'Cannot request a slice whose start (250000000) is greater than 248956422 for 1.',
    ],
    [
      'a region over the 10,000,000-base limit',
      { id: '1:1-20000001', species: 'homo_sapiens' },
      '20000001 is greater than the maximum allowed length of 10000000. Request smaller regions of sequence',
    ],
    [
      'a region one base over the limit (prefixed form)',
      { id: 'homo_sapiens:1:1-10000001' },
      '10000001 is greater than the maximum allowed length of 10000000. Request smaller regions of sequence',
    ],
    [
      'an unknown sequence region',
      { id: '1000:1-100', species: 'homo_sapiens' },
      'No slice found for location 1000:1-100',
    ],
  ])('classifies the upstream rejection of %s as invalid_region', async (_label, args, error) => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () => Response.json({ error }, { status: 400 }),
    });
    const result = await runToolContract(ensemblGetSequence, args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'invalid_region', recovery: { hint: recovery() } } },
    });
    const text = textOf(result);
    expect(text).toContain(error);
    expect(text).toContain('10,000,000');
    expect(text).toContain('(reason invalid_region)');
    // A 400 input rejection is never retried as an outage.
    expect(http.calls).toHaveLength(1);
  });

  it('serves a region exactly at the 10,000,000-base limit', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () => Response.json({ id: 'chromosome:GRCh38:1:1:10000000:1', seq: dna(20) }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: '1:1-10000000',
      species: 'homo_sapiens',
    });
    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    ['bare', { id: '1:500-100', species: 'homo_sapiens' }],
    ['prefixed', { id: 'homo_sapiens:X:500-100' }],
    ['off-by-one', { id: '1:101-100', species: 'homo_sapiens' }],
    ['zero-padded', { id: '1:500-0100', species: 'homo_sapiens' }],
    [
      'beyond double precision',
      { id: '1:100000000000000000001-100000000000000000000', species: 'homo_sapiens' },
    ],
  ])('rejects %s reversed coordinates locally, before any request', async (_label, args) => {
    const result = await runToolContract(ensemblGetSequence, args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'invalid_region', recovery: { hint: recovery() } } },
    });
    const text = textOf(result);
    expect(text).toContain('start');
    expect(text).toContain('greater than its end');
    expect(text).toContain('(reason invalid_region)');
    expect(http.calls).toHaveLength(0);
  });

  it('checks a non-genomic type before the coordinates', async () => {
    const result = await runToolContract(ensemblGetSequence, {
      id: '1:500-100',
      species: 'homo_sapiens',
      type: 'protein',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'type_mismatch' } },
    });
    expect(http.calls).toHaveLength(0);
  });
});

describe('ensembl_get_sequence stable-ID error classification (issue #28)', () => {
  it('classifies an echoed ID that reads like a type mismatch as not_found', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () =>
        Response.json({ error: "ID 'my_protein_gene_type_mismatch' not found" }, { status: 400 }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'my_protein_gene_type_mismatch',
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: -32001, data: { reason: 'not_found' } },
    });
  });

  it('classifies a long adversarial upstream message in linear time', async () => {
    const echo = 'protein'.repeat(11_500); // ~80k characters, no "gene" to find
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ error: `Could not process ${echo}` }, { status: 400 }),
    });
    const started = process.threadCpuUsage();
    const result = await runToolContract(ensemblGetSequence, { id: 'ENSG00000139618' });
    const elapsed = process.threadCpuUsage(started);
    expect(result.isError).toBe(true);
    // An unrecognized 400 envelope is a ValidationError that passes through without a declared reason.
    expect(result.structuredContent).toMatchObject({ error: { code: -32007 } });
    expect(
      (result.structuredContent as { error: { data?: { reason?: string } } }).error.data?.reason,
    ).toBeUndefined();
    // Count the classifier's CPU time, excluding time descheduled on a busy host.
    expect(elapsed.user + elapsed.system).toBeLessThan(250_000);
  });
});

describe('ensembl_get_sequence region mode type guard (issue #25)', () => {
  it.each([
    ['prefixed', { id: 'homo_sapiens:13:32315086-32320268' }, 'cdna'],
    ['prefixed', { id: 'homo_sapiens:13:32315086-32320268' }, 'protein'],
    ['bare', { id: '13:32315086-32320268', species: 'homo_sapiens' }, 'cds'],
    ['bare', { id: '13:32315086-32320268', species: 'homo_sapiens' }, 'protein'],
  ])('makes no upstream request for a %s region with type %s', async (_form, args, type) => {
    const result = await runToolContract(ensemblGetSequence, { ...args, type } as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'type_mismatch' } },
    });
    expect(http.calls).toHaveLength(0);
  });
});

describe('ensembl_get_sequence windows through the service (issue #19)', () => {
  it('walks nextOffset over a real response and reconstructs it byte-for-byte', async () => {
    const full = dna(25_768, 13);
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ id: 'ENSG00000141510', molecule: 'dna', seq: full }),
    });
    const pages: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const result = await runToolContract(ensemblGetSequence, { id: 'ENSG00000141510', offset });
      const page = result.structuredContent as {
        seq: string;
        length: number;
        nextOffset?: number;
      };
      expect(page.length).toBe(25_768);
      pages.push(page.seq);
      offset = page.nextOffset;
    }
    expect(pages.map((p) => p.length)).toEqual([10_000, 10_000, 5_768]);
    expect(pages.join('')).toBe(full);
    // The window is a post-fetch slice: every page requests the whole sequence, untrimmed.
    expect(http.calls).toHaveLength(3);
    for (const call of http.calls) {
      expect(call.request.url).toBe(
        'https://rest.ensembl.org/sequence/id/ENSG00000141510?type=genomic',
      );
    }
  });

  it('indexes the window into the expanded sequence, not the requested region', async () => {
    const expanded = dna(35, 5);
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({ id: 'chromosome:GRCh38:13:32315076:32315110:1', seq: expanded }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: '13:32315086-32315100',
      species: 'homo_sapiens',
      expand_5prime: 10,
      expand_3prime: 10,
      offset: 30,
      max_length: 10,
    });
    expect(result.structuredContent).toMatchObject({
      seq: expanded.slice(30),
      length: 35,
      offset: 30,
      truncated: false,
    });
    expect(http.calls[0]?.request.url).toContain('expand_5prime=10&expand_3prime=10');
  });
});

describe('ensembl_get_sequence masking (issue #96)', () => {
  const LOOKUP_ID = /^https:\/\/rest\.ensembl\.org\/lookup\/id\//;
  const urls = () => http.calls.map((c) => c.request.url);
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;

  /** TP53-201's cdna as Ensembl 116 masks it with mask_feature=1: 142 UTR, 1,182 coding, 1,188 UTR bases. */
  const cdna = dna(2512, 11);
  const cdnaFeatures = `${cdna.slice(0, 142).toLowerCase()}${cdna.slice(142, 1324)}${cdna.slice(1324).toLowerCase()}`;
  /** 17:7687235-7687305 as Ensembl 116 returns it with mask=soft and mask=hard. */
  const regionSoft = 'AAGCTTCCATcccactcacccccaaactcgctaagtccccactgccccacccccagccccaGCGATTTTCC';
  const regionHard = 'AAGCTTCCATNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNGCGATTTTCC';

  /** `/lookup/id` as Ensembl answers it: the record's object_type, or not found. */
  function routeLookup(objectTypes: Record<string, string>) {
    http.route({
      match: LOOKUP_ID,
      respond: (request) => {
        const id = decodeURIComponent(new URL(request.url).pathname.split('/').pop() ?? '');
        const objectType = objectTypes[id];
        return objectType
          ? Response.json({ id, object_type: objectType, species: 'homo_sapiens' })
          : Response.json({ error: `ID '${id}' not found` }, { status: 400 });
      },
    });
  }

  /** `/sequence/id`, refusing both masking modes together as Ensembl does. */
  function routeSequence(seq: string, molecule = 'dna') {
    http.route({
      match: SEQUENCE_ID,
      respond: (request) => {
        const params = new URL(request.url).searchParams;
        if (params.has('mask') && params.has('mask_feature')) {
          return Response.json(
            { error: 'You cannot mask both repeats and features on the same sequence' },
            { status: 400 },
          );
        }
        const id = decodeURIComponent(new URL(request.url).pathname.split('/').pop() ?? '');
        return Response.json({ id, molecule, version: 9, seq });
      },
    });
  }

  it("sends features for a transcript's cdna after one /lookup/id, keeping Ensembl's casing on both surfaces", async () => {
    routeLookup({ ENST00000269305: 'Transcript' });
    routeSequence(cdnaFeatures);
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000269305',
      type: 'cdna',
      mask: 'features',
      max_length: 0,
    });
    expect(result.isError).toBeUndefined();
    expect(urls()).toEqual([
      'https://rest.ensembl.org/lookup/id/ENST00000269305',
      'https://rest.ensembl.org/sequence/id/ENST00000269305?type=cdna&mask_feature=1',
    ]);
    expect(result.structuredContent).toMatchObject({ seq: cdnaFeatures, length: 2512 });
    expect(noticeOf(result)).toBeUndefined();
    expect(readMarkdownText(textOf(result))).toContain(cdnaFeatures);
  });

  it("sends features with flanks for a transcript's genomic sequence", async () => {
    const genomic = `${dna(134, 2)}${dna(500, 3).toLowerCase()}${dna(122, 4)}`;
    routeLookup({ ENST00000269305: 'Transcript' });
    routeSequence(genomic);
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000269305.9',
      mask: 'features',
      expand_5prime: 20,
      expand_3prime: 20,
    });
    expect(urls()).toEqual([
      'https://rest.ensembl.org/lookup/id/ENST00000269305',
      'https://rest.ensembl.org/sequence/id/ENST00000269305?type=genomic&expand_5prime=20&expand_3prime=20&mask_feature=1',
    ]);
    expect(result.structuredContent).toMatchObject({ seq: genomic, length: 756 });
    expect(noticeOf(result)).toBeUndefined();
  });

  it.each([
    ['ENSG00000141510', 'Gene'],
    ['ENSE00003625790', 'Exon'],
  ])('sends no feature mask for %s (%s), and says so on both surfaces', async (id, objectType) => {
    routeLookup({ [id]: objectType });
    routeSequence(cdna);
    const result = await runToolContract(ensemblGetSequence, { id, mask: 'features' });
    expect(result.isError).toBeUndefined();
    expect(urls()).toEqual([
      `https://rest.ensembl.org/lookup/id/${id}`,
      `https://rest.ensembl.org/sequence/id/${id}?type=genomic`,
    ]);
    const notice = noticeOf(result) ?? '';
    expect(notice).toContain(
      `mask "features" was not applied: ${id} is an Ensembl ${objectType}, and feature masking needs a transcript ID (ENST…), so the sequence is returned unmasked.`,
    );
    expect(notice).toContain('canonicalTranscript from ensembl_lookup_gene');
    expect(readMarkdownText(textOf(result))).toContain(notice);
  });

  it.each([
    ['cds', 'dna'],
    ['protein', 'protein'],
  ] as const)('sends no feature mask and no lookup for type %s', async (type, molecule) => {
    routeSequence(cdna.slice(0, 30), molecule);
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000269305',
      type,
      mask: 'features',
    });
    expect(result.isError).toBeUndefined();
    expect(urls()).toEqual([`https://rest.ensembl.org/sequence/id/ENST00000269305?type=${type}`]);
    expect(noticeOf(result)).toContain(
      `mask "features" was not applied: it marks the exons of a transcript's genomic or cdna sequence, so the ${type} sequence is returned unmasked.`,
    );
  });

  it('sends no feature mask and no lookup for a region, and says so', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          id: 'chromosome:GRCh38:17:7687235:7687305:1',
          seq: regionSoft.toUpperCase(),
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: '17:7687235-7687305',
      species: 'homo_sapiens',
      mask: 'features',
    });
    expect(urls()).toEqual([
      'https://rest.ensembl.org/sequence/region/homo_sapiens/17%3A7687235-7687305',
    ]);
    expect(noticeOf(result)).toContain('mask "features" was not applied');
    expect(noticeOf(result)).toContain('a region is returned unmasked');
  });

  it.each([
    ['soft', regionSoft],
    ['hard', regionHard],
  ] as const)("sends mask=%s for a region and returns Ensembl's sequence", async (mask, seq) => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () => Response.json({ id: 'chromosome:GRCh38:17:7687235:7687305:1', seq }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:17:7687235-7687305',
      mask,
    });
    expect(urls()).toEqual([
      `https://rest.ensembl.org/sequence/region/homo_sapiens/17%3A7687235-7687305?mask=${mask}`,
    ]);
    expect(result.structuredContent).toMatchObject({ seq, length: 71 });
    expect(noticeOf(result)).toBeUndefined();
    expect(readMarkdownText(textOf(result))).toContain(seq);
  });

  it("sends mask=hard for a stable ID's genomic sequence, with no lookup", async () => {
    routeSequence(regionHard);
    await runToolContract(ensemblGetSequence, { id: 'ENSG00000141510', mask: 'hard' });
    expect(urls()).toEqual([
      'https://rest.ensembl.org/sequence/id/ENSG00000141510?type=genomic&mask=hard',
    ]);
  });

  it.each([
    ['soft', 'cdna'],
    ['hard', 'cds'],
    ['soft', 'protein'],
  ] as const)('sends no mask=%s for type %s, and says so', async (mask, type) => {
    routeSequence(cdna.slice(0, 30), type === 'protein' ? 'protein' : 'dna');
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000269305',
      type,
      mask,
    });
    expect(urls()).toEqual([`https://rest.ensembl.org/sequence/id/ENST00000269305?type=${type}`]);
    expect(noticeOf(result)).toBe(
      `mask "${mask}" was not applied: Ensembl masks repeats only in genomic sequence, so the ${type} sequence is returned unmasked.`,
    );
  });

  it.each([
    [{ id: 'ENST00000269305', type: 'cdna' }, '/sequence/id/ENST00000269305?type=cdna'],
    [
      { id: '17:7687235-7687305', species: 'homo_sapiens' },
      '/sequence/region/homo_sapiens/17%3A7687235-7687305',
    ],
  ] as const)('treats mask "" as omitted for %j', async (args, path) => {
    routeSequence(cdna);
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          id: 'chromosome:GRCh38:17:7687235:7687305:1',
          seq: regionSoft.toUpperCase(),
        }),
    });
    const blank = await runToolContract(ensemblGetSequence, { ...args, mask: '' });
    const omitted = await runToolContract(ensemblGetSequence, args);
    expect(blank.isError).toBeUndefined();
    expect(urls()).toEqual([`https://rest.ensembl.org${path}`, `https://rest.ensembl.org${path}`]);
    expect(blank.structuredContent).toEqual(omitted.structuredContent);
  });

  it('advertises mask as soft, hard, or features, with a blank tolerated', () => {
    const schema = ensemblGetSequence.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, { anyOf?: unknown[] }> };
    expect(schema.properties.mask?.anyOf).toEqual([
      expect.objectContaining({ enum: ['soft', 'hard', 'features'] }),
      expect.objectContaining({ const: '' }),
    ]);
  });

  it('degrades to the unmasked sequence in one unretried check when the transcript check fails', async () => {
    http.route({
      match: LOOKUP_ID,
      respond: () => new Response('<html>503 Service Unavailable</html>', { status: 503 }),
    });
    routeSequence(cdna);
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000269305',
      type: 'cdna',
      mask: 'features',
      max_length: 0,
    });
    expect(result.isError).toBeUndefined();
    expect(urls()).toEqual([
      'https://rest.ensembl.org/lookup/id/ENST00000269305',
      'https://rest.ensembl.org/sequence/id/ENST00000269305?type=cdna',
    ]);
    expect(result.structuredContent).toMatchObject({ seq: cdna, length: 2512 });
    expect(noticeOf(result)).toBe(
      'mask "features" was not applied: Ensembl did not confirm that ENST00000269305 is a transcript, so the sequence is returned unmasked. Call again to apply it.',
    );
  });

  it('keeps not_found from the sequence request when the transcript check misses the ID too', async () => {
    routeLookup({});
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ error: "ID 'ENST99999999999' not found" }, { status: 400 }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST99999999999',
      mask: 'features',
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: -32001, data: { reason: 'not_found' } },
    });
    // The sequence miss then reads the archive, as every stable-ID miss does (issue #98).
    expect(urls()).toEqual([
      'https://rest.ensembl.org/lookup/id/ENST99999999999',
      'https://rest.ensembl.org/sequence/id/ENST99999999999?type=genomic',
      ARCHIVE_ID,
    ]);
  });

  it('propagates a cancellation during the transcript check, with no sequence request', async () => {
    const controller = new AbortController();
    let lookupSignal: AbortSignal | undefined;
    http.route({
      match: LOOKUP_ID,
      respond: (request) => {
        lookupSignal = request.signal;
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    const ctx = createMockContext({ errors: ensemblGetSequence.errors, signal: controller.signal });
    const input = ensemblGetSequence.input.parse({ id: 'ENST00000269305', mask: 'features' });
    await expect(ensemblGetSequence.handler(input, ctx)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(lookupSignal?.aborted).toBe(true);
    expect(urls()).toEqual(['https://rest.ensembl.org/lookup/id/ENST00000269305']);
  });

  it('windows a masked sequence like any other, and joins a not-applied mask into the one notice', async () => {
    routeLookup({ ENST00000269305: 'Transcript' });
    routeSequence(cdnaFeatures);
    const masked = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000269305',
      type: 'cdna',
      mask: 'features',
      offset: 100,
      max_length: 100,
    });
    expect(masked.structuredContent).toMatchObject({
      seq: cdnaFeatures.slice(100, 200),
      length: 2512,
      offset: 100,
      truncated: true,
      nextOffset: 200,
    });
    expect(noticeOf(masked)).not.toContain('mask');

    const unapplied = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000269305',
      type: 'cdna',
      mask: 'soft',
      max_length: 100,
    });
    const notice = noticeOf(unapplied) ?? '';
    expect(notice).toMatch(/^mask "soft" was not applied: .+ Showing 100 of 2,512 characters/);
    expect(readMarkdownText(textOf(unapplied))).toContain(notice);
  });

  it('states every mode, its scope, and its casing on the input, seq, notice, and tool descriptions', () => {
    const maskDescription = ensemblGetSequence.input.shape.mask.description ?? '';
    for (const term of ['soft', 'hard', 'features', 'genomic', 'cdna', 'transcript']) {
      expect(maskDescription).toContain(term);
    }
    const seqDescription = ensemblGetSequence.output.shape.seq.description ?? '';
    expect(seqDescription).toContain('mask soft');
    expect(seqDescription).toContain('mask hard');
    expect(seqDescription).toContain('mask features');
    expect(seqDescription).toContain('expand_5prime/expand_3prime flanks are uppercase');
    expect(ensemblGetSequence.description).toContain('mask');
    expect(ensemblGetSequence.enrichment?.notice?.description).toContain('mask');
  });
});

describe('ensembl_get_sequence resolved version (issue #87)', () => {
  it('returns numeric version on both surfaces for a versioned stable ID (captured Ensembl 116)', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () =>
        Response.json({
          query: 'ENST00000380152',
          id: 'ENST00000380152',
          version: 8,
          molecule: 'dna',
          desc: null,
          seq: 'AGAGGCGGAGCCGCTGTGG',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENST00000380152.7',
      type: 'cdna',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      id: 'ENST00000380152',
      version: 8,
      type: 'cdna',
    });
    expect(textOf(result)).toContain('**Version:** 8');
    expect(http.calls).toHaveLength(1);
  });

  it('omits version when Ensembl returns version: null (AT2G18790.1) or omits it (region)', async () => {
    http.route(
      {
        match: SEQUENCE_ID,
        respond: () =>
          Response.json({
            query: 'AT2G18790.1',
            id: 'AT2G18790.1',
            desc: null,
            molecule: 'dna',
            version: null,
            seq: 'AAAAAAGTCGCAGAAA',
          }),
      },
      {
        match: SEQUENCE_REGION,
        respond: () =>
          Response.json({
            id: 'chromosome:GRCh38:17:7668402:7668420:1',
            molecule: 'dna',
            seq: 'GATCACAGGTCTATCACCC',
          }),
      },
    );
    const plant = await runToolContract(ensemblGetSequence, { id: 'AT2G18790.1', type: 'cdna' });
    expect(plant.isError).toBeUndefined();
    expect(plant.structuredContent).not.toHaveProperty('version');
    expect(textOf(plant)).not.toContain('**Version:**');

    const region = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:17:7668402-7668420',
    });
    expect(region.isError).toBeUndefined();
    expect(region.structuredContent).not.toHaveProperty('version');
    expect(textOf(region)).not.toContain('**Version:**');
  });
});

describe('ensembl_get_sequence exon cds/protein type_mismatch (issue #90)', () => {
  it.each([
    ['ENSE00003753508', 'protein', 'The type protein can not be use when retrieving an Exon'],
    ['ENSE00003753508', 'cds', 'The type cds can not be use when retrieving an Exon'],
    ['ENSMUSE00002195087', 'protein', 'The type protein can not be use when retrieving an Exon'],
    ['ENSMUSE00002195087', 'cds', 'The type cds can not be use when retrieving an Exon'],
  ])(
    'classifies %s %s refusal as type_mismatch naming genomic and parentId',
    async (id, type, error) => {
      http.route({
        match: SEQUENCE_ID,
        respond: () => Response.json({ error }, { status: 400 }),
      });
      const result = await runToolContract(ensemblGetSequence, {
        id,
        type: type as 'protein' | 'cds',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32007,
          data: { reason: 'type_mismatch', recovery: { hint: recoveryFor('type_mismatch') } },
        },
      });
      const text = textOf(result);
      expect(text).toContain('genomic');
      expect(text).toContain('parentId');
      expect(text).toContain('(reason type_mismatch)');
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each(['genomic', 'cdna'] as const)(
    'serves exon ENSE00003753508 %s unchanged (captured 114 bp)',
    async (type) => {
      const seq =
        'CTCAAAAGTCTAGAGCCACCGTCCAGGGAGCAGGTAGCTGCTGGGCTCCGGGGACACTTTGCGTTCGGGCTGGGAGCGTGCTTTCCACGACGGTGACACGCTTCCCTGGATTGG';
      http.route({
        match: SEQUENCE_ID,
        respond: () =>
          Response.json({
            id: 'ENSE00003753508',
            desc: 'chromosome:GRCh38:17:7687377:7687490:-1',
            molecule: 'dna',
            version: 2,
            query: 'ENSE00003753508',
            seq,
          }),
      });
      const result = await runToolContract(ensemblGetSequence, { id: 'ENSE00003753508', type });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        id: 'ENSE00003753508',
        type,
        length: 114,
        version: 2,
      });
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each([
    ['ENSE99999999999', "ID 'ENSE99999999999' not found"],
    [
      'can_not_be_use_when_retrieving_an_Exon',
      "ID 'can not be use when retrieving an Exon' not found",
    ],
  ])('keeps not_found for unknown or echoed exon refusal %s', async (id, error) => {
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ error }, { status: 400 }),
    });
    routeArchive(null);
    const result = await runToolContract(ensemblGetSequence, { id, type: 'protein' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32001, data: { reason: 'not_found' } },
    });
    // The sequence request, then the archive read every stable-ID miss makes (issue #98).
    expect(http.calls.map((c) => c.request.url)).toEqual([
      expect.stringMatching(SEQUENCE_ID),
      ARCHIVE_ID,
    ]);
  });

  it('matches worst-case exon refusal shapes in linear time (5k to 320k)', async () => {
    const shapes = [
      (size: number) => 'can   '.repeat(Math.ceil(size / 6)).slice(0, size),
      (size: number) => `${'§1 x'.repeat(Math.ceil(size / 4)).slice(0, size)}\ny`,
      (size: number) => '  \r\n'.repeat(Math.ceil(size / 4)).slice(0, size),
    ];
    const measure = async (size: number) => {
      const start = process.threadCpuUsage();
      for (const build of shapes) {
        const error = build(size);
        http.route({
          match: SEQUENCE_ID,
          once: true,
          respond: () => Response.json({ error }, { status: 400 }),
        });
        const res = await runToolContract(ensemblGetSequence, {
          id: 'ENSE00003753508',
          type: 'protein',
        });
        expect(res.structuredContent).toMatchObject({ error: { code: -32007 } });
      }
      const used = process.threadCpuUsage(start);
      return used.user + used.system;
    };
    await measure(5_000);
    const small = await measure(5_000);
    const large = await measure(320_000);
    expect(large / Math.max(small, 1)).toBeLessThan(256);
    expect(large).toBeLessThan(250_000);
  });
});

describe('ensembl_get_sequence clipped intervals, N-padding, and zero-end guard (issue #77)', () => {
  const ASSEMBLY_REGION = /^https:\/\/rest\.ensembl\.org\/info\/assembly\/[^/]+\/[^/?]+$/;
  const LOOKUP_ID = /^https:\/\/rest\.ensembl\.org\/lookup\/id\//;

  it('discloses start-0 clipping on MT:0-40 with 0 extra upstream requests', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          query: 'MT:0-40',
          id: 'chromosome:GRCh38:MT:1:40:1',
          seq: 'GATCACAGGTCTATCACCCTATTAACCACTCACGGGAGCT',
          molecule: 'dna',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, { id: 'homo_sapiens:MT:0-40' });
    expect(result.isError).toBeUndefined();
    const sc = result.structuredContent as { length: number; notice?: string };
    expect(sc.length).toBe(40);
    expect(sc.notice).toBe(
      'Ensembl clipped requested region MT:0-40 to MT:1-40 using 1-based coordinates.',
    );
    expect(textOf(result)).toContain(`> ${sc.notice}`);
    expect(http.calls).toHaveLength(1);
  });

  it('discloses start-0 clipping on MT:0-16569 with 0 extra upstream requests', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          query: 'MT:0-16569',
          id: 'chromosome:GRCh38:MT:1:16569:1',
          seq: dna(16_569),
          molecule: 'dna',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:0-16569',
      max_length: 0,
    });
    expect(result.isError).toBeUndefined();
    const sc = result.structuredContent as { length: number; notice?: string };
    expect(sc.length).toBe(16_569);
    expect(sc.notice).toBe(
      'Ensembl clipped requested region MT:0-16569 to MT:1-16569 using 1-based coordinates.',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('discloses end clipping on MT:16560-16600 naming 16560-16569 and MT length 16,569 with 0 extra requests', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          query: 'MT:16560-16600',
          id: 'chromosome:GRCh38:MT:16560:16569:1',
          seq: 'CATCACGATG',
          molecule: 'dna',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, { id: 'homo_sapiens:MT:16560-16600' });
    expect(result.isError).toBeUndefined();
    const sc = result.structuredContent as { length: number; seq: string; notice?: string };
    expect(sc.seq).toBe('CATCACGATG');
    expect(sc.length).toBe(10);
    expect(sc.notice).toBe(
      'Ensembl clipped requested region MT:16560-16600 to MT:16560-16569 using 1-based coordinates (MT length is 16,569 bp).',
    );
    expect(textOf(result)).toContain(`> ${sc.notice}`);
    expect(http.calls).toHaveLength(1);
  });

  it('discloses trailing N padding on MT:16565-16569 + expand_3prime: 5 and caches MT length', async () => {
    http.route(
      {
        match: SEQUENCE_REGION,
        respond: () =>
          Response.json({
            query: 'MT:16565-16569',
            seq: 'CGATGNNNNN',
            id: 'chromosome:GRCh38:MT:16565:16574:1',
            molecule: 'dna',
          }),
      },
      {
        match: ASSEMBLY_REGION,
        respond: () =>
          Response.json({
            is_chromosome: 1,
            length: 16569,
            assembly_exception_type: 'REF',
            coordinate_system: 'chromosome',
            assembly_name: 'GRCh38',
            is_circular: 0,
          }),
      },
    );
    const first = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:16565-16569',
      expand_3prime: 5,
    });
    const sc = first.structuredContent as { notice?: string };
    expect(sc.notice).toBe(
      'Flank expansion extended past the bounds of MT (MT length is 16,569 bp): 5 returned bases are N padding (5 trailing N), included in length.',
    );
    expect(textOf(first)).toContain(`> ${sc.notice}`);
    expect(http.calls).toHaveLength(2);

    const second = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:16565-16569',
      expand_3prime: 5,
    });
    expect((second.structuredContent as { notice?: string }).notice).toBe(sc.notice);
    expect(http.calls).toHaveLength(3);
  });

  it('discloses both clipping and 5 trailing N on MT:16560-16600 + expand_3prime: 5 with 0 extra requests', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          query: 'MT:16560-16600',
          seq: 'CATCACGATGNNNNN',
          molecule: 'dna',
          id: 'chromosome:GRCh38:MT:16560:16574:1',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:16560-16600',
      expand_3prime: 5,
    });
    const sc = result.structuredContent as { notice?: string };
    expect(sc.notice).toBe(
      'Ensembl clipped requested region MT:16560-16600 to MT:16560-16569 using 1-based coordinates (MT length is 16,569 bp). ' +
        'Flank expansion extended past the bounds of MT (MT length is 16,569 bp): 5 returned bases are N padding (5 trailing N), included in length.',
    );
    expect(textOf(result)).toContain(`> ${sc.notice}`);
    expect(http.calls).toHaveLength(1);
  });

  it('discloses strand-aware trailing N on MT:1-5:-1 + expand_3prime: 5 with 0 extra requests', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          id: 'chromosome:GRCh38:MT:-4:5:-1',
          seq: 'TGATCNNNNN',
          query: 'MT:1-5:-1',
          molecule: 'dna',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:1-5:-1',
      expand_3prime: 5,
    });
    const sc = result.structuredContent as { notice?: string };
    expect(sc.notice).toBe(
      'Flank expansion extended past the bounds of MT: 5 returned bases are N padding (5 trailing N), included in length.',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('adds no notice for in-range reverse flank MT:16565-16569:-1 + expand_3prime: 5 with 0 extra requests', async () => {
    http.route({
      match: SEQUENCE_REGION,
      respond: () =>
        Response.json({
          id: 'chromosome:GRCh38:MT:16560:16569:-1',
          seq: 'CATCGTGATG',
          query: 'MT:16565-16569:-1',
          molecule: 'dna',
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:16565-16569:-1',
      expand_3prime: 5,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(http.calls).toHaveLength(1);
  });

  it('discloses strand-aware leading N on MT:16565-16569:-1 + expand_5prime: 5', async () => {
    http.route(
      {
        match: SEQUENCE_REGION,
        respond: () =>
          Response.json({
            molecule: 'dna',
            query: 'MT:16565-16569:-1',
            seq: 'NNNNNCATCG',
            id: 'chromosome:GRCh38:MT:16565:16574:-1',
          }),
      },
      {
        match: ASSEMBLY_REGION,
        respond: () => Response.json({ length: 16569, assembly_name: 'GRCh38' }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:16565-16569:-1',
      expand_5prime: 5,
    });
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'Flank expansion extended past the bounds of MT (MT length is 16,569 bp): 5 returned bases are N padding (5 leading N), included in length.',
    );
    expect(http.calls).toHaveLength(2);
  });

  it('discloses 424 leading N on stable ID ENSG00000210049 + expand_5prime: 1000 with 0 extra requests (and composes with windowing)', async () => {
    const seq = `${'N'.repeat(424)}${dna(647)}`;
    http.route({
      match: SEQUENCE_ID,
      respond: () =>
        Response.json({
          desc: 'chromosome:GRCh38:MT:-423:647:1',
          id: 'ENSG00000210049',
          seq,
          molecule: 'dna',
          version: 1,
          query: 'ENSG00000210049',
        }),
    });
    const full = await runToolContract(ensemblGetSequence, {
      id: 'ENSG00000210049',
      expand_5prime: 1000,
    });
    expect((full.structuredContent as { notice?: string; version?: number }).notice).toBe(
      'Flank expansion extended past the bounds of MT: 424 returned bases are N padding (424 leading N), included in length.',
    );
    expect((full.structuredContent as { version?: number }).version).toBe(1);
    expect(http.calls).toHaveLength(1);

    const windowed = await runToolContract(ensemblGetSequence, {
      id: 'ENSG00000210049',
      expand_5prime: 1000,
      max_length: 100,
    });
    const notice = (windowed.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('424 returned bases are N padding (424 leading N)');
    expect(notice).toContain('Showing 100 of 1,071 characters');
    expect(http.calls).toHaveLength(2);
  });

  it('discloses 454 leading N on reverse-strand stable ID ENSG00000210196 + expand_5prime: 1000', async () => {
    const seq = `${'N'.repeat(454)}${dna(614)}`;
    http.route(
      {
        match: SEQUENCE_ID,
        respond: () =>
          Response.json({
            desc: 'chromosome:GRCh38:MT:15956:17023:-1',
            id: 'ENSG00000210196',
            seq,
            version: 2,
            molecule: 'dna',
            query: 'ENSG00000210196',
          }),
      },
      {
        match: LOOKUP_ID,
        respond: () =>
          Response.json({
            id: 'ENSG00000210196',
            object_type: 'Gene',
            species: 'homo_sapiens',
            seq_region_name: 'MT',
          }),
      },
      {
        match: ASSEMBLY_REGION,
        respond: () => Response.json({ length: 16569, assembly_name: 'GRCh38' }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENSG00000210196',
      expand_5prime: 1000,
    });
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'Flank expansion extended past the bounds of MT (MT length is 16,569 bp): 454 returned bases are N padding (454 leading N), included in length.',
    );
    expect(http.calls).toHaveLength(3);
  });

  it('emits NO padding notice for in-range Ns (chr17:1-100 + expand_3prime: 5)', async () => {
    http.route(
      {
        match: SEQUENCE_REGION,
        respond: () =>
          Response.json({
            molecule: 'dna',
            seq: 'N'.repeat(105),
            id: 'chromosome:GRCh38:17:1:105:1',
            query: 'chr17:1-100',
          }),
      },
      {
        match: ASSEMBLY_REGION,
        respond: () =>
          Response.json({
            length: 83257441,
            assembly_name: 'GRCh38',
            coordinate_system: 'chromosome',
          }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:chr17:1-100',
      expand_3prime: 5,
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(http.calls).toHaveLength(2);
    expect(http.calls[1]?.request.url).toBe(
      'https://rest.ensembl.org/info/assembly/homo_sapiens/17',
    );
  });

  it.each([
    { id: 'homo_sapiens:MT:0-0' },
    { id: 'MT:00-00', species: 'homo_sapiens' },
    { id: 'MT:0..0', species: 'homo_sapiens' },
    { id: 'chrM:0-0', species: 'homo_sapiens' },
  ])('rejects zero-end region %j as invalid_region with 0 upstream requests', async (args) => {
    const result = await runToolContract(ensemblGetSequence, args);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'invalid_region', recovery: { hint: recoveryFor('invalid_region') } },
      },
    });
    expect(textOf(result)).toContain('end coordinate of 0');
    expect(http.calls).toHaveLength(0);
  });

  it('degrades gracefully without padding notice when right-end lookup fails, and propagates caller cancellation directly', async () => {
    http.route(
      {
        match: SEQUENCE_REGION,
        respond: () =>
          Response.json({
            query: 'MT:16565-16569',
            seq: 'CGATGNNNNN',
            id: 'chromosome:GRCh38:MT:16565:16574:1',
            molecule: 'dna',
          }),
      },
      {
        match: ASSEMBLY_REGION,
        once: true,
        respond: () => Response.json({ error: 'Upstream unavailable' }, { status: 400 }),
      },
    );
    const degraded = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:MT:16565-16569',
      expand_3prime: 5,
    });
    expect(degraded.isError).toBeUndefined();
    expect(degraded.structuredContent).toMatchObject({ seq: 'CGATGNNNNN', length: 10 });
    expect(degraded.structuredContent).not.toHaveProperty('notice');

    const controller = new AbortController();
    let fetchSignal: AbortSignal | undefined;
    http.route({
      match: ASSEMBLY_REGION,
      respond: (req) => {
        fetchSignal = req.signal;
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    const ctx = createMockContext({
      errors: ensemblGetSequence.errors,
      signal: controller.signal,
    });
    const input = ensemblGetSequence.input.parse({
      id: 'homo_sapiens:MT:16565-16569',
      expand_3prime: 5,
    });
    await expect(ensemblGetSequence.handler(input, ctx)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetchSignal?.aborted).toBe(true);
  });

  it('discloses right-end flank N padding for Exon stable IDs by reading species regardless of object_type', async () => {
    http.route(
      {
        match: SEQUENCE_ID,
        respond: () =>
          Response.json({
            id: 'ENSE00001439224',
            desc: 'chromosome:GRCh38:MT:16565:16574:1',
            seq: 'CGATGNNNNN',
            molecule: 'dna',
            version: 1,
          }),
      },
      {
        match: LOOKUP_ID,
        respond: () =>
          Response.json({
            id: 'ENSE00001439224',
            object_type: 'Exon',
            species: 'homo_sapiens',
          }),
      },
      {
        match: ASSEMBLY_REGION,
        respond: () =>
          Response.json({
            length: 16569,
            assembly_name: 'GRCh38',
            coordinate_system: 'chromosome',
          }),
      },
    );

    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENSE00001439224',
      type: 'genomic',
      expand_3prime: 5,
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      seq: 'CGATGNNNNN',
      length: 10,
      notice: expect.stringContaining('5 returned bases are N padding (5 trailing N)'),
    });
    expect(textOf(result)).toContain('5 trailing N');
    expect(http.calls).toHaveLength(3);
  });

  it('degrades stable-ID right-end /lookup/id 503 in 1 unretried call and propagates caller cancellation directly', async () => {
    http.route(
      {
        match: SEQUENCE_ID,
        respond: () =>
          Response.json({
            id: 'ENSG00000210196',
            desc: 'chromosome:GRCh38:MT:16565:16574:-1',
            seq: 'NNNNNCATCG',
            molecule: 'dna',
            version: 2,
          }),
      },
      {
        match: LOOKUP_ID,
        once: true,
        respond: () => new Response('<html>503 Service Unavailable</html>', { status: 503 }),
      },
    );

    const degraded = await runToolContract(ensemblGetSequence, {
      id: 'ENSG00000210196',
      expand_5prime: 5,
    });
    expect(degraded.isError).toBeUndefined();
    expect(degraded.structuredContent).toMatchObject({ seq: 'NNNNNCATCG', length: 10 });
    expect(degraded.structuredContent).not.toHaveProperty('notice');
    // Exactly 1 /sequence/id + 1 unretried /lookup/id (never 4 retries).
    expect(http.calls).toHaveLength(2);

    const controller = new AbortController();
    let lookupSignal: AbortSignal | undefined;
    http.route({
      match: LOOKUP_ID,
      respond: (req) => {
        lookupSignal = req.signal;
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    const ctx = createMockContext({
      errors: ensemblGetSequence.errors,
      signal: controller.signal,
    });
    const input = ensemblGetSequence.input.parse({
      id: 'ENSG00000210196',
      expand_5prime: 5,
    });
    await expect(ensemblGetSequence.handler(input, ctx)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(lookupSignal?.aborted).toBe(true);
  });
});

describe('ensembl_get_sequence on another assembly (issue #100)', () => {
  const ASSEMBLY_SPECIES = /^https:\/\/rest\.ensembl\.org\/info\/assembly\/[^/?]+$/;
  const urls = () => http.calls.map((c) => c.request.url.replace('https://rest.ensembl.org', ''));
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;
  const HUMAN_ASSEMBLY = {
    default_coord_system_version: 'GRCh38',
    coord_system_versions: ['GRCh38', 'GRCh37', 'NCBI36', 'NCBI35', 'NCBI34'],
    top_level_region: [{ name: '7' }, { name: '13' }, { name: 'MT' }],
  };
  /** BRAF V600's GRCh37 neighborhood as `/sequence/region` serves it (Ensembl 116). */
  const BRAF_ON_37 = {
    id: 'chromosome:GRCh37:7:140453130:140453140:1',
    molecule: 'dna',
    seq: 'GATTTCACTGT',
  };
  const BRAF_REGION = encodeURIComponent('7:140453130-140453140');

  const map = /^https:\/\/rest\.ensembl\.org\/map\//;
  const uncertain = { id: 'homo_sapiens:17:7512445-7512504', assembly: 'NCBI36' };
  const unknownBases = { id: 'chromosome:NCBI36:17:7512445:7512504:1', seq: 'N'.repeat(60) };

  it('retains masked N windows on non-default assemblies without reading a map', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: Response.json(HUMAN_ASSEMBLY) },
      { match: SEQUENCE_REGION, respond: Response.json(unknownBases) },
    );
    const result = await runToolContract(ensemblGetSequence, {
      ...uncertain,
      mask: 'hard',
      max_length: 5,
    });
    expect(result.structuredContent).toMatchObject({ seq: 'NNNNN', nextOffset: 5, length: 60 });
    expect(textOf(result)).toContain('NNNNN');
    expect(urls()).toHaveLength(2);
  });

  it('reports aligned unknown bases on the full sequence before windowing', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: Response.json(HUMAN_ASSEMBLY) },
      { match: SEQUENCE_REGION, respond: Response.json(unknownBases) },
      {
        match: map,
        respond: Response.json({
          mappings: [
            {
              original: { seq_region_name: '17', start: 7512445, end: 7512504, strand: 1 },
              mapped: { seq_region_name: '17', start: 7668402, end: 7668461, strand: 1 },
            },
          ],
        }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, { ...uncertain, max_length: 5 });
    expect(result.structuredContent).toMatchObject({ seq: 'NNNNN', nextOffset: 5, length: 60 });
    for (const message of [
      '60 unknown bases',
      '17:7668402-7668461',
      'without assembly',
      'Showing 5',
    ]) {
      expect(noticeOf(result)).toContain(message);
      expect(readMarkdownText(textOf(result))).toContain(message);
    }
    expect(urls().at(-1)).toBe('/map/homo_sapiens/NCBI36/17%3A7512445..7512504/GRCh38');
  });

  it.each([
    [
      'MM10',
      'GRCm38',
      'MT:100-110',
      'chromosome:GRCm38:MT:100:110:1',
      'AGAGGTAAAAT',
      '?coord_system_version=GRCm38',
    ],
    [
      'mM39',
      'GRCm39',
      '12:56741761-56741771',
      'chromosome:GRCm39:12:56741761:56741771:1',
      'GTCCTGTGCTC',
      '',
    ],
  ])('reads mouse sequence on %s', async (assembly, name, id, returned, seq, query) => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(MOUSE_ASSEMBLY) },
      {
        match: SEQUENCE_REGION,
        respond: () => Response.json({ id: returned, molecule: 'dna', seq }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, {
      species: 'mus_musculus',
      id,
      assembly,
    });
    const notice = `Read assembly ${assembly} as ${name}, the Ensembl name for the same chromosome coordinates.`;
    expect(result.structuredContent).toMatchObject({ id: returned, seq, notice });
    expect(readMarkdownText(textOf(result))).toContain(notice);
    expect(urls()).toEqual([
      '/info/assembly/mus_musculus',
      `/sequence/region/mus_musculus/${encodeURIComponent(id)}${query}`,
    ]);
  });

  it('distinguishes reverse-strand mixed spans after clipping and expansion, excluding padding', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: Response.json(HUMAN_ASSEMBLY) },
      {
        match: SEQUENCE_REGION,
        respond: Response.json({ id: 'chromosome:NCBI36:17:-1:8:-1', seq: 'NnCNCANNNN' }),
      },
      {
        match: map,
        respond: Response.json({
          mappings: [
            {
              original: { seq_region_name: '17', start: 5, end: 8, strand: 1 },
              mapped: { seq_region_name: '3', start: 10, end: 13, strand: -1 },
            },
            {
              original: { seq_region_name: '17', start: 1, end: 2, strand: 1 },
              mapped: { seq_region_name: '2', start: 51, end: 52, strand: 1 },
            },
          ],
        }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, {
      id: 'homo_sapiens:17:0..8:-1',
      assembly: 'hG18',
      mask: 'soft',
      expand_3prime: 2,
      offset: 10,
    });
    expect(result.structuredContent).toMatchObject({ seq: '', length: 10 });
    for (const message of [
      'Read assembly hG18 as NCBI36',
      'clipped',
      '2 trailing N',
      '5 unknown bases',
      '17:1-2 to 2:51-52:-1',
      '17:7-8 to 3:10-11',
      '17:5-5 to 3:13-13',
      'offset 10',
    ]) {
      expect(noticeOf(result)).toContain(message);
      expect(readMarkdownText(textOf(result))).toContain(message);
    }
    expect(urls().at(-1)).toBe('/map/homo_sapiens/NCBI36/17%3A1..8/GRCh38');
  });

  it('keeps unaligned Ns distinct from aligned Ns without inferring their cause', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: Response.json(HUMAN_ASSEMBLY) },
      { match: SEQUENCE_REGION, respond: Response.json(unknownBases) },
      {
        match: map,
        respond: Response.json({
          mappings: [
            {
              original: { seq_region_name: '17', start: 7512445, end: 7512449, strand: 1 },
              mapped: { seq_region_name: '17', start: 7668402, end: 7668406, strand: 1 },
            },
          ],
        }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, uncertain);
    for (const message of [
      '17:7512445-7512449 to 17:7668402-7668406',
      'do not align to GRCh38: 17:7512450-7512504',
      'cause is unknown',
    ]) {
      expect(noticeOf(result)).toContain(message);
      expect(readMarkdownText(textOf(result))).toContain(message);
    }
  });

  it('skips the map for padding alone and for a default assembly', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: Response.json(HUMAN_ASSEMBLY) },
      {
        match: SEQUENCE_REGION,
        once: true,
        respond: Response.json({ id: 'chromosome:NCBI36:17:0:3:1', seq: 'NACC' }),
      },
      {
        match: SEQUENCE_REGION,
        respond: Response.json({ id: 'chromosome:GRCh38:17:1:3:1', seq: 'NNN' }),
      },
    );
    const id = 'homo_sapiens:17:1-3';
    const padded = await runToolContract(ensemblGetSequence, {
      id,
      assembly: 'NCBI36',
      expand_5prime: 1,
    });
    expect(noticeOf(padded)).toContain('1 leading N');
    expect(noticeOf(padded)).not.toContain('unknown');
    const result = await runToolContract(ensemblGetSequence, { id, assembly: 'GRCh38' });
    expect(noticeOf(result)).toBeUndefined();
    expect(urls()).toHaveLength(3);
  });

  it('preserves sequence on map failure but propagates cancellation', async () => {
    const controller = new AbortController();
    http.route(
      { match: ASSEMBLY_SPECIES, respond: Response.json(HUMAN_ASSEMBLY) },
      { match: SEQUENCE_REGION, respond: Response.json(unknownBases) },
      { match: map, once: true, respond: new Response(null, { status: 503 }) },
      {
        match: map,
        respond: () => {
          controller.abort();
          throw controller.signal.reason;
        },
      },
    );
    const result = await runToolContract(ensemblGetSequence, uncertain);
    expect(result.structuredContent).toMatchObject({
      seq: unknownBases.seq,
      notice: expect.stringContaining('could not be checked'),
    });
    expect(textOf(result)).toContain('could not be checked');
    const ctx = createMockContext({ errors: ensemblGetSequence.errors, signal: controller.signal });
    await expect(
      ensemblGetSequence.handler(ensemblGetSequence.input.parse(uncertain), ctx),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(controller.signal.aborted).toBe(true);
  });

  it('reads hg19 as GRCh37: the GRCh37 bases, an id naming GRCh37, and the normalization notice', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(HUMAN_ASSEMBLY) },
      { match: SEQUENCE_REGION, respond: () => Response.json(BRAF_ON_37) },
    );
    const result = await runToolContract(ensemblGetSequence, {
      id: '7:140453130-140453140',
      species: 'homo_sapiens',
      assembly: 'hg19',
    });
    expect(result.structuredContent).toMatchObject({
      id: 'chromosome:GRCh37:7:140453130:140453140:1',
      seq: 'GATTTCACTGT',
      length: 11,
    });
    const notice =
      'Read assembly hg19 as GRCh37, the Ensembl name for the same chromosome coordinates.';
    expect(noticeOf(result)).toBe(notice);
    expect(readMarkdownText(textOf(result))).toContain(notice);
    expect(urls()).toEqual([
      '/info/assembly/homo_sapiens',
      `/sequence/region/homo_sapiens/${BRAF_REGION}?coord_system_version=GRCh37`,
    ]);
  });

  it.each([
    ['omitted', undefined, []],
    ['blank', '', []],
    ['the default', 'GRCh38', ['/info/assembly/homo_sapiens']],
  ])(
    'sends the region request it sent before when assembly is %s',
    async (_label, assembly, reads) => {
      http.route(
        { match: ASSEMBLY_SPECIES, respond: () => Response.json(HUMAN_ASSEMBLY) },
        {
          match: SEQUENCE_REGION,
          respond: () =>
            Response.json({ ...BRAF_ON_37, id: 'chromosome:GRCh38:7:140453130:140453140:1' }),
        },
      );
      const result = await runToolContract(ensemblGetSequence, {
        id: '7:140453130-140453140',
        species: 'homo_sapiens',
        mask: 'soft',
        ...(assembly !== undefined && { assembly }),
      });
      expect(noticeOf(result)).toBeUndefined();
      expect(urls()).toEqual([...reads, `/sequence/region/homo_sapiens/${BRAF_REGION}?mask=soft`]);
    },
  );

  it('leaves assembly unused for a stable ID, saying so, with no assembly read', async () => {
    http.route({
      match: SEQUENCE_ID,
      respond: () => Response.json({ id: 'ENSG00000157764', molecule: 'dna', seq: 'ACGT' }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'ENSG00000157764',
      assembly: 'GRCh37',
    });
    expect(result.structuredContent).toMatchObject({ id: 'ENSG00000157764', seq: 'ACGT' });
    expect(noticeOf(result)).toBe(
      'assembly GRCh37 was not used: it applies to region ids, and Ensembl serves the sequence of a stable ID on the default assembly of its species.',
    );
    expect(urls()).toEqual(['/sequence/id/ENSG00000157764?type=genomic']);
  });

  it('fails a name the species does not list as invalid_assembly, before any sequence request', async () => {
    http.route({
      match: ASSEMBLY_SPECIES,
      respond: () =>
        Response.json({
          default_coord_system_version: 'bGalGal1.mat.broiler.GRCg7b',
          coord_system_versions: ['bGalGal1.mat.broiler.GRCg7b'],
          top_level_region: [{ name: '1' }],
        }),
    });
    const result = await runToolContract(ensemblGetSequence, {
      id: 'gallus_gallus:1:1-10',
      assembly: 'GRCg6a',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32007,
        data: { reason: 'invalid_assembly', recovery: { hint: recoveryFor('invalid_assembly') } },
      },
    });
    expect(textOf(result)).toContain(
      'Assembly "GRCg6a" is not one Ensembl serves gallus_gallus coordinates on. Name one of bGalGal1.mat.broiler.GRCg7b (the default)',
    );
    expect(urls()).toEqual(['/info/assembly/gallus_gallus']);
  });

  it('reads the region length for N padding on the requested assembly', async () => {
    http.route(
      { match: ASSEMBLY_SPECIES, respond: () => Response.json(HUMAN_ASSEMBLY) },
      {
        match: SEQUENCE_REGION,
        respond: () =>
          Response.json({
            id: 'chromosome:GRCh37:13:115169870:115169883:1',
            molecule: 'dna',
            seq: 'ACGTACGTANNNNN',
          }),
      },
      {
        match: 'https://rest.ensembl.org/info/assembly/homo_sapiens/13?coord_system_version=GRCh37',
        respond: () => Response.json({ length: 115_169_878, assembly_name: 'GRCh37' }),
      },
    );
    const result = await runToolContract(ensemblGetSequence, {
      id: '13:115169870-115169878',
      species: 'homo_sapiens',
      assembly: 'GRCh37',
      expand_3prime: 5,
    });
    expect(noticeOf(result)).toBe(
      'Flank expansion extended past the bounds of 13 (13 length is 115,169,878 bp): 5 returned bases are N padding (5 trailing N), included in length.',
    );
    expect(urls()).toEqual([
      '/info/assembly/homo_sapiens',
      `/sequence/region/homo_sapiens/${encodeURIComponent('13:115169870-115169878')}?expand_3prime=5&coord_system_version=GRCh37`,
      '/info/assembly/homo_sapiens/13?coord_system_version=GRCh37',
    ]);
  });
});
