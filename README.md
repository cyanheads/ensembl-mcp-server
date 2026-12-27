<div align="center">
  <h1>@cyanheads/ensembl-mcp-server</h1>
  <p><b>Look up genes, sequences, homologs, phenotypes and cross-references, map coordinates and predict variant consequences with Ensembl REST. Stdio or Streamable HTTP.</b></p>
  <div>9 Tools • 4 Resources • 1 Prompt</div>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.7.6-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/ensembl-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/ensembl-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/ensembl-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/ensembl-mcp-server/releases/latest/download/ensembl-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22ensembl-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fensembl-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://ensembl.caseyjhand.com/mcp](https://ensembl.caseyjhand.com/mcp)

</div>

---

## Overview

Explore vertebrate and model-organism genomes through the Ensembl REST API. Start from a gene symbol, stable ID, variant or genomic interval. Use the returned identifiers to follow a transcript to its protein, compare species or check reported trait associations.

### Tools

| Tool | Description |
|:-----|:------------|
| `ensembl_list_species` | List species supported by Ensembl with display name, common name, assembly, taxon ID, division, and release |
| `ensembl_lookup_gene` | Resolve a gene by symbol (synonyms and former symbols included) + species or by stable ID to its Ensembl ID, resolved version, genomic location, biotype, and transcript list |
| `ensembl_get_sequence` | Fetch the DNA, cDNA, CDS, or protein sequence for a gene, transcript, protein, exon, or genomic region |
| `ensembl_query_region` | Find genomic features (genes, transcripts, variants, regulatory elements, exons) overlapping a chromosomal region |
| `ensembl_predict_variant` | Predict functional consequences of a sequence variant using the Ensembl Variant Effect Predictor (VEP) |
| `ensembl_get_homology` | Find orthologs and/or paralogs of a gene across species with percent identity and taxonomy level |
| `ensembl_get_xrefs` | Retrieve cross-database references for a gene — HGNC, UniProt, EntrezGene, OMIM, RefSeq, Reactome, and others |
| `ensembl_map_coordinates` | Lift a region between assemblies or locate transcript bases, coding bases or protein residues on the genome |
| `ensembl_get_phenotypes` | Retrieve reported trait and disease associations for a gene, variant or short region, with source attribution |

### Resources

