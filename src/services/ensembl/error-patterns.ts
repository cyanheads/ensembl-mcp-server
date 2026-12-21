/** @fileoverview Ensembl REST error patterns shared by services and tool handlers. */

/** Ensembl quotes the species it could not resolve after this phrase. */
export const UNKNOWN_SPECIES = /can not find internal name for species/i;

/** Recover by retrying the same input after an Ensembl backend failure. */
export const RETRY_HINT = 'Retry the same request in a minute or two.';
