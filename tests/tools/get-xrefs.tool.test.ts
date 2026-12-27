/**
 * @fileoverview Tests for the ensembl_get_xrefs tool.
 * @module tests/tools/get-xrefs.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadServerConfig } from '@/config/server-config.js';
import { ensemblGetXrefs } from '@/mcp-server/tools/definitions/get-xrefs.tool.js';
import { initEnsemblService } from '@/services/ensembl/ensembl-service.js';
import type { XrefEntry } from '@/services/ensembl/types.js';
import { RETIRED_TRANSCRIPT } from '../helpers/archive-entries.js';
import { EXTERNAL_DBS, EXTERNAL_DBS_URL } from '../helpers/external-dbs.js';
import { readMarkdownText } from '../helpers/read-markdown.js';

const mockGetXrefsById = vi.fn();
/** Unscripted, it answers undefined: the external database list could not be read. */
const mockMatchExternalDb = vi.fn();
const { mockCounterAdd } = vi.hoisted(() => ({ mockCounterAdd: vi.fn() }));

/** When `real` is set, the tool runs against the real EnsemblService over a fetch fake. */
const upstream = vi.hoisted(() => ({ real: false }));

vi.mock('@/services/ensembl/ensembl-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/ensembl/ensembl-service.js')>();
  return {
    ...actual,
    getEnsemblService: () =>
      upstream.real
        ? actual.getEnsemblService()
        : { getXrefsById: mockGetXrefsById, matchExternalDb: mockMatchExternalDb },
  };
});

// paging.ts creates the shared clamp counter at import; record what it adds.
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: () => ({ add: mockCounterAdd }),
}));

beforeEach(() => {
  mockCounterAdd.mockReset();
});

/** Concatenated text of every `content[]` block — what a `content`-only client reads. */
function contentText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content ?? [])
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/** The max_results JSON Schema tools/list advertises — the SDK's own conversion call, as the wire carries it. */
function advertisedMaxResults(): Record<string, unknown> {
  const schema = ensemblGetXrefs.input['~standard'].jsonSchema.input({
    target: 'draft-2020-12',
  }) as { properties: Record<string, unknown> };
  return JSON.parse(JSON.stringify(schema.properties.max_results)) as Record<string, unknown>;
}

interface XrefPageSc {
  cap?: number;
  nextOffset?: number;
  notice?: string;
  queriedId: string;
  shown?: number;
  totalCount: number;
  truncated?: boolean;
  xrefs: XrefEntry[];
}

const hgncXref: XrefEntry = {
  dbname: 'HGNC',
  dbDisplayName: 'HGNC Symbol',
  primaryId: 'HGNC:1101',
  displayId: 'BRCA2',
  description: 'BRCA2 DNA repair associated',
};

const uniprotXref: XrefEntry = {
  dbname: 'Uniprot_gn',
  dbDisplayName: 'UniProtKB Gene Name',
  primaryId: 'P51587',
  displayId: 'BRCA2_HUMAN',
};

const entrezXref: XrefEntry = {
  dbname: 'EntrezGene',
  dbDisplayName: 'EntrezGene',
  primaryId: '675',
  displayId: '675',
};