| Resource | Description |
|:---|:---|
| `ensembl://gene/{id}` | Gene record by stable ID (`ENSG…`, or the species' own form: `AT1G01010`, `FBgn0000042`, `LRG_1`) — resolved version (when supplied), location, biotype, description, and transcript list |
| `ensembl://transcript/{id}` | Transcript record by stable ID (`ENST…`, or the species' own form: `AT1G01010.1`, `FBtr0070823`, `LRG_1t1`) — resolved version (when supplied), parent gene, location, biotype, canonical flag, and length |
| `ensembl://species` | Supported Ensembl species for the endpoint default division (vertebrates on the default endpoint) |
| `ensembl://species/{division}` | Supported species in one division (`EnsemblVertebrates`, `EnsemblPlants`, `EnsemblFungi`, `EnsemblMetazoa`, `EnsemblProtists`) |

The species resources return the first 50 species by internal name; the `ensembl_list_species` tool pages through the rest and filters by name.

### Prompts

| Prompt | Description |
|:---|:---|
| `ensembl_gene_dossier` | Structured workflow for assembling a complete gene profile: symbol → ID + location → sequence → variants → orthologs → xrefs |

## Capability reference

Ensembl's stable-ID endpoints answer a versioned ID (`ENSG00000139618.19`) as not found, so a stable-ID lookup drops a trailing `.N` from an `ENS…` ID, or from an LRG transcript or translation ID (`LRG_1t1.1`, `LRG_1p1.12`), before the request, resolves the current record, and reports its numeric `version` on gene, transcript and sequence records when Ensembl supplies one (omitted when absent or `null`, as on versionless IDs like `AT2G18790.1` or genomic regions). HGVS input to `ensembl_predict_variant` (`ENST00000380152.8:c.2T>A`) keeps its version (with a `notice` when Ensembl annotates a different Ensembl transcript or protein version), and IDs from other sources (`AT3G52430.1`) are forwarded unchanged.

An empty optional form value (`""`) for `division`, `species` or `type` uses the omitted-field behavior. Required identifiers still need a value. Pasted dashes, minus signs and curly apostrophes work in gene symbols, region strings, variant notation and species-name searches. Use Latin spellings for Greek letters in symbols (`PPARgamma`). A substitution arrow (`→`) in a variant reads as `>`.

A stable ID that Ensembl does not find is looked up once in Ensembl's ID archive (a side read of at most 10 s, without retries; IDs found pay nothing). When the archive marks it retired, `not_found` reads `<id> is retired: last seen in Ensembl release N as <latest>` and lists the possible replacements with Ensembl's mapping scores (or says Ensembl records none), and the error's `data.retired` carries `objectType`, `lastRelease`, `latest`, and `possibleReplacements` (`id`, `score`). A replacement has the retired ID's object type, so where the tool or resource called does not take that type (a gene ID on `ensembl://transcript/{id}`, a translation on `ensembl_lookup_gene`), the recovery says where to read it instead of offering it for a retry. If the archive cannot be read, the error is the plain `not_found`. This applies to `ensembl_lookup_gene` (an `id`, or an item of `ids`, which carries `retired` on its `failed` entry), `ensembl_get_sequence` and `ensembl_get_homology` by stable ID, `ensembl_get_xrefs`, and the gene and transcript resources.

On tools that check assemblies, `assembly_check_failed` means Ensembl could not confirm the assembly, the mitochondrial alias or a required coordinate mapping. `vep_assembly_mismatch` means VEP and its database disagree about their assembly. Both are service errors (`-32000`). Retry the same request in a minute or two.

### `ensembl_list_species` <sub>tool</sub>

- Optional `division` (`EnsemblVertebrates`, `EnsemblPlants`, `EnsemblFungi`, `EnsemblMetazoa`, `EnsemblProtists`; omitted, the endpoint default — vertebrates, ~356 species on GRCh38) and `nameContains`, a substring match against name, display name, and common name
- Returns the internal name every other tool expects (`homo_sapiens`), plus display name, common name, taxon ID, assembly, division, and optional numeric Ensembl `release`
- Sorted by internal name and paged by `offset` (default `0`) and `max_results` (default `25`, `0` uncapped); `totalCount` reports every match, and `nextOffset` is where the next page starts when more follow

---

### `ensembl_lookup_gene` <sub>tool</sub>

- Supply one of `symbol`, `id`, `ids` or `symbols`. Symbol queries default to `homo_sapiens`. Submit up to 1,000 items per batch. The first 20 distinct trimmed spellings are processed, with each original spelling retained in `query`
- `canonicalTranscript` identifies the canonical transcript without expansion. Gene, transcript, batch and candidate records report `version` when available. On a gene, `expand_transcripts: true` adds transcript summaries with IDs, versions, biotypes, coordinates and canonical flags
- A transcript ID returns `parentGeneId`, `isCanonical` and `lengthInBp` when supplied. Expansion adds `exons` in transcript order and the available `translation`. Translation coordinates span introns. Its `length` counts amino acids
- Expanded results include available `maneSelect` and `manePlusClinical` RefSeq accessions. For example, LMNA has Select `NM_170707.4` and Plus Clinical `NM_005572.4`
- A symbol that is not a current gene name falls back to synonyms and former symbols (`HER2` → `ERBB2`), reported as `matchedAlias`; a name shared by several genes (`MDR1`) returns `ambiguous` with candidates to retry by `id`. For a list of aliases, call `ensembl_get_xrefs` on the gene ID
- A single lookup returns `gene` (or `ambiguous`); a `batch` returns ordered `succeeded` items carrying the submitted `query`, `failed` items with `query`, `reason` (`not_found`, `ambiguous` with `candidates`, `wrong_object_type`, or `unavailable`), `error`, and `recovery`, and `omitted` queries past the processing cap. Omitted queries are never requested or reported as failed; resubmit them separately. Non-gene, non-transcript stable IDs (e.g. `Translation`/`ENSP…`, `Exon`/`ENSE…`) are rejected as `wrong_object_type`, keyed on Ensembl's `object_type`. Errors: `not_found`, `wrong_object_type`, `invalid_species`, `no_input`, `conflicting_input`

---

### `ensembl_get_sequence` <sub>tool</sub>

- A stable ID (`ENSG…`/`ENST…`/`ENSP…`/`ENSE…`) or a region (`species:chr:start-end`, or `chr:start-end` with `species`; 1-based coordinates with `end >= 1` and at most 10,000,000 bases); `type` is `genomic` (default), `cdna`, `cds`, or `protein` — `cdna` on transcripts or exons, `cds` on coding transcripts, `protein` on coding transcripts or protein IDs; `expand_5prime`/`expand_3prime` add flanking bases
- Optional `mask` (`soft`, `hard`, `features`; `""` is omitted) marks what Ensembl annotates, one mode per request. `soft` lowercases repeats and `hard` replaces them with `N`, in genomic sequence by stable ID or region. `features` lowercases a transcript's introns in genomic sequence or its UTRs in `cdna`, and needs a transcript ID (`ENST…`), which one `/lookup/id` read confirms first. A mode outside its scope (`soft`/`hard` on `cdna`, `cds`, or `protein`; `features` on a region, a gene or exon ID, `cds`, or `protein`) is not sent, and `notice` says why
- Regions take a `:1`/`:-1` strand suffix (`1:1000000-1000020:-1` returns the reverse complement); the mitochondrion is `MT` in vertebrates (`mitochondrion_genome` in Drosophila, `MtDNA` in C. elegans), and `M`/`chrM` are rejected as `invalid_region` where they would not resolve to it. When Ensembl clips a requested region to 1-based sequence bounds or `N`-pads a flank past sequence-region bounds, `notice` reports the requested vs effective bounds or leading/trailing `N` counts (included in `length`)
- Returns a window set by `offset` (default `0`) and `max_length` (default `10000`, `0` uncapped), plus optional numeric `version` on stable-ID queries (omitted for regions and versionless IDs); `length` is the full sequence length, and `truncated`/`nextOffset` say where to resume
- Errors: `not_found`, `type_mismatch` (also a protein ID asked for `genomic`/`cdna`/`cds`, an exon ID asked for `cds`/`protein` — use the exon row's `parentId` transcript — or a non-coding transcript asked for `protein`/`cds`), `invalid_species`, `missing_species`, `invalid_region` (also an id with a colon that is not a valid region, reversed coordinates, or `end` of `0`), `invalid_assembly`
- Optional `assembly` selects the coordinate system for a region. Stable-ID requests ignore it with a notice. Omission, `""` or the default assembly sends no override. The returned `id` names the assembly (`chromosome:GRCh37:7:140453130:140453140:1`), which also governs bounds, clipping and padding
- Use a case-insensitive assembly name listed for the species. A patch suffix such as `.p13` is dropped with a notice. UCSC aliases work when the corresponding assembly is listed, with a notice naming the build. Human `hg17`, `hg18`, `hg19`, `hg38` map to `NCBI35`, `NCBI36`, `GRCh37`, `GRCh38` respectively. Mouse `mm9`, `mm10`, `mm39` map to `NCBIM37`, `GRCm38`, `GRCm39`. Zebrafish `danRer7`, `danRer10`, `danRer11` map to `Zv9`, `GRCz10`, `GRCz11`. Unknown names and `hg19` with `chrM`, `M` or `MT` fail as `invalid_assembly` because hg19 and GRCh37 use different mitochondrial sequences
- Older assemblies can return runs of `N`. For non-default regions without hard masking, a notice distinguishes unknown bases within aligned intervals from those outside them when the mapping is available. The sequence is unchanged. An alignment alone cannot explain a missing base

---

### `ensembl_query_region` <sub>tool</sub>

- `region` as `species:chr:start-end`, or `chr:start-end` with `species` (1-based coordinates with `end >= 1` and at most 5,000,000 bases; reversed coordinates and `end` of `0` are rejected; mitochondrion naming as in `ensembl_get_sequence`; clipped intervals disclose requested vs effective 1-based bounds in `notice`); `feature` defaults to `["gene"]` and also accepts `transcript`, `variation`, `regulatory`, `exon`; optional case-sensitive `biotype` filter (`protein_coding`, `lncRNA`; trimmed, with whitespace-only omitted), applied to gene, transcript, and exon features only (an exon by its parent transcript's biotype); biotype leaves variation and regulatory features unchanged, with a notice. An empty filtered result suggests removing the filter without inferring the locus is intergenic
- Include `variation` to filter variants before paging. `clinical_significance` accepts one term or a list and matches any whole value, ignoring case and treating underscores as spaces. `consequence` accepts an Ensembl sequence ontology term, including parent terms and synonyms. Both filters can apply together. Other features are unaffected. A match on one allele or transcript can differ from the most severe `consequenceType` displayed
- Features carry `strand` (`1` forward, `-1` reverse, `0` unstranded) when supplied, come in one fixed order (requested feature type, then start, end, ID, parent transcript), and are paged by `offset` (default `0`) and `max_results` (default `25`). `0` or a value above 5,000 returns 5,000 features and says so; with `ENSEMBL_CLAMP_LIMITS=false` the schema advertises 5,000 as the maximum and rejects larger values instead. `totalCount` reports the true count and `nextOffset` where the next page starts. Ensembl has no paging of its own, so every page re-reads the full overlap set. The cap keeps the heaviest measured page near 1 MB per surface (Ensembl 116): a 5,000-row page of BRCA2 variation (`13:32315086-32400268`, offset 10,000) is 1.12 MB of `structuredContent` and 1.07 MB of `content[]`, and 4,842 transcript rows (`6:29500000-34499999`) are 1.17 MB and 1.02 MB
- `assemblyName` names the coordinates' assembly. Exon rows carry `parentId` and `rank`; transcript rows carry `parentGeneId`, `isCanonical`, `tags` (`MANE_Select`, `gencode_basic`, …), and `transcriptSupportLevel`; gene rows carry `canonicalTranscript`, as `ensembl_lookup_gene` names it (`ENST00000269305.9`); variation rows carry `alleles` and `source`. Errors: `invalid_region`, `invalid_species`, `missing_species`, `invalid_assembly`
- Optional `assembly` (names and UCSC aliases as in `ensembl_get_sequence`) reads the region's coordinates on that assembly: features and `assemblyName` come back on it. They are Ensembl's current gene models placed on that assembly, and Ensembl leaves out any model that crosses a break between it and the default assembly anywhere along its length, inside the window or beyond it. So the notice names where the window lies on the default assembly (each piece, and the bases left unmapped), the region to query without `assembly` for every current model there; it says when no part maps or the check could not run, and an empty result there is not called intergenic. GRCh37 `1:1560000-1600000` maps in 14 pieces and returns one gene (GRCh38: five); GRCh37 `1:1590000-1590100` maps in one piece and returns none, while its GRCh38 counterpart returns CDK11B. When the chromosome's length on that assembly cannot be read, unmapped bases are counted only up to the last piece. For GRCh37-era gene models themselves, use `ENSEMBL_BASE_URL`

---

### `ensembl_predict_variant` <sub>tool</sub>

- `variant` as HGVS without `/` (transcript-relative or genomic), region+allele with a single alternate allele (`chr:start-end[:strand]/allele` or `chr:start:end[:strand]/allele`; strand defaults to `1`; pass only the alternate allele, not `REF/ALT`, and make one call per alternate allele), a dbSNP rsID or another variant identifier recognized by Ensembl. Malformed region ranges (`start > end + 1`, non-positive/non-numeric bounds, invalid strand, empty allele), extra `/` in region alleles, any `/` in non-region inputs, `M`/`chrM` in region+allele inputs, and a bare `M` reference sequence in HGVS (`M:m.…`; `chrM` HGVS is forwarded unchecked), where Ensembl does not resolve them to the mitochondrion, fail as `invalid_notation`
- A VCF-style `17-7674220-C-T` or `17:7674220:C:T` has a 1-based position. SPDI `NC_000017.11:7674219:C:T` uses a zero-based offset and a versioned chromosome accession on the default assembly. Check the input reference against that assembly, including any anchor. `vcfStrings` reports available VCF spellings on the assembly VEP annotated
- A ClinVar, OMIM or UniProt identifier can return a whole multiallelic record. Colocated `synonyms` belong to the record. Some COSMIC and HGMD identifiers have only a position. The notice identifies missing alleles and the result omits placeholder VCF strings and severity
- `querySpecies` identifies the species used. A missing Ensembl transcript or protein HGVS reference can be retried under its verified species. A notice explains the change
- Region+allele coordinates are checked against the cached sequence-region length: a location wholly past the end fails as `not_found`, a range extending past the end emits a notice (Ensembl pads past-the-end reference bases with `N`), and a terminal insertion (`start = length + 1`, `end = length`) succeeds with no notice; an unavailable length lookup degrades cleanly. When a versioned Ensembl transcript or protein HGVS (`ENST…`, `ENSP…`, `ENSMUST…`) is annotated against a different version by Ensembl, `notice` reports both the submitted and annotated versions
- Returns the available most severe consequence, per-transcript impact (HIGH/MODERATE/LOW/MODIFIER), and colocated known variants (dbSNP, COSMIC, HGMD) with clinical significance, population allele frequencies, and a `somatic` flag. Errors: `invalid_notation`, `not_found`, `invalid_species`, `invalid_assembly`, `unmappable_region`
- Optional `assembly` (names and UCSC aliases as in `ensembl_get_sequence`) states the assembly of a region+allele or chromosome-position-reference-alternate input. VEP annotates the default assembly only, so the position is first mapped there with Ensembl's assembly map: one gap-free piece covering it goes to VEP on the mapped position, with a notice naming both positions, and a reverse-strand piece reverse-complements the allele (composing with a `-1` input). A position that maps to no piece, several, or part of one fails as `unmappable_region`; use an rsID or transcript HGVS instead. HGVS (a genomic `g.` position included) and identifier input ignore `assembly`, with a notice
- A region+allele input on strand `-1` has its allele reverse-complemented and is sent on the forward strand, with a notice; `-` and structural-variant terms (`DUP`, `DEL`) pass unchanged. A `-1` allele that equals the forward reference fails as `invalid_notation`, naming the forward request
- Each record and each colocated variant reports `strand`, and its alleles (`alleleString`, `variantAllele`, `clinicalSignificanceByAllele` keys) read on that strand; the exception is a colocated variant's `frequencies` keys, which read on the record's strand and match `variantAllele` as written. A transcript or protein HGVS on a reverse-strand gene reports `-1`. A notice appears when a record's strand differs from a colocated variant's
- Requests HGVS, VCF, canonical and MANE annotations on every input route. Consequences retain `variantAllele`, optional `canonical`, `maneSelect` and `manePlusClinical`, HGVS and available SIFT/PolyPhen prediction-score pairs, with scores shown as Ensembl stores them (`0`, not `0.000`); records retain `alleleString`
- Consequences within each record are ordered MANE Select first, then MANE Plus Clinical, then Ensembl canonical, then by impact (`HIGH`, `MODERATE`, `LOW`, `MODIFIER`, then none), with ties in Ensembl's order (transcript ID, alleles interleaved); the `max_transcript_consequences` cap keeps the leading rows. With multiple genes or alternate alleles, even a primary transcript can fall outside the cap. Compare the row count with `transcriptConsequencesTotal` and set `max_transcript_consequences` to `0` for all rows
- Colocated `frequencies` maps each allele to its populations (`af` and `afr`, `amr`, `eas`, `eur`, `sas` from 1000 Genomes, `gnomade…`, `gnomadg…`), for the alleles VEP evaluated only: a missing allele or population means none was reported, not `0`. `somatic` is `true` on COSMIC records. `clinicalSignificanceSomatic` is ClinVar's somatic classification at the position, as Ensembl writes it; it repeats on every colocated record there, names no allele, and is never merged into `clinicalSignificance`
- Colocated `clinicalSignificance` is aggregate, not a classification of the submitted allele. `clinicalSignificanceByAllele` preserves explicit per-allele terms and `clinicalSignificanceReferenceAllele` identifies their reference allele; absent annotations remain omitted. An empty allele key in Ensembl's per-allele terms is read as the deletion allele `-` when a colocated alternate allele is `-` or an anchored pure deletion (single-base, multi-base, right-, or two-sided anchor); insertions, delins, and malformed keys attribute nothing
- `max_transcript_consequences` and `max_pubmed_ids_per_variant` (default `10` each, `0` uncapped; `include_all_colocated_pubmed` lifts the PubMed cap) bound the result, while `transcriptConsequencesTotal` and `pubmedTotal` report the full counts; the truncation notice names only the cap(s) that fired
- Where supplied, `regulatoryConsequences` and `motifConsequences` have independent totals and share `max_regulatory_consequences` (10 per list per record, `0` for all). Use `ensembl_query_region` with `feature: ["regulatory"]` to find a regulatory feature's bounds

---

### `ensembl_get_homology` <sub>tool</sub>

- Exactly one of `symbol` (+ `species`, default `homo_sapiens`) or `id`; `type` is `orthologues` (default), `paralogues`, or `all`; `target_species` accepts a string or up to 100 names or numeric taxon strings. Blank selections are omitted. A positive taxon ID can select a species (`10090`, mouse) or clade (`40674`, mammals). When a `symbol` matches several source genes, the current symbol is resolved via lookup; if still ambiguous, the call fails as `ambiguous_symbol` listing candidate IDs and display names to retry by `id`
- For a missing source gene ID, a confirmed species mismatch triggers one retry in its own species. Check `querySpecies` and the notice. Grouped target results distinguish rejected targets from species with no reported homolog before paging
- A `target_species` outside the comparison Ensembl runs for the source species (a fly gene to `homo_sapiens`) is answered from Ensembl's pan-taxonomic comparison when it holds both species, with a notice saying so
- Paralogues are ranked by `percId`, highest first (rows without one last, ties in Ensembl's order); orthologues keep Ensembl's order, which starts near the source species but is not a relatedness ranking. With `type: "all"`, paralogue rows are ranked among their own positions and every other row, orthologue or homoeologue, keeps its own. The order is the same on every call. Homologs are paged by `offset` (default `0`) and `max_results` (default `25`; `0` returns every homolog from `offset`). `totalCount` reports the true count and `nextOffset` where the next page starts. Errors: `not_found`, `invalid_species` (unknown `species` or `target_species`), `ambiguous_symbol`, `target_not_compared` (a target outside the source species' comparison that the pan-taxonomic comparison cannot answer), `no_input`, `conflicting_input`
- `percId` and `percPos` are shown as Ensembl stores them; `type` is `ortholog_one2one`, `ortholog_one2many`, `ortholog_many2many`, `within_species_paralog`, `other_paralog`, or `gene_split`, plus `homoeolog_one2one`, `homoeolog_one2many`, or `homoeolog_many2many` for a polyploid genome's sub-genome copies (wheat), returned only with `type: "all"`
- Each row retains optional `targetProteinId` for `ensembl_get_sequence` with `type:"protein"`. Optional `targetSymbol` comes from a lookup of the returned page's distinct gene IDs, five per request and three requests at a time, sharing one ten-second budget bounded by the call's remaining deadline, with no retries. Missing names or failed lookups retain every primary homolog with a notice; cancellation still aborts

---

### `ensembl_get_xrefs` <sub>tool</sub>

- `id` (`ENSG…`/`ENST…`/`ENSP…`) required; optional `dbname` filter for one specific external database without `%` wildcards (preserving literal `_`, `/`, and spaces — e.g. `HGNC`, `Uniprot_gn`, `Uniprot/SWISSPROT` for the reviewed UniProt accession on the translation, `EntrezGene`, `MIM_GENE`, `RefSeq_mRNA`, `Reactome_gene` for gene pathways, `Reactome` for translation pathways, `GO`). Ensembl matches `dbname` against internal names only and answers any other string with an empty list, so an empty result is checked once against Ensembl's external database list (`/info/external_dbs/homo_sapiens`, kept for the process): an internal name in any case returns the empty success with a notice that the database exists; a display name or other spelling that matches exactly one internal name (`UniProtKB/Swiss-Prot`) is queried as that name, with a notice naming the mapping; one that matches several lists them; one that matches none lists up to 10 names containing it, or suggests omitting `dbname`
- Default `all_levels:false` queries the requested object's level. Set `all_levels:true` to include a gene's transcript and translation references, independently of `dbname`; for example, gene-level `RefSeq_mRNA` may need this or a transcript ID. With `all_levels:true`, exact repeats collapse before paging. `occurrenceCount` reports the number of matching rows when repeated. The response does not identify their owners. Cross-references keep Ensembl's own order (gene-level entries first, then transcript and translation entries) and are paged by `offset` (default `0`) and `max_results` (default `25`). `0` or a value above 5,000 returns 5,000 cross-references and says so; with `ENSEMBL_CLAMP_LIMITS=false` the schema advertises 5,000 as the maximum and rejects larger values instead. `totalCount` reports the full match count and `nextOffset` where the next page starts. Empty lists remain successful with `totalCount:0`. Errors: `not_found`, `invalid_dbname`
- Each reference carries how Ensembl assigned it (`infoType`: `DIRECT`, `DEPENDENT`, `PROJECTION`, …; `infoText`: its source, such as `UniProt` or the ortholog a projection came from) and its evidence codes (`linkageTypes`, GO evidence such as `IDA` or `IEA`) when supplied, so `GO` and `Projected GO` rows, and experimental and electronic annotations, stay distinct on both surfaces
- Nonempty `synonyms` list names on that reference. Check the gene's nomenclature database (such as HGNC, MGI or ZFIN_ID) for aliases

---

### `ensembl_map_coordinates` <sub>tool</sub>

- Map a 1-based inclusive region with `species`, `region`, `to_assembly` and optional `from_assembly` (default reference). A species prefix in the region takes precedence. For example, human `17:7674220-7674220` on GRCh38 maps to `17:7577538-7577538` on GRCh37
- Alternatively, give a transcript or protein `id`, `coordinate_type` (`cdna`, `cds`, `protein`), `start` and `end`. Positions are 1-based inclusive. The tool checks the requested span against the molecule's length. Noncoding transcripts support cDNA only
- `mappings` lists genomic pieces in source order. One codon can span two exons. Assembly, cDNA and CDS results include source intervals and `unmappedBases`. For proteins, Ensembl omits per-piece source intervals. Check notices for gaps

---

### `ensembl_get_phenotypes` <sub>tool</sub>

- Supply one gene `symbol`, stable gene `id`, `variant` ID or `region` of at most 100 bases on the default assembly. Species defaults to human. A gene ID's own species or a region prefix takes precedence. For a gene, `include_associated: true` adds linked variant associations and can take over a minute
- Region queries return one association per row with its parent variant ID. Filter by case-insensitive `source` before paging. The default page holds 25 associations. Use `nextOffset` as `offset` for the next page. The maximum is 5,000, including when `max_results` is zero
- An empty result means Ensembl returned no matching association. Direct variant results keep `variantClinicalSignificance` separate from individual associations. Each row names its source, which may have [its own terms](https://www.ensembl.org/info/about/legal/disclaimer.html)

---

### `ensembl://gene/{id}` <sub>resource</sub>

- `id` is a gene stable ID (`ENSG…`, or the species' own form: `AT1G01010`, `FBgn0000042`, `YFL039C`, `LRG_1`); a version suffix on an `ENS…` ID is optional and dropped
- Returns resolved `version` (when supplied), location, biotype, description, and transcript list (including available versions and MANE Select and Plus Clinical accessions). An ID Ensembl holds as a transcript, translation, or exon is refused as `wrong_object_type`, naming the type found, its parent, and where to read it. Errors: `not_found`, `wrong_object_type`

---

### `ensembl://transcript/{id}` <sub>resource</sub>

- `id` is a transcript stable ID (`ENST…`, or the species' own form: `AT1G01010.1`, `FBtr0070823`, `YFL039C_mRNA`, `LRG_1t1`); a version suffix on an `ENS…` or LRG ID is optional and dropped
- Returns resolved `version` (when supplied), parent gene, location, biotype, canonical flag, and length. An ID Ensembl holds as a gene, translation, or exon is refused as `wrong_object_type`, naming the type found, its parent, and where to read it. Errors: `not_found`, `wrong_object_type`

---

### `ensembl://species` <sub>resource</sub>

- No parameters — covers the endpoint default division (vertebrates, ~356 species on the default GRCh38 endpoint)
- Returns the first 50 species by internal name (including optional Ensembl `release`) with `totalCount`, `shown`, and `truncated`; a truncated body's `notice` points to `ensembl_list_species` (`offset`, `max_results`) for the rest
- For a named division, read `ensembl://species/{division}` instead

---

### `ensembl://species/{division}` <sub>resource</sub>

- `division` required: `EnsemblVertebrates`, `EnsemblPlants`, `EnsemblFungi`, `EnsemblMetazoa`, or `EnsemblProtists`
- Returns that division's first 50 species by internal name — internal name, display name, assembly, taxon ID, division, and optional Ensembl `release` — with `totalCount`, `shown`, and `truncated`; a truncated body's `notice` points to `ensembl_list_species` (`division`, `offset`, `max_results`) for the rest

---

### `ensembl_gene_dossier` <sub>prompt</sub>

- Arguments: `gene_symbol` required (trimmed; blank rejected); `species` optional (blank defaults to `homo_sapiens`)
- Sequences a 7-step workflow: resolve the gene → fetch the protein sequence (recording protein N/A and continuing when untranslated) → find variants in the locus → predict variant consequences (passing `species` on every call) → find model-organism orthologs in one grouped query → get external database IDs (`max_results=5000` at gene level for species nomenclature IDs, plus `Uniprot/SWISSPROT` on translated genes) → synthesize the dossier

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Ensembl-specific:

- Keyless REST API — no API key required; Ensembl REST is fully public at 55,000 req/hr
- Retries 429 responses (honoring `Retry-After`) and transient 5xx errors
- Upstream calls time out at 180 s per attempt and 240 s per call, so a stalled Ensembl fails instead of hanging
- Batch lookups use `POST /lookup/id` and `POST /lookup/symbol/{species}` to avoid N+1 round trips
- Older-assembly coordinates: `assembly` (`GRCh37` or `hg19` for human, `GRCm38` or `mm10` for mouse) on the region inputs of `ensembl_get_sequence`, `ensembl_query_region`, and `ensembl_predict_variant`; `ENSEMBL_BASE_URL` pointed at `https://grch37.rest.ensembl.org` serves GRCh37-era gene models and annotation across every tool
- Use `ensembl_map_coordinates` for liftover and spliced transcript or protein coordinates. Use `ensembl_get_phenotypes` for reported traits and their sources

Agent-friendly output:

- `ensembl_get_sequence` returns bounded windows (10,000 characters by default) with the full length and a `nextOffset` to continue
- `ensembl_list_species` is the discovery step for internal species names, 25 per page with a `nextOffset`
- Xref IDs from `ensembl_get_xrefs` are described as inputs for protein, disease, pathway, and structure servers; the `ensembl_gene_dossier` prompt chains 6 of the 9 tools

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http ensembl-mcp-server https://ensembl.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add ensembl-mcp-server -- npx -y @cyanheads/ensembl-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "ensembl-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/ensembl-mcp-server"]
    }
  }
}
```

Ensembl REST is public, so no API key is needed. For coordinates on GRCh37, pass `assembly` on a region input; set `ENSEMBL_BASE_URL` to `https://grch37.rest.ensembl.org` to query GRCh37-era gene models and annotation instead of GRCh38. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`.

| Variable | Description | Default |
|:---------|:------------|:--------|
| `ENSEMBL_BASE_URL` | Ensembl REST API base URL (HTTP/HTTPS, validated at startup; trailing slashes stripped). Override for GRCh37 (`https://grch37.rest.ensembl.org`) or a local mirror. | `https://rest.ensembl.org` |
| `ENSEMBL_CLAMP_LIMITS` | `ensembl_query_region`, `ensembl_get_xrefs` and `ensembl_get_phenotypes` clamp a `max_results` above 5,000 to 5,000 with a notice. Set `false` to advertise 5,000 as the schema maximum and reject larger values. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http` | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path | `/mcp` |
| `MCP_SESSION_MODE` | HTTP session mode: `auto`, `stateful`, or `stateless` | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth` | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.) | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only) | `<project-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable OpenTelemetry | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/ensembl-mcp-server.git
  cd ensembl-mcp-server && bun install
  cp .env.example .env   # optional: set ENSEMBL_BASE_URL for GRCh37 or a mirror
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/ensembl-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/ensembl-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/ensembl-mcp-server:latest"]`. To build locally, `docker build -t ensembl-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools/resources/prompts and inits services |
| `src/config` | Server-specific environment variable parsing and validation with Zod |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) — 9 tools |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`) — gene, transcript, species |
| `src/mcp-server/prompts` | Prompt definitions (`*.prompt.ts`) — gene dossier workflow |
| `src/services/ensembl` | Ensembl REST API client — HTTP, rate-limit handling, retry, error normalization |
| `tests/` | Unit and integration tests mirroring `src/` |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
