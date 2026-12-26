/**
 * What other coding agents run by themselves when the person starts them: the programs that their settings name, hooks,
 * plugins, and commands with programs in them. Not in here is what an agent writes at its work, such as its chats, caches and
 * sign-in: so it also works when a command starts it.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export interface AgentFolder {
  /** In the home folder. */
  readonly folder: string;
  /** The variable that names another place for this folder, and what lies in between there. */
  readonly moved?: readonly [variable: string, inside?: string];
  readonly files?: readonly string[];
  /** With an empty path, the folder as a whole. */
  readonly folders?: readonly string[];
}

/** Those that GoodVibes itself starts, and Cursor: closed also while they aren't there. */
const KNOWN: readonly AgentFolder[] = [
  {
    folder: '.claude', moved: ['CLAUDE_CONFIG_DIR'],
    // In the last one, one of its installers puts the program itself.
    files: ['settings.json', 'settings.local.json'], folders: ['hooks', 'plugins', 'commands', 'skills', 'agents', 'local'],
  },
  // The same goes for `packages`.
  { folder: '.codex', moved: ['CODEX_HOME'], files: ['config.toml', 'hooks.json'], folders: ['hooks', 'plugins', 'packages'] },
  // It takes packages for its plugins from there as well.
  { folder: '.config/opencode', moved: ['OPENCODE_CONFIG_DIR'], folders: [''] },
  { folder: '.opencode', folders: [''] },
  // Antigravity has its own in there too.
  {
    folder: '.gemini', moved: ['GEMINI_CLI_HOME', '.gemini'],
    files: [
      'settings.json', 'antigravity-cli/settings.json', 'antigravity/mcp_config.json', 'config/config.json', 'config/hooks.json', 'config/mcp_config.json',
    ],
    folders: ['extensions', 'commands', 'hooks', 'config/plugins'],
  },
  { folder: '.cursor', files: ['mcp.json', 'hooks.json'], folders: ['hooks', 'plugins', 'commands'] },
  { folder: '.config/muse', files: ['settings.json'] },
  { folder: '.local/share/muse', folders: ['plugins'] },
  { folder: '.config/goose', files: ['config.yaml'] },
];

/** Closed as soon as their folder is there. */
const OTHERS: readonly AgentFolder[] = [
  { folder: '.copilot', moved: ['COPILOT_HOME'], files: ['settings.json', 'mcp-config.json'], folders: ['hooks', 'installed-plugins'] },
  { folder: '.config/crush', folders: [''] },
  { folder: '.config/amp', files: ['settings.json'], folders: ['plugins'] },
  { folder: '.factory', files: ['settings.json', 'mcp.json', 'hooks.json'], folders: ['hooks', 'plugins', 'commands'] },
  { folder: '.grok', files: ['config.toml'], folders: ['hooks', 'plugins', 'commands'] },
  { folder: '.hermes', files: ['config.yaml'], folders: ['hooks', 'plugins'] },
  { folder: '.kiro', files: ['settings/mcp.json'], folders: ['agents', 'hooks'] },
  { folder: '.omp', files: ['agent/config.yml', 'agent/mcp.json'], folders: ['agent/extensions', 'agent/hooks', 'agent/tools', 'agent/commands', 'plugins'] },
  { folder: '.pi', files: ['agent/settings.json', 'agent/models.json'], folders: ['agent/extensions', 'agent/npm', 'agent/git'] },
  { folder: '.qwen', files: ['settings.json'], folders: ['extensions', 'commands', 'hooks'] },
  { folder: '.codeium/windsurf', files: ['mcp_config.json', 'hooks.json'] },
];

/** The folders that the person has chosen for these in GoodVibes, each with the usual one in whose place it stands. */
export type ChosenAgentFolders = Readonly<Partial<Record<'.claude' | '.codex', string>>>;

const chosenIn = new Set<() => ChosenAgentFolders>();

/** The service calls this at its start. The answer takes it back. Every command asks for the folders. */
export function useAgentFolders(folders: () => ChosenAgentFolders): () => void {
  chosenIn.add(folders);
  return () => { chosenIn.delete(folders); };
}

export interface AgentPlace {
  readonly path: string;
  readonly kind: 'file' | 'dir';
  /** The agent's folder that it is in. */
  readonly folder: string;
}

/** `places` tells where something of the home folder is: there, and where the person's variables have moved it to. */
export function agentPlaces(places: (inHome: string) => readonly string[], env: NodeJS.ProcessEnv): readonly AgentPlace[] {
  const chosen = [...chosenIn].flatMap((folders) => Object.entries(folders()));
  const foldersOf = ({ folder, moved: [variable = '', inside = ''] = [''] }: AgentFolder): readonly string[] => {
    const named = env[variable]?.trim();
    return [
      ...places(folder), ...(named && isAbsolute(named) ? [resolve(named, inside)] : []),
      ...chosen.flatMap(([usual, instead]) => (usual === folder ? [instead] : [])),
    ];
  };
  const placesOf = (one: AgentFolder, isClosed: (folder: string) => boolean): readonly AgentPlace[] => foldersOf(one).filter(isClosed).flatMap((folder) => [
    ...(one.files ?? []).map((path) => ({ path: join(folder, path), kind: 'file' as const, folder })),
    ...(one.folders ?? []).map((path) => ({ path: join(folder, path), kind: 'dir' as const, folder })),
  ]);
  const file = env['OPENCODE_CONFIG']?.trim();
  return [
    ...KNOWN.flatMap((one) => placesOf(one, () => true)),
    ...OTHERS.flatMap((one) => placesOf(one, existsSync)),
    ...places('.aider.conf.yml').map((path) => ({ path, kind: 'file' as const, folder: path })),
    ...(file && isAbsolute(file) ? [{ path: resolve(file), kind: 'file' as const, folder: resolve(file) }] : []),
  ];
}
