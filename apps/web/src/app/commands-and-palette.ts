import { limitedLine, takeTypedModel, whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
  getAutonomyLevelSpec,
  PERMISSION_MODES,
  type AutonomyLevel,
  type PermissionMode,
} from '@goodvibes/contracts';
import { showCommandOutput } from '../components/CommandOutput.tsx';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import type { PaletteAction } from '../components/Overlays.tsx';
import type { SettingsSection } from '../components/SettingsModal.tsx';
import { plainNote } from '../lib/ansi-renderer.tsx';
import { assistantNow } from '../lib/assistant-state.ts';
import { NO_CHAT_YET, PAGE_TEXTS } from '../lib/plugin-slash-commands.ts';
import { hasAppCommand, hasDestination, hasInspectorTab, hasSettings, mayDoEverything, type Reach } from '../lib/rights.ts';
import { ALT_KEY, MOD_KEY } from '../lib/shortcut-registry.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { COLOR_THEMES, type UiTheme } from '../lib/themes.ts';
import type { Destination } from './routes-and-cluster.ts';

/** What a command of a plugin wrote gets a window of its own when it is longer. */
const NOTICE_CHARS = 280;

export interface AppSlashCommandContext extends Reach {
  readonly client: (Pick<GoodVibesClient, 'call'> & Partial<Pick<GoodVibesClient, 'subscribeState'>>) | null;
  readonly callRpc?: (<TResult = unknown>(method: string, params?: Record<string, unknown>) => Promise<TResult>) | undefined;
  readonly activeSessionId?: string | undefined;
  readonly activeCwd?: string | undefined;
  readonly ensureSession: () => Promise<string | undefined>;
  readonly handleNewChat: () => Promise<void>;
  readonly forkSession: (sessionId: string) => Promise<void>;
  readonly navigate: (dest: Destination) => void;
  readonly openInspector: (tab: InspectorTab) => void;
  readonly openSettingsTab: (tab?: SettingsSection) => void;
  readonly requestAutonomyChange: (level: AutonomyLevel) => void;
  readonly requestPermissionModeChange: (mode: PermissionMode) => void;
  readonly notify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export async function executeAppSlashCommand(raw: string, ctx: AppSlashCommandContext): Promise<boolean> {
  const typed = raw.trim();
  const [cmd = ''] = typed.split(/\s/, 1);
  // A plugin gets it as it was typed, with its lines.
  const arg = typed.slice(cmd.length).trim();
  const { client } = ctx;
  const invokeRpc = ctx.callRpc
    ?? (client ? <TResult = unknown>(method: string, params?: Record<string, unknown>) => client.call<TResult>(method, params) : null);
  if (cmd && !hasAppCommand(ctx, cmd)) {
    if (ctx.rights && !hasAppCommand({ rights: ctx.rights }, cmd)) ctx.notify(limitedLine(ctx.rights), 'error');
    else {
      ctx.openSettingsTab('modules');
      ctx.notify(cmd === '/library'
        ? 'Nothing of the Library is switched on. Memory, Knowledge, Skills, Prompt Templates and Bookmarks belong to it: switch on here what you want to use.'
        : 'Nothing under Personal is switched on. Calendar, Email, Dates and Occasions, Check-Ins, Payments, Home Assistant and Your Profile belong there: switch on here what you want to use.');
    }
    return true;
  }
  if (cmd === '/new') { await ctx.handleNewChat(); return true; }
  if (cmd === '/work') { ctx.navigate('work'); return true; }
  if (cmd === '/library') { ctx.navigate('library'); return true; }
  if (cmd === '/personal') { ctx.navigate('personal'); return true; }
  if (cmd === '/places') { ctx.navigate('places'); return true; }
  if (cmd === '/settings') { ctx.openSettingsTab(); return true; }
  if (cmd === '/diff' || cmd === '/git') { ctx.openInspector('git'); return true; }
  if (cmd === '/terminal') { ctx.openInspector('terminal'); return true; }
  if (cmd === '/preview') { ctx.openInspector('preview'); return true; }
  if (cmd === '/fleet') { ctx.openInspector('fleet'); return true; }
  if (cmd === '/plugins') { ctx.openInspector('plugins'); return true; }
  if (cmd === '/reload' && invokeRpc) {
    const reloaded = await invokeRpc<{ readonly activeVmCount?: number | undefined }>('plugins.reload', {});
    const running = typeof reloaded?.activeVmCount === 'number' ? reloaded.activeVmCount : 0;
    ctx.notify(running === 0 ? 'The plugins were loaded again. None is running.' : `The plugins were loaded again. ${running} ${running === 1 ? 'is' : 'are'} running.`, 'success');
    return true;
  }
  if (cmd === '/autonomy') {
    if (!arg) {
      ctx.openSettingsTab('permissions');
      return true;
    }
    if (!AUTONOMY_LEVELS.includes(arg as AutonomyLevel)) {
      ctx.notify(`There is no level "${arg}". The levels are ${AUTONOMY_LEVELS.join(', ')}.`, 'error');
      return true;
    }
    ctx.requestAutonomyChange(arg as AutonomyLevel);
    return true;
  }
  if (cmd === '/mode') {
    if (!arg) {
      ctx.openSettingsTab('permissions');
      return true;
    }
    if (!PERMISSION_MODES.includes(arg as PermissionMode)) {
      ctx.notify(`There is no permission mode "${arg}". The modes are ${PERMISSION_MODES.join(', ')}.`, 'error');
      return true;
    }
    ctx.requestPermissionModeChange(arg as PermissionMode);
    return true;
  }
  if (cmd === '/model' && arg && invokeRpc) {
    const sid = ctx.activeSessionId ?? await ctx.ensureSession();
    if (sid) ctx.notify(await takeTypedModel(invokeRpc, sid, arg, mayDoEverything(ctx.rights)), 'success');
    return true;
  }
  if (cmd === '/fork') {
    if (ctx.activeSessionId) await ctx.forkSession(ctx.activeSessionId);
    else ctx.notify(NO_CHAT_YET);
    return true;
  }
  // Dispatch unknown `/<name>` slash commands to registered daemon plugins (parity with CLI/TUI)
  if (cmd.startsWith('/') && client && invokeRpc && mayDoEverything(ctx.rights)) {
    const normalizedTarget = cmd.slice(1).trim().toLowerCase();
    if (normalizedTarget) {
      let registered: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }> = [];
      try {
        const listRes = await client.call<{
          readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
        }>('plugins.list', {});
        if (Array.isArray(listRes?.commands)) {
          registered = listRes.commands;
        }
      } catch {
        return false;
      }
      const match = registered.find((c) => c.name.trim().replace(/^\/+/, '').toLowerCase() === normalizedTarget);
      if (match) {
        const shownName = `/${match.name.replace(/^\/+/, '')}`;
        const invoked = await invokeRpc<{
          readonly output?: readonly string[] | undefined;
          readonly result?: unknown;
        }>('plugins.invokeCommand', {
          name: match.name,
          ...(arg ? { args: arg } : {}),
          ...(ctx.activeSessionId ? { sessionId: ctx.activeSessionId } : {}),
          ...(ctx.activeCwd ? { workspaceRoot: ctx.activeCwd } : {}),
        }).catch((err: unknown) => {
          throw isStepUpCancelledError(err) ? err : new Error(whyNotDone(`${shownName} failed`, err), { cause: err });
        });
        const show = (short: string, text: string): void => {
          if (short.length <= NOTICE_CHARS) ctx.notify(short, 'success');
          else showCommandOutput({ name: shownName, text }, client);
        };
        const lines = Array.isArray(invoked?.output) ? invoked.output.map((l) => String(l)) : [];
        // Colors are for the terminal, and a line of blanks says nothing.
        const said = lines.map(plainNote).filter(Boolean);
        const result = invoked?.result ?? '';
        const isText = typeof result === 'string';
        const given = isText ? plainNote(result) : JSON.stringify(result);
        if (said.length > 0) {
          show(said.join(' · '), lines.join('\n'));
        } else if (given) {
          show(given, isText ? result : JSON.stringify(result, null, 2));
        } else {
          ctx.notify(`${shownName} ran, and has nothing to show.`, 'success');
        }
        return true;
      }
    }
  }
  return false;
}

