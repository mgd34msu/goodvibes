import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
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
    const reloaded = await invokeRpc<{
      readonly activeVmCount?: number | undefined;
      readonly plugins?: readonly unknown[] | undefined;
    }>('plugins.reload', {});
    const vmCount = typeof reloaded?.activeVmCount === 'number' ? reloaded.activeVmCount : 0;
    const pluginCount = Array.isArray(reloaded?.plugins) ? reloaded.plugins.length : 0;
    ctx.notify(`Reloaded plugins (${pluginCount} loaded, ${vmCount} active VMs)`, 'success');
    return true;
  }
  if (cmd === '/autonomy') {
    if (!arg) {
      ctx.openSettingsTab('permissions');
      ctx.notify(`Autonomy levels: ${AUTONOMY_LEVELS.join(', ')}`, 'info');
      return true;
    }
    if (!AUTONOMY_LEVELS.includes(arg as AutonomyLevel)) {
      ctx.notify(`Invalid autonomy level "${arg}". Expected one of: ${AUTONOMY_LEVELS.join(', ')}`, 'error');
      return true;
    }
    ctx.requestAutonomyChange(arg as AutonomyLevel);
    return true;
  }
  if (cmd === '/mode') {
    if (!arg) {
      ctx.openSettingsTab('permissions');
      ctx.notify(`Permission modes: ${PERMISSION_MODES.join(', ')}`, 'info');
      return true;
    }
    if (!PERMISSION_MODES.includes(arg as PermissionMode)) {
      ctx.notify(`Invalid mode "${arg}". Expected one of: ${PERMISSION_MODES.join(', ')}`, 'error');
      return true;
    }
    ctx.requestPermissionModeChange(arg as PermissionMode);
    return true;
  }
  if (cmd === '/model' && arg && invokeRpc) {
    const sid = ctx.activeSessionId ?? await ctx.ensureSession();
    if (sid) {
      await invokeRpc('session.update', { sessionId: sid, model: arg });
      ctx.notify(`Session model set to ${arg}`, 'success');
    }
    return true;
  }
  if (cmd === '/fork' && invokeRpc && ctx.activeSessionId) {
    const forked = await invokeRpc<SessionRecord>('session.fork', { sessionId: ctx.activeSessionId });
    ctx.setActiveSessionId(forked.id, { freshlyCreated: true });
    ctx.notify('Forked active session', 'success');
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
          ctx.notify(lines.join(' · ').slice(0, 280), 'success');
        } else if (invoked?.result !== undefined) {
          const text = typeof invoked.result === 'string' ? invoked.result : JSON.stringify(invoked.result);
          ctx.notify(text.slice(0, 280), 'success');
        } else {
          ctx.notify(`Ran plugin command /${match.name}`, 'success');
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
    { id: 'toggle-cockpit', label: 'Toggle Developer Cockpit', group: 'Cockpit', shortcut: 'Ctrl+J', run: ctx.toggleInspector },
    { id: 'open-artifacts', label: 'Open Session Artifacts Panel', group: 'Chat', shortcut: 'Ctrl+Shift+A', run: ctx.openArtifacts },
    { id: 'fork-session', label: 'Fork Current Session', group: 'Chat', run: ctx.forkCurrentSession },
    ...AUTONOMY_LEVELS.map((lvl) => ({
      id: `autonomy-${lvl}`,
      label: `Set Autonomy → ${lvl === 'yolo' ? 'YOLO!' : lvl}`,
      group: 'Autonomy',
      run: () => ctx.requestAutonomyChange(lvl),
    })),
    ...PERMISSION_MODES.map((m) => ({
      id: `mode-${m}`,
      label: `Switch Permission Mode → ${m}`,
      group: 'Permissions',
      run: () => ctx.requestPermissionModeChange(m),
    })),
    ...(['dark', 'light', 'neon', 'auto'] as const).map((t) => ({
      id: `theme-${t}`,
      label: `Switch Theme → ${t}`,
      group: 'Appearance',
      run: () => { ctx.setTheme(t); ctx.notify(`Theme set to ${t}`, 'info'); },
    })),
    { id: 'go-chat', label: 'Go to Chat', group: 'Navigate', run: () => ctx.navigate('chat') },
    { id: 'go-work', label: 'Go to Work & Contracts', group: 'Navigate', run: () => ctx.navigate('work') },
    { id: 'go-library', label: 'Go to Library (Memory, Knowledge, Skills)', group: 'Navigate', run: () => ctx.navigate('library') },
    { id: 'go-personal', label: 'Go to Personal Ops (Email, Calendar, Payments)', group: 'Navigate', run: () => ctx.navigate('personal') },
    { id: 'go-places', label: 'Go to Places & Infrastructure (MCP, Channels, Secrets)', group: 'Navigate', run: () => ctx.navigate('places') },
    { id: 'go-plugins-page', label: 'Go to Plugin Pages', group: 'Navigate', run: () => ctx.navigate('plugins') },
    { id: 'go-phone', label: 'Go to Mobile / Phone Node (Web Push & Capabilities)', group: 'Navigate', run: ctx.openPhoneNode },
    { id: 'open-diff', label: 'Open Diff & Git Multibuffer', group: 'Cockpit', run: () => ctx.openInspector('git') },
    { id: 'open-term', label: 'Open Integrated Terminal (PTY)', group: 'Cockpit', run: () => ctx.openInspector('terminal') },
    { id: 'open-preview', label: 'Open Live Preview', group: 'Cockpit', run: () => ctx.openInspector('preview') },
    { id: 'open-fleet', label: 'Open Agent Fleet', group: 'Cockpit', run: () => ctx.openInspector('fleet') },
    { id: 'open-plugins', label: 'Open Plugin Panels', group: 'Cockpit', run: () => ctx.openInspector('plugins') },
    { id: 'set-harnesses', label: 'Settings: Harnesses & Routing', group: 'Modals', shortcut: 'Ctrl+,', run: () => ctx.openSettingsTab('harnesses') },
    { id: 'set-providers', label: 'Settings: Providers & API Keys', group: 'Modals', run: () => ctx.openSettingsTab('providers') },
    { id: 'set-permissions', label: 'Settings: Permissions, Jev & Fallbacks', group: 'Modals', run: () => ctx.openSettingsTab('permissions') },
    { id: 'set-voice', label: 'Settings: Voice (TTS / STT)', group: 'Modals', run: () => ctx.openSettingsTab('voice') },
    { id: 'set-remote', label: 'Settings: Remote Pairing & QR Code', group: 'Modals', run: () => ctx.openSettingsTab('remote') },
    { id: 'set-modules', label: 'Settings: Enable / Disable Modules', group: 'Modals', run: () => ctx.openSettingsTab('modules') },
    { id: 'set-plugins', label: 'Settings: Plugins, Bundles & Trust', group: 'Modals', run: () => ctx.openSettingsTab('plugins') },
    { id: 'set-appearance', label: 'Settings: Theme & Density', group: 'Modals', run: () => ctx.openSettingsTab('appearance') },
    { id: 'set-migration', label: 'Settings: Import from GoodVibes v3', group: 'Modals', run: () => ctx.openSettingsTab('migration') },
    { id: 'open-shortcuts', label: 'Show Keyboard Shortcuts', group: 'App', shortcut: '?', run: ctx.openShortcuts },
  ];
}