describe('ensemblGetXrefs', () => {
  it('returns captured RefSeq child-object references only in all-levels scope', async () => {
    const http = createFetchMock();
    http.install();
    upstream.real = true;
    initEnsemblService({} as AppConfig, createInMemoryStorage());
    http.route({
      match: /^https:\/\/rest\.ensembl\.org\/xrefs\/id\//,
      respond: (request) =>
        Response.json(
          new URL(request.url).searchParams.get('all_levels') === '1'
            ? [
                {
                  dbname: 'RefSeq_mRNA',
                  db_display_name: 'RefSeq mRNA',
                  primary_id: 'NM_000059',
                  display_id: 'NM_000059.4',
                  description: null,
                },
              ]
            : [],
        ),
    });
    try {
      const direct = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000139618',
        dbname: 'RefSeq_mRNA',
      });
      expect(direct.structuredContent).toMatchObject({ xrefs: [], totalCount: 0 });
      const all = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000139618',
        dbname: 'RefSeq_mRNA',
        all_levels: true,
      });
      expect(all.structuredContent).toMatchObject({
        totalCount: 1,
        xrefs: [{ primaryId: 'NM_000059', displayId: 'NM_000059.4' }],
      });
      expect(all.structuredContent).not.toHaveProperty('notice');
      expect(
        all.content?.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('NM_000059.4');
    } finally {
      http.restore();
      upstream.real = false;
    }
  });
  it('characterizes default object-level scope before adding hierarchy selection', async () => {
    mockGetXrefsById.mockResolvedValueOnce([hgncXref]);
    const result = await runToolContract(ensemblGetXrefs, { id: 'ENSG00000139618' });
    expect(result.structuredContent).toMatchObject({ totalCount: 1, xrefs: [hgncXref] });
    expect(JSON.stringify(result.content)).toContain('HGNC:1101');
  });

  it.each([undefined, false, true])(
    'forwards all_levels=%s independently of dbname',
    async (all_levels) => {
      const http = createFetchMock();
      upstream.real = true;
      http.install();
      initEnsemblService({} as AppConfig, createInMemoryStorage());
      http.route({
        match: /^https:\/\/rest\.ensembl\.org\/xrefs\/id\//,
        respond: () => Response.json([]),
      });
      try {
        for (const dbname of [undefined, 'RefSeq_mRNA']) {
          const result = await runToolContract(ensemblGetXrefs, {
            id: 'ENSG00000139618',
            dbname,
            all_levels,
          } as never);
          expect(result.isError).toBeUndefined();
          // The last xrefs request: an empty filtered answer also reads the database list (#95).
          const url = new URL(
            http.calls.filter((c) => c.request.url.includes('/xrefs/id/')).at(-1)!.request.url,
          );
          expect(url.searchParams.get('all_levels')).toBe(all_levels ? '1' : null);
          expect(url.searchParams.get('external_db')).toBe(dbname ?? null);
          expect(result.structuredContent).toMatchObject({ totalCount: 0, xrefs: [] });
          const notice = String((result.structuredContent as { notice?: string }).notice);
          expect(notice).toContain(all_levels ? 'feature ID' : 'all_levels=true');
          expect(
            result.content?.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
          ).toContain(notice);
        }
      } finally {
        http.restore();
        upstream.real = false;
      }
    },
  );
  it('returns all cross-references for a stable ID', async () => {
    mockGetXrefsById.mockResolvedValueOnce([hgncXref, uniprotXref, entrezXref]);
    const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
    const input = ensemblGetXrefs.input.parse({ id: 'ENSG00000139618' });
    const result = await ensemblGetXrefs.handler(input, ctx);
    expect(result.xrefs).toHaveLength(3);
    expect(result.totalCount).toBe(3);
    expect(result.queriedId).toBe('ENSG00000139618');
  });

  it('passes dbname filter to service when specified', async () => {
    mockGetXrefsById.mockResolvedValueOnce([hgncXref]);
    const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
    const input = ensemblGetXrefs.input.parse({ id: 'ENSG00000139618', dbname: 'HGNC' });
    const result = await ensemblGetXrefs.handler(input, ctx);
    expect(mockGetXrefsById).toHaveBeenCalledWith(
      'ENSG00000139618',
      'HGNC',
      expect.anything(),
      false,
    );
    expect(result.xrefs).toHaveLength(1);
    expect(result.xrefs[0]!.dbname).toBe('HGNC');
  });

  it('throws not_found when ID does not exist', async () => {
    mockGetXrefsById.mockRejectedValueOnce(new Error('ID ENSG99999999999 not found in Ensembl'));
    const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
    const input = ensemblGetXrefs.input.parse({ id: 'ENSG99999999999' });
    await expect(ensemblGetXrefs.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('surfaces the declared recovery hint on a not_found error (issue #16)', async () => {
    mockGetXrefsById.mockRejectedValueOnce(new Error('ID ENSG99999999999 not found in Ensembl'));
    const result = await runToolContract(ensemblGetXrefs, { id: 'ENSG99999999999' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'not_found',
          recovery: {
            hint: ensemblGetXrefs.errors!.find((e) => e.reason === 'not_found')!.recovery,
          },
        },
      },
    });
  });

  it('returns empty list and total 0 when no cross-references are found', async () => {
    mockGetXrefsById.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
    const input = ensemblGetXrefs.input.parse({ id: 'ENSG00000139618', dbname: 'NonExistentDB' });
    const result = await ensemblGetXrefs.handler(input, ctx);
    expect(result.totalCount).toBe(0);
    expect(result.xrefs).toHaveLength(0);
  });

  it.each([false, true])(
    'names the dbname filter in an empty notice only when one was sent (all_levels=%s)',
    async (all_levels) => {
      for (const [dbname, sent] of [
        [undefined, false],
        ['   ', false],
        ['RefSeq_mRNA', true],
      ] as const) {
        mockGetXrefsById.mockResolvedValueOnce([]);
        const result = await runToolContract(ensemblGetXrefs, {
          id: 'LRG_1p1.1',
          dbname,
          all_levels,
        } as never);
        const notice = String((result.structuredContent as { notice?: string }).notice);
        expect(notice.startsWith('No cross-references found for LRG_1p1.1')).toBe(true);
        expect(notice.includes('dbname filter')).toBe(sent);
      }
    },
  );

  it('trims whitespace-only dbname to undefined (not passed to service)', async () => {
    mockGetXrefsById.mockResolvedValueOnce([hgncXref]);
    const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
    const input = ensemblGetXrefs.input.parse({ id: 'ENSG00000139618', dbname: '   ' });
    await ensemblGetXrefs.handler(input, ctx);
    expect(mockGetXrefsById).toHaveBeenCalledWith(
      'ENSG00000139618',
      undefined,
      expect.anything(),
      false,
    );
  });

  it('formats xrefs grouped by database', () => {
    const output = {
      xrefs: [hgncXref, uniprotXref, entrezXref],
      totalCount: 3,
      queriedId: 'ENSG00000139618',
    };
    const blocks = ensemblGetXrefs.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('HGNC');
    expect(text).toContain('HGNC:1101');
    expect(text).toContain('BRCA2');
    expect(text).toContain('P51587');
    expect(text).toContain('UniProtKB');
    expect(text).toContain('675');
  });

  it('renders a database with one display name under one heading', () => {
    const second: XrefEntry = { ...hgncXref, primaryId: 'HGNC:11998', displayId: 'TP53' };
    const blocks = ensemblGetXrefs.format!({
      xrefs: [hgncXref, uniprotXref, second],
      totalCount: 3,
      queriedId: 'ENSG00000139618',
    });
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain(
      '### HGNC Symbol (HGNC)\n- **HGNC:1101** (BRCA2): BRCA2 DNA repair associated\n' +
        '- **HGNC:11998** (TP53): BRCA2 DNA repair associated\n\n' +
        '### UniProtKB Gene Name (Uniprot_gn)\n- **P51587** (BRCA2_HUMAN)\n',
    );
    expect(text.match(/^### /gm)).toHaveLength(2);
  });

  /** Ensembl gives `dbname: "GO"` two display names, interleaved in its answer (ENST00000269305). */
  const goDirect: XrefEntry = {
    dbname: 'GO',
    dbDisplayName: 'GO',
    primaryId: 'GO:0000978',
    displayId: 'GO:0000978',
    description: 'RNA polymerase II cis-regulatory region sequence-specific DNA binding',
  };
  const goProjected: XrefEntry = {
    ...goDirect,
    dbDisplayName: 'Projected GO',
    primaryId: 'GO:0001228',
    displayId: 'GO:0001228',
    description: 'DNA-binding transcription activator activity',
  };
  const goDirect2: XrefEntry = {
    ...goDirect,
    primaryId: 'GO:0005634',
    displayId: 'GO:0005634',
    description: 'nucleus',
  };
  const goSection =
    '### GO\n- **GO:0000978**: RNA polymerase II cis-regulatory region sequence-specific DNA binding\n' +
    '- **GO:0005634**: nucleus\n';
  const projectedSection =
    '### Projected GO (GO)\n- **GO:0001228**: DNA-binding transcription activator activity\n';

  it.each([
    ['a GO row', [goDirect, goProjected, goDirect2], [goSection, projectedSection]],
    ['a Projected GO row', [goProjected, goDirect, goDirect2], [projectedSection, goSection]],
  ])(
    'heads each display name of one dbname separately when %s comes first (issue #57)',
    (_first, xrefs, sections) => {
      const blocks = ensemblGetXrefs.format!({
        xrefs,
        totalCount: 3,
        queriedId: 'ENST00000269305',
      });
      const text = (blocks[0] as { type: 'text'; text: string }).text;
      expect(text).toContain(`${sections[0]}\n${sections[1]}`);
      expect(text.match(/^### /gm)).toHaveLength(2);
    },
  );

  it('formats empty xref list without crash', () => {
    const output = { xrefs: [], totalCount: 0, queriedId: 'ENSG00000139618' };
    const blocks = ensemblGetXrefs.format!(output);
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('No cross-references found');
  });

  it('formats sparse xref entry (no optional fields) without crash', () => {
    const sparseXref: XrefEntry = {};
    const output = { xrefs: [sparseXref], totalCount: 1, queriedId: 'ENSG00000139618' };
    const blocks = ensemblGetXrefs.format!(output);
    expect(blocks[0]!.type).toBe('text');
  });
});

describe('ensemblGetXrefs reference provenance (issue #59)', () => {
  const description = 'RNA polymerase II cis-regulatory region sequence-specific DNA binding';
  /** The five GO:0000978 rows /xrefs/id/ENST00000269305 returns, in Ensembl's order. */
  const rows = [
    ['Projected GO', 'PROJECTION', 'from mus_musculus translation ENSMUSP00000104298', ['IEA']],
    ['GO', 'DIRECT', 'UniProt', ['ISS']],
    ['GO', 'DIRECT', 'GO_Central', ['IBA']],
    ['GO', 'DIRECT', 'ARUK-UCL', ['IDA']],
    ['GO', 'DIRECT', 'ParkinsonsUK-UCL', ['IDA']],
  ] as const;

  it('carries infoType, infoText and linkageTypes on both surfaces', async () => {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).hostname === 'rest.ensembl.org',
        respond: Response.json(
          rows.map(([db_display_name, info_type, info_text, linkage_types]) => ({
            dbname: 'GO',
            db_display_name,
            primary_id: 'GO:0000978',
            display_id: 'GO:0000978',
            description,
            info_type,
            info_text,
            linkage_types,
            synonyms: [],
            version: '0',
          })),
        ),
      },
    ]);
    http.install();
    upstream.real = true;
    initEnsemblService({} as AppConfig, createInMemoryStorage());
    try {
      const result = await runToolContract(ensemblGetXrefs, {
        id: 'ENST00000269305',
        dbname: 'GO',
      });
      expect(result.isError).toBeUndefined();
      expect((result.structuredContent as { xrefs: XrefEntry[] }).xrefs).toEqual(
        rows.map(([dbDisplayName, infoType, infoText, linkageTypes]) => ({
          dbname: 'GO',
          dbDisplayName,
          primaryId: 'GO:0000978',
          displayId: 'GO:0000978',
          description,
          infoType,
          infoText,
          linkageTypes,
        })),
      );
      const lines = (result.content ?? [])
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('\n')
        .split('\n');
      const expected = [
        `- **GO:0000978**: ${description} [PROJECTION; from mus_musculus translation ENSMUSP00000104298; evidence IEA]`,
        `- **GO:0000978**: ${description} [DIRECT; UniProt; evidence ISS]`,
        `- **GO:0000978**: ${description} [DIRECT; GO_Central; evidence IBA]`,
        `- **GO:0000978**: ${description} [DIRECT; ARUK-UCL; evidence IDA]`,
        `- **GO:0000978**: ${description} [DIRECT; ParkinsonsUK-UCL; evidence IDA]`,
      ];
      for (const line of expected) expect(lines).toContain(line);
      expect(lines.filter((l) => l.startsWith('- **GO:0000978**'))).toHaveLength(5);
    } finally {
      upstream.real = false;
      http.restore();
    }
  });

  it.each([
    ['infoType alone', { infoType: 'DEPENDENT' }, ' [DEPENDENT]'],
    ['infoText alone', { infoText: 'UniProt' }, ' [UniProt]'],
    ['linkageTypes alone', { linkageTypes: ['IEA'] }, ' [evidence IEA]'],
    [
      'several evidence codes',
      { linkageTypes: ['IEA', 'IDA', 'IMP'] },
      ' [evidence IEA, IDA, IMP]',
    ],
    ['none', {}, ''],
  ])('renders %s after the row', (_case, provenance, tail) => {
    const blocks = ensemblGetXrefs.format!({
      xrefs: [{ ...hgncXref, ...provenance }],
      totalCount: 1,
      queriedId: 'ENSG00000139618',
    });
    const text = (blocks[0] as { type: 'text'; text: string }).text;
    expect(text.split('\n')).toContain(
      `- **HGNC:1101** (BRCA2): BRCA2 DNA repair associated${tail}`,
    );
  });

  it('describes the provenance fields on the output schema', () => {
    const entry = ensemblGetXrefs.output.shape.xrefs.element.shape;
    expect(entry.infoType.description).toContain('PROJECTION');
    expect(entry.infoText.description).toContain('Omitted when blank');
    expect(entry.linkageTypes.description).toContain('evidence codes');
  });
});

