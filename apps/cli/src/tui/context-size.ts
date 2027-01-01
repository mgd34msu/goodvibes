/** How much of a chat its model takes in at once, as a row of the settings. A model in Ollama is loaded with the size chosen here. */
import type { ProgramRpcCall } from '@goodvibes/client-runtime';
import type { SettingsModalEntry } from './modals.ts';

/** In place of the name of a setting, followed by the model. */
const KEY = 'context-size:';
const AUTOMATIC = 'automatic';
const SIZES = [8_192, 16_384, 32_768, 65_536, 131_072, 200_000, 262_144, 400_000, 1_048_576];

interface ContextSize {
  readonly resolved?: { readonly tokens: number; readonly provenance: string } | undefined;
}

export const loadContextSize = async (call: ProgramRpcCall, model: string): Promise<SettingsModalEntry | undefined> => {
  const { resolved } = await call('providers.contextWindows', { model }) as ContextSize;
  if (!resolved) return undefined;
  const isChosen = resolved.provenance === 'configured_cap';
  return {
    id: 'cycle:contextSize',
    category: 'Context',
    label: 'Context Size of This Model (tokens)',
    description: `How much of a chat ${model} takes in at once${isChosen ? '' : `. Automatic is ${resolved.tokens.toLocaleString('en-US')}`}. GoodVibes shortens a chat before it gets longer, and has Ollama load a model with this size.`,
    kind: 'cycle',
    settingKey: `${KEY}${model}`,
    value: isChosen ? String(resolved.tokens) : AUTOMATIC,
    choices: [AUTOMATIC, ...[...new Set([...SIZES, ...(isChosen ? [resolved.tokens] : [])])].sort((a, b) => a - b).map(String)],
  };
};

/** `undefined` when the key is that of a setting. */
export const keepContextSize = (call: ProgramRpcCall, key: string, value: unknown): Promise<unknown> | undefined =>
  (key.startsWith(KEY) ? call('providers.contextWindows.setOverride', { model: key.slice(KEY.length), tokens: value === AUTOMATIC ? null : Number(value) }) : undefined);
