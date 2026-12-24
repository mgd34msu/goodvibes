/** Consecutive missed deadlines after which a target is skipped for {@link DEADLINE_COOLDOWN_MS}. */
export const DEADLINE_MISSES_BEFORE_COOLDOWN = 3;
/** How long a target that kept missing its deadline is skipped. */
export const DEADLINE_COOLDOWN_MS = 60_000;

export interface CallLimitOptions {
  /** A shorter limit than this is not used, for work made of several calls. */
  readonly atLeastMs?: number | undefined;
  /** Called when the limit, not the caller, ended the work. */
  readonly onLimit?: (() => void) | undefined;
}

/**
 * Run work on `port` under a limit long enough for every configured target to take its turn, so a hanging
 * first target leaves time for its fallback. The limit is `port.callLimitMs`, or `fallbackMs` for a port that
 * does not say. It aborts with a `TimeoutError`, which the port counts as a missed deadline.
 */
export async function withCallLimit<T>(
  port: { readonly callLimitMs?: number | undefined },
  fallbackMs: number,
  parentSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  options: CallLimitOptions = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    options.onLimit?.();
    controller.abort(new DOMException('Decision timed out', 'TimeoutError'));
  }, Math.max(port.callLimitMs ?? fallbackMs, options.atLeastMs ?? 0));
  (timer as { unref?: () => void }).unref?.();
  const onParentAbort = (): void => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) onParentAbort();
  else parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}
