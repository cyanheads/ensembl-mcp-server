/**
 * @fileoverview Prompt for assembling a complete gene profile using the Ensembl tool chain.
 * @module mcp-server/prompts/definitions/gene-dossier
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';

const MODEL_ORGANISMS = ['mus_musculus', 'rattus_norvegicus', 'danio_rerio'] as const;

/** Step 5's quoted target species: the model organisms, with homo_sapiens in place of the source species. */
const orthologTargets = (species: string) =>
  MODEL_ORGANISMS.map((s) => `"${s === species ? 'homo_sapiens' : s}"`).join(', ');

export const ensemblGeneDossierPrompt = prompt('ensembl_gene_dossier', {
  description:
    'Structured research workflow for assembling a complete gene profile. Guides the agent through the Ensembl tool chain in order: symbol → ID + location → protein sequence → key variants → model-organism orthologs → external database IDs for protein and disease follow-up.',
  args: z.object({
    gene_symbol: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Gene symbol to research (e.g. BRCA2, TP53, EGFR). Case-insensitive; Ensembl will resolve the canonical form.',
      ),
    species: z
      .string()
      .default('homo_sapiens')
      .transform((s) => s.trim() || 'homo_sapiens')
      .describe(
        'Species in Ensembl internal format (e.g. homo_sapiens, mus_musculus). Default is homo_sapiens. Use ensembl_list_species with nameContains (e.g. "mouse") to find a valid value.',
      ),
  }),
  generate: (args) => [
    {
      role: 'user',
      content: {
        type: 'text',
        text: `Assemble a complete gene profile for **${args.gene_symbol}** in **${args.species}** using the Ensembl MCP tools. Follow these steps in order:

1. **Resolve the gene** — call \`ensembl_lookup_gene\` with symbol="${args.gene_symbol}" and species="${args.species}", setting expand_transcripts=true. Record the stable ID (ENSG…), genomic coordinates (chr:start-end:strand:assembly), biotype, and canonicalTranscript (the canonical ENST… ID). Record transcript maneSelect when available. If the symbol is a synonym, the gene carries matchedAlias and displayName is its current name. If the result is ambiguous instead of gene, the symbol names several genes: pick the candidate that fits the research question by description and location, call \`ensembl_lookup_gene\` again with its id and expand_transcripts=true, and use that stable ID wherever a later step names the symbol.

2. **Fetch the protein sequence** — whenever step 1 returned a canonicalTranscript, call \`ensembl_get_sequence\` with that canonical transcript ID and type="protein" (do not skip based on biotype). Record the amino acid sequence and its length. A protein longer than 10,000 residues comes back as a first window (truncated=true); length is still the full length, and the window already holds the leading residues step 7 needs. If the call fails with type_mismatch, the transcript has no translation: record the protein sequence as N/A and continue with the remaining steps. If step 1 returned no canonicalTranscript, skip this call, record the protein sequence as N/A, and continue.

3. **Find variants in the locus** — call \`ensembl_query_region\` with species="${args.species}", the gene's chromosomal region (chr:start-end from step 1), and feature=["variation"]. A gene locus can hold tens of thousands of variants, so the response returns them 25 at a time (max_results) while totalCount reports the full count — record totalCount as the locus variant count. To see other variants, pass nextOffset as offset for the next page, raise max_results (at most 5,000 per page), or query a narrower window (e.g. one exon's coordinates). Record the variant IDs (rsIDs), positions, consequence type, and any clinical significance of the returned variants. Functional impact (HIGH/MODERATE/LOW) is not reported by this step — it comes from VEP in step 4.

4. **Predict variant consequences** — for up to 3 variants from step 3, call \`ensembl_predict_variant\` with species="${args.species}" and each variant's rsID (e.g. rs334), HGVS notation, or region+allele (pass species="${args.species}" on every call, regardless of input format). This step returns the functional impact. Record mostSevereConsequence, impact, variantAllele, canonical, and maneSelect when present. Clinical significance is aggregate for a colocated record; use clinicalSignificanceByAllele for explicit allele attribution, never infer it for the submitted allele.

5. **Find model-organism orthologs** — call \`ensembl_get_homology\` three times, with symbol="${args.gene_symbol}", species="${args.species}", type="orthologues", and target_species set to each of ${orthologTargets(args.species)} in turn. Without target_species the tool returns one 25-homolog page in Ensembl's order, which can leave out all three. For every returned row, record type, targetId, targetSymbol and targetProteinId when present, and percId; if totalCount exceeds the rows shown, repeat that call with max_results=0. When type is ortholog_one2many or ortholog_many2many, the gene has several orthologs in that species: report every row for it, ranked by percId, instead of naming one. Missing targetSymbol does not imply no homolog. A call that returns no rows means Ensembl records no ortholog in that species; record a failed call with its error reason, not as a missing ortholog.

6. **Get external database IDs** — call \`ensembl_get_xrefs\` (both calls for a translated gene, gene-only when step 2 found no translation):
   - The stable gene ID from step 1, with no dbname, all_levels left false, and max_results=5000 (not max_results=0; pass nextOffset as offset only if totalCount exceeds 5,000). Record the species' own nomenclature ID (dbname=HGNC for human, dbname=MGI for mouse, dbname=RGD for rat, dbname=ZFIN_ID for zebrafish, or the species' own nomenclature database when present), NCBI Gene ID (dbname=EntrezGene), and OMIM gene ID (dbname=MIM_GENE) when present. Never record an HGNC row as a non-human gene's nomenclature ID; when the species' own nomenclature database has no row, record none.
   - The canonical transcript ID from step 1, with all_levels=true and dbname="Uniprot/SWISSPROT". When step 2 found no translation (type_mismatch or no canonicalTranscript), skip this Uniprot/SWISSPROT call. Otherwise record its primaryId as the reviewed UniProt accession. An empty result means no reviewed UniProt entry is linked: record that, and don't substitute an unreviewed accession.
   Take the RefSeq transcript from step 1's maneSelect when present; it needs no call. Never pass the gene ID with all_levels=true without dbname: that queries every transcript's references (thousands of matches for a well-studied gene, paged 25 at a time, at most 5,000 per page), burying the canonical translation's accession past page 1.

7. **Synthesize the dossier** — compile your findings into a structured report with sections:
   - Gene overview (ID, location, biotype, description)
   - Protein sequence summary (length, first 50 aa, key domains if known; mark protein fields N/A when step 2 found no translation while keeping all other sections)
   - Variant landscape (count from step 3's totalCount, highest-impact findings, clinical significance)
   - Conservation across species (every ortholog row from step 5 with its type and percId)
   - External IDs for follow-up (the IDs from steps 1 and 6) and where each leads: UniProt accession → UniProt for function and PubChem for bioassays; gene symbol → PubMed search for literature; MIM_GENE → OMIM for disease

Use the stable IDs and coordinates from each step as inputs to the next — the Ensembl tool chain is designed to chain this way.`,
      },
    },
  ],
});
