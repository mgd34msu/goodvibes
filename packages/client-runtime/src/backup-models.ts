/** The models GoodVibes' own agent takes besides the one a chat has: when that gives no answer, and by how hard a message is. */
import type { ProgramRpcCall } from './program-models.ts';

export const DIFFICULTIES = ['fast', 'standard', 'deep'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];
export type ModelsByDifficulty = Readonly<Partial<Record<Difficulty, string>>>;

/** What stands at the backup models in the settings, in every app. */
export const BACKUP_WORDS = {
  title: 'Backup models',
  about: "When the model of a chat gives no answer, GoodVibes' own agent goes on with the first of these that does. It also takes one when the decision model is sure that the chat's model is not up to a message.",
  none: 'None are chosen.',
} as const;

/** The same for the models by difficulty. */
export const DIFFICULTY_WORDS = {
  title: 'Models by difficulty',
  about: "The decision model judges how hard each message to GoodVibes' own agent is, and the model you choose for that answers, also when the chat has another one.",
  /** What answers where none is chosen. */
  unset: "The chat's model",
  of: {
    fast: { name: 'Easy messages', such: 'a short question, a small edit' },
    standard: { name: 'Ordinary messages', such: 'a new feature, a bug to fix' },
    deep: { name: 'Hard messages', such: 'architecture, security, a bug that is hard to find' },
  },
} as const;

export interface BesideTheChats {
  /** In the order in which they are asked. */
  readonly backups: readonly string[];
  readonly byDifficulty: ModelsByDifficulty;
  /** Why no message is judged now. */
  readonly whyNotJudged?: string | undefined;
}

const nameIn = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export async function readBackupModels(call: ProgramRpcCall): Promise<BesideTheChats> {
  const stored = async (key: string): Promise<unknown> => (await call('settings.get', { key }) as { readonly value?: unknown }).value;
  const [backups, chosen, decision] = await Promise.all([
    stored('model.fallbackChain'),
    stored('routing.tierModels'),
    call('autonomy.get', {}) as Promise<{ readonly decisionModelAvailable?: boolean; readonly decisionModelFails?: boolean }>,
  ]);
  const of: Readonly<Record<string, unknown>> = typeof chosen === 'object' && chosen !== null ? { ...chosen } : {};
  let byDifficulty: ModelsByDifficulty = {};
  for (const difficulty of DIFFICULTIES) byDifficulty = withDifficulty(byDifficulty, difficulty, nameIn(of[difficulty]) || undefined);
  return {
    backups: Array.isArray(backups) ? backups.map(nameIn).filter(Boolean) : [],
    byDifficulty,
    whyNotJudged: decision.decisionModelAvailable !== false
      ? undefined
      : decision.decisionModelFails
        ? 'The decision model does not answer. Until it does, no message counts as easy or hard.'
        : 'No decision model is set, so the model of the chat answers every message.',
  };
}

export const saveBackups = (call: ProgramRpcCall, backups: readonly string[]): Promise<unknown> =>
  call('settings.set', { key: 'model.fallbackChain', value: backups.length > 0 ? backups : null });

export const saveByDifficulty = (call: ProgramRpcCall, models: ModelsByDifficulty): Promise<unknown> =>
  call('settings.set', { key: 'routing.tierModels', value: Object.values(models).some(Boolean) ? models : null });

/** With this one as the last of them. One that is there already goes to the end. */
export const withBackup = (backups: readonly string[], model: string): readonly string[] => [...backups.filter((one) => one !== model), model];

/** With the one at `at` asked so much later, or earlier. */
export function movedBackup(backups: readonly string[], at: number, by: 1 | -1): readonly string[] {
  const next = [...backups];
  next.splice(at + by, 0, ...next.splice(at, 1));
  return next;
}

/** With another model for these messages, or with that of the chat. */
export function withDifficulty(models: ModelsByDifficulty, difficulty: Difficulty, model: string | undefined): ModelsByDifficulty {
  const next: Partial<Record<Difficulty, string>> = { ...models };
  if (model === undefined) delete next[difficulty];
  else next[difficulty] = model;
  return next;
}
