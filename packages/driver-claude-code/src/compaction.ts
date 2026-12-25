/** When Claude Code shortens a conversation by itself, as it is set up now. */
import { join } from 'node:path';
import { MAX_COMPACT_TOKENS, MIN_COMPACT_TOKENS } from '@goodvibes/contracts';
import { asPlainRecord } from './approval-guard.ts';
import { claudeConfigDir, claudeSettingsVariables, managedClaudeSettings, readClaudeSettings, type ClaudeEnv } from './claude-settings.ts';

const isYes = (value: string | undefined): boolean => /^(?:1|true|yes|on)$/i.test(value?.trim() ?? '');

/** Claude Code pays no attention to a value outside its limits. */
function tokens(value: unknown): number | undefined {
  const count = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof count === 'number' && count >= MIN_COMPACT_TOKENS && count <= MAX_COMPACT_TOKENS ? count : undefined;
}

/** `compactAt` is what the account has set. Nothing when Claude Code decides it by the model. */
export function claudeCompaction(env: ClaudeEnv, compactAt: number | undefined, model: string | undefined): number | 'off' | undefined {
  const variables = { ...env, ...claudeSettingsVariables(env) };
  // The ones that count first are in front.
  const settings = [
    ...[...managedClaudeSettings(env)].reverse(),
    readClaudeSettings(join(claudeConfigDir(env, process.cwd()), 'settings.json')) ?? {},
  ];
  const first = (name: string): unknown => settings.find((all) => all[name] !== undefined)?.[name];
  if (isYes(variables['DISABLE_COMPACT']) || isYes(variables['DISABLE_AUTO_COMPACT']) || first('autoCompactEnabled') === false) return 'off';
  const known = compactAt ?? tokens(variables['CLAUDE_CODE_AUTO_COMPACT_WINDOW']);
  if (known !== undefined) return known;
  const ofModel = model && asPlainRecord(asPlainRecord(first('modelSettings'))?.[model])?.['autoCompactWindow'];
  return ofModel === 'auto' ? undefined : tokens(ofModel) ?? tokens(first('autoCompactWindow'));
}
