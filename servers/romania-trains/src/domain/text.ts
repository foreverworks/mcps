/**
 * Station names as people type them and as Infofer writes them. Infofer mixes
 * the cedilla letters (ş, ţ) with the correct comma-below ones (ș, ț), even
 * within one file; a search must find "Brașov", "Braşov" and "Brasov" alike.
 * Pure.
 */

/** Lower case, no diacritics, punctuation as spaces, single spaces: "Bucureşti Nord Gr.A" is "bucuresti nord gr a". */
export const normalised = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Romanian's correct letters: comma below, not cedilla. */
export const displayName = (name: string): string =>
  name.replace(/ş/g, "ș").replace(/Ş/g, "Ș").replace(/ţ/g, "ț").replace(/Ţ/g, "Ț").replace(/\s+/g, " ").trim();
