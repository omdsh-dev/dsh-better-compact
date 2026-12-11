/**
 * Deterministic exact-string extraction for rendered checkpoints.
 *
 * The image renderer keeps the checkpoint body legible, but exact tokens that
 * carry meaning in a later session — absolute paths, versions, hashes, opaque
 * call ids — are the first thing a rasterized page loses. The compaction
 * engine therefore repeats a bounded list of them as text beside the images:
 * the image carries structure and prose, the list carries the bytes.
 *
 * Extraction is intentionally lexical, not semantic: it never asks a model,
 * never rewrites a token, and stays stable across sessions. Items keep their
 * first-appearance order; a longer containing match replaces a shorter one so
 * a path is listed once, whole.
 */
/** Maximum number of listed strings; keeps the text block near a few hundred tokens. */
export declare const EXACT_STRINGS_MAX_ITEMS = 32;
/** Maximum characters of listed strings, before the header and bullets. */
export declare const EXACT_STRINGS_MAX_CHARS = 1000;
/**
 * Extract the exact strings worth repeating as text.
 * @param text - final checkpoint text that will be rasterized.
 * @returns verbatim strings in first-appearance order, deduplicated and capped.
 */
export declare function extractExactStrings(text: string): readonly string[];
/**
 * Model-facing lead-in for the repeated strings.
 * @param strings - extracted strings, in order.
 * @returns the text block body, or an empty string when there is nothing to repeat.
 */
export declare function formatExactStrings(strings: readonly string[]): string;
