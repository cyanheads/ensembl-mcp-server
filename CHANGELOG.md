# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-27

Map coordinates between assemblies, look up phenotype associations and inspect regulatory and motif consequences from VEP.

## [0.7.6](changelog/0.7.x/0.7.6.md) — 2026-12-20

Region tools accept UCSC mouse assemblies and retry failed Ensembl checks.

## [0.7.5](changelog/0.7.x/0.7.5.md) — 2026-12-18

Region tools and variant prediction accept an assembly (GRCh37 and others), retired stable IDs name the release and replacements, sequences take repeat and feature masks, and VEP consequences and paralogue rows are ordered so the primary transcripts and closest paralogues come first.

## [0.7.4](changelog/0.7.x/0.7.4.md) — 2026-12-14

Validate HTTP 200 containers, check region bounds and clipping/N-padding, guard VEP aliases/alleles/HGVS versions, disambiguate homology symbols, expose version and release fields, and fix exon, strand-0, xref, and dossier edge cases.

## [0.7.3](changelog/0.7.x/0.7.3.md) — 2026-12-13

Enforce lookup object types, add ensembl_get_xrefs paging, accept VEP region+allele notation, fix deletion clinical terms, and adopt mcp-ts-core 0.13.27.

## [0.7.2](changelog/0.7.x/0.7.2.md) — 2026-11-14

ensembl_predict_variant reports strand on records and colocated variants and sends reverse-strand region input on the forward strand. ensembl_query_region and ensembl_get_homology page with offset and nextOffset. The gene and transcript resources refuse IDs Ensembl holds as another object type.

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-10-29

Homology to a target_species outside the source species' comparison is answered from Ensembl's pan-taxonomic comparison or fails with a declared reason. Xrefs gain infoType, infoText, and linkageTypes and separate GO from Projected GO. Non-Ensembl canonicalTranscript IDs lose a trailing dot.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-10-28

Publishes the ensembl-guide agent skill as an MCP resource and moves to mcp-ts-core 0.13.18, whose HTTP transport no longer retains memory on every request.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-10-25

Preserve literal text in genomics responses

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-10-18

Preserve variant annotations and bounded lookup results

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-10-13 · ⚠️ Breaking

Pages ensembl_list_species and caps the species resources at 50, resolves gene symbols through Ensembl aliases with typed batch results, adds one region grammar to ensembl_get_sequence and ensembl_query_region, and classifies Ensembl error envelopes instead of reporting outages as not found.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-10-08

Adopts mcp-ts-core 0.13.14: tool errors carry a request ID and their declared recovery hint with no server stack or request context in error data, numeric and boolean strings, a lone string for a list, and null optional arguments are repaired instead of rejected, and the Docker image installs dependencies on the build platform.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-09-23

ensembl_query_region caps its feature list (max_results) and returns assemblyName; ensembl_get_sequence returns bounded offset/max_length windows; oversized, reversed, and out-of-bounds regions classify as invalid_region; blank required identifiers are rejected at the schema across all tools

## [0.4.4](changelog/0.4.x/0.4.4.md) — 2026-09-19

mcp-ts-core 0.13.6 adoption: an unrecognized or misspelled argument key now succeeds instead of failing, argument rejections carry a reason and recovery hint under Invalid params, and every declared tool error closes with a (reason ...) suffix

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-08-22

MCP 2026-07-28 and SDK v2 adoption adds strict tool inputs, public cache hints, and an explicit stateless HTTP deployment

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-07-09

ensembl_predict_variant and ensembl_get_homology cap high-cardinality output (transcript consequences, PubMed IDs, homologs) by default with truthful totals and an uncap escape hatch; every declared ctx.fail site now surfaces a recovery hint

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-07-09

ensembl_get_sequence forwards expand_5prime/expand_3prime to stable-ID genomic lookups and accepts a bare chr:start-end region when species is set; mcp-ts-core 0.10.10 → 0.10.14 with a Bun supply-chain guard and Dockerfile hardening

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-07-03

ensembl_predict_variant accepts dbSNP rsIDs via a new VEP /id endpoint; ensembl_query_region exon rows carry parentId/rank; chromosome-name docs corrected; gene-dossier prompt's variant workflow now attributes impact to VEP

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-07-03 · 🛡️ Security

Adds a division-addressable ensembl://species/{division} resource; ensembl_get_homology symbol queries now return the resolved Ensembl stable gene ID as queryId; mcp-ts-core 0.10.10 clears 7 transitive vulnerabilities (bun audit 7 → 0)

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-06-21 · ⚠️ Breaking

Breaking: ensembl_get_sequence output field lengthInBp → length (unit-aware); ensembl_get_homology and ensembl_lookup_gene now reject more than one of symbol/id/ids/symbols; symbol descriptions corrected to state species defaults to homo_sapiens

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-06-20

mcp-ts-core ^0.10.6 → ^0.10.9; new check-dependency-specifiers devcheck gate; plugin-manifest packaging checks; fresh-scaffold/worktree devcheck guards; 14 skills re-synced; biome 2.5 + dep refresh

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-11

mcp-ts-core ^0.9.21 → ^0.10.6; name/title identity in createApp(); Dockerfile healthcheck + APP_VERSION label; bundle script runs clean-mcpb.ts

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-06

ensembl_query_region: invalid region strings raise the invalid_region contract; empty-result notice includes chr-prefix guidance

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-06

Public hosted endpoint at ensembl.caseyjhand.com/mcp

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-05 · 🛡️ Security

Initial public release — 7 tools, 3 resources, 1 prompt over the Ensembl REST API; security hardening strips internal URL from error data