describe('ensemblGetXrefs onward chains (issue #54)', () => {
  it('names only chains the returned databases support', () => {
    const { description } = ensemblGetXrefs;
    // No level of a gene's references carries a PubMed database.
    expect(description).not.toContain('PubMed IDs');
    expect(description).not.toMatch(/literature/i);
    expect(description).toContain(
      'a Uniprot/SWISSPROT accession to UniProt (protein function) and PubChem (bioassays against the protein)',
    );
    expect(description).toContain('MIM_GENE to OMIM (disease)');
    expect(description).toContain('Reactome_gene and Reactome to Reactome (pathways)');
    expect(description).toContain('PDB to structure sources');
  });

  it('lists Uniprot/SWISSPROT as a common dbname, held on the translation', () => {
    expect(ensemblGetXrefs.description).toContain(
      'Uniprot/SWISSPROT (reviewed UniProt accession, held on the translation',
    );
    expect(ensemblGetXrefs.input.shape.dbname.description).toContain(
      'Uniprot/SWISSPROT (reviewed UniProt accession, on the translation)',
    );
    expect(ensemblGetXrefs.output.shape.xrefs.element.shape.dbname.description).toContain(
      'Uniprot/SWISSPROT',
    );
  });
});

describe('ensemblGetXrefs blank identifiers (issue #22)', () => {
  it.each(['', ' \t '])('rejects id %j as invalid_arguments before any request', async (id) => {
    mockGetXrefsById.mockClear();
    const result = await runToolContract(ensemblGetXrefs, { id });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32602, data: { reason: 'invalid_arguments' } },
    });
    expect(mockGetXrefsById).not.toHaveBeenCalled();
  });

  it('still accepts a blank optional dbname and sends no filter', async () => {
    mockGetXrefsById.mockClear();
    mockGetXrefsById.mockResolvedValueOnce([hgncXref]);
    const result = await runToolContract(ensemblGetXrefs, { id: 'ENSG00000139618', dbname: '' });
    expect(result.isError).toBeUndefined();
    expect(mockGetXrefsById).toHaveBeenCalledWith(
      'ENSG00000139618',
      undefined,
      expect.anything(),
      false,
    );
  });
});

describe('ensemblGetXrefs versioned stable IDs (issue #41)', () => {
  /** Mirrors Ensembl: /xrefs/id answers a versioned stable ID with HTTP 400 not found. */
  const routeXrefs = (http: FetchMockHarness) =>
    http.route({
      match: /^https:\/\/rest\.ensembl\.org\/xrefs\/id\//,
      respond: (request) => {
        const id = decodeURIComponent(new URL(request.url).pathname.split('/').pop() ?? '');
        return /^ENS\w*\.\d+$/i.test(id)
          ? Response.json({ error: `ID '${id}' not found` }, { status: 400 })
          : Response.json([
              { dbname: 'HGNC', db_display_name: 'HGNC Symbol', primary_id: 'HGNC:1101' },
            ]);
      },
    });

  async function withUpstream(run: (http: FetchMockHarness) => Promise<void>) {
    const http = createFetchMock();
    http.install();
    upstream.real = true;
    initEnsemblService({} as AppConfig, createInMemoryStorage());
    try {
      routeXrefs(http);
      await run(http);
    } finally {
      upstream.real = false;
      http.restore();
    }
  }

  it('resolves a versioned ID, querying it unversioned and echoing it as submitted', async () => {
    await withUpstream(async (http) => {
      const result = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000139618.17',
        dbname: 'HGNC',
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        queriedId: 'ENSG00000139618.17',
        totalCount: 1,
        xrefs: [{ dbname: 'HGNC', primaryId: 'HGNC:1101' }],
      });
      const text = (result.content ?? []).map((b) => (b as { text?: string }).text).join('\n');
      expect(text).toContain('## Cross-References for ENSG00000139618.17');
      expect(text).toContain('HGNC:1101');
      expect(http.calls.map((c) => c.request.url)).toEqual([
        'https://rest.ensembl.org/xrefs/id/ENSG00000139618?external_db=HGNC',
      ]);
    });
  });

  it('forwards a non-ENS ID with its dotted suffix unchanged', async () => {
    await withUpstream(async (http) => {
      await runToolContract(ensemblGetXrefs, { id: 'AT3G52430.1' });
      expect(http.calls[0]?.request.url).toBe('https://rest.ensembl.org/xrefs/id/AT3G52430.1');
    });
  });

  it('describes the version handling on id and in the not_found recovery', () => {
    expect(ensemblGetXrefs.input.shape.id.description).toContain('version suffix');
    const recovery = ensemblGetXrefs.errors!.find((e) => e.reason === 'not_found')!.recovery;
    expect(recovery).toContain('version suffix is already dropped');
  });
});

/** Synthetic xref rows used by the paging and cap tests (3 HGNC entries followed by GO entries). */
const syntheticXrefs = (n: number): XrefEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    dbname: i < 3 ? 'HGNC' : 'GO',
    dbDisplayName: i < 3 ? 'HGNC Symbol' : 'GO',
    primaryId: i < 3 ? `HGNC:${i + 1}` : `GO:${String(i + 1).padStart(7, '0')}`,
    displayId: i < 3 ? `SYM${i + 1}` : `GO:${String(i + 1).padStart(7, '0')}`,
    description: `Reference ${i + 1}`,
  }));

