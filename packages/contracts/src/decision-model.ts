/**
 * The decision model, which decides at Medium and High what the agent may do without asking, as the service and
 * its clients see it. Without zod, so the web app's first load stays small.
 */
import { isAtServerOf, keyIsForLine } from './server-address.ts';

/** So long what the decision model decided is kept. What the user answered or was found right or wrong stays for good. */
export const DECISIONS_KEPT_DAYS = 30;
/** Said where the decisions are shown. */
export const DECISIONS_ARE_KEPT = `Decisions are kept for ${DECISIONS_KEPT_DAYS} days, those you allowed or refused yourself for good.`;

/** How a server is asked for a decision. */
export const DECISION_FORMATS= ['decision', 'laya', 'openai'] as const;
export type DecisionFormat = (typeof DECISION_FORMATS)[number];

export const DECISION_FORMAT_NAMES: Readonly<Record<DecisionFormat, string>> = {
  decision: 'Decision model',
  laya: 'Laya',
  openai: 'OpenAI',
};

/** What a form says under the chosen format. */
export const DECISION_FORMAT_HELP: Readonly<Record<DecisionFormat, string>> = {
  decision: 'For Jev and other models made for decisions.',
  laya: 'For a Laya server.',
  openai: 'For a chat model whose server says how sure it is of each word, as llama.cpp, vLLM, Ollama and LM Studio do.',
};

/** Where a decision model is and what it is called there. Fields of the main one are empty while its usual ones count. */
export interface DecisionTarget {
  readonly address: string;
  readonly model: string;
  readonly format: DecisionFormat;
  /** The variable or stored name a setting written by hand takes the key from. */
  readonly keyName?: string | undefined;
}

export interface DecisionModelKey {
  /** The server it is for. */
  readonly address: string;
  /** The variable it comes from; missing for one that GoodVibes keeps, which counts more. */
  readonly variable?: string | undefined;
}

export interface DecisionModelSettings {
  readonly main: DecisionTarget;
  /** What counts where a field of the main one is empty. */
  readonly usual: Pick<DecisionTarget, 'address' | 'model'>;
  /** The one address that is asked with a key only. */
  readonly hosted: string;
  /** Asked in this order when the main one does not answer. */
  readonly fallbacks: readonly DecisionTarget[];
  /** Asked instead of the main one where little can go wrong. */
  readonly lowStakes?: DecisionTarget | undefined;
  readonly keys: readonly DecisionModelKey[];
}

export interface DecisionTargetInput {
  readonly address: string;
  readonly model: string;
  readonly format: DecisionFormat;
  /** Missing: the one its server has. `null`: none. */
  readonly key?: string | null | undefined;
}

/** What is missing stays as it is. */
export interface DecisionModelInput {
  readonly main?: DecisionTargetInput | undefined;
  readonly fallbacks?: readonly DecisionTargetInput[] | undefined;
  readonly lowStakes?: DecisionTargetInput | undefined;
}

/** Where the key for an address comes from: kept by GoodVibes, or the name of a variable. Nothing: there is none for its server. */
export function decisionKeyOf(
  { usual, keys }: Pick<DecisionModelSettings, 'usual' | 'keys'>,
  { address, keyName }: Pick<DecisionTarget, 'address' | 'keyName'>,
): { readonly variable?: string | undefined } | undefined {
  if (keyName !== undefined) return { variable: keyName };
  const key = keys.find((one) => isAtServerOf(address.trim() || usual.address, one.address));
  return key && { variable: key.variable };
}

/** What a form says about an address without a key: whether it needs one, and that no other server's key is sent to it. */
export function noDecisionKeyLine({ usual, hosted, keys }: DecisionModelSettings, address: string): string {
  const optional = 'Leave it empty if none is needed.';
  const typed = address.trim() || usual.address;
  if (!URL.canParse(typed)) return optional;
  const isNeeded = isAtServerOf(typed, hosted);
  const line = isNeeded ? `${new URL(typed).host} needs a key.` : optional;
  const [other, ...more] = new Set(keys.map((key) => key.address));
  if (other === undefined) return line;
  return `${more.length === 0 ? keyIsForLine(other) : 'The keys that were given are for other servers and are not sent to this one.'} ${line}`;
}
