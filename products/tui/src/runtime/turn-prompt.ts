/**
 * Per-turn TUI system-prompt split with per-signal WeakMap memoization.
 *
 * Keeps the static system prompt byte-identical across turns (preserving BP1
 * prompt-cache stability) while routing per-turn dynamic supplements and notices
 * to the uncached trailing system block via `getDynamicSystemPrompt`.
 */

export interface TuiTurnPromptParts {
  readonly staticSystemPrompt: string;
  readonly dynamicSystemSuffix: string;
}

export interface TuiTurnPromptResolverDeps {
  readonly getStaticSystemPrompt: () => string;
  readonly readDynamicSupplement: (signal?: AbortSignal) => Promise<string>;
  readonly onSupplementError?: (error: unknown) => void;
}

export interface TuiTurnPromptResolver {
  readonly resolveTurnPrompt: (signal?: AbortSignal) => Promise<TuiTurnPromptParts>;
  readonly getSystemPrompt: (signal?: AbortSignal) => Promise<string>;
  readonly getDynamicSystemPrompt: (signal?: AbortSignal) => Promise<string | undefined>;
}

export function createTuiTurnPromptResolver(deps: TuiTurnPromptResolverDeps): TuiTurnPromptResolver {
  const promptBySignal = new WeakMap<AbortSignal, Promise<TuiTurnPromptParts>>();

  const resolveTurnPrompt = (signal?: AbortSignal): Promise<TuiTurnPromptParts> => {
    const existing = signal ? promptBySignal.get(signal) : undefined;
    if (existing) return existing;

    const staticSystemPrompt = deps.getStaticSystemPrompt();
    const pending = (async (): Promise<TuiTurnPromptParts> => {
      signal?.throwIfAborted();
      const supplement = await Promise.resolve()
        .then(() => deps.readDynamicSupplement(signal))
        .catch((error: unknown) => {
          signal?.throwIfAborted();
          deps.onSupplementError?.(error);
          return '';
        });
      signal?.throwIfAborted();
      return {
        staticSystemPrompt,
        dynamicSystemSuffix: supplement.trim(),
      };
    })();

    if (signal) promptBySignal.set(signal, pending);
    return pending;
  };

  return {
    resolveTurnPrompt,
    getSystemPrompt: async (signal) => (await resolveTurnPrompt(signal)).staticSystemPrompt,
    getDynamicSystemPrompt: async (signal) => (await resolveTurnPrompt(signal)).dynamicSystemSuffix || undefined,
  };
}