describe('ensemblGetXrefs retired stable IDs (issue #98)', () => {
  async function missWithArchive(id: string, archive: unknown[] | null) {
    const http = createFetchMock([
      {
        match: /^https:\/\/rest\.ensembl\.org\/xrefs\/id\//,
        respond: () => Response.json({ error: `ID '${id}' not found` }, { status: 400 }),
      },
      {
        method: 'POST',
        match: 'https://rest.ensembl.org/archive/id',
        respond: () => Response.json(archive),
      },
    ]);
    http.install();
    upstream.real = true;
    initEnsemblService({} as AppConfig, createInMemoryStorage());
    try {
      const result = await runToolContract(ensemblGetXrefs, { id, all_levels: true });
      return { result, urls: http.calls.map((c) => c.request.url) };
    } finally {
      upstream.real = false;
      http.restore();
    }
  }

  it('names the release and the absence of a replacement for a retired transcript', async () => {
    const { result, urls } = await missWithArchive('ENST00000610542', [RETIRED_TRANSCRIPT]);
    const message =
      'ENST00000610542 is retired: last seen in Ensembl release 110 as ENST00000610542.1. Ensembl records no replacement.';
    const hint =
      'Ensembl records no replacement for this ID. Look the gene up by symbol with ensembl_lookup_gene to find its current stable ID, if it still has one.';
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        message,
        data: {
          reason: 'not_found',
          retired: { lastRelease: 110, latest: 'ENST00000610542.1', possibleReplacements: [] },
          recovery: { hint },
        },
      },
    });
    const text = contentText(result);
    expect(text).toContain(message);
    expect(text).toContain(hint);
    expect(urls).toEqual([
      'https://rest.ensembl.org/xrefs/id/ENST00000610542?all_levels=1',
      'https://rest.ensembl.org/archive/id',
    ]);
  });

  it("keeps today's message and recovery for an ID the archive does not know", async () => {
    const { result } = await missWithArchive('ENSG99999999999', null);
    const { error } = result.structuredContent as {
      error: { message: string; data: Record<string, unknown> };
    };
    expect(error).toMatchObject({
      message: 'ID "ENSG99999999999" not found in Ensembl.',
      data: {
        reason: 'not_found',
        recovery: {
          hint: ensemblGetXrefs.errors!.find((e) => e.reason === 'not_found')!.recovery,
        },
      },
    });
    expect(error.data).not.toHaveProperty('retired');
  });
});

describe('ensemblGetXrefs dbname outside Ensembl internal names (issue #95)', () => {
  const ID = 'ENST00000269305';
  const XREFS_ID = /^https:\/\/rest\.ensembl\.org\/xrefs\/id\//;
  /** TP53's reviewed UniProt rows, as /xrefs/id answers Uniprot/SWISSPROT with all_levels. */
  const SWISSPROT_ROWS = [
    {
      dbname: 'Uniprot/SWISSPROT',
      db_display_name: 'UniProtKB/Swiss-Prot',
      primary_id: 'P04637',
      display_id: 'P04637.312',
      description: 'Cellular tumor antigen p53 ',
      info_type: 'DIRECT',
      info_text: 'Generated via direct',
    },
    {
      dbname: 'Uniprot/SWISSPROT',
      db_display_name: 'UniProtKB/Swiss-Prot',
      primary_id: 'P04637-2',
      display_id: 'P04637-2.1',
      info_type: 'DIRECT',
    },
  ];
  /** Text after the lead every empty dbname notice shares, per all_levels=false remedy. */
  const REMEDY =
    'Try all_levels=true to include child-object references, or a more specific feature ID. Remove the dbname filter to see other databases within this scope.';
  const lead = (dbname: string) =>
    `No cross-references found for ${ID} with dbname filter "${dbname}"`;

  let http: FetchMockHarness;
  let listAnswer: () => Response;

  beforeEach(() => {
    listAnswer = () => Response.json(EXTERNAL_DBS);
    // Like Ensembl: an internal name matches ignoring case; any other string matches nothing.
    http = createFetchMock([
      {
        match: XREFS_ID,
        respond: (request) => {
          const db = new URL(request.url).searchParams.get('external_db');
          return Response.json(db?.toLowerCase() === 'uniprot/swissprot' ? SWISSPROT_ROWS : []);
        },
      },
      { match: EXTERNAL_DBS_URL, respond: () => listAnswer() },
    ]);
    http.install();
    upstream.real = true;
    initEnsemblService({} as AppConfig, createInMemoryStorage());
  });

  afterEach(() => {
    upstream.real = false;
    http.restore();
  });

  /** Each request as `path` or `path external_db=<value>`. */
  const requests = () =>
    http.calls.map((c) => {
      const url = new URL(c.request.url);
      const db = url.searchParams.get('external_db');
      return db === null ? url.pathname : `${url.pathname} external_db=${db}`;
    });
  const listReads = () => http.calls.filter((c) => c.request.url === EXTERNAL_DBS_URL).length;
  const xrefsCall = (dbname: string, extra: Record<string, unknown> = {}) =>
    runToolContract(ensemblGetXrefs, { id: ID, dbname, ...extra });
  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as XrefPageSc).notice;

  it.each(['Uniprot/SWISSPROT', 'uniprot/swissprot'])(
    'characterizes internal name %s: one request, no list read',
    async (dbname) => {
      const result = await xrefsCall(dbname, { all_levels: true });
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        xrefs: [{ primaryId: 'P04637' }, { primaryId: 'P04637-2' }],
      });
      expect(noticeOf(result)).toBeUndefined();
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each(['UniProtKB/Swiss-Prot', 'Uniprot SWISSPROT'])(
    'returns P04637 for %s through the one internal name it matches, naming the mapping',
    async (dbname) => {
      const result = await xrefsCall(dbname, { all_levels: true });
      const notice = `dbname "${dbname}" is not an Ensembl external database name; it matched Uniprot/SWISSPROT, whose cross-references are returned.`;
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        xrefs: [{ primaryId: 'P04637', dbname: 'Uniprot/SWISSPROT' }, { primaryId: 'P04637-2' }],
        notice,
      });
      expect(readMarkdownText(contentText(result))).toContain(notice);
      expect(requests()).toEqual([
        `/xrefs/id/${ID} external_db=${dbname}`,
        '/info/external_dbs/homo_sapiens',
        `/xrefs/id/${ID} external_db=Uniprot/SWISSPROT`,
      ]);
    },
  );

  it('composes the mapping ahead of the paging guidance into one notice', async () => {
    const result = await xrefsCall('UniProtKB/Swiss-Prot', { all_levels: true, max_results: 1 });
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      nextOffset: 1,
      xrefs: [{ primaryId: 'P04637' }],
      notice:
        'dbname "UniProtKB/Swiss-Prot" is not an Ensembl external database name; it matched Uniprot/SWISSPROT, whose cross-references are returned. Showing 1 of 2 cross-references from offset 0. Call again with offset 1 (nextOffset) for the next page, or raise max_results (at most 5000).',
    });
  });

  it('says an internal name, any case, has no reference in scope, without remapping it', async () => {
    const result = await xrefsCall('hgnc');
    expect(result.structuredContent).toMatchObject({ totalCount: 0, xrefs: [] });
    expect(noticeOf(result)).toBe(
      `${lead('hgnc')}: HGNC is an Ensembl external database, but ${ID} has no reference in it within this scope. ${REMEDY}`,
    );
    expect(requests()).toEqual([
      `/xrefs/id/${ID} external_db=hgnc`,
      '/info/external_dbs/homo_sapiens',
    ]);
  });

  it('says a mapped name has no reference in scope when its query is empty too', async () => {
    const result = await xrefsCall('Uniprot gn');
    expect(result.structuredContent).toMatchObject({ totalCount: 0, xrefs: [] });
    expect(noticeOf(result)).toBe(
      `${lead('Uniprot gn')}, which matched the Ensembl external database Uniprot_gn: ${ID} has no reference in it within this scope. ${REMEDY}`,
    );
    expect(requests()).toEqual([
      `/xrefs/id/${ID} external_db=Uniprot gn`,
      '/info/external_dbs/homo_sapiens',
      `/xrefs/id/${ID} external_db=Uniprot_gn`,
    ]);
  });

  it('lists every internal name a shared display name matches, as an empty success', async () => {
    const result = await xrefsCall('European Nucleotide Archive');
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ totalCount: 0, xrefs: [] });
    const notice = `${lead('European Nucleotide Archive')}: it is not an Ensembl external database name, and it matches 4 of them by name or display name: EMBL, EMBLBANK_GENE, ENA_GENE, ENA_TRANSCRIPT. Retry with one of them as dbname.`;
    expect(noticeOf(result)).toBe(notice);
    expect(readMarkdownText(contentText(result))).toContain(notice);
    expect(http.calls).toHaveLength(2);
  });

  it.each([
    [
      'NotADb',
      'it is not an Ensembl external database name, and no name contains it. Omit dbname to return every database within this scope.',
    ],
    [
      '///',
      'it is not an Ensembl external database name, and no name contains it. Omit dbname to return every database within this scope.',
    ],
    [
      'Swiss',
      'it is not an Ensembl external database name. Names containing it: SP_SL, UniProtKB_all, Uniprot/SWISSPROT. Retry with one of them as dbname, or omit dbname to return every database within this scope.',
    ],
    [
      'Uniprot',
      'it is not an Ensembl external database name. 12 names contain it; the first 10: GOA, SP_SL, UniProtKB-KW, UniProtKB_all, Uniprot/GCRP, Uniprot/GCRP_gene, Uniprot/SPTREMBL, Uniprot/SWISSPROT, Uniprot/Varsplic, Uniprot_gn. Retry with one of them as dbname, or omit dbname to return every database within this scope.',
    ],
  ])('names what %s is not, as an empty success', async (dbname, detail) => {
    const result = await xrefsCall(dbname);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ totalCount: 0, xrefs: [] });
    expect(noticeOf(result)).toBe(`${lead(dbname)}: ${detail}`);
    expect(http.calls).toHaveLength(2);
  });

  it('keeps the existing notice when the list read fails, reads again later, and reuses a read that succeeds', async () => {
    listAnswer = () => Response.json({ error: 'Service Unavailable' }, { status: 503 });
    const failed = await xrefsCall('NotADb');
    expect(noticeOf(failed)).toBe(`${lead('NotADb')}. ${REMEDY}`);
    expect(listReads()).toBe(1);

    listAnswer = () => Response.json(EXTERNAL_DBS);
    const read = await xrefsCall('NotADb');
    expect(noticeOf(read)).toContain('no name contains it');
    expect(listReads()).toBe(2);

    const reused = await xrefsCall('European Nucleotide Archive');
    expect(noticeOf(reused)).toContain('ENA_TRANSCRIPT');
    expect(listReads()).toBe(2);
  });

  it('describes the display-name matching on the dbname input', () => {
    const { description } = ensemblGetXrefs.input.shape.dbname;
    expect(description).toContain('display name');
    // An internal name with an empty result is checked too, as the hgnc case above shows.
    expect(description).toContain(
      "When a filter matches nothing, it is checked against Ensembl's external database list: an internal name, in any case, is confirmed to exist;",
    );
    expect(description).not.toContain('is not an internal name');
  });
});

