/**
 * @fileoverview Tool to retrieve cross-database references for Ensembl genes and features.
 * @module mcp-server/tools/definitions/get-xrefs
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { retiredIdData, retiredIdMessage, retiredIdOf } from '@/mcp-server/retired-id.js';
import {
  applyPageCap,
  cappedMaxResultsSchema,
  PAGE_CAP,
  pageOf,
  pastEndNotice,
} from '@/mcp-server/tools/paging.js';
import { renderHeading } from '@/mcp-server/tools/render-heading.js';
import { getEnsemblService } from '@/services/ensembl/ensembl-service.js';
import type { ExternalDbMatch } from '@/services/ensembl/types.js';

const XrefEntrySchema = z.object({
  synonyms: z
    .array(z.string())
    .optional()
    .describe('Alternative names in source order, omitted when none are listed.'),
  occurrenceCount: z
    .number()
    .int()
    .optional()
    .describe(
      'Number of identical rows in the all_levels response, only when repeated. Ensembl does not identify the owning objects.',
    ),
  dbname: z
    .string()
    .optional()
    .describe(
      'Database name in Ensembl internal format (e.g. HGNC, Uniprot_gn, Uniprot/SWISSPROT, EntrezGene, MIM_GENE, RefSeq_mRNA).',
    ),
  dbDisplayName: z.string().optional().describe('Human-readable database display name.'),
  primaryId: z
    .string()
    .optional()
    .describe(
      'Primary identifier in the external database (e.g. HGNC:1101 for BRCA2 in HGNC, ' +
        'P51587 for BRCA2 in UniProt).',
    ),
  displayId: z
    .string()
    .optional()
    .describe('Display identifier — often the same as primaryId but may be a formatted accession.'),
  description: z.string().optional().describe('Description of the cross-reference entry.'),
  infoType: z
    .string()
    .optional()
    .describe(
      'How Ensembl assigned the reference, e.g. DIRECT (from the external database), DEPENDENT (derived from another reference), PROJECTION (projected from an ortholog), SEQUENCE_MATCH, CHECKSUM.',
    ),
  infoText: z
    .string()
    .optional()
    .describe(
      'Detail Ensembl records for the assignment: its source (e.g. UniProt, GO_Central) or, for a projection, the ortholog it came from. Omitted when blank.',
    ),
  linkageTypes: z
    .array(z.string())
    .optional()
    .describe(
      'Evidence codes supporting the reference — GO evidence codes on GO terms (e.g. IDA experimental, IEA electronic, ISS sequence similarity). Omitted when Ensembl lists none.',
    ),
});

/**
 * The empty-result notice for a dbname filter, by how it compares with Ensembl's external
 * database names; `match` is undefined when that list could not be read.
 */
function dbnameEmptyNotice(
  id: string,
  dbname: string,
  match: ExternalDbMatch | undefined,
  remedy: string,
): string {
  const lead = `No cross-references found for ${id} with dbname filter "${dbname}"`;
  const notName = 'it is not an Ensembl external database name';
  switch (match?.kind) {
    case undefined:
      return `${lead}. ${remedy}`;
    case 'exact':
      return `${lead}: ${match.name} is an Ensembl external database, but ${id} has no reference in it within this scope. ${remedy}`;
    case 'mapped':
      return `${lead}, which matched the Ensembl external database ${match.name}: ${id} has no reference in it within this scope. ${remedy}`;
    case 'ambiguous':
      return `${lead}: ${notName}, and it matches ${match.names.length} of them by name or display name: ${match.names.join(', ')}. Retry with one of them as dbname.`;
    case 'unknown': {
      const { containing, containingCount } = match;
      if (containing.length === 0)
        return `${lead}: ${notName}, and no name contains it. Omit dbname to return every database within this scope.`;
      const listed =
        containingCount > containing.length
          ? `${containingCount} names contain it; the first ${containing.length}`
          : 'Names containing it';
      return `${lead}: ${notName}. ${listed}: ${containing.join(', ')}. Retry with one of them as dbname, or omit dbname to return every database within this scope.`;
    }
  }
}

