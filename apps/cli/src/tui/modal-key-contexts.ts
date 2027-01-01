import {
  ALT_KEY,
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
    const keyPart = parsed.key.length === 1 ? parsed.key.toLowerCase() : formatKeyCombo({ ...parsed, leader: false });
    return `${leaderPrefix} ${keyPart}`;
  }
  const short: Readonly<Record<string, string>> = { delete: 'Del', pageup: 'PgUp', pagedown: 'PgDn' };
  return formatKeyCombo(parsed).replace(/(?<=^|\+)[a-z]\w+$/, (name) => short[name] ?? `${name.charAt(0).toUpperCase()}${name.slice(1)}`);
}

function getLeaderPrefixLabel(kb: KeybindingsManager): string {
  const raw = kb.getBindings('leader')[0];
  if (!raw) return 'Ctrl+G';
  const parsed = parseKeyText(raw);
  return parsed ? formatKeyCombo(parsed) : 'Ctrl+G';
}

function formatActionBinding(kb: KeybindingsManager, actionId: string, fallback: string, leaderPrefix: string): string {
  const bindings = kb.getBindings(actionId);
  if (bindings.length === 0) return fallback;
  return bindings.map((b) => formatLeaderDisplay(b, leaderPrefix)).join(' / ');
}

function formatActionFirst(kb: KeybindingsManager, actionId: string, fallback: string, leaderPrefix: string): string {
  const raw = kb.getBindings(actionId)[0];
  return raw ? formatLeaderDisplay(raw, leaderPrefix) : fallback;
}

/** The key of an action as it is set now. */
export const keyOfAction = (kb: KeybindingsManager, actionId: string, fallback: string): string =>
  formatActionFirst(kb, actionId, fallback, getLeaderPrefixLabel(kb));

/** The keys that the main screen names. One that was taken from its action is empty. */
export interface MainKeys {
  readonly menu: string;
  readonly autonomy: string;
  readonly fleet: string;
}

export const mainKeys = (kb: KeybindingsManager): MainKeys => ({
  menu: keyOfAction(kb, 'palette.open', ''),
  autonomy: keyOfAction(kb, 'mode.cycle', ''),
  fleet: keyOfAction(kb, 'fleet.toggle', ''),
});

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
  const pressed = kb.getBindings(id).find((raw) => parseKeyText(raw)?.leader);
  return pressed === undefined ? [] : [`${formatLeaderDisplay(pressed, '').trim()}: ${name}`];
}).join(' · ');

function extractLeaderSuffix(kb: KeybindingsManager, actionId: string, fallback: string, leaderPrefix: string): string {
  const raw = kb.getBindings(actionId)[0];
  if (!raw) return fallback;
  const parsed = parseKeyText(raw);
  if (parsed?.leader) return parsed.key.toLowerCase();
  return formatLeaderDisplay(raw, leaderPrefix);
}

export interface GeneratedShortcutSection {
  readonly title: string;
  readonly items: ReadonlyArray<readonly [string, string]>;
}

/**
 * Dynamically generate structured shortcut sections from `KeybindingsManager` (honoring any
 * user overrides in `~/.goodvibes/v4/keybindings.json`) for the two-column Shortcuts modal.
 */
