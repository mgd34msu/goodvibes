/** What stands behind some of the switches in Settings and Setup. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** Switches that turn a module on and off. */
const MODULE_BEHIND: Readonly<Record<string, string>> = {
  'memory.enabled': 'mod-memory',
  'telemetry.enabled': 'mod-observe',
  'voice.enabled': 'mod-voice',
  'devices.enabled': 'mod-remote-access',
  'channels.enabled': 'mod-channels',
};

export const moduleBehind = (settingKey: string): string | undefined => MODULE_BEHIND[settingKey];

export interface ListedModule {
  readonly id?: string | undefined;
  readonly enabled: boolean;
}

export function isModuleSwitchOn(settingKey: string, modules: readonly ListedModule[] | undefined): boolean {
  return modules?.some((m) => m.id === moduleBehind(settingKey) && m.enabled) ?? false;
}

export async function setModuleSwitch(client: GoodVibesClient, settingKey: string, enabled: boolean): Promise<void> {
  await client.call('modules.setEnabled', { moduleId: moduleBehind(settingKey), enabled });
}

export const MODULE_SWITCH_OVER_SSH = 'This switch cannot be changed while --ssh is active.';

export const SIGN_IN_SETTING = 'auth.defaultProvider';
export const NO_SIGN_IN_PROVIDER = 'none';
/** What /login opens when it is given no name. */
export const SIGN_IN_PROVIDERS = [
  NO_SIGN_IN_PROVIDER, 'openai-codex', 'github-copilot', 'claude-code', 'codex', 'antigravity', 'openai', 'anthropic', 'google', 'openrouter', 'ollama',
] as const;

/** The provider picked in Settings, or undefined when there is none. */
export async function readSignInProvider(client: Pick<GoodVibesClient, 'call'>): Promise<string | undefined> {
  const stored = await client.call<{ value?: unknown }>('settings.get', { key: SIGN_IN_SETTING }).catch(() => null);
  const name = typeof stored?.value === 'string' ? stored.value.trim() : '';
  return name && name !== NO_SIGN_IN_PROVIDER ? name : undefined;
}