export const ensemblGetXrefs = tool('ensembl_get_xrefs', {
  title: 'Get Cross-Database References',
  description:
    "Retrieve cross-database references for a gene or feature — HGNC, UniProt, EntrezGene, OMIM, RefSeq, Reactome, and others. Returns each xref with its database name, primary ID, display ID, and description, plus how Ensembl assigned it (infoType, infoText) and its evidence codes (linkageTypes, such as GO evidence codes) when supplied. For gene aliases, check nomenclature or gene database rows (HGNC, MGI, ZFIN_ID) for synonyms. By default only the requested object level is queried; all_levels=true includes transcript and translation references for a gene and collapses identical rows before paging, with occurrenceCount on repeats. The dbname filter narrows this scope. IDs returned here chain onward: a Uniprot/SWISSPROT accession to UniProt (protein function) and PubChem (bioassays against the protein), MIM_GENE to OMIM (disease), Reactome_gene and Reactome to Reactome (pathways), and PDB to structure sources. Requires an Ensembl stable ID — use ensembl_lookup_gene to get the ENSG… ID first. Common dbname values: HGNC, Uniprot_gn, Uniprot/SWISSPROT (reviewed UniProt accession, held on the translation: use all_levels=true from a gene or transcript), EntrezGene, MIM_GENE, RefSeq_mRNA, RefSeq_peptide, Reactome_gene (gene pathways), Reactome (translation pathways), GO (Gene Ontology), ChEMBL. Cross-references keep Ensembl's own order (gene-level entries first, then transcript and translation entries) and are returned max_results at a time (default 25, at most 5,000 per page); totalCount reports every match, and when more follow, nextOffset is the offset for the next page.",
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    id: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Ensembl stable gene (ENSG…), transcript (ENST…), or translation (ENSP…) ID. A version suffix on an ENS… or LRG ID (ENSG00000139618.17, LRG_1t1.1) is dropped before the request. Use ensembl_lookup_gene to get the stable ID from a gene symbol. References default to this object level; all_levels=true includes child objects.',
      ),
    dbname: z
      .string()
      .optional()
      .describe(
        "Filter to one specific external database by its Ensembl internal name (no % wildcards). Examples: HGNC (HGNC gene ID), Uniprot_gn (UniProt gene name), Uniprot/SWISSPROT (reviewed UniProt accession, on the translation), EntrezGene (NCBI Gene ID), MIM_GENE (OMIM disease gene), RefSeq_mRNA (NCBI RefSeq transcript), Reactome_gene (gene pathways), Reactome (translation pathways), GO (Gene Ontology terms). Transcript/translation references may require all_levels=true or the specific feature ID. Omit to return every database within the selected scope. When a filter matches nothing, it is checked against Ensembl's external database list: an internal name, in any case, is confirmed to exist; a display name or other spelling of exactly one internal name (UniProtKB/Swiss-Prot) is queried as that name; and the notice says which, or lists the candidate names.",
      ),
    all_levels: z
      .boolean()
      .default(false)
      .describe(
        'Include child references (transcripts and translations for a gene). Identical rows count once with occurrenceCount on repeats. Default false queries only the requested object level, independently of dbname.',
      ),
    max_results: cappedMaxResultsSchema('cross-references'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "0-based position in Ensembl's cross-reference order where the returned page starts. Default 0. Pass nextOffset from a previous response to fetch the following page; an offset at or past totalCount returns no cross-references.",
      ),
  }),
  output: z.object({
    xrefs: z
      .array(
        XrefEntrySchema.describe(
          'A single cross-database reference entry with database name, primary ID, and description.',
        ),
      )
      .describe(
        "One page of cross-database references for the queried Ensembl ID, in Ensembl's order: at most max_results entries starting at offset.",
      ),
    totalCount: z
      .number()
      .describe(
        'Total number of matching cross-references after collapsing exact repeats for all_levels=true and before offset and max_results. Exceeds the returned xrefs count when the list was paged.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset of the first cross-reference after this page — pass it as offset to fetch the next page. Present only when more cross-references follow.',
      ),
    queriedId: z
      .string()
      .describe('The Ensembl stable ID as submitted, including any version suffix.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance about the result set: empty, offset past the end, max_results clamped, or more cross-references following.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more cross-references follow this page; pass nextOffset as offset to continue.',
      ),
    shown: z.number().optional().describe('Number of cross-references returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe('The max_results value applied to this page, after any clamp to 5,000.'),
  },

  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: "The Ensembl stable ID was not found. An empty cross-reference list remains successful. For an ID Ensembl retired, the message and data.retired name the last release that held it, its last version, and the replacements Ensembl's archive records; data.retired also names its object type.",
      recovery:
        'Use ensembl_lookup_gene to verify the stable ID is current and valid. A version suffix is already dropped from an ENS… or LRG ID, so an ID still not found is mistyped or retired.',
    },
    {
      reason: 'invalid_dbname',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The dbname filter contains a % wildcard instead of one specific external database name.',
      recovery:
        'Pass one Ensembl external database name in dbname (e.g. HGNC, Uniprot/SWISSPROT), without % wildcards, or omit dbname to return every database in scope.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('Getting xrefs', {
      id: input.id,
      dbname: input.dbname,
      allLevels: input.all_levels,
      maxResults: input.max_results,
      offset: input.offset,
    });
    const dbname = input.dbname?.trim() || undefined;
    if (dbname?.includes('%')) {
      throw ctx.fail(
        'invalid_dbname',
        `dbname "${dbname}" contains a "%" wildcard; pass one specific Ensembl external database name.`,
      );
    }
    const service = getEnsemblService();

    const query = (db: string | undefined) =>
      service.getXrefsById(input.id.trim(), db, ctx, input.all_levels).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found/i.test(msg)) {
          const retired = retiredIdOf(err);
          throw retired
            ? ctx.fail('not_found', retiredIdMessage(input.id, retired), retiredIdData(retired))
            : ctx.fail('not_found', `ID "${input.id}" not found in Ensembl.`);
        }
        throw err;
      });
    let xrefs = await query(dbname);

    // Ensembl matches dbname only against its internal names, ignoring case, and answers any
    // other string with an empty list. Only then is dbname checked against Ensembl's list.
    const match =
      dbname && xrefs.length === 0 ? await service.matchExternalDb(dbname, ctx) : undefined;
    if (match?.kind === 'mapped') xrefs = await query(match.name);

    if (input.all_levels) {
      // normalizeXref emits fields in a fixed order. Keep evidence and synonym order in the key.
      const distinct = new Map<string, (typeof xrefs)[number]>();
      for (const row of xrefs) {
        const key = JSON.stringify(row);
        const first = distinct.get(key);
        if (first) first.occurrenceCount = (first.occurrenceCount ?? 1) + 1;
        else distinct.set(key, { ...row });
      }
      xrefs = [...distinct.values()];
    }

    // 0 or a value above the cap asks for as many cross-references as one page holds.
    // Strict mode rejects a value above the cap at the schema, so only 0 is clamped there.
    const { limit, clampNotice } = applyPageCap(
      input.max_results,
      'ensembl_get_xrefs',
      'cross-references',
      ctx.log,
    );

    // Ensembl returns the full xref list in a repeatable order (gene-level entries first,
    // then transcript and translation entries) with no upstream paging, so every page
    // re-reads and slices it while totalCount stays the true pre-page count.
    const totalCount = xrefs.length;
    const { page, nextOffset } = pageOf(xrefs, input.offset, limit);

    // ctx.enrich.notice is last-wins, so every applicable fragment composes into ONE string.
    const fragments: string[] = [];
    if (totalCount === 0) {
      // Name the dbname filter only when the request carried one.
      const remedy = input.all_levels
        ? `Try a more specific feature ID${dbname ? ' or remove the dbname filter within this scope' : ''}.`
        : `Try all_levels=true to include child-object references, or a more specific feature ID.${dbname ? ' Remove the dbname filter to see other databases within this scope.' : ''}`;
      fragments.push(
        dbname
          ? dbnameEmptyNotice(input.id, dbname, match, remedy)
          : `No cross-references found for ${input.id}. ${remedy}`,
      );
    } else if (match?.kind === 'mapped') {
      fragments.push(
        `dbname "${dbname}" is not an Ensembl external database name; it matched ${match.name}, whose cross-references are returned.`,
      );
    }
    if (totalCount > 0 && input.offset >= totalCount) {
      fragments.push(pastEndNotice('cross-references', input.offset, totalCount));
    }
    if (clampNotice) {
      fragments.push(clampNotice);
    }
    if (nextOffset !== undefined) {
      const routes = [
        `offset ${nextOffset} (nextOffset) for the next page`,
        ...(limit < PAGE_CAP ? [`raise max_results (at most ${PAGE_CAP})`] : []),
        ...(!dbname ? ['filter by dbname'] : []),
      ];
      const tail =
        routes.length === 1
          ? routes[0]
          : routes.length === 2
            ? `${routes[0]}, or ${routes[1]}`
            : `${routes[0]}, ${routes[1]}, or ${routes[2]}`;
      fragments.push(
        `Showing ${page.length} of ${totalCount} cross-references from offset ${input.offset}. Call again with ${tail}.`,
      );
    }
    if (fragments.length > 0) {
      const guidance = fragments.join(' ');
      if (nextOffset !== undefined) {
        ctx.enrich.truncated({ shown: page.length, cap: limit, guidance });
      } else {
        ctx.enrich.notice(guidance);
      }
    }

    return {
      xrefs: page,
      totalCount,
      ...(nextOffset !== undefined && { nextOffset }),
      queriedId: input.id,
    };
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(renderHeading(2, `Cross-References for ${result.queriedId}`));
    const shown = result.xrefs.length;
    const totalLabel =
      result.totalCount > shown ? `${shown} of ${result.totalCount}` : `${result.totalCount}`;
    lines.push(`**Total:** ${totalLabel}`);
    if (result.nextOffset !== undefined) lines.push(`**Next offset:** ${result.nextOffset}`);
    lines.push('');

    if (result.xrefs.length === 0) {
      lines.push(
        result.totalCount === 0
          ? 'No cross-references found.'
          : `No cross-references on this page — ${result.totalCount} cross-references match in total.`,
      );
      return [{ type: 'text', text: lines.join('\n') }];
    }

    /**
     * Group by database and display name, in first-appearance order: one dbname can carry
     * several display names (GO rows are `GO` or `Projected GO`), each its own heading.
     */
    const groups = new Map<string, typeof result.xrefs>();
    for (const x of result.xrefs) {
      const key = JSON.stringify([x.dbname, x.dbDisplayName]);
      const entries = groups.get(key);
      if (entries) entries.push(x);
      else groups.set(key, [x]);
    }

    for (const entries of groups.values()) {
      const db = entries[0]?.dbname ?? 'Unknown';
      const displayName = entries[0]?.dbDisplayName;
      lines.push(
        renderHeading(
          3,
          `${displayName ?? db}${displayName && displayName !== db ? ` (${db})` : ''}`,
        ),
      );
      for (const x of entries) {
        let line = `- **${escapeMarkdownInline(x.primaryId ?? x.displayId ?? 'unknown')}**`;
        if (x.displayId && x.displayId !== x.primaryId)
          line += ` (${escapeMarkdownInline(x.displayId)})`;
        if (x.description) line += `: ${escapeMarkdownInline(x.description)}`;
        const provenance = [
          x.infoType && escapeMarkdownInline(x.infoType),
          x.infoText && escapeMarkdownInline(x.infoText),
          x.linkageTypes && `evidence ${x.linkageTypes.map(escapeMarkdownInline).join(', ')}`,
        ].filter(Boolean);
        if (provenance.length) line += ` [${provenance.join('; ')}]`;
        if (x.synonyms) line += ` | Synonyms: ${x.synonyms.map(escapeMarkdownInline).join(', ')}`;
        if (x.occurrenceCount) line += ` | ${x.occurrenceCount} occurrences`;
        lines.push(line);
      }
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
