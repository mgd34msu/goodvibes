/** The decision model, from a client. */
import type { ConnectionTest } from '@goodvibes/contracts/connections';
import type { DecisionModelInput, DecisionModelSettings, DecisionTargetInput } from '@goodvibes/contracts/decision-model';
import type { ProgramRpcCall } from './program-models.ts';

/** A model on this computer may first have to be loaded, and another format is tried when the chosen one is wrong. */
const TEST_TIMEOUT_MS = 400_000;

export async function loadDecisionModel(call: ProgramRpcCall): Promise<DecisionModelSettings> {
  return await call('decision.model.get', {}) as DecisionModelSettings;
}

export async function saveDecisionModel(call: ProgramRpcCall, input: DecisionModelInput): Promise<DecisionModelSettings> {
  return await call('decision.model.save', { ...input }) as DecisionModelSettings;
}

/** Asks a decision model as it is typed. Nothing is stored. */
export async function testDecisionModel(call: ProgramRpcCall, target: DecisionTargetInput): Promise<ConnectionTest> {
  return await call('decision.model.test', { ...target }, { timeoutMs: TEST_TIMEOUT_MS }) as ConnectionTest;
}
