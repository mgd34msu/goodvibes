import { AsyncLocalStorage } from 'node:async_hooks';

const pluginWorkspaceRootStorage = new AsyncLocalStorage<string>();

/**
 * Normalize an optional plugin workspace root string, returning `undefined` for empty/blank values.
 */
export function normalizePluginWorkspaceRoot(workspaceRoot: string | undefined): string | undefined {
  if (typeof workspaceRoot !== 'string') return undefined;
  const trimmed = workspaceRoot.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Execute `fn` with a per-invocation plugin workspace root bound in `AsyncLocalStorage`.
 * When `workspaceRoot` is `undefined` or blank, `fn` runs directly so any outer binding is preserved.
 */
export function runWithPluginWorkspaceRoot<T>(
  workspaceRoot: string | undefined,
  fn: () => T,
): T {
  const normalized = normalizePluginWorkspaceRoot(workspaceRoot);
  if (normalized === undefined) {
    return fn();
  }
  return pluginWorkspaceRootStorage.run(normalized, fn);
}

/**
 * Return the active per-invocation plugin workspace root bound by `runWithPluginWorkspaceRoot`,
 * or `undefined` when outside a scoped invocation.
 */
export function getActivePluginWorkspaceRoot(): string | undefined {
  return normalizePluginWorkspaceRoot(pluginWorkspaceRootStorage.getStore());
}
