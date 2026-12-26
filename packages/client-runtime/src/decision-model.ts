/** The decision model, from a client. */
import type { DecisionModelInput, DecisionModelSettings } from '@goodvibes/contracts/decision-model';
import type { ProgramRpcCall } from './program-models.ts';

export async function loadDecisionModel(call: ProgramRpcCall): Promise<DecisionModelSettings> {
  return await call('decision.model.get', {}) as DecisionModelSettings;
}

export async function saveDecisionModel(call: ProgramRpcCall, input: DecisionModelInput): Promise<DecisionModelSettings> {
  return await call('decision.model.save', { ...input }) as DecisionModelSettings;
}
