/** The variables of a local MCP server while they are filled in, for the web app and the terminal alike. */
import type { McpServerVariable } from './program-sign-ins.ts';

export interface McpVariableDraft {
  readonly name: string;
  readonly value: string;
  readonly isSecret: boolean;
  /** The one that is there already; a secret one comes without its value. */
  readonly saved?: McpServerVariable | undefined;
  readonly isRemoved?: boolean | undefined;
}

/** What `mcp.servers.add` takes as `variables`: those to set, and `null` for those to remove. */
export type McpVariableChanges = Readonly<Record<string, { readonly value: string; readonly isShown?: boolean | undefined } | null>>;

export const NEW_VARIABLE: McpVariableDraft = { name: '', value: '', isSecret: true };

export function variableDrafts(saved: readonly McpServerVariable[] | undefined): McpVariableDraft[] {
  return (saved ?? []).map((one) => ({ name: one.name, value: one.value ?? '', isSecret: one.value === undefined, saved: one }));
}

/** What is to be changed; or why that isn't clear yet. */
export function variableChanges(drafts: readonly McpVariableDraft[]): { readonly changes: McpVariableChanges } | { readonly problem: string } {
  const changes: Record<string, { value: string; isShown?: boolean } | null> = {};
  const names = new Set<string>();
  for (const { saved, isRemoved, value, isSecret, ...draft } of drafts) {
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
