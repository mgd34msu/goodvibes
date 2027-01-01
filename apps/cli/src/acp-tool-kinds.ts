import type { AcpToolKind } from '@goodvibes/driver-acp';

/** What each tool does, of GoodVibes and of the programs that can answer in a chat. One that isn't here is of no kind ACP knows. */
const TOOLS: Readonly<Record<Exclude<AcpToolKind, 'other'>, readonly string[]>> = {
  read: [
    'read', 'read_file', 'list', 'ls', 'imageView', 'view_image', 'NotebookRead', 'BashOutput', 'TaskOutput',
    'skills_list', 'skills_read', 'email_list', 'email_read', 'email_open_attachment', 'calendar_range', 'occasions_upcoming',
    'agent_models', 'assistant_list', 'board_list', 'connections_list', 'contract_list', 'hooks_list', 'schedules_list', 'triggers_list', 'workflows_list',
    'browser_snapshot', 'browser_history_read', 'codebase_status', 'ssh_hosts', 'tailscale_status', 'ha_list_states',
    'payments_addresses_list', 'payments_profiles_list', 'payments_window_status',
  ],
  edit: ['write', 'edit', 'multi_edit', 'undo_edit', 'write_file', 'edit_file', 'apply_patch', 'patch', 'MultiEdit', 'NotebookEdit', 'fileChange'],
  delete: ['delete', 'memory_delete', 'schedules_delete', 'workflows_delete'],
  move: ['move'],
  search: [
    'search', 'glob', 'grep', 'find', 'repo_map', 'find_tools', 'ToolSearch',
    'codebase_search', 'codesearch', 'memory_search', 'knowledge_search', 'knowledge_alias_resolve', 'bookmarks_search',
  ],
  execute: [
    'execute', 'exec', 'bg_exec', 'bash', 'shell', 'powershell', 'monitor', 'commandExecution', 'repl', 'python_ptc', 'codemode', 'ssh_exec', 'workflows_run',
  ],
  think: ['think', 'todo', 'TodoWrite', 'write_todos', 'update_plan'],
  fetch: ['fetch', 'web_search', 'WebFetch', 'WebSearch', 'browser_open'],
};

const KIND_OF: ReadonlyMap<string, AcpToolKind> = new Map(
  (Object.keys(TOOLS) as (keyof typeof TOOLS)[]).flatMap((kind) => TOOLS[kind].map((name) => [name.toLowerCase(), kind] as const)),
);

/** What an editor shows a call of this tool as. */
export const acpToolKind = (toolName: string): AcpToolKind => KIND_OF.get(toolName.toLowerCase()) ?? 'other';
