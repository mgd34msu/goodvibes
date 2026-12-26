import {
  formatKeyCombo,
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
    title: 'Command Palette & Picker',
    actions: [
      { id: 'picker.run', label: 'Run selected item', defaultBindings: ['enter'] },
      { id: 'picker.fill', label: 'Fill composer', defaultBindings: ['tab'] },
      { id: 'picker.clear', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'picker.close', label: 'Close palette', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.model',
    title: 'Model Workspace',
    actions: [
      { id: 'model.select', label: 'Use selected model / open provider', defaultBindings: ['enter'] },
      { id: 'model.category', label: 'Cycle pricing category', defaultBindings: ['tab'] },
      { id: 'model.group', label: 'Cycle grouping mode', defaultBindings: ['ctrl+g'] },
      { id: 'model.available-only', label: 'Toggle ready providers only', defaultBindings: ['ctrl+a'] },
      { id: 'model.refresh', label: 'Refresh live catalog', defaultBindings: ['ctrl+r'] },
      { id: 'model.providers', label: 'Open Providers & Auth', defaultBindings: ['ctrl+p'] },
      { id: 'model.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'model.back', label: 'Back / close', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.providers',
    title: 'Providers & Auth',
    actions: [
      { id: 'providers.select', label: 'Configure / authenticate provider', defaultBindings: ['enter'] },
      { id: 'providers.filter', label: 'Cycle provider filter tab', defaultBindings: ['tab'] },
      { id: 'providers.oauth', label: 'Start / open OAuth login', defaultBindings: ['ctrl+o'] },
      { id: 'providers.remove-key', label: 'Remove stored API key', defaultBindings: ['ctrl+x'] },
      { id: 'providers.refresh', label: 'Refresh providers', defaultBindings: ['ctrl+r'] },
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
    title: 'Changes & Diff Review',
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
    title: 'MCP Workspace',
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
    title: 'Permissions & Safety',
    actions: [
      { id: 'permissions.tab-next', label: 'Next safety tab', defaultBindings: ['tab', 'right'] },
      { id: 'permissions.tab-prev', label: 'Previous safety tab', defaultBindings: ['shift+tab', 'left'] },
      { id: 'permissions.add-never-run', label: 'Add never-run pattern', defaultBindings: ['ctrl+n'] },
      { id: 'permissions.delete', label: 'Delete selected rule', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'permissions.close', label: 'Close Permissions', defaultBindings: ['escape'] },
      { id: 'permissions.clear-draft', label: 'Clear pattern draft', defaultBindings: ['ctrl+u'], scope: 'draft' },
    ],
  },
  {
    id: 'modal.approval',
    title: 'Approval Prompt & Detail',
    actions: [
      { id: 'approval.once', label: 'Approve once', defaultBindings: ['y'] },
      { id: 'approval.session', label: 'Approve for session', defaultBindings: ['a'] },
      { id: 'approval.workspace', label: 'Approve for workspace', defaultBindings: ['w'] },
      { id: 'approval.always', label: 'Approve always', defaultBindings: ['shift+a'] },
      { id: 'approval.deny', label: 'Deny action', defaultBindings: ['n'] },
      { id: 'approval.detail', label: 'Inspect approval details', defaultBindings: ['d', 'alt+d'] },
      { id: 'approval.close', label: 'Close approval detail', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.sessions',
    title: 'Session Picker',
    actions: [
      { id: 'sessions.switch', label: 'Switch to session', defaultBindings: ['enter'] },
      { id: 'sessions.new', label: 'Create new session', defaultBindings: ['ctrl+n'] },
      { id: 'sessions.import', label: 'Import conversations', defaultBindings: ['ctrl+o'] },
      { id: 'sessions.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'sessions.close', label: 'Close Sessions', defaultBindings: ['escape'] },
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
    title: 'Opt-In Modules',
    actions: [
      { id: 'modules.toggle', label: 'Toggle module live', defaultBindings: ['enter', 'space'] },
      { id: 'modules.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'modules.close', label: 'Close Modules', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.plugins',
    title: 'Plugins Manager',
    actions: [
      { id: 'plugins.log', label: 'Open the log of the selected plugin', defaultBindings: ['enter'] },
      { id: 'plugins.reload', label: 'Reload all plugins', defaultBindings: ['ctrl+r'] },
      { id: 'plugins.unload', label: 'Unload selected plugin', defaultBindings: ['ctrl+d'] },
      { id: 'plugins.trust', label: 'Set how far the selected plugin is trusted', defaultBindings: ['ctrl+t'] },
      { id: 'plugins.open-panels', label: 'Open Plugin Panels', defaultBindings: ['ctrl+p'] },
      { id: 'plugins.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'plugins.close', label: 'Close Plugins', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.panels',
    title: 'Plugin Panels',
    actions: [
      { id: 'panels.invoke-action', label: 'Run focused action or edit form', defaultBindings: ['enter'] },
      { id: 'panels.next-action', label: 'Next action or form field', defaultBindings: ['tab'] },
      { id: 'panels.prev-action', label: 'Previous action or form field', defaultBindings: ['shift+tab'] },
      { id: 'panels.scroll-up', label: 'Scroll panel up', defaultBindings: ['pageup'] },
      { id: 'panels.scroll-down', label: 'Scroll panel down', defaultBindings: ['pagedown'] },
      { id: 'panels.refresh', label: 'Re-render active panel', defaultBindings: ['ctrl+r'] },
      { id: 'panels.close', label: 'Close Plugin Panels', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.bookmarks',
    title: 'Bookmarks & Saved Blocks',
    actions: [
      { id: 'bookmarks.copy', label: 'Copy bookmark to clipboard', defaultBindings: ['enter'] },
      { id: 'bookmarks.delete', label: 'Remove bookmark', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'bookmarks.clear-all', label: 'Clear query / bookmarks', defaultBindings: ['ctrl+u'] },
      { id: 'bookmarks.close', label: 'Close Bookmarks', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.compaction',
    title: 'Compaction Preview & History',
    actions: [
      { id: 'compaction.restore', label: 'Restore snapshot', defaultBindings: ['enter'] },
      { id: 'compaction.close', label: 'Close Compaction', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.context',
    title: 'Context Inspector',
    actions: [
      { id: 'context.compact', label: 'Compact context now', defaultBindings: ['c'] },
      { id: 'context.scroll-up', label: 'Scroll messages up', defaultBindings: ['up'] },
      { id: 'context.scroll-down', label: 'Scroll messages down', defaultBindings: ['down'] },
      { id: 'context.close', label: 'Close Context Inspector', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.drivers',
    title: 'Agent Drivers & Harnesses',
    actions: [
      { id: 'drivers.select', label: 'Switch active driver', defaultBindings: ['enter'] },
      { id: 'drivers.accounts', label: 'Open the accounts and settings of the program', defaultBindings: ['a'] },
      { id: 'drivers.import', label: 'Import conversations', defaultBindings: ['o'] },
      { id: 'drivers.close', label: 'Close Drivers', defaultBindings: ['escape'] },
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
    title: 'Messaging Channel',
    actions: [
      { id: 'channel.choose', label: 'Do what is selected / save what is typed', defaultBindings: ['enter'] },
      { id: 'channel.clear', label: 'Empty the line that is typed in', defaultBindings: ['ctrl+u'] },
      { id: 'channel.back', label: 'Back to the channels', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.pages',
    title: 'Schedule',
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
    title: 'Keyboard Shortcuts Help',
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
    title: 'Resource Inspector',
    actions: [
      { id: 'resource.primary', label: 'Run primary item action', defaultBindings: ['enter'] },
      { id: 'resource.open', label: 'Open the item with its whole text', defaultBindings: ['right'] },
      { id: 'resource.delete', label: 'Delete selected item', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'resource.refresh', label: 'Refresh items', defaultBindings: ['ctrl+r'] },
      { id: 'resource.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'resource.close', label: 'Close Resource Inspector', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.onboarding',
    title: 'Onboarding & Setup Wizard',
    actions: [
      { id: 'onboarding.prev-topic', label: 'Previous setup topic', defaultBindings: ['left'] },
      { id: 'onboarding.next-topic', label: 'Next setup topic', defaultBindings: ['right'] },
      { id: 'onboarding.edit', label: 'Edit / toggle field', defaultBindings: ['enter'] },
      { id: 'onboarding.save', label: 'Save setup changes', defaultBindings: ['ctrl+s'] },
      { id: 'onboarding.close', label: 'Close Onboarding', defaultBindings: ['escape'] },
    ],
  },
  {
    id: 'modal.hosts',
    title: 'Hosts & Remote Daemons',
    actions: [
      { id: 'hosts.switch', label: 'Switch active daemon host', defaultBindings: ['enter'] },
      { id: 'hosts.add', label: 'Add saved host profile', defaultBindings: ['ctrl+n'] },
      { id: 'hosts.delete', label: 'Remove saved host profile', defaultBindings: ['ctrl+d', 'delete'] },
      { id: 'hosts.refresh', label: 'Refresh cluster & saved hosts', defaultBindings: ['ctrl+r'] },
      { id: 'hosts.clear-query', label: 'Clear search query', defaultBindings: ['ctrl+u'] },
      { id: 'hosts.close', label: 'Close Hosts modal', defaultBindings: ['escape'] },
      { id: 'hosts.confirm-delete', label: 'Confirm host removal', defaultBindings: ['y', 'enter'], scope: 'confirm' },
      { id: 'hosts.cancel-delete', label: 'Cancel host removal', defaultBindings: ['n', 'escape'], scope: 'confirm' },
      { id: 'hosts.form-save', label: 'Save host profile form', defaultBindings: ['enter', 'ctrl+s'], scope: 'form' },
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
  const formatted = formatKeyCombo(parsed);
  if (formatted === 'tab') return 'Tab';
  if (formatted === 'up') return 'Up';
  if (formatted === 'down') return 'Down';
  if (formatted === 'left') return 'Left';
  if (formatted === 'right') return 'Right';
  if (formatted === 'delete') return 'Del';
  if (formatted === 'pageup') return 'PgUp';
  if (formatted === 'pagedown') return 'PgDn';
  return formatted.replace(/\+tab$/i, '+Tab').replace(/\+up$/i, '+Up').replace(/\+down$/i, '+Down');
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
  const kEditor = formatActionBinding(mgr, 'editor.open', `${lp} e / Alt+E`, lp);
  const kKillStart = formatActionFirst(mgr, 'composer.kill-to-start', 'Ctrl+U', lp);
  const kKillLine = formatActionFirst(mgr, 'composer.kill-line', 'Alt+K', lp);
  const kYank = formatActionFirst(mgr, 'composer.yank', 'Ctrl+Y', lp);
  const kYankPop = formatActionFirst(mgr, 'composer.yank-pop', 'Alt+Y', lp);
  const kPaste = formatActionFirst(mgr, 'composer.paste', 'Ctrl+V', lp);
  const kWorkTree = formatActionFirst(mgr, 'work-tree.focus', 'Alt+Up', lp);
  const kDelete = formatActionFirst(mgr, 'mcp.delete', 'Ctrl+D', lp);
  const kApprovalDetail = formatActionFirst(mgr, 'approval.detail', 'd', lp);

  return [
    {
      title: 'Navigation & Modals',
      items: [
        [kPalette, 'Command Palette'],
        [kMode, 'Cycle Autonomy (off–YOLO)'],
        [kFleet, 'Toggle Agents & Fleet'],
        [kSearch, 'Search in transcript'],
        [kHistory, 'Reverse history search'],
        [`${lp} ${kModels}/${kDiff}/${kContext}`, 'Models / Diff / Context'],
        [`${lp} ${kBookmarks}/${kMcp}/${kSetup}`, 'Bookmarks / MCP / Setup'],
        [kDelete, 'Delete item in modals'],
        ['?', 'Open Shortcuts reference'],
      ],
    },
    {
      title: 'Composer & Editing',
      items: [
        ['Enter', 'Send prompt / command'],
        ['Shift+Enter', 'Newline (or Ctrl+J)'],
        ['Tab', 'Complete /slash or @file'],
        [kEditor, 'Edit prompt in $EDITOR'],
        ['Ctrl+A / E', 'Line start / line end'],
        [`${kKillStart} / ${kKillLine}`, 'Kill to start / to end'],
        [`${kYank} / ${kYankPop}`, 'Yank / cycle kill ring'],
        [kPaste, 'Paste text or an image'],
        ['Ctrl+Z / Esc', 'Undo / cancel active turn'],
      ],
    },
    {
      title: 'Work Tree & Approvals',
      items: [
        [kWorkTree, 'Select a Work Tree row'],
        ['← / → / Enter', 'Fold / open the row'],
        ['n · y / s / b', 'Next problem · copy / save / mark'],
        [`y/a/w/n / ${kApprovalDetail}`, 'Approve/deny / details'],
        [formatActionFirst(mgr, 'secret.field', 'Ctrl+S', lp), 'Type a secret asked for'],
        ['Shift+Arrows', 'Keyboard text selection'],
        ['PgUp / PgDn', 'Scroll transcript history'],
      ],
    },
    {
      title: 'Slash Commands',
      items: [
        ['/settings', 'Interactive Settings'],
        ['/autonomy', '6-stop Autonomy Slider'],
        ['/model /theme', 'Models & Theme Picker'],
        ['/diff /context', 'Diff & Token Inspector'],
        ['/mcp /modules', 'MCP & Opt-In Modules'],
        ['/sessions /new', 'Switch or create session'],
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
  const pad = (combo: string, desc: string): string => `${combo.padEnd(18)}${desc}`;

  const kPalette = formatActionBinding(mgr, 'palette.open', 'Ctrl+K / Ctrl+P', lp);
  const kHistory = formatActionBinding(mgr, 'history.search', 'Ctrl+R', lp);
  const kSearch = formatActionBinding(mgr, 'transcript.search', 'Ctrl+F', lp);
  const kMode = formatActionBinding(mgr, 'mode.cycle', 'Shift+Tab', lp);
  const kFleet = formatActionBinding(mgr, 'fleet.toggle', 'F2 / Ctrl+O', lp);
  const kWorkTree = formatActionBinding(mgr, 'work-tree.focus', 'Alt+Up', lp);
  const kEditor = extractLeaderSuffix(mgr, 'editor.open', 'e', lp);
  const kModels = extractLeaderSuffix(mgr, 'modal.models', 'm', lp);
  const kDiff = extractLeaderSuffix(mgr, 'modal.diff', 'd', lp);
  const kContext = extractLeaderSuffix(mgr, 'modal.context', 'c', lp);
  const kBookmarks = extractLeaderSuffix(mgr, 'modal.bookmarks', 'b', lp);
  const kMcp = extractLeaderSuffix(mgr, 'modal.mcp', 'p', lp);
  const kSetup = extractLeaderSuffix(mgr, 'modal.setup', 's', lp);
  const kKillStart = formatActionFirst(mgr, 'composer.kill-to-start', 'Ctrl+U', lp);
  const kKillLine = formatActionFirst(mgr, 'composer.kill-line', 'Alt+K', lp);
  const kKillWordBack = formatActionFirst(mgr, 'composer.kill-word-back', 'Ctrl+W', lp);
  const kKillWordFwd = formatActionFirst(mgr, 'composer.kill-word-forward', 'Alt+D', lp);
  const kYank = formatActionFirst(mgr, 'composer.yank', 'Ctrl+Y', lp);
  const kYankPop = formatActionFirst(mgr, 'composer.yank-pop', 'Alt+Y', lp);
  const kPaste = formatActionFirst(mgr, 'composer.paste', 'Ctrl+V', lp);
  const kModalDel = formatActionFirst(mgr, 'mcp.delete', 'Ctrl+D', lp);
  const kApprOnce = formatActionFirst(mgr, 'approval.once', 'y', lp).toLowerCase();
  const kApprSess = formatActionFirst(mgr, 'approval.session', 'a', lp).toLowerCase();
  const kApprWs = formatActionFirst(mgr, 'approval.workspace', 'w', lp).toLowerCase();
  const kApprAlways = formatActionFirst(mgr, 'approval.always', 'Shift+A', lp);
  const kApprDeny = formatActionFirst(mgr, 'approval.deny', 'n', lp).toLowerCase();
  const kApprDetail = formatActionFirst(mgr, 'approval.detail', 'd', lp).toLowerCase();

  return [
    pad(kPalette, 'Open Command Palette (modals, models, diff, bookmarks, MCP)'),
    pad(kHistory, 'Reverse history search (loads into composer)'),
    pad(kSearch, 'In-transcript search (Enter next · Esc close)'),
    pad(kMode, 'Cycle autonomy / permission level (2-step confirm for YOLO!)'),
    pad(kFleet, 'Toggle Agent / Autonomy & Fleet cockpit'),
    pad(kWorkTree, 'Select a Work Tree row, or click it (arrows/Enter open/n next problem/y copy/b bookmark/Esc)'),
    pad('Mouse drag', 'Select transcript text (strips chrome & auto-copies)'),
    pad(`${lp} <key>`, `Leader chords (${lp} ${kEditor}=$EDITOR · ${lp} ${kModels}=Models · ${lp} ${kDiff}=Diff · ${lp} ${kContext}=Context · ${lp} ${kBookmarks}=Bookmarks · ${lp} ${kMcp}=MCP · ${lp} ${kSetup}=Setup)`),
    pad(`${kModalDel} / Del`, 'Remove / delete focused item in MCP, Bookmarks, Permissions, or Inspector modals'),
    pad(`${kKillStart} / ${kKillLine}`, `Emacs kill to start/end of line (${kKillWordBack}/${kKillWordFwd} word)`),
    pad(`${kYank} / ${kYankPop}`, 'Yank / Yank-pop from Kill Ring (or redo)'),
    pad('Shift+Enter', 'Insert newline in multiline composer (or Alt+Enter / Ctrl+J)'),
    pad('PageUp / PageDown', 'Scroll transcript (or mouse wheel · End = bottom)'),
    pad(`${kApprOnce}/${kApprSess}/${kApprWs}/${kApprAlways}/${kApprDeny} / ${kApprDetail}`, 'Approve once / session / workspace / always, deny, or inspect details (when pending)'),
    pad(formatActionFirst(mgr, 'secret.field', 'Ctrl+S', lp), 'Type a secret the agent asks for, or go back to the message (when asked)'),
    pad(kPaste, 'Paste text or an image'),
    pad('Ctrl+Z', 'Undo in composer'),
    pad('Esc / Ctrl+C', 'Close modal, cancel active turn, or exit'),
  ];
}
