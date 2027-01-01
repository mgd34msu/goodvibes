/** What stands behind some of the switches in Settings and Setup. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isSwitchedOn } from '@goodvibes/contracts/module-start-failures';
import { canSignInTo } from '../program-login.ts';
import { getAllTuiThemes } from './themes.ts';
import type { TuiSessionState } from './tui-state.ts';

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

/** The open list of the modules, and the switches in Settings, show what was switched elsewhere. */
export async function followModuleSwitches(tui: TuiSessionState, renderNow: () => void): Promise<void> {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'modules' && screen?.kind !== 'settings') return;
  const { modules } = await tui.client.call<{ modules: ReadonlyArray<{ id: string; enabled: boolean; builtIn?: boolean; bootError?: string }> }>('modules.list', {});
  if (tui.closed || tui.activeWorkspaceModal !== screen) return;
  if (screen.kind === 'modules') {
    const now = new Map(modules.map((module) => [module.id, module]));
    screen.modules = screen.modules.map((shown) => {
      const listed = now.get(shown.id);
      return listed ? { ...shown, enabled: isSwitchedOn(listed), bootError: listed.bootError } : shown;
    });
  } else {
    const optional = modules.filter(({ builtIn }) => !builtIn);
    screen.modulesEnabled = optional.filter(({ enabled }) => enabled).length;
    screen.modulesTotal = optional.length;
    screen.entries = screen.entries.map((entry) => {
      if (entry.id === 'open:modules') return { ...entry, value: `${screen.modulesEnabled} of ${screen.modulesTotal} on` };
      if (entry.isNotRead || entry.settingKey === undefined || !moduleBehind(entry.settingKey)) return entry;
      return { ...entry, value: isModuleSwitchOn(entry.settingKey, modules) ? 'on' : 'off' };
    });
  }
  renderNow();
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

const THEME_SETTING = 'display.theme';
export const SIGN_IN_SETTING = 'auth.defaultProvider';
export const NO_SIGN_IN_PROVIDER = 'none';
/** What /login opens when it is given no name. */
export const SIGN_IN_PROVIDERS = [
  NO_SIGN_IN_PROVIDER, 'openai-codex', 'github-copilot', 'claude-code', 'codex', 'antigravity', 'openai', 'anthropic', 'google', 'openrouter', 'ollama',
] as const;

export function whyNoTheme(name: string, dataDir: string | undefined): string | undefined {
  const names = ['auto', 'system', ...getAllTuiThemes(dataDir).map(({ id }) => id)];
  return names.includes(name) ? undefined : `There is no theme "${name}". There are: ${names.join(', ')}`;
}

/** Why a theme or a provider can't be chosen by this name; undefined when there is one, and for every other setting. */
export async function whyNoSuchName(
  client: Pick<GoodVibesClient, 'call'>, key: string, value: unknown, dataDir: string | undefined,
): Promise<string | undefined> {
  const name = value === null ? '' : String(value).trim();
  if (!name) return undefined;
  if (key === THEME_SETTING) return whyNoTheme(name, dataDir);
  if (key !== SIGN_IN_SETTING || SIGN_IN_PROVIDERS.some((usual) => usual === name) || await canSignInTo(client, name)) return undefined;
  return `There is no provider or program "${name}". The usual ones are: ${SIGN_IN_PROVIDERS.join(', ')}`;
}

/** The provider picked in Settings, or undefined when there is none. */
export function signInProviderIn(stored: { readonly value?: unknown } | undefined): string | undefined {
  const name = typeof stored?.value === 'string' ? stored.value.trim() : '';
  return name && name !== NO_SIGN_IN_PROVIDER ? name : undefined;
}

export const readSignInProvider = async (client: Pick<GoodVibesClient, 'call'>): Promise<string | undefined> =>
  signInProviderIn(await client.call<{ value?: unknown }>('settings.get', { key: SIGN_IN_SETTING }).catch(() => undefined));
