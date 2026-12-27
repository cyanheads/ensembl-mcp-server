/**
 * @fileoverview Normalize Ensembl gene, variant and region phenotype results.
 * @module services/ensembl/phenotypes
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { getEnsemblService } from './ensembl-service.js';

const text = z.string().trim().min(1);
const value = z.union([
  z.string().describe('Source text, including any exponent or units.'),
  z.number().describe('Numeric value as returned by Ensembl.'),
]);
const significance = z.union([
  z.string().describe('Clinical classification.'),
  z.array(z.string()).describe('Reported clinical classifications.'),
]);
const attributes = z.object({
  p_value: value.nullish(),
  risk_allele: z.string().nullish(),
  clinical_significance: significance.nullish(),
  external_id: value.nullish(),
  associated_gene: z.string().nullish(),
  external_reference: z.string().nullish(),
  odds_ratio: value.nullish(),
  beta_coefficient: value.nullish(),
  MIM: value.nullish(),
});
const common = z.object({
  source: text,
  ontology_accessions: z.array(z.string()).nullish(),
});
const association = common.extend({
  description: text,
  location: z.string().nullish(),
  attributes: attributes.nullish(),
});
const geneRows = z.array(
  association.extend({
    Gene: text.nullish(),
    Variation: text.nullish(),
  }),
);
const regionRows = z.array(
  z.object({
    id: text,
    phenotype_associations: z.array(association),
  }),
);
const variantRecord = z.object({
  name: text,
  clinical_significance: z.array(z.string()).nullish(),
  phenotypes: z.array(
    common.extend({
      trait: text,
      pvalue: value.nullish(),
      risk_allele: z.string().nullish(),
      clinical_significance: significance.nullish(),
      external_id: value.nullish(),
      genes: z.string().nullish(),
      variants: z.string().nullish(),
      study: z.string().nullish(),
      evidence: z.array(z.string()).nullish(),
      beta_coefficient: value.nullish(),
      odds_ratio: value.nullish(),
    }),
  ),
});

/** One reported association. Numeric strings stay strings to preserve scientific notation. */
export const phenotypeSchema = z.object({
  description: z.string().describe('Trait or phenotype as described by the source.'),
  source: z.string().describe('Reporting database or study.'),
  geneId: z.string().optional().describe('Gene on this association, which can be an LRG locus.'),
  variantId: z.string().optional().describe('Variant carrying this association.'),
  ontologyAccessions: z
    .array(z.string())
    .optional()
    .describe('Ontology terms assigned to this trait.'),
  location: z.string().optional().describe('Location reported by Ensembl.'),
  pValue: value.optional().describe('Reported p-value in its original representation.'),
  riskAllele: z.string().optional().describe('Reported risk allele.'),
  clinicalSignificance: significance
    .optional()
    .describe('Clinical significance for this association only.'),
  externalId: value.optional().describe('Identifier in the reporting database.'),
  associatedGenes: z.string().optional().describe('Associated gene names as supplied.'),
  associatedVariants: z.string().optional().describe('Associated variant names as supplied.'),
  study: z.string().optional().describe('Study or external reference for this association.'),
  evidence: z.array(z.string()).optional().describe('Supporting evidence identifiers.'),
  betaCoefficient: value
    .optional()
    .describe('Reported effect estimate, including units when given.'),
  oddsRatio: value.optional().describe('Reported odds ratio.'),
  mim: value.optional().describe('MIM accession supplied by the source.'),
});

/** Mutually exclusive targets accepted by the phenotype service. */
export type PhenotypeQuery =
  { geneId: string; includeAssociated: boolean } | { variantId: string } | { region: string };

function read<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success)
    throw serviceUnavailable('Ensembl API returned an unexpected phenotype response shape.', {
      expected: result.error.issues[0]?.path,
    });
  return result.data;
}

function normalize(
  row: z.infer<typeof association>,
  geneId?: string | null,
  variantId?: string | null,
) {
  const a = row.attributes;
  return {
    source: row.source,
    description: row.description,
    ...(geneId && { geneId }),
    ...(variantId && { variantId }),
    ...(row.location && { location: row.location }),
    ...(row.ontology_accessions && { ontologyAccessions: row.ontology_accessions.sort() }),
    ...(a?.p_value != null && { pValue: a.p_value }),
    ...(a?.risk_allele && { riskAllele: a.risk_allele }),
    ...(a?.clinical_significance && { clinicalSignificance: a.clinical_significance }),
    ...(a?.external_id != null && { externalId: a.external_id }),
    ...(a?.associated_gene && { associatedGenes: a.associated_gene }),
    ...(a?.external_reference && { study: a.external_reference }),
    ...(a?.beta_coefficient != null && { betaCoefficient: a.beta_coefficient }),
    ...(a?.odds_ratio != null && { oddsRatio: a.odds_ratio }),
    ...(a?.MIM != null && { mim: a.MIM }),
  };
}

/** Read all rows before paging. A missing collection is an upstream failure. */
export async function getPhenotypes(
  query: PhenotypeQuery,
  species: string,
  ctx: Context,
): Promise<{
  associations: z.infer<typeof phenotypeSchema>[];
  variantId?: string;
  variantClinicalSignificance?: string[];
}> {
  const service = getEnsemblService();
  const organism = encodeURIComponent(species);
  if ('geneId' in query) {
    const path = `/phenotype/gene/${organism}/${encodeURIComponent(query.geneId)}${query.includeAssociated ? '?include_associated=1' : ''}`;
    const rows = read(geneRows, await service.request(path, ctx));
    return { associations: rows.map((row) => normalize(row, row.Gene, row.Variation)) };
  }
  if ('region' in query) {
    const rows = read(
      regionRows,
      await service.request(
        `/phenotype/region/${organism}/${query.region}?feature_type=Variation`,
        ctx,
      ),
    );
    return {
      associations: rows.flatMap((parent) =>
        parent.phenotype_associations.map((row) => normalize(row, undefined, parent.id)),
      ),
    };
  }
  const record = read(
    variantRecord,
    await service.request(
      `/variation/${organism}/${encodeURIComponent(query.variantId)}?phenotypes=1`,
      ctx,
    ),
  );
  return {
    variantId: record.name,
    ...(record.clinical_significance && {
      variantClinicalSignificance: record.clinical_significance,
    }),
    associations: record.phenotypes.map((row) => ({
      ...normalize(
        {
          source: row.source,
          description: row.trait,
          ontology_accessions: row.ontology_accessions,
          attributes: {
            p_value: row.pvalue,
            risk_allele: row.risk_allele,
            clinical_significance: row.clinical_significance,
            external_id: row.external_id,
            associated_gene: row.genes,
            external_reference: row.study,
            beta_coefficient: row.beta_coefficient,
            odds_ratio: row.odds_ratio,
          },
        },
        undefined,
        record.name,
      ),
      ...(row.variants && { associatedVariants: row.variants }),
      ...(row.evidence && { evidence: row.evidence.sort() }),
    })),
  };
}
