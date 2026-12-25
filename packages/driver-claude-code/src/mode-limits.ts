/**
 * The permission mode Claude Code is started in for a level. Its settings can forbid the two modes that
 * ask least; those are read from the files, so Claude Code need not be started to find out.
 */
import { join } from 'node:path';
import type { Settings } from '@anthropic-ai/claude-agent-sdk';
import type { AutonomyLevel } from '@goodvibes/contracts';
import { asPlainRecord } from './approval-guard.ts';
import { loadClaudeSdk } from './claude-query.ts';
import { claudeConfigDir, readClaudeSettings, type ClaudeEnv } from './claude-settings.ts';

export type ClaudePermissionMode = 'default' | 'plan' | 'acceptEdits' | 'auto' | 'bypassPermissions';

const MODE_BY_LEVEL: Readonly<Record<AutonomyLevel, ClaudePermissionMode>> = {
  off: 'plan',
  low: 'default',
  medium: 'acceptEdits',
  high: 'auto',
  max: 'bypassPermissions',
  yolo: 'bypassPermissions',
};

/** The settings with which a mode is forbidden, each by the value `disable`. */
const FORBIDS = [
  { setting: 'disableBypassPermissionsMode', mode: 'bypassPermissions' },
  { setting: 'disableAutoMode', mode: 'auto' },
] as const;

/** The modes the settings forbid. Another mode only takes the place of Full access, so nothing is read for the rest. */
export async function forbiddenClaudeModes(
  level: AutonomyLevel,
  { env, cwd }: { readonly env: ClaudeEnv; readonly cwd: string },
): Promise<ReadonlySet<ClaudePermissionMode>> {
  if (MODE_BY_LEVEL[level] !== 'bypassPermissions') return new Set();
  // The SDK looks for the user's folder in GoodVibes' own environment, so these two are read from the program's.
  const [own, remote] = ['settings.json', 'remote-settings.json'].map((name) => readClaudeSettings(join(claudeConfigDir(env, cwd), name)));
  const { resolveSettings } = await loadClaudeSdk();
  const inForce = await resolveSettings({
    cwd,
    settingSources: ['project', 'local'],
    ...(remote ? { serverManagedSettings: Object.assign<Settings, Record<string, unknown>>({}, remote) } : {}),
  }).then(({ effective }) => asPlainRecord(effective), () => null);
  // Claude Code takes `disableAutoMode` beside the permissions as well as among them.
  const places = [inForce, own, remote].flatMap((settings) => [settings, asPlainRecord(settings?.['permissions'])]);
  return new Set(FORBIDS.flatMap(({ setting, mode }) => (places.some((place) => place?.[setting] === 'disable') ? [mode] : [])));
}

/** The mode to start Claude Code in. `warning` is set when it cannot have the level's own mode. */
export function claudeModeForLevel(
  level: AutonomyLevel,
  forbidden: ReadonlySet<ClaudePermissionMode>,
): { readonly mode: ClaudePermissionMode; readonly warning?: string | undefined } {
  const mode = MODE_BY_LEVEL[level];
  if (!forbidden.has(mode)) return { mode };
  const why = "Claude Code's settings do not allow Full access.";
  return forbidden.has('auto')
    ? { mode: 'default', warning: `${why} It runs in its default mode and asks before acting.` }
    : { mode: 'auto', warning: `${why} It runs in Auto and asks for the rest.` };
}
