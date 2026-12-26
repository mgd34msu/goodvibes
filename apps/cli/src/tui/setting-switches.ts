/** What stands behind some of the switches in Settings and Setup. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** The question before YOLO. */
export const YOLO_QUESTION = 'Enable YOLO? Only what may never run is still refused, and you are asked about purchases.';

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

export const MODULE_SWITCH_OVER_SSH = 'You started with --ssh, so nothing runs on this computer. Modules cannot be switched on or off.';
export const PROGRAM_OVER_SSH = 'You started with --ssh, and only GoodVibes can work on the other computer.';
export const CHAT_OVER_SSH = 'You started with --ssh, and only chats with GoodVibes itself can work on the other computer.';
export const MCP_OVER_SSH = 'You started with --ssh, so nothing runs on this computer. Its MCP servers cannot be changed.';
export const PLUGINS_OVER_SSH = 'You started with --ssh, so the plugins stay as they are.';
export const DELEGATE_OVER_SSH = 'You started with --ssh, so nothing runs on this computer. No other agent can be given a task.';
export const CHANGES_OVER_SSH = 'You started with --ssh. For the changes on the other computer write !git status or !git diff.';
export const CHECKPOINTS_OVER_SSH = 'You started with --ssh. Checkpoints are only kept of files on this computer.';
export const WORKTREES_OVER_SSH = 'The worktrees of this computer cannot be used while GoodVibes works over --ssh.';
export const HOST_OVER_SSH = 'Another host cannot be chosen while GoodVibes works over --ssh.';
export const FILES_OVER_SSH = 'You started with --ssh, so @ does not add files of this computer. Ask the agent to read them on the other one.';

export const SIGN_IN_SETTING = 'auth.defaultProvider';
export const NO_SIGN_IN_PROVIDER = 'none';
/** What /login opens when it is given no name. */
export const SIGN_IN_PROVIDERS = [
  NO_SIGN_IN_PROVIDER, 'openai-codex', 'github-copilot', 'claude-code', 'codex', 'antigravity', 'openai', 'anthropic', 'google', 'openrouter', 'ollama',
] as const;

/** The provider picked in Settings, or undefined when there is none. */
export function signInProviderIn(stored: { readonly value?: unknown } | undefined): string | undefined {
  const name = typeof stored?.value === 'string' ? stored.value.trim() : '';
  return name && name !== NO_SIGN_IN_PROVIDER ? name : undefined;
}

export const readSignInProvider = async (client: Pick<GoodVibesClient, 'call'>): Promise<string | undefined> =>
  signInProviderIn(await client.call<{ value?: unknown }>('settings.get', { key: SIGN_IN_SETTING }).catch(() => undefined));
