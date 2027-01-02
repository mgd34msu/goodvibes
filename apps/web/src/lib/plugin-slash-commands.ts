import { useEffect, useState } from 'react';
import type { ConnectionState, GoodVibesClient } from '@goodvibes/client-runtime';
import { programCommandSummary, type ProgramCommands } from '@goodvibes/contracts/programs';
import { useReadings, type Reading, type WhyRead } from './use-readings.ts';
import { PLACES_MODULES, WORK_MODULES } from './page-modules.ts';
import { hasAppCommand, isSwitchedOff, libraryPages, mayDoEverything, personalPages, type Reach, type Rights } from './rights.ts';

export interface SlashCommandSuggestion {
  readonly command: string;
  readonly description: string;
  readonly pluginId?: string | undefined;
}

const PERSONAL_WORDS: Readonly<Record<ReturnType<typeof personalPages>[number], string>> = {
  calendar: 'calendar', mail: 'mail', occasions: 'dates', checkins: 'check-ins', payments: 'payments', home: 'Home Assistant', profile: 'about you',
};

/** What a page is called where it is looked for, with what is on it now. */
export const PAGE_TEXTS = {
  work: (reach: Reach): string => {
    const isOn = (behind: string | readonly string[]): boolean => mayDoEverything(reach.rights) && [behind].flat().some((id) => !isSwitchedOff(reach, id));
    return `Work (${[...(isOn(WORK_MODULES.contracts) ? ['contracts'] : []), ...(isOn(WORK_MODULES.automation) ? ['automation'] : []), 'approvals', 'agents', 'usage'].join(', ')})`;
  },
  library: (reach: Reach): string => `Library (${libraryPages(reach).join(', ')})`,
  personal: (reach: Reach): string => `Personal (${personalPages(reach).map((id) => PERSONAL_WORDS[id]).join(', ')})`,
  places: (reach: Reach): string => `Places (MCP servers, keys, ${isSwitchedOff(reach, PLACES_MODULES.channels) ? '' : 'channels, '}machines)`,
};

/** The answer to what works with the open chat, when there is none. */
export const NO_CHAT_YET = 'No chat is open yet. One begins with your first message.';

const builtinSuggestions = (reach: Reach): readonly SlashCommandSuggestion[] => [
  { command: '/new', description: 'New chat' },
  { command: '/autonomy ', description: 'How much the agent does without asking (off, low, medium, high, max, yolo)' },
  { command: '/model ', description: 'The model of this chat, such as anthropic/claude-sonnet-4' },
  { command: '/mode ', description: 'Permission mode (ask, jev-decides, plan, just-vibes, yolo)' },
  { command: '/diff', description: 'What was changed in the project' },
  { command: '/git', description: 'What was changed in the project, and Git' },
  { command: '/terminal', description: 'Terminal' },
  { command: '/preview', description: 'Preview of the page you are building' },
  { command: '/fleet', description: 'The agents at work' },
  { command: '/plugins', description: 'Panels of your plugins' },
  { command: '/reload', description: 'Load all plugins again' },
  { command: '/work', description: PAGE_TEXTS.work(reach) },
  { command: '/library', description: PAGE_TEXTS.library(reach) },
  { command: '/personal', description: PAGE_TEXTS.personal(reach) },
  { command: '/places', description: PAGE_TEXTS.places(reach) },
  { command: '/fork', description: 'Go on in a copy of this chat' },
  { command: '/export', description: 'Save this chat as Markdown' },
  { command: '/settings', description: 'Settings' },
];

/** Without those that lead to something that is switched off, or that this connection may not use. */
export const builtinSlashSuggestions = (reach: Reach): readonly SlashCommandSuggestion[] =>
  builtinSuggestions(reach).filter(({ command }) => hasAppCommand(reach, command));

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

/** The commands of the plugins, read as soon as the rights are known, and again whenever a plugin changed or the connection is back. */
export function usePluginSlashSuggestions(client: GoodVibesClient | null, connection: ConnectionState, rights?: Rights, isRightsKnown = true): {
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
    if (!client || connection !== 'connected' || !isRightsKnown || !mayDoEverything(rights)) return undefined;
    load({});
    return onPluginChanged(client, () => load({ isChanged: true }));
  }, [client, connection, rights, isRightsKnown]);

  return { suggestions, reading: readings['commands'], load: () => load({ isByPerson: true }) };
}
