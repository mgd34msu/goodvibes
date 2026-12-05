/**
 * Classify a successful edit's warning string into which lenient fallback the
 * matcher used to land it, or null for a warning that is not a fallback notice.
 * Shared leaf between the edit matcher and tool-format telemetry so the phrases
 * and classifier stay in one place without pulling the matcher into telemetry.
 */
export const EDIT_FALLBACK_WHITESPACE_PHRASE = 'whitespace-normalized match';
export const EDIT_FALLBACK_FUZZY_LINES_PHRASE = 'fuzzy line match';

export function classifyEditFallbackWarning(warning: string): 'whitespace' | 'fuzzy-lines' | null {
  if (warning.includes(EDIT_FALLBACK_WHITESPACE_PHRASE)) return 'whitespace';
  if (warning.includes(EDIT_FALLBACK_FUZZY_LINES_PHRASE)) return 'fuzzy-lines';
  return null;
}
