/**
 * @fileoverview Tool to find orthologs and paralogs of a gene across species.
 * @module mcp-server/tools/definitions/get-homology
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { retiredIdData, retiredIdMessage, retiredIdOf } from '@/mcp-server/retired-id.js';
import { parseSymbol } from '@/mcp-server/tools/normalize-punctuation.js';
import { pageOf, pastEndNotice } from '@/mcp-server/tools/paging.js';
import { renderHeading } from '@/mcp-server/tools/render-heading.js';
import { getEnsemblService } from '@/services/ensembl/ensembl-service.js';
import { UNKNOWN_SPECIES } from '@/services/ensembl/error-patterns.js';
import type { HomologyEntry, HomologyResult } from '@/services/ensembl/types.js';

const HOMOLOGY_TYPES = ['orthologues', 'paralogues', 'all'] as const;

/**
 * The types Ensembl assigns to paralogues, genes related by duplication. Homoeologues
 * (`homoeolog_*`, a polyploid genome's sub-genome copies) diverged by speciation, as orthologues
 * did, so they are not ranked; neither is a row with any other type or none.
 */
const PARALOGUE_TYPES: ReadonlySet<string> = new Set([
  'within_species_paralog',
  'other_paralog',
  'gene_split',
]);

const isParalogue = (h: HomologyEntry) => h.type !== undefined && PARALOGUE_TYPES.has(h.type);

/**
 * How a stable ID of another object type than a gene leads to the gene ID this tool takes,
 * for a retired ID's replacement; undefined for a gene.
 */
function toGeneId(id: string, objectType: string): string | undefined {
  switch (objectType) {
    case 'Gene':
      return undefined;
    case 'Transcript':
      return `This tool takes a gene ID: look ${id} up with ensembl_lookup_gene and pass its parentGeneId as id.`;
    case 'Translation':
      return `This tool takes a gene ID: ensembl_lookup_gene with id ${id} names its parent transcript, whose own lookup names the gene as parentGeneId; pass that as id.`;
    default:
      return 'This tool takes a gene ID: look the gene up by symbol with ensembl_lookup_gene and pass its id.';
  }
}

/** Higher percId first; a row without one after every row with one. */
function byPercIdDescending(a: HomologyEntry, b: HomologyEntry): number {
  return (
    Number(a.percId === undefined) - Number(b.percId === undefined) ||
    (b.percId ?? 0) - (a.percId ?? 0)
  );
}

/**
 * Ranks paralogue rows by the percId each row shows, with a stable sort so ties keep
 * Ensembl's order. Ensembl's own paralogue order follows no similarity (EGFR's ERBB2, ERBB4,
 * and ERBB3 sit in the 30s and 40s of 53). Ranked rows fill only the positions paralogue rows
 * held, so every other row keeps Ensembl's order and position under type=all.
 */
function rankParalogues(homologs: readonly HomologyEntry[]): HomologyEntry[] {
  const ranked = homologs.filter(isParalogue).sort(byPercIdDescending);
  let next = 0;
  // `ranked` holds exactly one row per paralogue position, consumed in order.
  return homologs.map((h) => (isParalogue(h) ? (ranked[next++] as HomologyEntry) : h));
}

const HomologyEntrySchema = z.object({
  targetId: z.string().describe('Ensembl stable ID of the homologous gene in the target species.'),
  targetSymbol: z
    .string()
    .optional()
    .describe('Target gene display name, when a bounded secondary lookup resolves it.'),
  targetProteinId: z
    .string()
    .optional()
    .describe('Target translation stable ID. Pass to ensembl_get_sequence with type="protein".'),
  targetSpecies: z
    .string()
    .optional()
    .describe('Target species in Ensembl internal format (e.g. mus_musculus).'),
  type: z
    .string()
    .optional()
    .describe(
      'Homology type Ensembl assigns: ortholog_one2one, ortholog_one2many, or ortholog_many2many for an orthologue; within_species_paralog, other_paralog, or gene_split (two fragments of one predicted gene) for a paralogue; homoeolog_one2one, homoeolog_one2many, or homoeolog_many2many for a homoeologue (a copy in another sub-genome of a polyploid genome such as wheat, returned only with type=all).',
    ),
  percId: z
    .number()
    .optional()
    .describe(
      "Percent identity over the target protein's length (0-100): identical positions divided by the target protein's length. The query-side value differs when the two proteins differ in length.",
    ),
  percPos: z
    .number()
    .optional()
    .describe(
      "Percent positive positions over the target protein's length (0-100): identical residues plus conservative substitutions, divided by the target protein's length.",
    ),
  taxonomyLevel: z
    .string()
    .optional()
    .describe(
      'Last common ancestor taxonomic level for this homology relationship ' +
        '(e.g. Amniota, Vertebrata, Bilateria).',
    ),
});

