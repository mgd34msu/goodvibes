import type { ProcessNode, ProcessRegistry } from './types.js';

type SourceSeedListener = (terminalNodes: readonly ProcessNode[]) => void;

/**
 * Module-internal side channel between ProcessRegistry and attachFleetEmitBridge.
 *
 * When a per-project native fleet source attaches after startup (for example,
 * the first time a project runs work), its ContractRunner may already hold
 * dozens of historical ended contracts on disk. Seeding those already-terminal
 * nodes into any attached emit-bridge before the next snapshot prevents the
 * bridge from fabricating STARTED + FINISHED bursts for history.
 */
const listenersByRegistry = new WeakMap<Pick<ProcessRegistry, 'subscribe'>, Set<SourceSeedListener>>();

export function registerSourceSeedListener(
  registry: Pick<ProcessRegistry, 'subscribe'>,
  listener: SourceSeedListener,
): () => void {
  let set = listenersByRegistry.get(registry);
  if (!set) {
    set = new Set();
    listenersByRegistry.set(registry, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listenersByRegistry.delete(registry);
  };
}

export function hasSourceSeedListeners(registry: Pick<ProcessRegistry, 'subscribe'>): boolean {
  const set = listenersByRegistry.get(registry);
  return set !== undefined && set.size > 0;
}

export function notifySourceSeed(
  registry: Pick<ProcessRegistry, 'subscribe'>,
  terminalNodes: readonly ProcessNode[],
): void {
  const set = listenersByRegistry.get(registry);
  if (!set || set.size === 0 || terminalNodes.length === 0) return;
  for (const listener of [...set]) {
    listener(terminalNodes);
  }
}
