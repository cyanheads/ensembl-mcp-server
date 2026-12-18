/**
 * @fileoverview Tests for the retired stable-ID recovery wording: a replacement is named for a
 * retry only where the surface takes its object type, and routed elsewhere otherwise.
 * @module tests/retired-id.test
 */

import { describe, expect, it } from 'vitest';
import { retiredIdData, retiredIdRecovery } from '@/mcp-server/retired-id.js';
import type { RetiredId } from '@/services/ensembl/types.js';

const retiredGene = (...replacements: Array<[string, number]>): RetiredId => ({
  objectType: 'Gene',
  lastRelease: 112,
  latest: 'ENSG00000238009.7',
  possibleReplacements: replacements.map(([id, score]) => ({ id, score })),
});

/** A surface that reads transcripts only, sending a gene ID where the transcript resource does. */
const transcriptsOnly = (id: string, objectType: string) =>
  objectType === 'Gene' ? `Read the gene with ensembl://gene/${id}.` : undefined;

/** A surface that reads genes, routing only other object types. */
const genesOnly = (id: string, objectType: string) =>
  objectType === 'Gene' ? undefined : `Read ${id} elsewhere.`;

const RETRY_ONE =
  "Retry with ENSG00000241860, the replacement Ensembl's ID mapping proposes, after confirming it is the intended feature.";

describe('retiredIdRecovery', () => {
  it('names the replacement for a retry when the surface states no routing', () => {
    expect(retiredIdRecovery(retiredGene(['ENSG00000241860', 0.99]))).toBe(RETRY_ONE);
  });

  it('names the replacement for a retry when the surface takes its object type', () => {
    expect(retiredIdRecovery(retiredGene(['ENSG00000241860', 0.99]), genesOnly)).toBe(RETRY_ONE);
  });

  it('routes the replacement to where its object type is read when the surface does not take it', () => {
    const recovery = retiredIdRecovery(retiredGene(['ENSG00000241860', 0.99]), transcriptsOnly);
    expect(recovery).toBe(
      "Ensembl's archive records this ID as object_type Gene, and its ID mapping proposes ENSG00000241860 in its place; confirm it is the intended feature. Read the gene with ensembl://gene/ENSG00000241860.",
    );
    expect(recovery).not.toContain('Retry with');
  });

  it('routes several replacements through a placeholder, listing each with its score', () => {
    const recovery = retiredIdRecovery(
      retiredGene(['ENSG00000000002', 0.6], ['ENSG00000000003', 0.85]),
      transcriptsOnly,
    );
    expect(recovery).toBe(
      "Ensembl's archive records this ID as object_type Gene, and its ID mapping proposes ENSG00000000002 (score 0.6), ENSG00000000003 (score 0.85) in its place; a higher score is a closer match, so confirm which is the intended feature. Read the gene with ensembl://gene/{id}.",
    );
  });

  it('keeps the several-replacement retry where the surface takes the object type', () => {
    expect(
      retiredIdRecovery(
        retiredGene(['ENSG00000000002', 0.6], ['ENSG00000000003', 0.85]),
        genesOnly,
      ),
    ).toBe(
      "Retry with one of the replacements Ensembl's ID mapping proposes (ENSG00000000002 (score 0.6), ENSG00000000003 (score 0.85)), after confirming which is the intended feature; a higher score is a closer match.",
    );
  });

  it('names no replacement and no route when Ensembl records none', () => {
    const none =
      'Ensembl records no replacement for this ID. Look the gene up by symbol with ensembl_lookup_gene to find its current stable ID, if it still has one.';
    expect(retiredIdRecovery(retiredGene())).toBe(none);
    expect(retiredIdRecovery(retiredGene(), transcriptsOnly)).toBe(none);
  });
});

describe('retiredIdData', () => {
  it("carries the archive's record, object type included, and the surface's recovery", () => {
    const retired = retiredGene(['ENSG00000241860', 0.99]);
    expect(retiredIdData(retired, transcriptsOnly)).toEqual({
      retired,
      recovery: { hint: retiredIdRecovery(retired, transcriptsOnly) },
    });
    expect(retiredIdData(retired, transcriptsOnly).recovery.hint).toContain(
      'ensembl://gene/ENSG00000241860',
    );
  });
});
