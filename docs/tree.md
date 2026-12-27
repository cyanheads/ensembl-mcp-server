# ensembl-mcp-server - Directory Structure

Generated on: 2026-12-27 16:20:06

```text
ensembl-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── ensembl-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── gene-dossier.prompt.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── gene.resource.ts
│   │   │       ├── species.resource.ts
│   │   │       └── transcript.resource.ts
│   │   ├── tools/
│   │   │   ├── definitions/
│   │   │   │   ├── get-homology.tool.ts
│   │   │   │   ├── get-phenotypes.tool.ts
│   │   │   │   ├── get-sequence.tool.ts
│   │   │   │   ├── get-xrefs.tool.ts
│   │   │   │   ├── list-species.tool.ts
│   │   │   │   ├── lookup-gene.tool.ts
│   │   │   │   ├── map-coordinates.tool.ts
│   │   │   │   ├── predict-variant.tool.ts
│   │   │   │   └── query-region.tool.ts
│   │   │   ├── normalize-punctuation.ts
│   │   │   ├── paging.ts
│   │   │   ├── region-grammar.ts
│   │   │   ├── render-heading.ts
│   │   │   ├── unknown-bases.ts
│   │   │   ├── variant-coordinates.ts
│   │   │   └── variation-filters.ts
│   │   └── retired-id.ts
│   ├── services/
│   │   └── ensembl/
│   │       ├── coordinate-mapping.ts
│   │       ├── ensembl-service.ts
│   │       ├── error-patterns.ts
│   │       ├── homology-targets.ts
│   │       ├── normalize-vep.ts
│   │       ├── phenotypes.ts
│   │       └── types.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── contract/
│   │   ├── markdown-parity.test.ts
│   │   ├── optional-fields.test.ts
│   │   └── tool-wire-contract.test.ts
│   ├── helpers/
│   │   ├── archive-entries.ts
│   │   ├── external-dbs.ts
│   │   ├── mouse-assembly.ts
│   │   └── read-markdown.ts
│   ├── prompts/
│   │   └── gene-dossier.prompt.test.ts
│   ├── resources/
│   │   ├── gene.resource.test.ts
│   │   ├── species.resource.test.ts
│   │   └── transcript.resource.test.ts
│   ├── scripts/
│   │   └── mcpb-agent-docs.test.ts
│   ├── services/
│   │   └── ensembl-service.test.ts
│   ├── tools/
│   │   ├── annotations.upstream.test.ts
│   │   ├── get-homology.tool.test.ts
│   │   ├── get-homology.upstream.test.ts
│   │   ├── get-phenotypes.upstream.test.ts
│   │   ├── get-sequence.tool.test.ts
│   │   ├── get-sequence.upstream.test.ts
│   │   ├── get-xrefs.tool.test.ts
│   │   ├── homology-targets.upstream.test.ts
│   │   ├── list-species.tool.test.ts
│   │   ├── lookup-gene.tool.test.ts
│   │   ├── lookup-gene.upstream.test.ts
│   │   ├── map-coordinates.upstream.test.ts
│   │   ├── predict-variant.tool.test.ts
│   │   ├── punctuation.test.ts
│   │   ├── query-region.tool.test.ts
│   │   ├── query-region.upstream.test.ts
│   │   ├── region-grammar.test.ts
│   │   ├── species-correction.upstream.test.ts
│   │   └── vep-annotations.test.ts
│   ├── index.test.ts
│   └── retired-id.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
