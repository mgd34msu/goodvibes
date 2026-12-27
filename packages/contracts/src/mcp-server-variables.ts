/** The variables of a local MCP server while they are filled in, for the web app and the terminal alike. */
import type { McpServerVariable } from './program-sign-ins.ts';

export interface McpVariableDraft {
  readonly name: string;
  readonly value: string;
  readonly isSecret: boolean;
  /** The one that is there already; a secret one comes without its value. */
  readonly saved?: McpServerVariable | undefined;
  readonly isRemoved?: boolean | undefined;
  /** For a new one: the one that was there under this name until it was removed elsewhere. */
  readonly was?: McpServerVariable | undefined;
}

/** What `mcp.servers.add` takes as `variables`: those to set, and `null` for those to remove. */
export type McpVariableChanges = Readonly<Record<string, { readonly value: string; readonly isShown?: boolean | undefined } | null>>;

export const NEW_VARIABLE: McpVariableDraft = { name: '', value: '', isSecret: true };

export function variableDrafts(saved: readonly McpServerVariable[] | undefined): McpVariableDraft[] {
  return (saved ?? []).map((one) => ({ name: one.name, value: one.value ?? '', isSecret: one.value === undefined, saved: one }));
}

const isTyped = ({ value, saved }: McpVariableDraft): boolean => value !== (saved?.value ?? '');
const asNew = ({ name, value, isSecret, saved }: McpVariableDraft): McpVariableDraft => ({ name, value, isSecret, was: saved });

/** Whether something is filled in that isn't saved. */
export const isVariableTouched = (draft: McpVariableDraft): boolean => (draft.saved
  ? draft.isRemoved === true || isTyped(draft) || draft.isSecret !== (draft.saved.value === undefined)
  : draft.name !== '' || draft.value !== '');

/**
 * What is filled in, once the variables were changed elsewhere: they stand as they are now, but for those with something
 * typed. One that is gone although its value was typed here becomes a new one.
 */
export function variableDraftsAfter(drafts: readonly McpVariableDraft[], saved: readonly McpServerVariable[] | undefined): readonly McpVariableDraft[] {
  const now = new Map(variableDrafts(saved).map((one) => [one.name, one]));
  /** It can be there again, too. */
  const before = drafts.map((draft) => (draft.was?.name === draft.name ? { ...draft, saved: draft.was, was: undefined } : draft));
  for (const draft of before) {
    const one = draft.saved && now.get(draft.saved.name);
    if (one && isVariableTouched(draft)) now.set(one.name, { ...draft, saved: one.saved });
  }
  return [
    ...now.values(),
    ...before.filter((draft) => !draft.saved).map((draft) => (draft.was && now.has(draft.was.name) ? { ...draft, was: undefined } : draft)),
    ...before.filter((draft) => draft.saved && !draft.isRemoved && !now.has(draft.saved.name) && isTyped(draft)).map(asNew),
  ];
}

/** The same once the server itself is gone: all of them are new then, and the value of a secret one has to be typed again. */
export function variableDraftsAnew(drafts: readonly McpVariableDraft[]): readonly McpVariableDraft[] {
  return drafts.filter(({ isRemoved }) => !isRemoved).map((draft) => (draft.saved ? asNew(draft) : draft));
}

/** What is to be changed; or why that isn't clear yet. */
export function variableChanges(drafts: readonly McpVariableDraft[]): { readonly changes: McpVariableChanges } | { readonly problem: string } {
  const changes: Record<string, { value: string; isShown?: boolean } | null> = {};
  const names = new Set<string>();
  for (const { saved, isRemoved, was, value, isSecret, ...draft } of drafts) {
    if (saved && isRemoved) {
      // One that is filled in anew under the same name takes its place.
      changes[saved.name] ??= null;
      continue;
    }
    const name = saved?.name ?? draft.name.trim();
    if (!name) {
      if (value) return { problem: 'A variable has no name.' };
      continue;
    }
    if (names.has(name)) return { problem: `The variable "${name}" is there twice.` };
    names.add(name);
    if (was && was.value === undefined && !value) return { problem: `Type the value of "${name}" again.` };
    const wasSecret = saved !== undefined && saved.value === undefined;
    if (wasSecret && !value) {
      if (!isSecret) return { problem: `Type the value of "${name}" again to have it shown from now on.` };
      continue;
    }
    if (saved && !wasSecret && !isSecret && value === saved.value) continue;
    changes[name] = { value, ...(isSecret ? {} : { isShown: true }) };
  }
  return { changes };
}
