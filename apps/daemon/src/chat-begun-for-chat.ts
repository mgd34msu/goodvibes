import type { DaemonContext } from './daemon-context.ts';

/**
 * A chat that begins for another one thinks as much as that one and follows the same instructions, where it was given
 * nothing of its own. Later neither changes with the other: what one reply was given may be over by then.
 */
export function beginLike({ engine }: Pick<DaemonContext, 'engine'>, sessionId: string, begunBy: string): void {
  const { reasoningEffort, systemPrompt } = engine.getSessionOverrides(begunBy) ?? {};
  if (reasoningEffort === undefined && systemPrompt === undefined) return;
  engine.setSessionOverrides(sessionId, { reasoningEffort, systemPrompt, ...engine.getSessionOverrides(sessionId) });
}