export const ensemblGetHomology = tool('ensembl_get_homology', {
  title: 'Get Gene Homologs',
  description: `Find orthologs and/or paralogs of a gene across species. Returns each homolog's stable ID, species, homology type (ortholog_one2one, ortholog_one2many, or ortholog_many2many; within_species_paralog, other_paralog, or gene_split; and, in polyploid genomes with type=all, homoeolog_one2one, homoeolog_one2many, or homoeolog_many2many), percId and percPos (percent identical and positive positions, over the target protein's length), and taxonomy level. Provide either symbol + species or a stable gene ID. Filter by one or more target names or positive NCBI taxon IDs (including clades), or omit target_species for all available homologs. Rejected targets appear in notice when others succeed. Paralogues are ranked by percId, highest first (rows without one last; ties keep Ensembl's order), and orthologues keep Ensembl's order, which starts near the source species but is not a relatedness ranking. With type=all, paralogue rows are ranked among themselves and every other row, orthologue or homoeologue, keeps its position. Homologs are returned max_results at a time (default 25); totalCount reports every homolog, and when more follow, nextOffset is the offset for the next page. A target_species outside the comparison Ensembl runs for the source species is answered from Ensembl's pan-taxonomic comparison when that comparison holds both species. Includes targetProteinId when available for ensembl_get_sequence with type="protein". targetSymbol is best-effort: a secondary gene lookup shares ten seconds across the returned rows and the remaining call deadline; missing names never remove homologs.`,
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    symbol: z
      .string()
      .optional()
      .describe(
        'Gene symbol in the source species (e.g. BRCA2, TP53). Pasted dashes, minus signs and curly apostrophes are accepted. Use ASCII otherwise (PPARgamma). Species defaults to homo_sapiens; set species for other organisms. An ambiguous symbol matching several genes fails with ambiguous_symbol listing the candidate IDs so you can retry with id. Cannot be combined with id.',
      ),
    id: z
      .string()
      .optional()
      .describe(
        'Ensembl stable gene ID (e.g. ENSG00000139618). ' +
          'A version suffix (ENSG00000139618.17) is accepted and dropped before the query. ' +
          'Use ensembl_lookup_gene to get the stable ID from a symbol. ' +
          'Cannot be combined with symbol.',
      ),
    species: z
      .string()
      .trim()
      .min(1)
      .default('homo_sapiens')
      .describe(
        'Source species in Ensembl internal format (default homo_sapiens). On a gene ID miss, a lookup confirming a different species triggers one retry there. Use ensembl_list_species with nameContains to find valid names.',
      ),
    target_species: z
      .union([
        z.string().describe('A species name, alias or positive NCBI taxon ID.'),
        z
          .array(z.string().describe('A target name, alias or positive NCBI taxon ID.'))
          .max(100)
          .describe('Targets to compare together.'),
      ])
      .optional()
      .describe(
        'One string or up to 100 strings. Use Ensembl names, unambiguous aliases or positive decimal NCBI taxon IDs (e.g. ["Mouse", "10116", "danio_rerio"] or "40674" for mammals). Clades stay within the source comparison. Blanks and duplicates are ignored. Omit or send an empty selection for all targets.',
      ),
    type: z
      .enum(HOMOLOGY_TYPES)
      .default('orthologues')
      .describe(
        'Type of homologs to return. ' +
          'orthologues: genes related by speciation (cross-species equivalents). ' +
          'paralogues: genes related by duplication (within or across species). ' +
          'all: orthologs and paralogs, plus homoeologs (copies in the other sub-genomes) for a polyploid genome such as wheat.',
      ),
    max_results: z
      .number()
      .int()
      .min(0)
      .default(25)
      .describe(
        'Maximum number of homologs to return, counted from offset. Default 25. Broad orthology queries (e.g. BRCA2 across all species) can return 150+ homologs. Set to 0 to return every homolog from offset to the end, uncapped. totalCount always reports the full number available before offset and this cap.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "0-based position where the returned page starts. Paralogues are ranked by percId, highest first, and orthologues keep Ensembl's order, as do homoeologues; the order is the same on every call. Default 0. Pass nextOffset from a previous response to fetch the following page; an offset at or past totalCount returns no homologs.",
      ),
  }),
  output: z.object({
    homologs: z
      .array(
        HomologyEntrySchema.describe(
          'A single homologous gene with its stable ID, species, homology type, and sequence identity metrics.',
        ),
      )
      .describe(
        "Homologous genes for the query gene: at most max_results entries starting at offset. Paralogues are ranked by percId, highest first; orthologues keep Ensembl's order, as do homoeologues.",
      ),
    totalCount: z
      .number()
      .describe(
        'Total number of homologs available before offset and the max_results cap. Exceeds the returned homologs count when the list was paged.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset of the first homolog after this page — pass it as offset to fetch the next page. Present only when more homologs follow.',
      ),
    queryId: z.string().describe('The resolved Ensembl gene ID used for the homology query.'),
    querySpecies: z.string().describe('The source species used for the query.'),
    queryType: z.string().describe('The homology type queried (orthologues, paralogues, or all).'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Source species corrections, pan-taxonomic comparisons, rejected targets, compared species with no hits, incomplete species or symbol lookups, and paging guidance.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when more homologs follow this page; request nextOffset to continue.'),
    shown: z.number().optional().describe('Number of homologs returned on this page.'),
    cap: z.number().optional().describe('The max_results limit applied to this page.'),
  },

  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: "The gene symbol or stable ID was not found in Ensembl for the source species. For an ID Ensembl retired, the message and data.retired name the last release that held it, its last version, and the replacements Ensembl's archive records; data.retired also names its object type, and for an ID other than a gene the recovery says how its replacement leads to a gene ID.",
      recovery:
        'Verify the symbol spelling or use ensembl_lookup_gene to get the stable ID first. ' +
        'Confirm the species with ensembl_list_species, setting nameContains to a genus or common name.',
    },
    {
      reason: 'invalid_species',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Ensembl did not recognize the source species or no valid target_species remained.',
      recovery:
        'Find internal names with ensembl_list_species, setting nameContains to a genus or common name and division for non-vertebrates. For target_species you can also pass a positive NCBI taxon ID as a string.',
    },
    {
      reason: 'ambiguous_symbol',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The gene symbol matched several source genes in Ensembl and does not match a current gene name in that species.',
      recovery:
        'Pick the intended gene from the listed candidates and retry ensembl_get_homology with id set to its Ensembl gene stable ID.',
      thrownBy: 'service',
    },
    {
      reason: 'target_not_compared',
      code: JsonRpcErrorCode.ValidationError,
      when: "Both species are valid, but target_species is outside the comparison Ensembl runs for the source species, and Ensembl's pan-taxonomic comparison does not hold both species or its species list could not be read.",
      recovery:
        "Omit target_species with max_results=0 to list every species this gene's homologs reach, then query from its ortholog in a species the comparison holds. Or query the other way, from a target_species gene (resolve it with ensembl_lookup_gene) with target_species set to the source species; Ensembl answers that when the target's own comparison includes the source. When the message says the species list could not be read, repeat the call.",
      thrownBy: 'service',
    },
    {
      reason: 'no_input',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither symbol nor id was provided.',
      recovery: 'Provide either symbol (with species) or a stable Ensembl gene ID.',
    },
    {
      reason: 'conflicting_input',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both symbol and id were provided.',
      recovery:
        'Provide exactly one: a gene symbol (with optional species) or a stable Ensembl gene ID.',
    },
  ],

  async handler(input, ctx) {
    const targets = [
      ...new Set(
        [input.target_species ?? []]
          .flat()
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ];
    const targetSpecies = targets.length > 1 ? targets : targets[0];
    ctx.log.info('Getting homologs', {
      symbol: input.symbol,
      id: input.id,
      species: input.species,
      targetSpecies,
      type: input.type,
      offset: input.offset,
      maxResults: input.max_results,
    });
    const service = getEnsemblService();

    if (!input.symbol?.trim() && !input.id?.trim()) {
      throw ctx.fail('no_input', 'Provide either symbol (with species) or a stable gene ID.');
    }
    if (input.id?.trim() && input.symbol?.trim()) {
      throw ctx.fail(
        'conflicting_input',
        'Provide either symbol or id, not both — they may resolve to different genes.',
      );
    }

    const idTrimmed = input.id?.trim();
    const symbolTrimmed = input.symbol?.trim();
    let queryId: string;
    let querySpecies = input.species;
    let homologs: HomologyEntry[];
    let details: HomologyResult;

    /** Ensembl quotes the one name it rejected, source or target species. */
    const failOnUnknownSpecies = (msg: string) => {
      if (!UNKNOWN_SPECIES.test(msg)) return;
      const [field, name] =
        typeof targetSpecies === 'string' &&
        !msg.includes(`'${input.species}'`) &&
        msg.includes(`'${targetSpecies}'`)
          ? ['target_species', targetSpecies]
          : ['species', input.species];
      throw ctx.fail('invalid_species', `${field} "${name}" not recognized by Ensembl.`);
    };

    if (idTrimmed) {
      const result = await service
        .getHomologyById(idTrimmed, input.species, input.type, targetSpecies, ctx)
        .catch((err: unknown) => {
          const retired = retiredIdOf(err);
          if (retired) {
            throw ctx.fail(
              'not_found',
              retiredIdMessage(idTrimmed, retired),
              retiredIdData(retired, toGeneId),
            );
          }
          if (err instanceof McpError && err.data?.reason) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          if (/not found|no valid lookup|page not found/i.test(msg)) {
            throw ctx.fail('not_found', `Gene ID "${idTrimmed}" not found in ${input.species}.`);
          }
          throw err;
        });
      details = result;
      homologs = result.homologs;
      querySpecies = result.correctedSpecies ?? input.species;
      // The unversioned stable ID Ensembl answered for; the submitted ID only if it named none.
      queryId = result.resolvedQueryId ?? idTrimmed;
    } else {
      const submittedSymbol = symbolTrimmed ?? '';
      const parsed = parseSymbol(submittedSymbol);
      if ('error' in parsed) {
        throw ctx.fail('not_found', parsed.error, { recovery: { hint: parsed.recovery } });
      }
      const result = await service
        .getHomologyBySymbol(parsed.symbol, input.species, input.type, targetSpecies, ctx)
        .catch((err: unknown) => {
          if (err instanceof McpError && err.data?.reason) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          failOnUnknownSpecies(msg);
          // Ensembl returns {"error":"<species_name>"} for invalid gene symbols in homology endpoint
          if (/not found|no valid lookup/i.test(msg) || msg === input.species) {
            throw ctx.fail(
              'not_found',
              `Gene symbol "${submittedSymbol}" not found in ${input.species}.`,
            );
          }
          throw err;
        });
      details = result;
      homologs = result.homologs;
      // Surface the resolved Ensembl stable gene ID rather than echoing the symbol (#6);
      // fall back to the submitted symbol only when the response carried no data entry.
      queryId = result.resolvedQueryId ?? submittedSymbol;
    }

    // Ensembl returns the full homolog set, in the same order on every call, and has no paging
    // of its own; pages are slices of that set once its paralogue rows are ranked by percId.
    const ordered = rankParalogues(homologs);
    const totalCount = ordered.length;
    const { page, nextOffset } = pageOf(ordered, input.offset, input.max_results || totalCount);
    const names = await service.getHomologyTargetSymbols(
      page.map((h) => h.targetId),
      ctx,
    );
    const enriched = page.map((h) => {
      const name = names.get(h.targetId);
      return name ? { ...h, targetSymbol: name } : h;
    });
    const missingNames = enriched.filter((h) => !h.targetSymbol).length;
    const fragments: string[] = [];
    if (querySpecies !== input.species)
      fragments.push(
        `Ensembl identifies ${queryId} in ${querySpecies}, so this query used ${querySpecies} instead of ${input.species}.`,
      );

    if (details.targetNotices) fragments.push(...details.targetNotices);
    if (details.panTargets) {
      fragments.push(
        `Ensembl used its pan-taxonomic comparison (pan_homology) for ${details.panTargets.join(', ')}. taxonomyLevel can name a broader clade than the two species' last common ancestor.`,
      );
    } else if (details.comparison === 'pan_homology') {
      fragments.push(
        `${targetSpecies} is outside the homology comparison Ensembl runs for ${querySpecies}, so this answer comes from Ensembl's pan-taxonomic comparison (pan_homology), whose taxonomyLevel can name a broader clade than the two species' last common ancestor.`,
      );
    }
    if (details.comparedSpecies && homologs.every((h) => h.targetSpecies)) {
      const hits = new Set(homologs.map((h) => h.targetSpecies?.toLowerCase()));
      const missing = details.comparedSpecies.filter((name) => !hits.has(name.toLowerCase()));
      if (missing.length) fragments.push(`Compared species with no hits: ${missing.join(', ')}.`);
    }
    if (totalCount === 0) {
      fragments.push(
        Array.isArray(targetSpecies)
          ? `No ${input.type} returned for "${queryId}" in ${querySpecies} among the compared targets. Try type=all or remove the target_species filter.`
          : targetSpecies
            ? `No ${input.type} found for "${queryId}" in ${querySpecies} targeting ${targetSpecies}. Try type=all or remove the target_species filter.`
            : `No ${input.type} found for "${queryId}" in ${querySpecies}. Try type=all.`,
      );
    } else if (input.offset >= totalCount) {
      fragments.push(pastEndNotice('homologs', input.offset, totalCount));
    } else if (nextOffset !== undefined) {
      fragments.push(
        `Showing ${page.length} of ${totalCount} homologs from offset ${input.offset}. Call again with offset ${nextOffset} (nextOffset) for the next page, ${targetSpecies ? 'or set max_results to 0 for every remaining homolog.' : 'set max_results to 0 for every remaining homolog, or set target_species to narrow to one species.'}`,
      );
    }
    if (missingNames) {
      fragments.push(
        `Target symbols are unavailable for ${missingNames} returned homologs: lookup failed, exhausted its budget, or supplied no name. All homologs are retained; use ensembl_lookup_gene with their targetId to look up missing names.`,
      );
    }
    if (nextOffset !== undefined) {
      ctx.enrich.truncated({
        shown: page.length,
        cap: input.max_results,
        guidance: fragments.join(' '),
      });
    } else if (fragments.length) {
      ctx.enrich.notice(fragments.join(' '));
    }

    return {
      homologs: enriched,
      totalCount,
      ...(nextOffset !== undefined && { nextOffset }),
      queryId,
      querySpecies,
      queryType: input.type,
    };
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(renderHeading(2, `Homologs of ${result.queryId} (${result.querySpecies})`));
    const shown = result.homologs.length;
    const foundLabel =
      result.totalCount > shown ? `${shown} of ${result.totalCount}` : `${result.totalCount}`;
    lines.push(`**Type:** ${escapeMarkdownInline(result.queryType)} | **Found:** ${foundLabel}\n`);
    if (result.nextOffset !== undefined) lines.push(`**Next offset:** ${result.nextOffset}\n`);

    if (result.homologs.length === 0) {
      lines.push(
        result.totalCount === 0
          ? 'No homologs found.'
          : `No homologs on this page — ${result.totalCount} homologs match in total.`,
      );
      return [{ type: 'text', text: lines.join('\n') }];
    }

    for (const h of result.homologs) {
      lines.push(renderHeading(3, h.targetId));
      if (h.targetSymbol) lines.push(`**Gene symbol:** ${escapeMarkdownInline(h.targetSymbol)}`);
      if (h.targetProteinId)
        lines.push(`**Protein ID:** ${escapeMarkdownInline(h.targetProteinId)}`);
      if (h.targetSpecies) lines.push(`**Species:** ${escapeMarkdownInline(h.targetSpecies)}`);
      if (h.type) lines.push(`**Homology type:** ${escapeMarkdownInline(h.type)}`);
      if (h.percId != null) lines.push(`**Percent identity:** ${h.percId}%`);
      if (h.percPos != null) lines.push(`**Percent positives:** ${h.percPos}%`);
      if (h.taxonomyLevel)
        lines.push(`**Last common ancestor:** ${escapeMarkdownInline(h.taxonomyLevel)}`);
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
