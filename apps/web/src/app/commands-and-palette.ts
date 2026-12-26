import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
  firstChars,
  getAutonomyLevelSpec,
  PERMISSION_MODES,
  type AutonomyLevel,
  type PermissionMode,
  type SessionRecord,
} from '@goodvibes/contracts';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import type { PaletteAction } from '../components/Overlays.tsx';
import type { SettingsSection, UiTheme } from '../components/SettingsModal.tsx';
import type { Destination } from './routes-and-cluster.ts';

export interface AppSlashCommandContext {
  readonly client: Pick<GoodVibesClient, 'call'> | null;
  readonly callRpc?: (<TResult = unknown>(method: string, params?: Record<string, unknown>) => Promise<TResult>) | undefined;
  readonly activeSessionId?: string | undefined;
  readonly activeCwd?: string | undefined;
  readonly ensureSession: () => Promise<string | undefined>;
  readonly setActiveSessionId: (id: string, opts?: { readonly freshlyCreated?: boolean | undefined }) => void;
  readonly handleNewChat: () => Promise<void>;
  readonly navigate: (dest: Destination) => void;
  readonly openInspector: (tab: InspectorTab) => void;
  readonly openSettingsTab: (tab?: SettingsSection) => void;
  readonly requestAutonomyChange: (level: AutonomyLevel) => void;
  readonly requestPermissionModeChange: (mode: PermissionMode) => void;
  readonly notify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export async function executeAppSlashCommand(raw: string, ctx: AppSlashCommandContext): Promise<boolean> {
  const [cmd, ...rest] = raw.trim().split(/\s+/);
  const arg = rest.join(' ').trim();
  const { client } = ctx;
  const invokeRpc = ctx.callRpc
    ?? (client ? <TResult = unknown>(method: string, params?: Record<string, unknown>) => client.call<TResult>(method, params) : null);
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
    if (sid) {
      await invokeRpc('session.update', { sessionId: sid, model: arg });
      ctx.notify(`This chat now uses ${arg}.`, 'success');
    }
    return true;
  }
  if (cmd === '/fork' && invokeRpc && ctx.activeSessionId) {
    const forked = await invokeRpc<SessionRecord>('session.fork', { sessionId: ctx.activeSessionId });
    ctx.setActiveSessionId(forked.id, { freshlyCreated: true });
    ctx.notify('Forked. You are in the new chat.', 'success');
    return true;
  }
  // Dispatch unknown `/<name>` slash commands to registered daemon plugins (parity with CLI/TUI)
  if (cmd?.startsWith('/') && client && invokeRpc) {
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
        const invoked = await invokeRpc<{
          readonly output?: readonly string[] | undefined;
          readonly result?: unknown;
        }>('plugins.invokeCommand', {
          name: match.name,
          ...(arg ? { args: arg } : {}),
          ...(ctx.activeSessionId ? { sessionId: ctx.activeSessionId } : {}),
          ...(ctx.activeCwd ? { workspaceRoot: ctx.activeCwd } : {}),
        });
        const lines = Array.isArray(invoked?.output) ? invoked.output.map((l) => String(l)).filter(Boolean) : [];
        if (lines.length > 0) {
          ctx.notify(firstChars(lines.join(' · '), 280), 'success');
        } else if (invoked?.result !== undefined) {
          const text = typeof invoked.result === 'string' ? invoked.result : JSON.stringify(invoked.result);
          ctx.notify(firstChars(text, 280), 'success');
        } else {
          ctx.notify(`/${match.name.replace(/^\/+/, '')} ran, and has nothing to show.`, 'success');
        }
        return true;
      }
    }
  }
  return false;
}

