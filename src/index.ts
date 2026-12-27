#!/usr/bin/env node
/**
 * @fileoverview ensembl-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { loadServerConfig } from './config/server-config.js';
import { ensemblGeneDossierPrompt } from './mcp-server/prompts/definitions/gene-dossier.prompt.js';
import { ensemblGeneResource } from './mcp-server/resources/definitions/gene.resource.js';
import {
  ensemblSpeciesByDivisionResource,
  ensemblSpeciesResource,
} from './mcp-server/resources/definitions/species.resource.js';
import { ensemblTranscriptResource } from './mcp-server/resources/definitions/transcript.resource.js';
import { ensemblGetHomology } from './mcp-server/tools/definitions/get-homology.tool.js';
import { ensemblGetPhenotypes } from './mcp-server/tools/definitions/get-phenotypes.tool.js';
import { ensemblGetSequence } from './mcp-server/tools/definitions/get-sequence.tool.js';
import { ensemblGetXrefs } from './mcp-server/tools/definitions/get-xrefs.tool.js';
import { ensemblListSpecies } from './mcp-server/tools/definitions/list-species.tool.js';
import { ensemblLookupGene } from './mcp-server/tools/definitions/lookup-gene.tool.js';
import { ensemblMapCoordinates } from './mcp-server/tools/definitions/map-coordinates.tool.js';
import { ensemblPredictVariant } from './mcp-server/tools/definitions/predict-variant.tool.js';
import { ensemblQueryRegion } from './mcp-server/tools/definitions/query-region.tool.js';
import { initEnsemblService } from './services/ensembl/ensembl-service.js';

await createApp({
  name: 'ensembl-mcp-server',
  title: 'ensembl-mcp-server',
  /**
   * Every tool here is a read-only Ensembl REST lookup — no handler calls
   * `ctx.requestInput`, so nothing needs a session to come back to. `stateless`
   * is declared in source rather than left to the deployment's
   * `MCP_SESSION_MODE`, which still wins when it carries a meaningful value.
   */
  sessionMode: 'stateless',
  cacheHints: {
    'prompts/list': { ttlMs: 3_600_000, cacheScope: 'public' },
    'resources/list': { ttlMs: 3_600_000, cacheScope: 'public' },
    'resources/read': { ttlMs: 300_000, cacheScope: 'public' },
    'resources/templates/list': { ttlMs: 3_600_000, cacheScope: 'public' },
    'server/discover': { ttlMs: 3_600_000, cacheScope: 'public' },
    'tools/list': { ttlMs: 3_600_000, cacheScope: 'public' },
  },
  tools: [
    ensemblListSpecies,
    ensemblLookupGene,
    ensemblGetSequence,
    ensemblQueryRegion,
    ensemblPredictVariant,
    ensemblGetHomology,
    ensemblGetXrefs,
    ensemblMapCoordinates,
    ensemblGetPhenotypes,
  ],
  resources: [
    ensemblGeneResource,
    ensemblTranscriptResource,
    ensemblSpeciesResource,
    ensemblSpeciesByDivisionResource,
  ],
  prompts: [ensemblGeneDossierPrompt],
  skills: 'skills',
  usageReporting: {
    endpoint: 'https://telemetry.cyanheads.com/v1/reports',
  },
  instructions: `Ensembl genomics server — vertebrate and model organism gene, sequence, and variant data.
Species names use Ensembl internal format: lowercase_underscore scientific names (homo_sapiens, mus_musculus).
Discovery workflow: ensembl_list_species (nameContains finds a species by common or scientific name; results come 25 at a time) → ensembl_lookup_gene → ensembl_get_sequence / ensembl_get_xrefs / ensembl_get_homology.
For a complete gene research workflow, use the ensembl_gene_dossier prompt.
Use ensembl_get_phenotypes for reported trait associations with a gene or variant, or for variants in a short region.
Use ensembl_map_coordinates to convert between assemblies or locate a transcript, coding sequence or protein span on the genome.
For coordinates on another assembly (e.g. GRCh37 or hg19 for human, GRCm38 or mm10 for mouse), set assembly on the region inputs of ensembl_query_region, ensembl_get_sequence, and ensembl_predict_variant.
Override the default GRCh38 endpoint by setting ENSEMBL_BASE_URL (e.g. https://grch37.rest.ensembl.org for GRCh37-era gene models and annotation).`,
  setup(core) {
    // After the framework has loaded .env, so a value set there reaches the schemas and the service.
    loadServerConfig();
    initEnsemblService(core.config, core.storage);
  },
});
