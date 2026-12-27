/**
 * @fileoverview Report phenotype associations by gene, variant or short region.
 * @module mcp-server/tools/definitions/get-phenotypes
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { retiredIdData, retiredIdMessage, retiredIdOf } from '@/mcp-server/retired-id.js';
import { normalizePunctuation, parseSymbol } from '@/mcp-server/tools/normalize-punctuation.js';
import {
  applyPageCap,
  cappedMaxResultsSchema,
  pageOf,
  pastEndNotice,
} from '@/mcp-server/tools/paging.js';
import {
  isMitochondrionAlias,
  mitochondrionMessage,
  mitochondrionRecovery,
  parseRegion,
} from '@/mcp-server/tools/region-grammar.js';
import { getEnsemblService, unversioned } from '@/services/ensembl/ensembl-service.js';
import { RETRY_HINT, UNKNOWN_SPECIES } from '@/services/ensembl/error-patterns.js';
import {
  getPhenotypes,
  type PhenotypeQuery,
  phenotypeSchema,
} from '@/services/ensembl/phenotypes.js';
import type { GeneRecord } from '@/services/ensembl/types.js';

const identifier = z.string().trim().min(1).optional();

/** Ensembl can reorder rows between reads. Include sparse evidence in the tie-breaker. */
function ordered(rows: z.infer<typeof phenotypeSchema>[]) {
  return rows
    .map((row) => ({
      row,
      key: JSON.stringify([row.variantId ?? '', row.source, row.description, row]),
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((entry) => entry.row);
}

/** Look up reported phenotypes without conflating variant and association evidence. */
export const ensemblGetPhenotypes = tool('ensembl_get_phenotypes', {
  title: 'Get Phenotype Associations',
  description:
    'Retrieve reported traits and diseases for one gene (symbol or id), variant ID or region up to 100 bases. Regions return variant associations only. Filter by source before paging, with 25 associations by default. Pass nextOffset as offset for more. Sources may apply third-party terms (https://www.ensembl.org/info/about/legal/disclaimer.html). For predicted consequences use ensembl_predict_variant.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    symbol: identifier.describe(
      'Gene symbol such as CFTR. Ambiguous synonyms require a gene ID instead.',
    ),
    id: identifier.describe(
      'Ensembl gene stable ID, e.g. ENSG00000001626. Version suffixes on ENS and LRG IDs are dropped.',
    ),
    variant: identifier.describe('Variant identifier such as rs7903146.'),
    region: identifier.describe(
      '1-based inclusive [species:]chr:start-end or chr:start..end on the default assembly, optionally followed by :1 or :-1. At most 100 bases, e.g. 10:112998590-112998590.',
    ),
    species: identifier.describe(
      'Ensembl species, default homo_sapiens. A region prefix or the species of a gene ID takes precedence.',
    ),
    include_associated: z
      .boolean()
      .default(false)
      .describe(
        'For a gene, also request linked variant associations. This can take over a minute. Default false.',
      ),
    source: z
      .string()
      .optional()
      .describe(
        'Exact source name, ignoring case and surrounding spaces, e.g. Cancer Gene Census.',
      ),
    max_results: cappedMaxResultsSchema('associations'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based position after source filtering, ordered by variant, source, trait and evidence. Pass nextOffset to continue.',
      ),
  }),
  output: z.object({
    species: z.string().describe('Species used for the association request.'),
    geneId: z.string().optional().describe('Stable ID of the resolved query gene.'),
    symbol: z.string().optional().describe('Current display name of the resolved gene.'),
    variantId: z.string().optional().describe('Identifier returned by the direct variant lookup.'),
    variantClinicalSignificance: z
      .array(z.string())
      .optional()
      .describe(
        'Variant-wide annotations, independent of trait associations and source filtering.',
      ),
    region: z.string().optional().describe('Queried interval without species prefix.'),
    associations: z
      .array(phenotypeSchema.describe('One reported trait and its evidence.'))
      .describe('One page of reported associations with their sources.'),
    totalCount: z.number().describe('Matching association count before paging.'),
    nextOffset: z.number().optional().describe('Offset of the next page, omitted after the last.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Species or ID normalization, empty results and paging guidance.'),
    truncated: z.boolean().optional().describe('True when more associations follow.'),
    shown: z.number().optional().describe('Number of associations shown.'),
    cap: z.number().optional().describe('Applied page size in associations.'),
  },
  enrichmentTrailer: {
    notice: { render: (value) => (value === undefined ? '' : `> ${escapeMarkdownInline(value)}`) },
  },
  errors: [
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query has no target, multiple targets or a gene-only option on another target.',
      recovery:
        'Supply exactly one of symbol, id, variant or region. Enable include_associated only with symbol or id.',
    },
    {
      reason: 'invalid_region',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The region is malformed, unsupported or exceeds 100 bases.',
      recovery:
        'Use a 1-based interval of 1 to 100 bases on the species default assembly, e.g. 10:112998590-112998590.',
    },
    {
      reason: 'invalid_species',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Ensembl does not recognize the species.',
      recovery: 'Use ensembl_list_species with nameContains to find the Ensembl species name.',
    },
    {
      reason: 'ambiguous_symbol',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The symbol is an alias for several genes.',
      recovery: 'Retry with one listed stable ID as id instead of symbol.',
    },
    {
      reason: 'wrong_object_type',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The stable ID names a non-gene object.',
      recovery: 'Use ensembl_lookup_gene to find the gene stable ID.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Ensembl cannot find the requested identifier.',
      recovery:
        'Check the identifier and species. For a gene, verify its current ID with ensembl_lookup_gene.',
    },
    {
      reason: 'assembly_check_failed',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Ensembl could not complete a mitochondrial alias check.',
      recovery: RETRY_HINT,
    },
  ],
  async handler(input, ctx) {
    const { id, symbol, variant, region, include_associated: includeAssociated } = input;
    if (
      [id, symbol, variant, region].filter(Boolean).length !== 1 ||
      (includeAssociated && !id && !symbol)
    ) {
      throw ctx.fail('invalid_query');
    }
    const service = getEnsemblService();
    let species = input.species ?? 'homo_sapiens';
    const fragments: string[] = [];
    const classify = (err: unknown): never => {
      if (!(err instanceof McpError) || ctx.signal.aborted) throw err;
      if (err.code === JsonRpcErrorCode.ValidationError || err.code === JsonRpcErrorCode.NotFound) {
        if (UNKNOWN_SPECIES.test(err.message))
          throw ctx.fail(
            'invalid_species',
            `Species "${species}" not recognized.`,
            {},
            { cause: err },
          );
        if (region && /no slice found/i.test(err.message))
          throw ctx.fail('invalid_region', err.message, {}, { cause: err });
        if (err.code === JsonRpcErrorCode.NotFound) {
          const retired = retiredIdOf(err);
          if (id && retired)
            throw ctx.fail('not_found', retiredIdMessage(id, retired), retiredIdData(retired), {
              cause: err,
            });
          throw ctx.fail('not_found', err.message, {}, { cause: err });
        }
      }
      throw err;
    };
    const resolveGene = async (): Promise<GeneRecord> => {
      if (id) {
        const match = await service
          .lookupGeneOnly(id, ctx, false)
          .catch((err: unknown) => classify(err));
        if (match.kind !== 'gene')
          throw ctx.fail('wrong_object_type', `${id} is a ${match.objectType}.`);
        const stableId = unversioned(id);
        if (!match.gene.species || match.gene.id.toLowerCase() !== stableId.toLowerCase()) {
          throw serviceUnavailable('Ensembl did not confirm the gene ID and species.');
        }
        if (id !== stableId) fragments.push(`Used the current gene ID ${match.gene.id} for ${id}.`);
        if (input.species && species !== match.gene.species)
          fragments.push(`Used ${match.gene.species} from ${match.gene.id} instead of ${species}.`);
        return match.gene;
      }
      const parsed = parseSymbol(symbol ?? '');
      if ('error' in parsed)
        throw ctx.fail('not_found', parsed.error, { recovery: { hint: parsed.recovery } });
      const name = parsed.symbol;
      const direct = await service.lookupGene(name, species, false, ctx).catch((err: unknown) => {
        if (err instanceof McpError && /no valid lookup found for symbol/i.test(err.message))
          return;
        return classify(err);
      });
      if (direct) return direct;
      const match = (
        await service.resolveSymbolAliases([name], species, false, ctx).catch(classify)
      ).get(name);
      if (match?.kind === 'unavailable') throw match.error;
      if (match?.kind === 'gene') return match.gene;
      if (match?.kind === 'ambiguous') {
        const candidates = match.candidates.map((g) =>
          g.displayName ? `${g.displayName} (${g.id})` : g.id,
        );
        throw ctx.fail(
          'ambiguous_symbol',
          `${name} maps to multiple genes in ${species}: ${candidates.join(', ')}.`,
        );
      }
      throw ctx.fail('not_found', `Gene symbol "${name}" not found in ${species}.`);
    };

    let target: PhenotypeQuery;
    let gene: GeneRecord | undefined;
    if (region) {
      const parsed = parseRegion(normalizePunctuation(region));
      const start = Number(parsed?.start);
      const end = Number(parsed?.end);
      if (
        !parsed ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 1 ||
        end < start ||
        end - start >= 100
      ) {
        throw ctx.fail(
          'invalid_region',
          `Expected a 1-based interval of 1 to 100 bases, received "${region}".`,
        );
      }
      species = parsed.species ?? species;
      if (isMitochondrionAlias(parsed.chromosome)) {
        const check = await service
          .checkMitochondrionAlias(species, parsed.chromosome, ctx)
          .catch(classify);
        if (!check.resolves)
          throw ctx.fail(
            'invalid_region',
            mitochondrionMessage(parsed.region, parsed.chromosome, species, check.mitochondrion),
            mitochondrionRecovery(check.mitochondrion),
          );
      }
      target = { region: parsed.region };
    } else if (variant) {
      target = { variantId: normalizePunctuation(variant) };
    } else {
      gene = await resolveGene();
      species = gene.species ?? species;
      target = { geneId: gene.id, includeAssociated };
    }
    const { associations, ...metadata } = await getPhenotypes(target, species, ctx).catch(classify);
    const source = input.source?.trim().toLowerCase();
    const matches = source
      ? associations.filter((row) => row.source.toLowerCase() === source)
      : associations;
    const totalCount = matches.length;
    const { limit, clampNotice } = applyPageCap(
      input.max_results,
      'ensembl_get_phenotypes',
      'associations',
      ctx.log,
    );
    const { page, nextOffset } = pageOf(ordered(matches), input.offset, limit);
    if (!associations.length)
      fragments.push(
        'Ensembl returned no associations for this query. Try another identifier or interval.',
      );
    else if (!totalCount)
      fragments.push(
        `No associations matched source "${input.source?.trim()}" among ${associations.length} returned by Ensembl. Omit source to see all associations.`,
      );
    else if (input.offset >= totalCount)
      fragments.push(pastEndNotice('associations', input.offset, totalCount));
    if (clampNotice) fragments.push(clampNotice);
    if (nextOffset !== undefined) {
      fragments.push(
        `Showing ${page.length} of ${totalCount} associations from offset ${input.offset}. Pass offset ${nextOffset} to continue.`,
      );
      ctx.enrich.truncated({ shown: page.length, cap: limit, guidance: fragments.join(' ') });
    } else if (fragments.length) ctx.enrich.notice(fragments.join(' '));
    return {
      species,
      ...(gene && { geneId: gene.id }),
      ...(gene?.displayName && { symbol: gene.displayName }),
      ...('region' in target && { region: target.region }),
      ...metadata,
      associations: page,
      totalCount,
      ...(nextOffset !== undefined && { nextOffset }),
    };
  },
  format(result) {
    const { associations, totalCount, nextOffset, ...metadata } = result;
    const lines = [`## Phenotype associations (${totalCount})`];
    const fields = (record: Record<string, string | number | string[] | undefined>) =>
      Object.entries(record)
        .filter(([, value]) => value !== undefined)
        .map(
          ([label, value]) =>
            `**${label}:** ${Array.isArray(value) ? value.map(escapeMarkdownInline).join(', ') || '[]' : escapeMarkdownInline(String(value))}`,
        )
        .join(' · ');
    lines.push(fields(metadata));
    if (nextOffset !== undefined) lines.push(`**Next offset:** ${nextOffset}`);
    lines.push('');
    for (const row of associations) lines.push(`- ${fields(row)}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
