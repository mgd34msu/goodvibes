/**
 * In-flight Pre:tool additionalContext notes keyed by nested tool call id.
 * Leaf module shared by permission prompt hooks and tool execution cleanup.
 */

const MAX_NESTED_PRE_TOOL_NOTES = 512;
const nestedPreToolNotes = new Map<string, string>();

export function rememberNestedPreToolNote(callId: string, note: string): void {
  if (nestedPreToolNotes.has(callId)) nestedPreToolNotes.delete(callId);
  nestedPreToolNotes.set(callId, note);
  while (nestedPreToolNotes.size > MAX_NESTED_PRE_TOOL_NOTES) {
    const oldest = nestedPreToolNotes.keys().next().value;
    if (oldest === undefined) break;
    nestedPreToolNotes.delete(oldest);
  }
}

/** Take and remove any stored Pre:tool additionalContext note for a nested call. */
export function takePreToolHookNote(callId: string): string | undefined {
  const note = nestedPreToolNotes.get(callId);
  if (note !== undefined) nestedPreToolNotes.delete(callId);
  return note;
}

/** Drop any stored Pre:tool additionalContext note when a nested call is denied, aborted, or exits early. */
export function clearPreToolHookNote(callId: string): void {
  nestedPreToolNotes.delete(callId);
}
