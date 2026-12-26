import { useEffect, useState } from 'react';
import type { ConnectionState, GoodVibesClient } from '@goodvibes/client-runtime';
import { programCommandSummary, type ProgramCommands } from '@goodvibes/contracts/programs';
import { useReadings, type Reading, type WhyRead } from './readings.ts';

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
  { command: '/export', description: 'Export session as Markdown' },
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

const NO_SUGGESTIONS: readonly SlashCommandSuggestion[] = [];

/** The commands of the outside program that answers the session, read again whenever a command is begun. */
export function useProgramSlashSuggestions(
  client: GoodVibesClient | null,
  connection: ConnectionState,
  sessionId: string | undefined,
  isTypingCommand: boolean,
): readonly SlashCommandSuggestion[] {
  const [found, setFound] = useState<{ readonly sessionId: string; readonly commands: readonly SlashCommandSuggestion[] }>();

  useEffect(() => {
    if (!client || connection !== 'connected' || !sessionId || !isTypingCommand) return undefined;
    let isCancelled = false;
    void client.call<ProgramCommands>('session.commands', { sessionId })
      .then(({ program, commands }) => {
        if (isCancelled) return;
        setFound({
          sessionId,
          // The space leaves room for what the command is to work on.
          commands: commands.map((command) => ({
            command: `/${command.name} `,
            description: programCommandSummary(program, command),
          })),
        });
      })
      .catch(() => {});
    return () => {
      isCancelled = true;
    };
  }, [client, connection, sessionId, isTypingCommand]);

  return found && found.sessionId === sessionId ? found.commands : NO_SUGGESTIONS;
}

/** Calls back whenever a plugin has come up, changed or gone, until the returned function is called. */
export function onPluginChanged(client: GoodVibesClient, changed: () => void): () => void {
  return client.subscribeEvents?.((env) => {
    if ((env as { readonly event?: { readonly type?: unknown } | undefined }).event?.type === 'plugin.changed') changed();
  }) ?? (() => {});
}

/** The commands of the plugins, read again whenever a plugin changed or the connection is back. */
export function usePluginSlashSuggestions(client: GoodVibesClient | null, connection: ConnectionState): {
  readonly suggestions: readonly SlashCommandSuggestion[];
  readonly reading: Reading | undefined;
  /** For a press, which may ask for the passkey. */
  readonly load: () => void;
} {
  const [suggestions, setSuggestions] = useState(NO_SUGGESTIONS);
  const { readings, read } = useReadings(client);
  const load = (why: WhyRead): void => {
    void read<{ readonly commands?: readonly RawPluginCommandDescriptor[] | undefined } | undefined>(
      'commands', 'plugins.list', {}, (answer) => setSuggestions(normalizePluginSlashSuggestions(answer?.commands)), why,
    );
  };
  useEffect(() => () => setSuggestions(NO_SUGGESTIONS), [client]);
  useEffect(() => {
    if (!client || connection !== 'connected') return undefined;
    load({});
    return onPluginChanged(client, () => load({ isChanged: true }));
  }, [client, connection]);

  return { suggestions, reading: readings['commands'], load: () => load({ isByPerson: true }) };
}