describe('ensemblGetXrefs paging and max_results cap (issue #68)', () => {
  /** Realistic TP53 xref rows in Ensembl's order (gene-level first, then translation/pathway). */
  const tp53Sample: XrefEntry[] = [
    {
      dbname: 'EntrezGene',
      dbDisplayName: 'NCBI gene (formerly Entrezgene)',
      primaryId: '7157',
      displayId: 'TP53',
      description: 'tumor protein p53',
      infoType: 'DEPENDENT',
    },
    {
      dbname: 'HGNC',
      dbDisplayName: 'HGNC Symbol',
      primaryId: 'HGNC:11998',
      displayId: 'TP53',
      description: 'tumor protein p53',
      infoType: 'DIRECT',
      infoText: 'Generated via ensembl_manual',
    },
    {
      dbname: 'MIM_GENE',
      dbDisplayName: 'MIM gene',
      primaryId: '191170',
      displayId: 'TUMOR PROTEIN p53; TP53 [*191170]',
      description: 'TUMOR PROTEIN p53; TP53;;P53;;TRANSFORMATION-RELATED PROTEIN 53; TRP53',
      infoType: 'DEPENDENT',
    },
    {
      dbname: 'Uniprot/SWISSPROT',
      dbDisplayName: 'UniProtKB/Swiss-Prot',
      primaryId: 'P04637',
      displayId: 'P04637.312',
      description: 'Cellular tumor antigen p53',
      infoType: 'DIRECT',
      infoText: 'Generated via direct',
    },
    {
      dbname: 'Reactome',
      dbDisplayName: 'Reactome',
      primaryId: 'R-HSA-2559586',
      displayId: 'R-HSA-2559586',
      description: 'DNA Damage/Telomere Stress Induced Senescence',
      infoType: 'DEPENDENT',
      infoText: 'Generated via uniprot',
    },
  ];

  it('characterizes Ensembl row order and database grouping across mixed TP53 levels', async () => {
    mockGetXrefsById.mockResolvedValueOnce(tp53Sample);
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      all_levels: true,
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as {
      xrefs: XrefEntry[];
      totalCount: number;
      queriedId: string;
    };
    expect(structured.totalCount).toBe(5);
    expect(structured.xrefs.map((x) => `${x.dbname}:${x.primaryId}`)).toEqual([
      'EntrezGene:7157',
      'HGNC:HGNC:11998',
      'MIM_GENE:191170',
      'Uniprot/SWISSPROT:P04637',
      'Reactome:R-HSA-2559586',
    ]);
    const text = contentText(result);
    const headings = text.match(/^### .+$/gm);
    expect(headings).toEqual([
      '### NCBI gene (formerly Entrezgene) (EntrezGene)',
      '### HGNC Symbol (HGNC)',
      '### MIM gene (MIM_GENE)',
      '### UniProtKB/Swiss-Prot (Uniprot/SWISSPROT)',
      '### Reactome',
    ]);
  });

  it('returns 25 xrefs by default while totalCount stays the true pre-page count on both surfaces', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(30));
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      all_levels: true,
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.xrefs).toHaveLength(25);
    expect(structured.xrefs[0]?.primaryId).toBe('HGNC:1');
    expect(structured.xrefs[24]?.primaryId).toBe('GO:0000025');
    expect(structured.totalCount).toBe(30);
    expect(structured.nextOffset).toBe(25);
    expect(structured).toMatchObject({ truncated: true, shown: 25, cap: 25 });
    expect(structured.notice).toBe(
      'Showing 25 of 30 cross-references from offset 0. Call again with offset 25 (nextOffset) for the next page, raise max_results (at most 5000), or filter by dbname.',
    );

    const text = contentText(result);
    expect(text).toContain('**Total:** 25 of 30');
    expect(text).toContain('**Next offset:** 25');
    expect(text).toContain('GO:0000025');
    expect(text).not.toContain('GO:0000026');
    expect(text).toContain(`> ${structured.notice}`);
  });

  it('returns a result exactly at the page size unchanged — no truncation, no notice, no unused enrich.total', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(25));
    const result = await runToolContract(ensemblGetXrefs, { id: 'ENSG00000141510' });
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.xrefs).toHaveLength(25);
    expect(structured.totalCount).toBe(25);
    expect(structured).not.toHaveProperty('nextOffset');
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBeUndefined();
    const text = contentText(result);
    expect(text).toContain('**Total:** 25\n');
    expect(text).not.toContain('Next offset');

    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(25));
    const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
    const input = ensemblGetXrefs.input.parse({ id: 'ENSG00000141510' });
    await ensemblGetXrefs.handler(input, ctx);
    expect(getEnrichment(ctx)).not.toHaveProperty('total');
  });

  it('walks nextOffset to disjoint, contiguous pages in Ensembl order that union to the full list', async () => {
    const full = [
      ...tp53Sample,
      ...syntheticXrefs(5).map((x, i) => ({ ...x, primaryId: `GO:000900${i + 1}` })),
    ];
    mockGetXrefsById.mockClear();
    const pages: XrefPageSc[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      mockGetXrefsById.mockResolvedValueOnce(full);
      const result = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000141510',
        all_levels: true,
        max_results: 3,
        offset,
      });
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as XrefPageSc;
      pages.push(structured);
      offset = structured.nextOffset;
    }

    expect(pages.map((p) => p.xrefs.length)).toEqual([3, 3, 3, 1]);
    expect(pages.map((p) => p.nextOffset)).toEqual([3, 6, 9, undefined]);
    expect(pages.map((p) => p.truncated)).toEqual([true, true, true, undefined]);
    for (const p of pages) expect(p.totalCount).toBe(10);
    const walked = pages.flatMap((p) => p.xrefs);
    expect(walked).toEqual(full);
    expect(new Set(walked.map((x) => `${x.dbname}:${x.primaryId}`)).size).toBe(10);
    // Final page carries neither truncation nor a continuation notice.
    expect(pages[3]).not.toHaveProperty('notice');
    expect(mockGetXrefsById).toHaveBeenCalledTimes(4);
  });

  it('never forwards max_results or offset upstream and makes one request per page', async () => {
    const http = createFetchMock([
      {
        match: /^https:\/\/rest\.ensembl\.org\/xrefs\/id\//,
        respond: () =>
          Response.json(
            Array.from({ length: 5 }, (_, i) => ({
              dbname: 'GO',
              db_display_name: 'GO',
              primary_id: `GO:000000${i + 1}`,
              display_id: `GO:000000${i + 1}`,
              description: `Term ${i + 1}`,
            })),
          ),
      },
    ]);
    http.install();
    upstream.real = true;
    initEnsemblService({} as AppConfig, createInMemoryStorage());
    try {
      const first = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000141510',
        dbname: 'GO',
        all_levels: true,
        max_results: 2,
        offset: 0,
      });
      const second = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000141510',
        dbname: 'GO',
        all_levels: true,
        max_results: 2,
        offset: (first.structuredContent as XrefPageSc).nextOffset,
      });
      expect(http.calls).toHaveLength(2);
      for (const call of http.calls) {
        const url = new URL(call.request.url);
        expect(url.searchParams.get('external_db')).toBe('GO');
        expect(url.searchParams.get('all_levels')).toBe('1');
        expect(url.searchParams.has('max_results')).toBe(false);
        expect(url.searchParams.has('offset')).toBe(false);
      }
      expect((first.structuredContent as XrefPageSc).xrefs.map((x) => x.primaryId)).toEqual([
        'GO:0000001',
        'GO:0000002',
      ]);
      expect((second.structuredContent as XrefPageSc).xrefs.map((x) => x.primaryId)).toEqual([
        'GO:0000003',
        'GO:0000004',
      ]);
    } finally {
      upstream.real = false;
      http.restore();
    }
  });

  it('returns everything when max_results exceeds the result size', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(7));
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      max_results: 500,
    });
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.xrefs).toHaveLength(7);
    expect(structured.totalCount).toBe(7);
    expect(structured).not.toHaveProperty('nextOffset');
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBeUndefined();
  });

  it('omits filter-by-dbname from next-page notice when dbname is already set', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(30));
    const underCap = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      dbname: 'GO',
      max_results: 10,
    });
    expect((underCap.structuredContent as XrefPageSc).notice).toBe(
      'Showing 10 of 30 cross-references from offset 0. Call again with offset 10 (nextOffset) for the next page, or raise max_results (at most 5000).',
    );

    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(5010));
    const atCap = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      dbname: 'GO',
      max_results: 5000,
    });
    expect((atCap.structuredContent as XrefPageSc).notice).toBe(
      'Showing 5000 of 5010 cross-references from offset 0. Call again with offset 5000 (nextOffset) for the next page.',
    );
  });

  it('returns 5,000 cross-references with a clamp notice and nextOffset for max_results 0 on >5,000 rows', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(5010));
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      all_levels: true,
      max_results: 0,
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.xrefs).toHaveLength(5000);
    expect(structured.xrefs[4999]?.primaryId).toBe('GO:0005000');
    expect(structured.totalCount).toBe(5010);
    expect(structured.nextOffset).toBe(5000);
    expect(structured).toMatchObject({ truncated: true, shown: 5000, cap: 5000 });
    expect(structured.notice).toBe(
      'Requested max_results 0; applied 5000, the most cross-references one page returns. Showing 5000 of 5010 cross-references from offset 0. Call again with offset 5000 (nextOffset) for the next page, or filter by dbname.',
    );
    expect(structured.notice).not.toContain('raise max_results');
    const text = contentText(result);
    expect(text).toContain('**Total:** 5000 of 5010');
    expect(text).toContain('**Next offset:** 5000');
    expect(text).toContain(`> ${structured.notice}`);
    expect(mockCounterAdd).toHaveBeenCalledTimes(1);
    expect(mockCounterAdd).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'ensembl_get_xrefs' });
  });

  it('still emits the clamp notice and counts for max_results 0 when totalCount is within 5,000', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(30));
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      max_results: 0,
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.xrefs).toHaveLength(30);
    expect(structured.totalCount).toBe(30);
    expect(structured).not.toHaveProperty('nextOffset');
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBe(
      'Requested max_results 0; applied 5000, the most cross-references one page returns.',
    );
    expect(contentText(result)).toContain(`> ${structured.notice}`);
    expect(mockCounterAdd).toHaveBeenCalledTimes(1);
    expect(mockCounterAdd).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'ensembl_get_xrefs' });
  });

  it.each([5001, 1e20])(
    'clamps max_results %d to 5,000, logging once and counting the clamp',
    async (maxResults) => {
      mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(5010));
      const result = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000141510',
        max_results: maxResults,
      });
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as XrefPageSc;
      expect(structured.xrefs).toHaveLength(5000);
      expect(structured.nextOffset).toBe(5000);
      expect(structured.cap).toBe(5000);
      const clampNotice = `Requested max_results ${maxResults}; applied 5000, the most cross-references one page returns.`;
      expect(structured.notice).toContain(clampNotice);
      expect(contentText(result)).toContain(clampNotice);
      expect(mockCounterAdd).toHaveBeenCalledTimes(1);
      expect(mockCounterAdd).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'ensembl_get_xrefs' });

      mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(5010));
      const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
      const input = ensemblGetXrefs.input.parse({ id: 'ENSG00000141510', max_results: maxResults });
      await ensemblGetXrefs.handler(input, ctx);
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

  it('neither clamps, logs, nor counts at the cap (5000)', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(5010));
    const ctx = createMockContext({ errors: ensemblGetXrefs.errors });
    const input = ensemblGetXrefs.input.parse({ id: 'ENSG00000141510', max_results: 5000 });
    const result = await ensemblGetXrefs.handler(input, ctx);
    expect(result.xrefs).toHaveLength(5000);
    expect(result.nextOffset).toBe(5000);
    const { notice } = getEnrichment(ctx) as { notice?: string };
    expect(notice).not.toContain('Requested max_results');
    expect(mockCounterAdd).not.toHaveBeenCalled();
    expect((ctx.log as MockContextLogger).calls.some((c) => c.msg.startsWith('Clamped'))).toBe(
      false,
    );
  });

  it('advertises an integer with a minimum and no maximum by default, accepting any finite integer', () => {
    const schema = advertisedMaxResults();
    expect(schema).toEqual({
      type: 'integer',
      minimum: 0,
      default: 25,
      description: expect.stringContaining(
        'Number of cross-references to return, counted from offset. Default 25; 0 returns 5,000 and says so. A value above 5,000 is clamped',
      ),
    });
    expect(
      ensemblGetXrefs.input.safeParse({ id: 'ENSG00000141510', max_results: 1e20 }).success,
    ).toBe(true);
  });

  it.each([30, 31])(
    'reports offset %i past the end of 30 cross-references with pastEndNotice, keeping totalCount',
    async (offset) => {
      mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(30));
      const result = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000141510',
        offset,
      });
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as XrefPageSc;
      expect(structured.xrefs).toEqual([]);
      expect(structured.totalCount).toBe(30);
      expect(structured).not.toHaveProperty('nextOffset');
      expect(structured).not.toHaveProperty('truncated');
      const pastEnd = `No cross-references returned: offset ${offset} is at or past the end of the 30 matching cross-references. Request an offset below 30, or omit offset for the first page.`;
      expect(structured.notice).toBe(pastEnd);
      const text = contentText(result);
      expect(text).toContain('**Total:** 0 of 30');
      expect(text).toContain(
        'No cross-references on this page — 30 cross-references match in total.',
      );
      expect(text).toContain(`> ${pastEnd}`);
      expect(text).not.toContain('No cross-references found.');
    },
  );

  it('keeps the empty-result dbname/all_levels guidance even when offset > 0 on an empty set', async () => {
    mockGetXrefsById.mockResolvedValueOnce([]);
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      dbname: 'NonExistent',
      offset: 5,
    });
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.xrefs).toEqual([]);
    expect(structured.totalCount).toBe(0);
    expect(structured).not.toHaveProperty('nextOffset');
    expect(structured.notice).toContain('No cross-references found for ENSG00000141510');
    expect(structured.notice).toContain('all_levels=true');
    expect(structured.notice).not.toContain('at or past the end');
    const text = contentText(result);
    expect(text).toContain('**Total:** 0\n');
    expect(text).toContain('No cross-references found.');
    expect(text).not.toContain('No cross-references on this page');
  });

  it('composes past-end ahead of clamp into ONE notice on both surfaces', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(30));
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      offset: 30,
      max_results: 9000,
    });
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.notice).toBe(
      'No cross-references returned: offset 30 is at or past the end of the 30 matching cross-references. Request an offset below 30, or omit offset for the first page. Requested max_results 9000; applied 5000, the most cross-references one page returns.',
    );
    expect(structured.notice).not.toContain('Showing');
    expect(contentText(result)).toContain(`> ${structured.notice}`);
  });

  it('composes empty guidance ahead of clamp into ONE notice on both surfaces', async () => {
    mockGetXrefsById.mockResolvedValueOnce([]);
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      max_results: 0,
    });
    const structured = result.structuredContent as XrefPageSc;
    expect(structured.notice).toContain('No cross-references found for ENSG00000141510.');
    const emptyIdx = structured.notice!.indexOf('No cross-references found');
    const clampIdx = structured.notice!.indexOf('Requested max_results 0; applied 5000');
    expect(emptyIdx).toBe(0);
    expect(clampIdx).toBeGreaterThan(emptyIdx);
    expect(contentText(result)).toContain(`> ${structured.notice}`);
  });

  it.each([
    ['max_results', -1, 'too_small'],
    ['max_results', 1.5, 'invalid_type'],
    ['offset', -1, 'too_small'],
    ['offset', 1.5, 'invalid_type'],
  ])('rejects %s=%s as a value error (%s) before any request', async (field, value, issueCode) => {
    mockGetXrefsById.mockClear();
    const result = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      [field]: value,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32602,
        data: { reason: 'invalid_arguments', issues: [{ code: issueCode, path: [field] }] },
      },
    });
    expect(mockGetXrefsById).not.toHaveBeenCalled();
  });
});