export interface AppPaletteContext extends Reach {
  readonly activeSessionId?: string | undefined;
  readonly forkCurrentSession: () => void;
  readonly handleNewChat: () => void;
  readonly toggleInspector: () => void;
  readonly openArtifacts: () => void;
  readonly requestAutonomyChange: (level: AutonomyLevel) => void;
  readonly requestPermissionModeChange: (mode: PermissionMode) => void;
  readonly setTheme: (t: UiTheme) => void;
  readonly navigate: (dest: Destination) => void;
  readonly openPhoneNode: () => void;
  readonly openInspector: (tab: InspectorTab) => void;
  readonly openSettingsTab: (tab?: SettingsSection) => void;
  readonly openShortcuts: () => void;
  readonly notify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function buildAppPaletteActions(ctx: AppPaletteContext): PaletteAction[] {
  const { rights } = ctx;
  const isEverythingHere = mayDoEverything(rights);
  const page = (id: string, label: string, to: Destination): PaletteAction[] =>
    hasDestination(ctx, to) ? [{ id, label, group: 'Go to', run: () => ctx.navigate(to) }] : [];
  const panel = (id: string, label: string, tab: InspectorTab): PaletteAction[] =>
    hasInspectorTab(rights, tab) ? [{ id, label, group: 'Side panel', run: () => ctx.openInspector(tab) }] : [];
  const settings = (id: string, label: string, section: SettingsSection): PaletteAction[] =>
    hasSettings(ctx, section) ? [{ id, label, group: 'Settings', run: () => ctx.openSettingsTab(section) }] : [];
  return [
    { id: 'new-chat', label: 'New Chat', group: 'Chat', shortcut: `${ALT_KEY}+N`, run: ctx.handleNewChat },
    { id: 'toggle-cockpit', label: 'Show or Hide the Side Panel', group: 'Side panel', shortcut: `${MOD_KEY}+J`, run: ctx.toggleInspector },
    { id: 'open-artifacts', label: 'Files of This Chat', group: 'Chat', shortcut: `${MOD_KEY}+Shift+A`, run: ctx.openArtifacts },
    ...(ctx.activeSessionId ? [{ id: 'fork-session', label: 'Fork This Chat', group: 'Chat', run: ctx.forkCurrentSession }] : []),
    ...(isEverythingHere ? AUTONOMY_LEVELS : []).map((lvl) => ({
      id: `autonomy-${lvl}`,
      label: `Autonomy: ${getAutonomyLevelSpec(lvl).label}`,
      group: 'Permissions',
      run: () => ctx.requestAutonomyChange(lvl),
    })),
    ...(isEverythingHere ? PERMISSION_MODES : []).map((m) => ({
      id: `mode-${m}`,
      label: `Permission mode: ${m}`,
      group: 'Permissions',
      run: () => ctx.requestPermissionModeChange(m),
    })),
    ...([{ id: 'dark', name: 'Dark' }, { id: 'light', name: 'Light' }, { id: 'auto', name: 'Auto' }, ...COLOR_THEMES] as const).map((t) => ({
      id: `theme-${t.id}`,
      label: `Theme: ${t.name}`,
      group: 'Appearance',
      run: () => ctx.setTheme(t.id),
    })),
    ...page('go-assistant', 'Assistant (your lasting chat)', 'assistant').map((action) => ({ ...action, run: () => (assistantNow()?.open ?? action.run)() })),
    ...page('go-assistant-list', 'List of the Assistant', 'assistant'),
    ...page('go-chat', 'Chat', 'chat'),
    ...page('go-work', PAGE_TEXTS.work(ctx), 'work'),
    ...page('go-library', PAGE_TEXTS.library(ctx), 'library'),
    ...page('go-personal', PAGE_TEXTS.personal(ctx), 'personal'),
    ...(isEverythingHere ? page('go-places', PAGE_TEXTS.places(ctx), 'places') : []),
    ...page('go-profile', 'Profile (your name, picture and token activity)', 'profile'),
    ...page('go-plugins-page', 'Pages of Plugins', 'plugins'),
    { id: 'go-phone', label: 'Phone (notifications, what it may do)', group: 'Go to', run: ctx.openPhoneNode },
    ...panel('open-diff', 'Diff / Git (what was changed)', 'git'),
    ...panel('open-term', 'Terminal', 'terminal'),
    ...panel('open-preview', 'Preview', 'preview'),
    ...panel('open-fleet', 'Fleet (the agents at work)', 'fleet'),
    ...panel('open-plugins', 'Panels of Plugins', 'plugins'),
    // The key belongs to the settings as a whole, whichever page they open at
    { id: 'open-settings', label: 'Settings', group: 'App', shortcut: `${MOD_KEY}+,`, run: () => ctx.openSettingsTab() },
    ...settings('set-harnesses', 'Programs', 'harnesses'),
    ...settings('set-providers', 'Providers (keys and subscriptions)', 'providers'),
    ...settings('set-assistant', 'Customize the Assistant', 'assistant'),
    ...settings('set-permissions','Permissions (rules and the decision model)', 'permissions'),
    ...settings('set-voice', 'Voice', 'voice'),
    ...settings('set-remote', 'Remote access (connect a phone or another computer)', 'remote'),
    ...settings('set-modules', 'Modules', 'modules'),
    ...settings('set-plugins', 'Plugins', 'plugins'),
    ...settings('set-appearance', 'Appearance (theme, spacing, motion)', 'appearance'),
    ...settings('set-diagnostics', 'Diagnostics and updates', 'diagnostics'),
    ...settings('set-migration', 'Import from GoodVibes 3', 'migration'),
    { id: 'open-shortcuts', label: 'Keyboard Shortcuts', group: 'App', shortcut: '?', run: ctx.openShortcuts },
  ];
}
