/** The decision model, from a client: its calls, and what is typed in a form for it and not saved yet. */
import type { ConnectionTest } from '@goodvibes/contracts/connections';
import type { DecisionModelInput, DecisionModelSettings, DecisionTarget, DecisionTargetInput } from '@goodvibes/contracts/decision-model';
import type { ProgramRpcCall } from './program-models.ts';

/** A model on this computer may first have to be loaded, and another format is tried when the chosen one is wrong. */
const TEST_TIMEOUT_MS = 400_000;

export async function loadDecisionModel(call: ProgramRpcCall): Promise<DecisionModelSettings> {
  return await call('decision.model.get', {}) as DecisionModelSettings;
}

/** Asks a decision model as it is typed. Nothing is stored. */
export async function testDecisionModel(call: ProgramRpcCall, target: DecisionTargetInput): Promise<ConnectionTest> {
  return await call('decision.model.test', { ...target }, { timeoutMs: TEST_TIMEOUT_MS }) as ConnectionTest;
}

/** One of the models as a form shows it. */
export interface DecisionDraft extends DecisionTarget {
  /** Typed and not saved yet. */
  readonly key: string;
  readonly isKeyRemoved: boolean;
  /** Where it was before another address was typed: its key goes along. */
  readonly keyFrom?: string | undefined;
}

export type DecisionChange = Partial<DecisionDraft>;

/** What was typed and not saved yet. What is missing is as the service has it. */
export interface TypedDecisionModel {
  readonly main?: DecisionChange | undefined;
  readonly lowStakes?: DecisionChange | undefined;
  readonly fallbacks?: readonly DecisionDraft[] | undefined;
}

export const NEW_FALLBACK: DecisionTarget = { address: '', model: '', format: 'decision' };

export const decisionDraft = (target: DecisionTarget, change?: DecisionChange): DecisionDraft =>
  ({ ...target, key: '', isKeyRemoved: false, ...change });

export const decisionFallbacks = (settings: DecisionModelSettings, typed: TypedDecisionModel): readonly DecisionDraft[] =>
  typed.fallbacks ?? settings.fallbacks.map((fallback) => decisionDraft(fallback));

/** `usual` is where it is without an address, if there is such a place. */
export const anotherAddress = (before: Pick<DecisionDraft, 'address' | 'keyFrom'>, address: string, usual = ''): DecisionChange =>
  ({ address, keyFrom: before.keyFrom ?? (before.address.trim() || usual) });

export const decisionTargetInput = ({ address, model, format, key, isKeyRemoved, keyFrom }: DecisionDraft): DecisionTargetInput => ({
  address: address.trim(),
  model: model.trim(),
  format,
  ...(isKeyRemoved ? { key: null } : key.trim() ? { key: key.trim() } : keyFrom ? { keyFrom } : {}),
});

/** Saves what was typed. A fallback nothing was typed for is left out. */
export async function saveDecisionModel(
  call: ProgramRpcCall, settings: DecisionModelSettings, { main, lowStakes, fallbacks }: TypedDecisionModel,
): Promise<DecisionModelSettings> {
  const filledIn = fallbacks?.filter(({ address, model, key }) => address.trim() || model.trim() || key.trim());
  const input: DecisionModelInput = {
    ...(main ? { main: decisionTargetInput(decisionDraft(settings.main, main)) } : {}),
    ...(lowStakes && settings.lowStakes ? { lowStakes: decisionTargetInput(decisionDraft(settings.lowStakes, lowStakes)) } : {}),
    ...(filledIn ? { fallbacks: filledIn.map(decisionTargetInput) } : {}),
  };
  return await call('decision.model.save', { ...input }) as DecisionModelSettings;
}
