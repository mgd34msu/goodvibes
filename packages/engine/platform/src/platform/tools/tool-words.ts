/**
 * Process-wide registry of display words and descriptions for registered tool names.
 * Leaf module shared by ToolRegistry and ask/UI presentation without circular imports.
 */
import type { ToolActivity } from '@goodvibes/engine/contracts';

/**
 * The display words of every tool registered in this process, by name. A tool
 * name means the same tool in every registry of the process, so the terminal
 * renderers, which draw calls without a registry at hand, read the words here.
 */
const toolActivityByName = new Map<string, ToolActivity>();

const toolDescriptionByName = new Map<string, string>();

/** How many registries of this process hold each tool name; the words go when the last one lets the name go. */
const registryHoldersByName = new Map<string, number>();

export function retainToolName(name: string): void {
  registryHoldersByName.set(name, (registryHoldersByName.get(name) ?? 0) + 1);
}

/** Records the words of the latest registration of a tool name: a word it does not declare is not kept from an earlier one. */
export function recordToolWords(
  name: string,
  definition: { readonly activity?: ToolActivity | undefined; readonly description?: unknown },
): void {
  if (definition.activity) toolActivityByName.set(name, definition.activity);
  else toolActivityByName.delete(name);
  if (typeof definition.description === 'string' && definition.description.trim() !== '') {
    toolDescriptionByName.set(name, definition.description);
  } else {
    toolDescriptionByName.delete(name);
  }
}

export function releaseToolName(name: string): void {
  const holders = (registryHoldersByName.get(name) ?? 1) - 1;
  if (holders > 0) {
    registryHoldersByName.set(name, holders);
    return;
  }
  registryHoldersByName.delete(name);
  toolActivityByName.delete(name);
  toolDescriptionByName.delete(name);
}

/** A registered tool's own description, by its name: what an ask about a tool with no display words is worded from. */
export function toolDescriptionOf(name: string): string | undefined {
  return toolDescriptionByName.get(name);
}

/** The display words a registered tool declared, by its name; undefined for a tool that declared none. */
export function toolActivityOf(name: string): ToolActivity | undefined {
  return toolActivityByName.get(name);
}
