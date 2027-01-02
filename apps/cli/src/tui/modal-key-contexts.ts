import {
  formatKeyCombo,
  isKeyboardUnknown,
  KeybindingsManager,
  parseKeyText,
  type KeyContext,
} from './keybindings.ts';

/**
 * Declarative `KeyContext` catalog for every TUI workspace modal.
 * Registered automatically by `KeybindingsManager` so conflict detection (`getConflicts()`)
 * and dynamically generated shortcut help cover all modals as well as global chords.
 */
export const MODAL_KEY_CONTEXTS: readonly KeyContext[] = [
  {
    id: 'modal.picker',
    title: 'Menu',
    actions: [
      { id: 'picker.run', label: 'Run selected item', defaultBindings: ['enter'] },
      { id: 'picker.fill', label: 'Fill composer', defaultBindings: ['tab'] },
      { id: 'picker.clear', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'picker.close', label: 'Close palette', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.model',
    title: 'Models',
    actions: [
      { id: 'model.select', label: 'Use selected model / open provider', defaultBindings: ['enter'] },
      { id: 'model.pin', label: 'Pin the model, or take that back', defaultBindings: ['right'] },
      { id: 'model.category', label: 'Next price group', defaultBindings: ['tab'] },
      { id: 'model.group', label: 'Next way to group them', defaultBindings: ['ctrl+g'] },
      { id: 'model.available-only', label: 'Show only what is ready, or all', defaultBindings: ['ctrl+a'] },
      { id: 'model.refresh', label: 'Load the models again', defaultBindings: ['ctrl+r'] },
      { id: 'model.providers', label: 'Open Providers', defaultBindings: ['ctrl+p'] },
      { id: 'model.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'model.back', label: 'Back / close', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.providers',
    title: 'Providers',
    actions: [
      { id: 'providers.select', label: 'Enter a key or sign in', defaultBindings: ['enter'] },
      { id: 'providers.filter', label: 'Next group of providers', defaultBindings: ['tab'] },
      { id: 'providers.oauth', label: 'Sign in, or open the page of a sign-in', defaultBindings: ['ctrl+o'] },
      { id: 'providers.remove-key', label: 'Remove the saved key', defaultBindings: ['ctrl+x'] },
      { id: 'providers.refresh', label: 'Load the providers again', defaultBindings: ['ctrl+r'] },
      { id: 'providers.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'providers.copy-code', label: 'Copy the code or link of a sign-in', defaultBindings: ['ctrl+y'], scope: 'oauth-pending' },
      { id: 'providers.email', label: 'Show the email of a signed-in program', defaultBindings: ['ctrl+e'] },
      { id: 'providers.servers', label: 'Use the left out MCP servers of a program again', defaultBindings: ['ctrl+s'] },
      { id: 'providers.close', label: 'Close modal', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.program-server',
    title: 'MCP Server of a Program',
    actions: [
      { id: 'program-server.choose', label: 'Do what is selected', defaultBindings: ['enter'] },
      { id: 'program-server.copy', label: 'Copy the link of a sign-in', defaultBindings: ['ctrl+y'], scope: 'sign-in' },
      { id: 'program-server.close', label: 'Cancel the sign-in / close', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.changes',
    title: 'Changes',
    actions: [
      { id: 'changes.scope', label: 'Cycle diff scope', defaultBindings: ['tab'] },
      { id: 'changes.stage', label: 'Stage / unstage file', defaultBindings: ['s'] },
      { id: 'changes.revert', label: 'Revert file changes', defaultBindings: ['r'] },
      { id: 'changes.comment', label: 'Add review comment', defaultBindings: ['c'] },
      { id: 'changes.commit', label: 'Commit staged changes', defaultBindings: ['g'] },
      { id: 'changes.reviewed', label: 'Toggle reviewed mark', defaultBindings: ['m'] },
      { id: 'changes.diff-scroll-up', label: 'Scroll diff up', defaultBindings: ['left'] },
      { id: 'changes.diff-scroll-down', label: 'Scroll diff down', defaultBindings: ['right'] },
      { id: 'changes.close', label: 'Close Changes modal', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.mcp',
    title: 'MCP Servers',
    actions: [
      { id: 'mcp.connect', label: 'Sign in to the MCP server, or reconnect it', defaultBindings: ['enter'] },
      { id: 'mcp.sign-out', label: 'Sign out of the MCP server', defaultBindings: ['ctrl+x'] },
      { id: 'mcp.copy', label: 'Copy the link of a sign-in', defaultBindings: ['ctrl+y'], scope: 'sign-in' },
      { id: 'mcp.add', label: 'Add MCP server', defaultBindings: ['ctrl+n'] },
      { id: 'mcp.edit', label: 'Edit MCP server', defaultBindings: ['ctrl+e'] },
      { id: 'mcp.delete', label: 'Remove MCP server', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'mcp.import', label: 'Import .mcp.json', defaultBindings: ['ctrl+o'] },
      { id: 'mcp.reload', label: 'Reload MCP servers', defaultBindings: ['ctrl+r'] },
      { id: 'mcp.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'mcp.close', label: 'Cancel the sign-in / close MCP modal', defaultBindings: ['escape'] },
      { id: 'mcp.confirm-delete', label: 'Confirm server removal', defaultBindings: ['y', 'enter'], scope: 'confirm' },
      { id: 'mcp.cancel-delete', label: 'Cancel server removal', defaultBindings: ['n', 'escape'], scope: 'confirm' },
      { id: 'mcp.form-save', label: 'Save MCP server form', defaultBindings: ['enter'], scope: 'form' },
    ],
  },
  {
    id: 'modal.settings',
    title: 'Settings',
    actions: [
      { id: 'settings.switch-pane', label: 'Switch sidebar / rows pane', defaultBindings: ['tab'] },
      { id: 'settings.toggle', label: 'Change / activate setting', defaultBindings: ['enter', 'space'] },
      { id: 'settings.cycle-prev', label: 'Previous choice', defaultBindings: ['left'] },
      { id: 'settings.cycle-next', label: 'Next choice', defaultBindings: ['right'] },
      { id: 'settings.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'settings.close', label: 'Close Settings', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.permissions',
    title: 'Permissions',
    actions: [
      { id: 'permissions.tab-next', label: 'Next tab', defaultBindings: ['tab', 'right'] },
      { id: 'permissions.tab-prev', label: 'Previous tab', defaultBindings: ['shift+tab', 'left'] },
      { id: 'permissions.add-never-run', label: 'Add a command that never runs', defaultBindings: ['ctrl+n'] },
      { id: 'permissions.delete', label: 'Delete selected rule', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'permissions.close', label: 'Close Permissions', defaultBindings: ['escape'] },
      { id: 'permissions.clear-draft', label: 'Empty the line that is typed in', defaultBindings: ['ctrl+u'], scope: 'draft' },
    ],
  },
  {
    id: 'modal.approval',
    title: 'Something Waits for Your Answer',
    actions: [
      { id: 'approval.once', label: 'Approve once', defaultBindings: ['y'] },
      { id: 'approval.online', label: 'Approve once, with the network', defaultBindings: ['o'] },
      { id: 'approval.session', label: 'Approve for this chat', defaultBindings: ['a'] },
      { id: 'approval.workspace', label: 'Approve for this project', defaultBindings: ['w'] },
      { id: 'approval.always', label: 'Approve always', defaultBindings: ['shift+a'] },
      { id: 'approval.deny', label: 'Deny action', defaultBindings: ['n'] },
      { id: 'approval.detail', label: 'Inspect approval details', defaultBindings: ['d', 'alt+d'] },
      { id: 'approval.close', label: 'Close approval detail', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.sessions',
    title: 'Chats',
    actions: [
      { id: 'sessions.switch', label: 'Open the selected chat', defaultBindings: ['enter'] },
      { id: 'sessions.more', label: 'Rename or delete the chat, or let it go on', defaultBindings: ['right'] },
      { id: 'sessions.pin', label: 'Pin the chat, or take that back', defaultBindings: ['ctrl+p'] },
      { id: 'sessions.archive', label: 'Archive the chat, or take that back', defaultBindings: ['ctrl+a'] },
      { id: 'sessions.archived', label: 'Archived chats and back', defaultBindings: ['tab'] },
      { id: 'sessions.new', label: 'Begin a new chat', defaultBindings: ['ctrl+n'] },
      { id: 'sessions.import', label: 'Import conversations', defaultBindings: ['ctrl+o'] },
      { id: 'sessions.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'sessions.close', label: 'Close Chats', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.import',
    title: 'Import conversations',
    actions: [
      { id: 'import.import', label: 'Import, or open one that is here', defaultBindings: ['enter'] },
      { id: 'import.select', label: 'Select several', defaultBindings: ['tab'] },
      { id: 'import.select-all', label: 'Select all shown', defaultBindings: ['ctrl+a'] },
      { id: 'import.previous-program', label: 'Previous program', defaultBindings: ['left'] },
      { id: 'import.next-program', label: 'Next program', defaultBindings: ['right'] },
      { id: 'import.folders', label: 'This folder or all folders', defaultBindings: ['ctrl+f'] },
      { id: 'import.delete', label: 'Delete in the program', defaultBindings: ['ctrl+d'] },
      { id: 'import.again', label: 'Ask the program again', defaultBindings: ['ctrl+r'] },
      { id: 'import.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'import.close', label: 'Close Import conversations', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.modules',
    title: 'Modules',
    actions: [
      { id: 'modules.toggle', label: 'Turn the module on or off', defaultBindings: ['enter', 'space'] },
      { id: 'modules.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'modules.close', label: 'Close Modules', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.plugins',
    title: 'Plugins',
    actions: [
      { id: 'plugins.log', label: 'Open the log of the selected plugin', defaultBindings: ['enter'] },
      { id: 'plugins.reload', label: 'Reload all plugins', defaultBindings: ['ctrl+r'] },
      { id: 'plugins.unload', label: 'Stop the selected plugin, or load it again', defaultBindings: ['ctrl+d'] },
      { id: 'plugins.trust', label: 'Set how far the selected plugin is trusted', defaultBindings: ['ctrl+t'] },
      { id: 'plugins.open-panels', label: 'Open the pages of plugins', defaultBindings: ['ctrl+p'] },
      { id: 'plugins.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'plugins.close', label: 'Close Plugins', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.panels',
    title: 'Pages of Plugins',
    actions: [
      { id: 'panels.invoke-action', label: 'Do what is selected, or edit the form', defaultBindings: ['enter'] },
      { id: 'panels.next-action', label: 'Next action or form field', defaultBindings: ['tab'] },
      { id: 'panels.prev-action', label: 'Previous action or form field', defaultBindings: ['shift+tab'] },
      { id: 'panels.scroll-up', label: 'Scroll panel up', defaultBindings: ['pageup'] },
      { id: 'panels.scroll-down', label: 'Scroll panel down', defaultBindings: ['pagedown'] },
      { id: 'panels.refresh', label: 'Load the page again', defaultBindings: ['ctrl+r'] },
      { id: 'panels.close', label: 'Close the pages of plugins', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.bookmarks',
    title: 'Bookmarks',
    actions: [
      { id: 'bookmarks.copy', label: 'Copy bookmark to clipboard', defaultBindings: ['enter'] },
      { id: 'bookmarks.delete', label: 'Remove bookmark', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'bookmarks.clear-all', label: 'Clear query / bookmarks', defaultBindings: ['ctrl+u'] },
      { id: 'bookmarks.close', label: 'Close Bookmarks', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.compaction',
    title: 'Shortened Before',
    actions: [
      { id: 'compaction.restore', label: 'Bring back what was shortened', defaultBindings: ['enter'] },
      { id: 'compaction.close', label: 'Close', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.context',
    title: 'What the Model Reads',
    actions: [
      { id: 'context.compact', label: 'Shorten the chat', defaultBindings: ['c'] },
      { id: 'context.scroll-up', label: 'Scroll messages up', defaultBindings: ['up'] },
      { id: 'context.scroll-down', label: 'Scroll messages down', defaultBindings: ['down'] },
      { id: 'context.close', label: 'Close', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.drivers',
    title: 'Programs',
    actions: [
      { id: 'drivers.select', label: 'Use the selected program', defaultBindings: ['enter'] },
      { id: 'drivers.accounts', label: 'Open the accounts and settings of the program', defaultBindings: ['a'] },
      { id: 'drivers.import', label: 'Import conversations', defaultBindings: ['o'] },
      { id: 'drivers.close', label: 'Close Programs', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.program-accounts',
    title: 'Accounts of Other Programs',
    actions: [
      { id: 'program-accounts.choose', label: 'Do what is selected / save what is typed', defaultBindings: ['enter'] },
      { id: 'program-accounts.turn', label: 'Turn the selected account on or off', defaultBindings: ['space'] },
      { id: 'program-accounts.clear', label: 'Empty the line that is typed in', defaultBindings: ['ctrl+u'] },
      { id: 'program-accounts.back', label: 'Back / close', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.connection',
    title: 'Connections',
    actions: [
      { id: 'connection.choose', label: 'Do what is selected / save what is typed', defaultBindings: ['enter'] },
      { id: 'connection.clear', label: 'Empty the line that is typed in', defaultBindings: ['ctrl+u'] },
      { id: 'connection.back', label: 'Back to the providers', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.channel',
    title: 'Channel',
    actions: [
      { id: 'channel.choose', label: 'Do what is selected / save what is typed', defaultBindings: ['enter'] },
      { id: 'channel.clear', label: 'Empty the line that is typed in', defaultBindings: ['ctrl+u'] },
      { id: 'channel.back', label: 'Back to the channels', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.pages',
    title: 'Windows With Several Pages',
    actions: [
      { id: 'pages.choose', label: 'Do what is selected / save what is typed', defaultBindings: ['enter'] },
      { id: 'pages.clear', label: 'Empty the line that is typed in', defaultBindings: ['ctrl+u'] },
      { id: 'pages.back', label: 'Back', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.contract-change',
    title: 'Work Contract',
    actions: [
      { id: 'contract-change.choose', label: 'Do what is selected / keep what is typed', defaultBindings: ['enter'] },
      { id: 'contract-change.drop', label: 'Drop or keep the selected criterion', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'contract-change.clear', label: 'Empty the line that is typed in', defaultBindings: ['ctrl+u'] },
      { id: 'contract-change.back', label: 'Back to the contracts', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.shortcuts',
    title: 'Keys',
    actions: [
      { id: 'shortcuts.scroll-up', label: 'Scroll help up', defaultBindings: ['up'] },
      { id: 'shortcuts.scroll-down', label: 'Scroll help down', defaultBindings: ['down'] },
      { id: 'shortcuts.page-up', label: 'Page up', defaultBindings: ['pageup'] },
      { id: 'shortcuts.page-down', label: 'Page down', defaultBindings: ['pagedown'] },
      { id: 'shortcuts.close', label: 'Close Shortcuts', defaultBindings: ['escape', '?'] },
    ],
  },
  {
    id: 'modal.resource',
    title: 'Lists, such as Memory and Hooks',
    actions: [
      { id: 'resource.primary', label: 'Do what the line below says for Enter', defaultBindings: ['enter'] },
      { id: 'resource.open', label: 'Open the item with its whole text', defaultBindings: ['right'] },
      { id: 'resource.delete', label: 'Delete selected item', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'resource.refresh', label: 'Load the list again', defaultBindings: ['ctrl+r'] },
      { id: 'resource.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'resource.close', label: 'Close the list', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.onboarding',
    title: 'Setup',
    actions: [
      { id: 'onboarding.prev-topic', label: 'Previous part of the setup', defaultBindings: ['left'] },
      { id: 'onboarding.next-topic', label: 'Next part of the setup', defaultBindings: ['right'] },
      { id: 'onboarding.edit', label: 'Change the selected line', defaultBindings: ['enter'] },
      { id: 'onboarding.save', label: 'Save the setup', defaultBindings: ['ctrl+s'] },
      { id: 'onboarding.close', label: 'Close Setup', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.hosts',
    title: 'Hosts',
    actions: [
      { id: 'hosts.switch', label: 'Go on with the selected host', defaultBindings: ['enter'] },
      { id: 'hosts.add', label: 'Add a host', defaultBindings: ['ctrl+n'] },
      { id: 'hosts.edit', label: 'Change a host you added', defaultBindings: ['ctrl+e'] },
      { id: 'hosts.delete', label: 'Remove a host you added', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'hosts.refresh', label: 'Load the hosts again', defaultBindings: ['ctrl+r'] },
      { id: 'hosts.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'hosts.close', label: 'Close Hosts', defaultBindings: ['escape'] },
      { id: 'hosts.confirm-delete', label: 'Remove it', defaultBindings: ['y', 'enter'], scope: 'confirm' },
      { id: 'hosts.cancel-delete', label: 'Keep it', defaultBindings: ['n', 'escape'], scope: 'confirm' },
      { id: 'hosts.form-save', label: 'Save the host', defaultBindings: ['enter', 'ctrl+s'], scope: 'form' },
    ],
  },
  {
    id: 'modal.mail',
    title: 'Mail',
    actions: [
      { id: 'mail.open', label: 'Open a mail or a file', defaultBindings: ['enter'] },
      { id: 'mail.save', label: 'Save a file', defaultBindings: ['s'], scope: 'opened' },
      { id: 'mail.folder-next', label: 'Next folder', defaultBindings: ['tab'] },
      { id: 'mail.folder-prev', label: 'Previous folder', defaultBindings: ['shift+tab'] },
      { id: 'mail.sync', label: 'Get new mail', defaultBindings: ['ctrl+r'] },
      { id: 'mail.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'mail.close', label: 'Back / close', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.usage',
    title: 'Usage',
    actions: [
      { id: 'usage.table-next', label: 'Next table', defaultBindings: ['tab', 'right'] },
      { id: 'usage.table-prev', label: 'Previous table', defaultBindings: ['shift+tab', 'left'] },
      { id: 'usage.open', label: 'Open model details or a conversation', defaultBindings: ['enter'] },
      { id: 'usage.show', label: 'Show or hide a program or a machine', defaultBindings: ['space'] },
      { id: 'usage.measure', label: 'Cost or tokens', defaultBindings: ['c'] },
      { id: 'usage.period', label: 'Next period', defaultBindings: ['d'] },
      { id: 'usage.price', label: 'Set a price of your own', defaultBindings: ['p'] },
      { id: 'usage.count', label: 'Leave a model out, or count it again', defaultBindings: ['x'] },
      { id: 'usage.read', label: 'Read the records again', defaultBindings: ['r'] },
      { id: 'usage.close', label: 'Back / close', defaultBindings: ['escape'] },
      { id: 'usage.price-save', label: 'Save the price', defaultBindings: ['ctrl+s'], scope: 'form' },
    ],
  },
];

function formatLeaderDisplay(raw: string, leaderPrefix: string): string {
  const parsed = parseKeyText(raw);
  if (!parsed) return raw;
  if (parsed.leader) {
    const isPlain = parsed.key.length === 1 && !parsed.ctrl && !parsed.alt && !parsed.shift;
    const keyPart = isPlain ? parsed.key : formatKeyCombo({ ...parsed, leader: false });
    return `${leaderPrefix} ${keyPart}`;
  }
  const short: Readonly<Record<string, string>> = { delete: 'Del', pageup: 'PgUp', pagedown: 'PgDn' };
  return formatKeyCombo(parsed).replace(/(?<=^|\+)[a-z]\w+$/, (name) => short[name] ?? `${name.charAt(0).toUpperCase()}${name.slice(1)}`);
}

/** The first key of two. Empty when it was taken away. */
function leaderKey(kb: KeybindingsManager): string {
  const parsed = parseKeyText(kb.getBindings('leader')[0] ?? '');
  return parsed ? formatKeyCombo(parsed) : '';
}

/** The keys of an action as they are set now. It has none when they were taken from it, or when all of them need the first key of two and that one was. */
function keysOf(kb: KeybindingsManager, actionId: string): readonly string[] {
  const leader = leaderKey(kb);
  return kb.getBindings(actionId).filter((raw) => leader || !parseKeyText(raw)?.leader).map((raw) => formatLeaderDisplay(raw, leader));
}

/** The first key of an action. Empty when it has none. */
export const keyOfAction = (kb: KeybindingsManager, actionId: string): string => keysOf(kb, actionId)[0] ?? '';

/** The keys that the main screen names. One that was taken from its action is empty. */
export interface MainKeys {
  readonly menu: string;
  readonly autonomy: string;
  readonly fleet: string;
  readonly bottom: string;
}

export const mainKeys = (kb: KeybindingsManager): MainKeys => ({
  menu: keyOfAction(kb, 'palette.open'),
  autonomy: keyOfAction(kb, 'mode.cycle'),
  fleet: keyOfAction(kb, 'fleet.toggle'),
  bottom: keyOfAction(kb, 'scroll.bottom'),
});

/** What is pressed for an action after the first key of two. */
function keyAfterLeader(kb: KeybindingsManager, actionId: string): string {
  const pressed = kb.getBindings(actionId).find((raw) => parseKeyText(raw)?.leader);
  return pressed !== undefined && leaderKey(kb) ? formatLeaderDisplay(pressed, '').trim() : '';
}

const AFTER_LEADER = [
  ['editor.open', 'your editor'],
  ['modal.models', 'models'],
  ['modal.diff', 'changes'],
  ['modal.context', 'what the model reads'],
  ['modal.bookmarks', 'bookmarks'],
  ['modal.mcp', 'MCP servers'],
  ['modal.setup', 'setup'],
] as const;

/** What can follow the first key of two. */
export const afterLeader = (kb: KeybindingsManager): string => AFTER_LEADER.flatMap(([id, name]) => {
  const key = keyAfterLeader(kb, id);
  return key ? [`${key}: ${name}`] : [];
}).join(' · ');

type KeyRow = readonly [keys: string, what: string];

export interface GeneratedShortcutSection {
  readonly title: string;
  readonly items: readonly KeyRow[];
}

/** An action without a key has no row. */
const keyRow = (keys: string, what: string): readonly KeyRow[] => (keys ? [[keys, what]] : []);

/** One row for two actions that belong together, which tells of only one when the other has no key. */
const rowOfTwo = (first: string, second: string, { both, onlyFirst, onlySecond }: Readonly<Record<'both' | 'onlyFirst' | 'onlySecond', string>>): readonly KeyRow[] =>
  (first && second ? [[`${first} / ${second}`, both]] : [...keyRow(first, onlyFirst), ...keyRow(second, onlySecond)]);

/** One row for all of these that follow the first key of two, and one for each that has another key instead. */
function rowsAfterLeader(kb: KeybindingsManager, actions: ReadonlyArray<readonly [id: string, name: string]>): readonly KeyRow[] {
  const all = actions.map(([id, name]) => ({ name, after: keyAfterLeader(kb, id), alone: keyOfAction(kb, id) }));
  const following = all.filter(({ after }) => after);
  return [
    ...keyRow(following.length > 0 ? `${leaderKey(kb)} ${following.map(({ after }) => after).join('/')}` : '', following.map(({ name }) => name).join(' / ')),
    ...all.flatMap(({ name, after, alone }) => (after ? [] : keyRow(alone, name))),
  ];
}

/** The list of keys, with those the user has chosen in `keybindings.json`. */
export function buildTuiShortcutSections(kb = new KeybindingsManager()): readonly GeneratedShortcutSection[] {
  const key = (actionId: string): string => keyOfAction(kb, actionId);
  const allKeys = (actionId: string): string => keysOf(kb, actionId).join(' / ');
  return [
    {
      title: 'Screens',
      items: [
        ...keyRow(key('palette.open'), 'Every screen and command'),
        ...keyRow(key('mode.cycle'), 'Next autonomy level'),
        ...keyRow(allKeys('fleet.toggle'), 'Show or hide the fleet'),
        ...keyRow(key('transcript.search'), 'Search in this chat'),
        ...keyRow(key('history.search'), 'What you wrote before'),
        ...rowsAfterLeader(kb, [['modal.models', 'Models'], ['modal.diff', 'Changes'], ['modal.context', 'Context']]),
        ...rowsAfterLeader(kb, [['modal.bookmarks', 'Bookmarks'], ['modal.mcp', 'MCP'], ['modal.setup', 'Setup']]),
        ...keyRow(key('mcp.delete'), 'Remove from a list'),
        ['?', 'This list of keys'],
      ],
    },
    {
      title: 'Your Message',
      items: [
        ['Enter', 'Send it'],
        ['Shift+Enter', 'New line (or Ctrl+J)'],
        ['Tab', 'Complete /command or @file'],
        ...keyRow(allKeys('editor.open'), 'Write in your editor'),
        ...rowOfTwo(key('composer.line-start'), key('composer.line-end'), { both: 'Line start / line end', onlyFirst: 'Start of the line', onlySecond: 'End of the line' }),
        ...rowOfTwo(key('composer.kill-to-start'), key('composer.kill-line'), { both: 'Cut to start / to end', onlyFirst: 'Cut to the start', onlySecond: 'Cut to the end' }),
        ...rowOfTwo(key('composer.yank'), key('composer.yank-pop'), { both: 'Put back / the one before', onlyFirst: 'Put back what was cut', onlySecond: 'Put back the one before' }),
        ...keyRow(key('composer.paste'), 'Paste text or an image'),
        ...rowOfTwo(key('composer.undo'), 'Esc', { both: 'Undo / stop, or empty it', onlyFirst: 'Undo', onlySecond: 'Stop, or empty it' }),
        ...(isKeyboardUnknown ? [['Alt', 'Option on a Mac']] as const : []),
      ],
    },
    {
      title: 'Steps and Questions',
      items: [
        ...keyRow(key('work-tree.focus'), 'Go into the steps'),
        ['← / → / Enter', 'Fold / open a step'],
        ['n', 'Next problem'],
        ['y / s / b', 'Copy / save / mark it'],
        ['y / a / w / A', 'Allow once / longer'],
        ['n / d', 'Refuse / see the details'],
        ...keyRow(key('secret.field'), 'Type a secret asked for'),
        ['Shift+Arrows', 'Select text'],
        ...rowOfTwo(key('scroll.page-up'), key('scroll.page-down'), { both: 'Scroll the chat', onlyFirst: 'Scroll the chat up', onlySecond: 'Scroll the chat down' }),
      ],
    },
    {
      title: 'Slash Commands',
      items: [
        ['/settings', 'Settings'],
        ['/autonomy', 'What is asked before'],
        ['/model /theme', 'Models and themes'],
        ['/diff /context', 'Changes and context'],
        ['/mcp /modules', 'MCP servers and modules'],
        ['/sessions /new', 'Open or begin a chat'],
      ],
    },
  ];
}
