/** The web app loads this at its start, and `model-options.ts` only with what shows the options of a model. */
import type { ProgramRpcCall } from './program-models.ts';

/**
 * Sets the level of every conversation without one of its own, as one of `REASONING_CHOICES`. The conversation it is picked
 * in follows it too: a level of its own goes.
 */
export async function chooseReasoningEffort(
  call: ProgramRpcCall,
  choice: string,
  pickedIn?: { readonly id: string; readonly reasoningEffort?: string | undefined } | undefined,
): Promise<void> {
  const key = 'model.reasoningEffort';
  await (choice === 'auto' ? call('settings.delete', { key }) : call('settings.set', { key, value: choice }));
  if (pickedIn?.reasoningEffort) await call('session.setOverrides', { sessionId: pickedIn.id, reasoningEffort: null });
}
