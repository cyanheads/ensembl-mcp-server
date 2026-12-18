/**
 * @fileoverview `POST /archive/id` entries as rest.ensembl.org answers them (Ensembl 116): a
 * retired gene with one proposed replacement and a retired transcript with none.
 * @module tests/helpers/archive-entries
 */

/** ENSG00000238009, last in release 112 as version 7, with one proposed replacement. */
export const RETIRED_GENE = {
  is_current: '',
  assembly: 'GRCh38',
  type: 'Gene',
  version: 7,
  release: '112',
  possible_replacement: [{ score: 0.99, stable_id: 'ENSG00000241860' }],
  peptide: null,
  latest: 'ENSG00000238009.7',
  id: 'ENSG00000238009',
};

/** ENST00000610542, last in release 110 as version 1, with no replacement. */
export const RETIRED_TRANSCRIPT = {
  latest: 'ENST00000610542.1',
  peptide: null,
  id: 'ENST00000610542',
  release: '110',
  version: 1,
  possible_replacement: [],
  is_current: '',
  type: 'Transcript',
  assembly: 'GRCh38',
};