export interface AppPaletteContext {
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
  return [
    { id: 'new-chat', label: 'New Chat', group: 'Chat', shortcut: 'Alt+N', run: ctx.handleNewChat },
    { id: 'toggle-cockpit', label: 'Show or Hide the Side Panel', group: 'Side panel', shortcut: 'Ctrl+J', run: ctx.toggleInspector },
    { id: 'open-artifacts', label: 'Files of This Chat', group: 'Chat', shortcut: 'Ctrl+Shift+A', run: ctx.openArtifacts },
    { id: 'fork-session', label: 'Fork This Chat', group: 'Chat', run: ctx.forkCurrentSession },
    ...AUTONOMY_LEVELS.map((lvl) => ({
      id: `autonomy-${lvl}`,
      label: `Autonomy: ${getAutonomyLevelSpec(lvl).label}`,
      group: 'Permissions',
      run: () => ctx.requestAutonomyChange(lvl),
    })),
    ...PERMISSION_MODES.map((m) => ({
      id: `mode-${m}`,
      label: `Permission mode: ${m}`,
      group: 'Permissions',
      run: () => ctx.requestPermissionModeChange(m),
    })),
    ...(['dark', 'light', 'neon', 'auto'] as const).map((t) => ({
      id: `theme-${t}`,
      label: `Theme: ${t}`,
      group: 'Appearance',
      run: () => ctx.setTheme(t),
    })),
    { id: 'go-chat', label: 'Chat', group: 'Go to', run: () => ctx.navigate('chat') },
    { id: 'go-work', label: 'Work (projects, contracts, automation)', group: 'Go to', run: () => ctx.navigate('work') },
    { id: 'go-library', label: 'Library (memory, knowledge, skills)', group: 'Go to', run: () => ctx.navigate('library') },
    { id: 'go-personal', label: 'Personal (mail, calendar, payments)', group: 'Go to', run: () => ctx.navigate('personal') },
    { id: 'go-places', label: 'Places (MCP servers, keys, channels, machines)', group: 'Go to', run: () => ctx.navigate('places') },
    { id: 'go-plugins-page', label: 'Pages of Plugins', group: 'Go to', run: () => ctx.navigate('plugins') },
    { id: 'go-phone', label: 'Phone (notifications, what it may do)', group: 'Go to', run: ctx.openPhoneNode },
    { id: 'open-diff', label: 'Diff / Git (what was changed)', group: 'Side panel', run: () => ctx.openInspector('git') },
    { id: 'open-term', label: 'Terminal', group: 'Side panel', run: () => ctx.openInspector('terminal') },
    { id: 'open-preview', label: 'Preview', group: 'Side panel', run: () => ctx.openInspector('preview') },
    { id: 'open-fleet', label: 'Fleet (the agents at work)', group: 'Side panel', run: () => ctx.openInspector('fleet') },
    { id: 'open-plugins', label: 'Panels of Plugins', group: 'Side panel', run: () => ctx.openInspector('plugins') },
    { id: 'set-harnesses', label: 'Programs', group: 'Settings', shortcut: 'Ctrl+,', run: () => ctx.openSettingsTab('harnesses') },
    { id: 'set-providers', label: 'Providers (keys and subscriptions)', group: 'Settings', run: () => ctx.openSettingsTab('providers') },
    { id: 'set-permissions', label: 'Permissions (rules and the decision model)', group: 'Settings', run: () => ctx.openSettingsTab('permissions') },
    { id: 'set-voice', label: 'Voice', group: 'Settings', run: () => ctx.openSettingsTab('voice') },
    { id: 'set-remote', label: 'Remote access (connect a phone or another computer)', group: 'Settings', run: () => ctx.openSettingsTab('remote') },
    { id: 'set-modules', label: 'Modules', group: 'Settings', run: () => ctx.openSettingsTab('modules') },
    { id: 'set-plugins', label: 'Plugins and bundles', group: 'Settings', run: () => ctx.openSettingsTab('plugins') },
    { id: 'set-appearance', label: 'Appearance (theme, spacing, motion)', group: 'Settings', run: () => ctx.openSettingsTab('appearance') },
    { id: 'set-diagnostics', label: 'Diagnostics and updates', group: 'Settings', run: () => ctx.openSettingsTab('diagnostics') },
    { id: 'set-migration', label: 'Import from GoodVibes 3', group: 'Settings', run: () => ctx.openSettingsTab('migration') },
    { id: 'open-shortcuts', label: 'Keyboard Shortcuts', group: 'App', shortcut: '?', run: ctx.openShortcuts },
  ];
}