export function buildTuiShortcutSections(kb?: KeybindingsManager): readonly GeneratedShortcutSection[] {
  const mgr = kb ?? new KeybindingsManager();
  const lp = getLeaderPrefixLabel(mgr);
  const kPalette = formatActionFirst(mgr, 'palette.open', 'Ctrl+K', lp);
  const kMode = formatActionFirst(mgr, 'mode.cycle', 'Shift+Tab', lp);
  const kFleet = formatActionBinding(mgr, 'fleet.toggle', 'F2 / Ctrl+O', lp);
  const kSearch = formatActionFirst(mgr, 'transcript.search', 'Ctrl+F', lp);
  const kHistory = formatActionFirst(mgr, 'history.search', 'Ctrl+R', lp);
  const kModels = extractLeaderSuffix(mgr, 'modal.models', 'm', lp);
  const kDiff = extractLeaderSuffix(mgr, 'modal.diff', 'd', lp);
  const kContext = extractLeaderSuffix(mgr, 'modal.context', 'c', lp);
  const kBookmarks = extractLeaderSuffix(mgr, 'modal.bookmarks', 'b', lp);
  const kMcp = extractLeaderSuffix(mgr, 'modal.mcp', 'p', lp);
  const kSetup = extractLeaderSuffix(mgr, 'modal.setup', 's', lp);
  const kEditor = formatActionBinding(mgr, 'editor.open', `${lp} e / ${ALT_KEY}+E`, lp);
  const kKillStart = formatActionFirst(mgr, 'composer.kill-to-start', 'Ctrl+U', lp);
  const kKillLine = formatActionFirst(mgr, 'composer.kill-line', `${ALT_KEY}+K`, lp);
  const kYank = formatActionFirst(mgr, 'composer.yank', 'Ctrl+Y', lp);
  const kYankPop = formatActionFirst(mgr, 'composer.yank-pop', `${ALT_KEY}+Y`, lp);
  const kPaste = formatActionFirst(mgr, 'composer.paste', 'Ctrl+V', lp);
  const kWorkTree = formatActionFirst(mgr, 'work-tree.focus', `${ALT_KEY}+Up`, lp);
  const kDelete = formatActionFirst(mgr, 'mcp.delete', 'Ctrl+D', lp);

  return [
    {
      title: 'Screens',
      items: [
        [kPalette, 'Every screen and command'],
        [kMode, 'Next autonomy level'],
        [kFleet, 'Show or hide the fleet'],
        [kSearch, 'Search in this chat'],
        [kHistory, 'What you wrote before'],
        [`${lp} ${kModels}/${kDiff}/${kContext}`, 'Models / Changes / Context'],
        [`${lp} ${kBookmarks}/${kMcp}/${kSetup}`, 'Bookmarks / MCP / Setup'],
        [kDelete, 'Remove from a list'],
        ['?', 'This list of keys'],
      ],
    },
    {
      title: 'Your Message',
      items: [
        ['Enter', 'Send it'],
        ['Shift+Enter', 'New line (or Ctrl+J)'],
        ['Tab', 'Complete /command or @file'],
        [kEditor, 'Write in your editor'],
        ['Ctrl+A / E', 'Line start / line end'],
        [`${kKillStart} / ${kKillLine}`, 'Cut to start / to end'],
        [`${kYank} / ${kYankPop}`, 'Put back / the one before'],
        [kPaste, 'Paste text or an image'],
        ['Ctrl+Z / Esc', 'Undo / stop the reply'],
        ...(isKeyboardUnknown ? [['Alt', 'Option on a Mac']] as const : []),
      ],
    },
    {
      title: 'Steps and Questions',
      items: [
        [kWorkTree, 'Go into the steps'],
        ['← / → / Enter', 'Fold / open a step'],
        ['n', 'Next problem'],
        ['y / s / b', 'Copy / save / mark it'],
        ['y / a / w / A', 'Allow once / longer'],
        ['n / d', 'Refuse / see the details'],
        [formatActionFirst(mgr, 'secret.field', 'Ctrl+S', lp), 'Type a secret asked for'],
        ['Shift+Arrows', 'Select text'],
        ['PgUp / PgDn', 'Scroll the chat'],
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

/**
 * Dynamically generate flat keyboard shortcut help lines from `KeybindingsManager`,
 * honoring any user `keybindings.json` overrides and documenting all leader chords
 * (`Ctrl+G p` MCP, `d` Diff/Approval detail, `Ctrl+D` modal delete).
 */
export function buildTuiShortcutsHelpLines(kb?: KeybindingsManager): readonly string[] {
  const mgr = kb ?? new KeybindingsManager();
  const lp = getLeaderPrefixLabel(mgr);
  const line = (combo: string, desc: string): readonly [string, string] => [combo, desc];

  const kPalette = formatActionBinding(mgr, 'palette.open', 'Ctrl+K / Ctrl+P', lp);
  const kHistory = formatActionBinding(mgr, 'history.search', 'Ctrl+R', lp);
  const kSearch = formatActionBinding(mgr, 'transcript.search', 'Ctrl+F', lp);
  const kMode = formatActionBinding(mgr, 'mode.cycle', 'Shift+Tab', lp);
  const kFleet = formatActionBinding(mgr, 'fleet.toggle', 'F2 / Ctrl+O', lp);
  const kWorkTree = formatActionBinding(mgr, 'work-tree.focus', `${ALT_KEY}+Up`, lp);
  const kEditor = extractLeaderSuffix(mgr, 'editor.open', 'e', lp);
  const kModels = extractLeaderSuffix(mgr, 'modal.models', 'm', lp);
  const kDiff = extractLeaderSuffix(mgr, 'modal.diff', 'd', lp);
  const kContext = extractLeaderSuffix(mgr, 'modal.context', 'c', lp);
  const kBookmarks = extractLeaderSuffix(mgr, 'modal.bookmarks', 'b', lp);
  const kMcp = extractLeaderSuffix(mgr, 'modal.mcp', 'p', lp);
  const kSetup = extractLeaderSuffix(mgr, 'modal.setup', 's', lp);
  const kKillStart = formatActionFirst(mgr, 'composer.kill-to-start', 'Ctrl+U', lp);
  const kKillLine = formatActionFirst(mgr, 'composer.kill-line', `${ALT_KEY}+K`, lp);
  const kKillWordBack = formatActionFirst(mgr, 'composer.kill-word-back', 'Ctrl+W', lp);
  const kKillWordFwd = formatActionFirst(mgr, 'composer.kill-word-forward', `${ALT_KEY}+D`, lp);
  const kYank = formatActionFirst(mgr, 'composer.yank', 'Ctrl+Y', lp);
  const kYankPop = formatActionFirst(mgr, 'composer.yank-pop', `${ALT_KEY}+Y`, lp);
  const kPaste = formatActionFirst(mgr, 'composer.paste', 'Ctrl+V', lp);
  const kModalDel = formatActionFirst(mgr, 'mcp.delete', 'Ctrl+D', lp);
  const kApprOnce = formatActionFirst(mgr, 'approval.once', 'y', lp).toLowerCase();
  const kApprSess = formatActionFirst(mgr, 'approval.session', 'a', lp).toLowerCase();
  const kApprWs = formatActionFirst(mgr, 'approval.workspace', 'w', lp).toLowerCase();
  const kApprAlways = formatActionFirst(mgr, 'approval.always', 'Shift+A', lp);
  const kApprDeny = formatActionFirst(mgr, 'approval.deny', 'n', lp).toLowerCase();
  const kApprDetail = formatActionFirst(mgr, 'approval.detail', 'd', lp).toLowerCase();

  const lines = [
    line(kPalette, 'Search the screens and actions'),
    line(kHistory, 'Search what you wrote before, and take it into the message'),
    line(kSearch, 'Search in this chat (Enter next · Esc close)'),
    line(kMode, 'Next autonomy level (YOLO! asks once more)'),
    line(kFleet, 'Show or hide the fleet: the agents at work'),
    line(kWorkTree, 'Go into the steps of the replies, or click one (arrows/Enter open/n next problem/y copy/b bookmark/Esc)'),
    line('Mouse drag', 'Select text in the chat; it is copied at once'),
    line(`${lp} <key>`, `Two keys one after another (${lp} ${kEditor} your editor · ${lp} ${kModels} Models · ${lp} ${kDiff} Changes · ${lp} ${kContext} What the Model Reads · ${lp} ${kBookmarks} Bookmarks · ${lp} ${kMcp} MCP Servers · ${lp} ${kSetup} Setup)`),
    line(`${kModalDel} / Del`, 'Remove what is marked in a list'),
    line(`${kKillStart} / ${kKillLine}`, `Cut to the start or the end of the line (${kKillWordBack}/${kKillWordFwd} a word)`),
    line(`${kYank} / ${kYankPop}`, 'Put back what was cut, or what was cut before that (or redo)'),
    line('Shift+Enter', `Begin a new line in the message (or ${ALT_KEY}+Enter / Ctrl+J)`),
    line('PageUp / PageDown', 'Scroll the chat (or mouse wheel · End goes to the bottom)'),
    line(`${kApprOnce}/${kApprSess}/${kApprWs}/${kApprAlways}/${kApprDeny} / ${kApprDetail}`, 'When you are asked: allow once / in this chat / in this folder / always, refuse, or see the details'),
    line(formatActionFirst(mgr, 'secret.field', 'Ctrl+S', lp), 'Type a secret the agent asks for, or go back to the message (when asked)'),
    line(kPaste, 'Paste text or an image'),
    line('Ctrl+Z', 'Undo in the message'),
    line('Esc / Ctrl+C', 'Close a screen, stop the reply, or leave GoodVibes'),
    ...(isKeyboardUnknown ? [line('Alt', 'This is the Option key on a Mac')] : []),
  ];
  const width = Math.max(...lines.map(([combo]) => combo.length)) + 2;
  return lines.map(([combo, desc]) => `${combo.padEnd(width)}${desc}`);
}