describe('ensemblGetXrefs with ENSEMBL_CLAMP_LIMITS=false (issue #68)', () => {
  beforeEach(() => {
    vi.stubEnv('ENSEMBL_CLAMP_LIMITS', 'false');
    loadServerConfig();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    loadServerConfig();
  });

  it('advertises maximum 5000, and drops it again once the switch is back on', () => {
    expect(advertisedMaxResults()).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 5000,
      default: 25,
    });
    vi.unstubAllEnvs();
    loadServerConfig();
    expect(advertisedMaxResults()).not.toHaveProperty('maximum');
  });

  it.each([5001, 1e20])(
    'rejects max_results %d as too_big at the cap, before any request',
    async (maxResults) => {
      mockGetXrefsById.mockClear();
      const result = await runToolContract(ensemblGetXrefs, {
        id: 'ENSG00000141510',
        max_results: maxResults,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32602,
          data: {
            reason: 'invalid_arguments',
            issues: [{ code: 'too_big', path: ['max_results'], maximum: 5000 }],
          },
        },
      });
      expect(mockGetXrefsById).not.toHaveBeenCalled();
      expect(mockCounterAdd).not.toHaveBeenCalled();
    },
  );

  it('serves 5000 without clamping and still clamps 0 to one 5,000-row page', async () => {
    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(5010));
    const atCap = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      max_results: 5000,
    });
    expect(atCap.isError).toBeUndefined();
    expect((atCap.structuredContent as XrefPageSc).xrefs).toHaveLength(5000);
    expect(mockCounterAdd).not.toHaveBeenCalled();

    mockGetXrefsById.mockResolvedValueOnce(syntheticXrefs(5010));
    const zero = await runToolContract(ensemblGetXrefs, {
      id: 'ENSG00000141510',
      max_results: 0,
    });
    expect(zero.isError).toBeUndefined();
    const structured = zero.structuredContent as XrefPageSc;
    expect(structured.xrefs).toHaveLength(5000);
    expect(structured.nextOffset).toBe(5000);
    expect(structured.notice).toContain(
      'Requested max_results 0; applied 5000, the most cross-references one page returns.',
    );
    expect(mockCounterAdd).toHaveBeenCalledTimes(1);
    expect(mockCounterAdd).toHaveBeenCalledWith(1, { 'mcp.tool.name': 'ensembl_get_xrefs' });
  });
});

