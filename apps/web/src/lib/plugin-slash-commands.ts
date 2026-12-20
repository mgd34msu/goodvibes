import { useEffect, useState } from 'react';
import type { ConnectionState, GoodVibesClient } from '@goodvibes/client-runtime';

export interface SlashCommandSuggestion {
  readonly command: string;
  readonly description: string;
  readonly pluginId?: string | undefined;
}

export const BUILTIN_SLASH_SUGGESTIONS: readonly SlashCommandSuggestion[] = [
  { command: '/new', description: 'Start a new chat session' },
  { command: '/autonomy ', description: 'Set autonomy slider (off, low, medium, high, max, yolo)' },
  { command: '/model ', description: 'Set active model (e.g. anthropic/claude-sonnet-4)' },
  { command: '/mode ', description: 'Switch permission mode (ask, jev-decides, plan, just-vibes, yolo)' },
  { command: '/diff', description: 'Open Diff & Git inspector' },
  { command: '/git', description: 'Open Git & Diff multibuffer' },
  { command: '/terminal', description: 'Open Integrated Terminal (PTY)' },
  { command: '/preview', description: 'Open Live Preview panel' },
  { command: '/fleet', description: 'Open Agent Fleet cockpit' },
  { command: '/plugins', description: 'Open Plugin Panels inspector' },
  { command: '/reload', description: 'Reload sandboxed plugins in fresh VMs' },
  { command: '/work', description: 'Navigate to Work & Contracts' },
  { command: '/library', description: 'Navigate to Library (Memory, Knowledge, Skills)' },
  { command: '/personal', description: 'Navigate to Personal Ops' },
  { command: '/places', description: 'Navigate to Places & Phone Node' },
  { command: '/fork', description: 'Fork current session into a new branch' },
  { command: '/export', description: 'Export session as redacted Markdown' },
  { command: '/settings', description: 'Open Settings modal (or use Ctrl+K for all actions)' },
];

export interface RawPluginCommandDescriptor {
  readonly name?: string | undefined;
  readonly pluginId?: string | undefined;
  readonly description?: string | undefined;
}

export function normalizePluginSlashSuggestions(
  rawCommands: readonly RawPluginCommandDescriptor[] | undefined,
): readonly SlashCommandSuggestion[] {
  if (!Array.isArray(rawCommands)) return [];
  const seen = new Set<string>();
  const out: SlashCommandSuggestion[] = [];
  for (const item of rawCommands) {
    if (!item || typeof item !== 'object') continue;
    const cleanName = typeof item.name === 'string' ? item.name.trim().replace(/^\/+/, '') : '';
    if (!cleanName || /\s/.test(cleanName)) continue;
    const lower = cleanName.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const pluginId = typeof item.pluginId === 'string' && item.pluginId.trim() ? item.pluginId.trim() : undefined;
    const desc = typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : pluginId
        ? `Plugin command (${pluginId})`
        : 'Plugin command';
    out.push({
      command: `/${cleanName}`,
      description: pluginId ? `[${pluginId}] ${desc}` : desc,
      ...(pluginId ? { pluginId } : {}),
    });
  }
  return out;
}

export function mergeSlashSuggestions(
  builtins: readonly SlashCommandSuggestion[],
  pluginCmds: readonly SlashCommandSuggestion[],
): readonly SlashCommandSuggestion[] {
  if (pluginCmds.length === 0) return builtins;
  const seen = new Set<string>(builtins.map((b) => b.command.trim().toLowerCase()));
  const extra = pluginCmds.filter((p) => !seen.has(p.command.trim().toLowerCase()));
  return extra.length > 0 ? [...builtins, ...extra] : builtins;
}

export function usePluginSlashSuggestions(
  client: GoodVibesClient | null,
  connection: ConnectionState,
): readonly SlashCommandSuggestion[] {
  const [pluginCommands, setPluginCommands] = useState<readonly SlashCommandSuggestion[]>([]);

  useEffect(() => {
    if (!client || connection !== 'connected') {
      setPluginCommands([]);
      return undefined;
    }
    let cancelled = false;
    let gen = 0;

    const refresh = (): void => {
      const reqGen = ++gen;
      void client
        .call<{ readonly commands?: readonly RawPluginCommandDescriptor[] | undefined }>('plugins.list', {})
        .then((res) => {
          if (cancelled || reqGen !== gen) return;
          setPluginCommands(normalizePluginSlashSuggestions(res?.commands));
        })
        .catch(() => {
          if (!cancelled && reqGen === gen) {
            setPluginCommands([]);
          }
        });
    };

    refresh();

    const unsub = typeof client.subscribeEvents === 'function'
      ? client.subscribeEvents((env) => {
          const rawEv = (env as { event?: Record<string, unknown> })?.event;
          if (rawEv && rawEv['type'] === 'plugin.changed') {
            refresh();
          }
        })
      : undefined;

    return () => {
      cancelled = true;
      gen += 1;
      unsub?.();
    };
  }, [client, connection]);

  return pluginCommands;
}
