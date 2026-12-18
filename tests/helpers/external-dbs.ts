/**
 * @fileoverview `GET /info/external_dbs/homo_sapiens` rows as rest.ensembl.org answers them
 * (Ensembl 116): every row whose name or display name involves UniProt, the European Nucleotide
 * Archive, PFAM (seven rows, one per release), or HGNC. The live list holds 501 rows.
 * @module tests/helpers/external-dbs
 */

/** `[name, display_name]` per row, in Ensembl's order; PFAM repeats as Ensembl repeats it. */
const ROWS: ReadonlyArray<readonly [string, string]> = [
  ['EMBL', 'European Nucleotide Archive'],
  ['EMBL_predicted', 'Predicted European Nucleotide Archive'],
  ['HGNC', 'HGNC Symbol'],
  ['Uniprot/SPTREMBL', 'UniProtKB/TrEMBL'],
  ['Uniprot/SWISSPROT', 'UniProtKB/Swiss-Prot'],
  ['Uniprot/Varsplic', 'UniProtKB/SpliceVariant'],
  ['UniProtKB_all', 'UniProtKB generic accession number (TrEMBL or SwissProt not differentiated)'],
  ['EMBLBANK_GENE', 'European Nucleotide Archive'],
  ['HGNC_trans_name', 'Transcript name'],
  ['Uniprot_gn', 'UniProtKB Gene Name'],
  ['PFAM', 'PFAM'],
  ['PFAM', 'PFAM'],
  ['PFAM', 'PFAM'],
  ['PFAM', 'PFAM'],
  ['PFAM', 'PFAM'],
  ['PFAM', 'PFAM'],
  ['Uniprot_gn_trans_name', 'UniProt transcript name'],
  ['GOA', 'UniProtKB-Gene Ontology Annotation'],
  ['ENA_GENE', 'European Nucleotide Archive'],
  ['ENA_TRANSCRIPT', 'European Nucleotide Archive'],
  ['ENA_FEATURE_GENE', 'European Nucleotide Archive feature (gene source)'],
  ['ENA_FEATURE_TRANSCRIPT', 'European Nucleotide Archive feature (transcript source)'],
  ['ENA_FEATURE_PROTEIN', 'European Nucleotide Archive feature (translation source)'],
  ['PFAM', 'PFAM'],
  ['SP_SL', 'UniProtKB/SwissProt Subcellular Locatisation'],
  ['UniProtKB-KW', 'UniProtKB Keywords'],
  ['Uniprot_isoform', 'UniProtKB isoform'],
  ['Uniprot/GCRP', 'UniProtKB gene-centric reference proteome (Uniprot/GCRP)'],
  ['Uniprot/GCRP_gene', 'UniProtKB gene-centric reference proteome (UniProt/GCRP)'],
  ['ENA_GENE_trans_name', 'European Nucleotide Archive transcript name'],
];

/** The rows as Ensembl sends them, with its `description` and `release` fields. */
export const EXTERNAL_DBS = ROWS.map(([name, display_name], i) => ({
  name,
  display_name,
  description: null,
  release: i % 3 === 0 ? null : '1',
}));

export const EXTERNAL_DBS_URL = 'https://rest.ensembl.org/info/external_dbs/homo_sapiens';