describe('ensemblGetXrefs wildcard dbname rejection (issue #83)', () => {
  /** Captured live Ensembl REST /xrefs/id/ENSG00000141510 payloads for positive controls. */
  const capturedHgnc = [
    {
      dbname: 'HGNC',
      version: '0',
      synonyms: ['LFS1', 'P53'],
      display_id: 'TP53',
      description: 'tumor protein p53',
      info_text: 'Generated via ensembl_manual',
      primary_id: 'HGNC:11998',
      info_type: 'DIRECT',
      db_display_name: 'HGNC Symbol',
    },
  ];
  const capturedUniprotGn = [
    {
      dbname: 'Uniprot_gn',
      db_display_name: 'UniProtKB Gene Name',
      display_id: 'TP53',
      version: '0',
      info_text: '',
      synonyms: [],
      description: 'tumor protein p53',
      primary_id: 'P04637',
      info_type: 'DEPENDENT',
    },
  ];
  const capturedSwissprot = [
    {
      description: 'Cellular tumor antigen p53 ',
      primary_id: 'P04637',
      display_id: 'P04637.312',
      db_display_name: 'UniProtKB/Swiss-Prot',
      dbname: 'Uniprot/SWISSPROT',
      version: '312',
      synonyms: [],
      info_text: 'Generated via direct',
      info_type: 'DIRECT',
    },
  ];

  async function withRealService(
    respond: (request: Request) => Response,
    run: (http: FetchMockHarness) => Promise<void>,
  ) {
    const http = createFetchMock([
      { match: /^https:\/\/rest\.ensembl\.org\/xrefs\/id\//, respond },
    ]);
    http.install();
    upstream.real = true;
    initEnsemblService({} as AppConfig, createInMemoryStorage());
    try {
      await run(http);
    } finally {
      upstream.real = false;
      http.restore();
    }
  }

  it('counts only identical rows before paging, keeping synonyms and provenance', async () => {
    const base = { ...capturedHgnc[0], synonyms: ['LFS1', 'P[53]*'] };
    const rows = [
      base,
      { ...base, synonyms: ['p53'] },
      base,
      { ...base, info_type: 'PROJECTION' },
      { ...base, linkage_types: ['IDA'] },
      { ...base, linkage_types: ['IEA'] },
      base,
    ];
    await withRealService(
      () => Response.json(rows),
      async () => {
        const query = { id: 'ENSG00000141510', dbname: 'HGNC', max_results: 2 };
        const normal = await runToolContract(ensemblGetXrefs, query);
        expect(normal.structuredContent).toMatchObject({
          totalCount: 7,
          xrefs: [{ synonyms: ['LFS1', 'P[53]*'] }, { synonyms: ['p53'] }],
        });
        const page = (offset: number) =>
          runToolContract(ensemblGetXrefs, { ...query, all_levels: true, offset });
        const first = await page(0);
        expect(first.structuredContent).toMatchObject({
          totalCount: 5,
          nextOffset: 2,
          xrefs: [{ occurrenceCount: 3, synonyms: ['LFS1', 'P[53]*'] }, { synonyms: ['p53'] }],
        });
        const text = readMarkdownText(contentText(first));
        expect(text).toContain('P[53]*');
        expect(text).toContain('3 occurrences');
        const second = await page(2);
        expect(second.structuredContent).toMatchObject({
          totalCount: 5,
          nextOffset: 4,
          xrefs: [{ infoType: 'PROJECTION' }, { linkageTypes: ['IDA'] }],
        });
        expect(JSON.stringify(second.structuredContent)).not.toContain('occurrenceCount');
        expect((await page(4)).structuredContent).toMatchObject({
          totalCount: 5,
          xrefs: [{ linkageTypes: ['IEA'] }],
        });
        expect((await page(5)).structuredContent).toMatchObject({ totalCount: 5, xrefs: [] });
      },
    );
  });

  it('characterizes the tools/list dbname schema as an unconstrained optional string', () => {
    const schema = ensemblGetXrefs.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, Record<string, unknown>>; required?: string[] };
    expect(schema.properties.dbname).toMatchObject({ type: 'string' });
    expect(schema.properties.dbname).not.toHaveProperty('pattern');
    expect(schema.properties.dbname).not.toHaveProperty('minLength');
    expect(schema.required ?? []).not.toContain('dbname');
  });

  it('describes dbname as one specific external database without % wildcards', () => {
    expect(ensemblGetXrefs.input.shape.dbname.description).toContain('%');
  });

  it.each([
    ['%', false],
    [' % ', false],
    ['%gene%', false],
    ['RefSeq%', false],
    ['RefSeq%', true],
  ])(
    'rejects wildcard dbname %j (all_levels=%s) as invalid_dbname before any upstream request',
    async (dbname, all_levels) => {
      await withRealService(
        () => Response.json(capturedHgnc),
        async (http) => {
          const result = await runToolContract(ensemblGetXrefs, {
            id: 'ENSG00000141510',
            dbname,
            all_levels,
          });
          expect(http.calls).toHaveLength(0);
          expect(result.isError).toBe(true);
          const declared = ensemblGetXrefs.errors?.find((e) => e.reason === 'invalid_dbname');
          expect(declared).toBeDefined();
          expect(declared!.code).toBe(JsonRpcErrorCode.ValidationError);
          expect(declared!.recovery).toContain('dbname');
          expect(declared!.recovery).toContain('HGNC');
          expect(declared!.recovery).toMatch(/omit dbname/i);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              data: {
                reason: 'invalid_dbname',
                recovery: { hint: declared!.recovery },
              },
            },
          });
          const text = contentText(result);
          expect(text).toContain(`Recovery: ${declared!.recovery}`);
          expect(text).toContain('(reason invalid_dbname)');
        },
      );
    },
  );

  it('rejects a wildcard passed via the dbName case-style alias before any upstream request', async () => {
    await withRealService(
      () => Response.json(capturedHgnc),
      async (http) => {
        const result = await runToolContract(ensemblGetXrefs, {
          id: 'ENSG00000141510',
          dbName: '%gene%',
        } as never);
        expect(http.calls).toHaveLength(0);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'invalid_dbname' },
          },
        });
      },
    );
  });

  it.each([
    ['Uniprot_gn', false, capturedUniprotGn, 'P04637'],
    ['Uniprot/SWISSPROT', true, capturedSwissprot, 'P04637'],
    ['hgnc', false, capturedHgnc, 'HGNC:11998'],
    ['Broad Institute', false, [], undefined],
  ])(
    'passes non-wildcard dbname %j (all_levels=%s) through unchanged',
    async (dbname, all_levels, payload, expectedPrimaryId) => {
      await withRealService(
        () => Response.json(payload),
        async (http) => {
          const result = await runToolContract(ensemblGetXrefs, {
            id: 'ENSG00000141510',
            dbname,
            all_levels,
          });
          expect(result.isError).toBeUndefined();
          // One xrefs request; an empty answer adds one database-list read (issue #95).
          expect(http.calls).toHaveLength(payload.length ? 1 : 2);
          const url = new URL(http.calls[0]!.request.url);
          expect(url.searchParams.get('external_db')).toBe(dbname);
          expect(url.searchParams.get('all_levels')).toBe(all_levels ? '1' : null);
          const structured = result.structuredContent as XrefPageSc;
          expect(structured.totalCount).toBe(payload.length);
          if (expectedPrimaryId) {
            expect(structured.xrefs[0]?.primaryId).toBe(expectedPrimaryId);
            expect(contentText(result)).toContain(expectedPrimaryId);
          } else {
            expect(structured.xrefs).toEqual([]);
            expect(structured.notice).toContain(`dbname filter "${dbname}"`);
            expect(contentText(result)).toContain(`> ${structured.notice}`);
          }
        },
      );
    },
  );

  it.each(['', '   '])(
    'treats blank/whitespace dbname %j as omitted and sends no external_db param',
    async (dbname) => {
      await withRealService(
        () => Response.json(capturedHgnc),
        async (http) => {
          const result = await runToolContract(ensemblGetXrefs, {
            id: 'ENSG00000141510',
            dbname,
          });
          expect(result.isError).toBeUndefined();
          expect(http.calls).toHaveLength(1);
          expect(new URL(http.calls[0]!.request.url).searchParams.has('external_db')).toBe(false);
          expect((result.structuredContent as XrefPageSc).totalCount).toBe(1);
        },
      );
    },
  );
});
