import {
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  DRIVER_IDS,
  parseAutonomyLevel,
  REASONING_EFFORTS,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace, runContained, runInteractiveTtyCommand } from '@goodvibes/sandbox';
import { mcpOAuthSecretKey } from '@goodvibes/tools-core';
import type { ResourceInspectorModalKind, WorkspaceModalKind } from '../commands.ts';
import { stripAllAnsi } from './ansi-sanitize.ts';
import { parseEditorCommand } from './composer.ts';
import type { TerminalEvent } from './compositor.ts';
import type { KeybindingsManager } from './keybindings.ts';
import {
  buildSteerMessageFromReviewComments,
  filterBookmarks,
  filterInspectorItems,
  filterMcpServers,
  filterModuleModalEntries,
  filterProviderModalEntries,
  filterSessionModalEntries,
  filterSettingsEntries,
  isSettingsSidebarVisible,
  measureChangesDiffMaxScroll,
  measureContextInspectorScroll,
  ONBOARDING_TOPICS,
  resolveModelWorkspaceView,
  SETTINGS_TOPICS,
  type ChangedFileEntry,
  type ChangesViewScope,
  type McpWorkspaceServerEntry,
  type ModelCategoryFilter,
  type ModelGroupBy,
  type ModuleModalEntry,
  type NeverRunEntry,
  type PermissionsTab,
  type ProviderFilterTab,
  type ResourceInspectorItem,
  type SettingsModalEntry,
  type SettingsTopic,
} from './modals.ts';
import { getContextInspectorData } from './render-frame.ts';
import { copyToClipboard } from './selection-clipboard.ts';
import { computeSemanticDiff } from './semantic-diff.ts';
import { getAllTuiThemes } from './themes.ts';
import { deleteLastCodePoint } from './width.ts';
import {
  formatCopyReceipt,
  getCurrentAutonomyLevel,
  hydrateSessionTranscript,
  readSafeSavedBookmarkFile,
  type ActiveWorkspaceModal,
  type RpcModelCatalogResponse,
  type TuiSessionActions,
  type TuiSessionState,
} from './tui-state.ts';

function safeFormatIsoTime(ts: unknown): string {
  const d = new Date(typeof ts === 'number' || typeof ts === 'string' ? ts : NaN);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toISOString().slice(11, 19);
}

/**
 * Unquote a Git C-quoted path token (`"a/caf\303\251.ts"`), decoding octal UTF-8 byte escapes
 * and standard C escapes into a UTF-8 string. Unquoted tokens are returned unchanged.
 */
function unquoteGitPath(token: string): string {
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) {
    return token;
  }
  const inner = token.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= '0' && next <= '7' && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8) & 0xff);
        i += 3;
        continue;
      }
      i += 1;
      switch (next) {
        case 'a': bytes.push(0x07); break;
        case 'b': bytes.push(0x08); break;
        case 't': bytes.push(0x09); break;
        case 'n': bytes.push(0x0a); break;
        case 'v': bytes.push(0x0b); break;
        case 'f': bytes.push(0x0c); break;
        case 'r': bytes.push(0x0d); break;
        case '"': bytes.push(0x22); break;
        case '\\': bytes.push(0x5c); break;
        default:
          for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
          break;
      }
      continue;
    }
    for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripGitDiffPrefix(rawPath: string, prefix: 'a/' | 'b/'): string {
  return rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
}

/**
 * Parse a unified `diff --git <old> <new>` header handling both unquoted paths (including spaces)
 * and Git C-quoted paths (`"a/..." "b/..."`, mixed quoted/unquoted).
 */
function parseDiffGitHeader(line: string): { readonly oldPath: string; readonly newPath: string } | null {
  if (!line.startsWith('diff --git ')) return null;
  const rest = line.slice('diff --git '.length);
  if (!rest) return null;

  const readQuotedToken = (str: string, start: number): { readonly token: string; readonly end: number } | null => {
    if (str[start] !== '"') return null;
    for (let i = start + 1; i < str.length; i += 1) {
      if (str[i] === '\\') {
        i += 1;
        continue;
      }
      if (str[i] === '"') {
        return { token: str.slice(start, i + 1), end: i + 1 };
      }
    }
    return null;
  };

  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0);
    if (!first || rest[first.end] !== ' ') return null;
    const secondRaw = rest.slice(first.end + 1);
    if (!secondRaw) return null;
    const secondToken = secondRaw.startsWith('"')
      ? readQuotedToken(secondRaw, 0)?.token
      : secondRaw;
    if (!secondToken) return null;
    return {
      oldPath: stripGitDiffPrefix(unquoteGitPath(first.token), 'a/'),
      newPath: stripGitDiffPrefix(unquoteGitPath(secondToken), 'b/'),
    };
  }

  const quotedSecondIdx = rest.indexOf(' "b/');
  if (quotedSecondIdx > 0 && rest.endsWith('"')) {
    const firstToken = rest.slice(0, quotedSecondIdx);
    const secondToken = rest.slice(quotedSecondIdx + 1);
    return {
      oldPath: stripGitDiffPrefix(firstToken, 'a/'),
      newPath: stripGitDiffPrefix(unquoteGitPath(secondToken), 'b/'),
    };
  }

  // Unquoted paths (may contain spaces): prefer split where a/<p> matches b/<p>, else fallback to standard regex.
  if (rest.startsWith('a/')) {
    let searchFrom = 2;
    let fallbackSplit = -1;
    while (searchFrom < rest.length) {
      const idx = rest.indexOf(' b/', searchFrom);
      if (idx === -1) break;
      const candOld = rest.slice(2, idx);
      const candNew = rest.slice(idx + 3);
      if (candOld === candNew && candOld.length > 0) {
        return { oldPath: candOld, newPath: candNew };
      }
      if (fallbackSplit === -1) fallbackSplit = idx;
      searchFrom = idx + 1;
    }
    if (fallbackSplit > 2) {
      return {
        oldPath: rest.slice(2, fallbackSplit),
        newPath: rest.slice(fallbackSplit + 3),
      };
    }
  }
  return null;
}

export function mapRpcMcpServerEntry(
  srv: {
    readonly id: string;
    readonly scope?: string | undefined;
    readonly transport?: string | undefined;
    readonly toolCount?: number | undefined;
    readonly status?: string | undefined;
    readonly target?: string | undefined;
    readonly oauthConnected?: boolean | undefined;
  },
  savedScopes: Readonly<Record<string, unknown>>,
): McpWorkspaceServerEntry {
  const savedScope = savedScopes[srv.id];
  const scope: 'project' | 'global' =
    savedScope === 'global'
      ? 'global'
      : savedScope === 'project'
        ? 'project'
        : srv.scope === 'global'
          ? 'global'
          : 'project';
  const transport: 'stdio' | 'http' | 'sse' =
    srv.transport === 'http'
      ? 'http'
      : srv.transport === 'sse' || srv.transport === 'http-sse'
        ? 'sse'
        : 'stdio';
  const status: 'connected' | 'disconnected' | 'error' =
    srv.status === 'error'
      ? 'error'
      : srv.status === 'disconnected'
        ? 'disconnected'
        : 'connected';
  return {
    id: srv.id,
    scope,
    transport,
    status,
    toolCount: srv.toolCount ?? 0,
    target: redactLocalText(srv.target ?? ''),
    ...(srv.oauthConnected ? { oauthConnected: true } : {}),
  };
}

export async function callAutoEnableRpc<T>(
  tui: TuiSessionState,
  moduleId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  if (tui.deps.sshActive) {
    throw new Error(`Module "${moduleId}" is disabled while --ssh remote-only isolation is active.`);
  }
  try {
    return await tui.client.call<T>(method, params);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found')) {
      await tui.client.call('modules.setEnabled', { moduleId, enabled: true });
      return tui.client.call<T>(method, params);
    }
    throw err;
  }
}

export async function loadResourceInspector(
  tui: TuiSessionState,
  resourceKind: ResourceInspectorModalKind,
): Promise<{
  title: string;
  subtitle?: string | undefined;
  emptyMessage: string;
  primaryHint?: string | undefined;
  deleteHint?: string | undefined;
  items: ResourceInspectorItem[];
}> {
  switch (resourceKind) {
    case 'memory': {
      const res = await callAutoEnableRpc<{ memories?: Array<{ id: string; title: string; content: string }> }>(tui, 'mod-memory', 'memory.list', {}).catch(() => ({ memories: [] }));
      const list = Array.isArray(res?.memories) ? res.memories : [];
      return {
        title: 'Persistent Memory',
        emptyMessage: 'No memories saved yet. Use /memory save <title> :: <content>.',
        deleteHint: 'delete',
        items: list.map((m) => ({
          id: m.id,
          label: m.title,
          desc: m.id,
          status: 'ok' as const,
          detailLines: [m.content, '', `ID: ${m.id}`, 'Press Ctrl+D to delete this memory.'],
        })),
      };
    }
    case 'knowledge': {
      const res = await callAutoEnableRpc<{ nodes?: Array<{ id: string; title: string; revision: number; body?: string }> }>(tui, 'mod-knowledge', 'knowledge.search', { query: '' }).catch(() => ({ nodes: [] }));
      const list = Array.isArray(res?.nodes) ? res.nodes : [];
      return {
        title: 'Knowledge Graph',
        emptyMessage: 'No knowledge nodes yet. Use /knowledge save <title> :: <body>.',
        deleteHint: 'delete',
        items: list.map((n) => ({
          id: n.id,
          label: n.title,
          desc: n.id,
          right: `rev ${n.revision}`,
          status: 'ok' as const,
          detailLines: [...(n.body ? [n.body, ''] : []), `Revision: ${n.revision}`, `ID: ${n.id}`, 'Press Ctrl+D to delete this node.'],
        })),
      };
    }
    case 'skills': {
      const res = await callAutoEnableRpc<{ skills?: Array<{ id: string; name: string; description: string }> }>(tui, 'mod-skills', 'skills.list', {}).catch(() => ({ skills: [] }));
      const list = Array.isArray(res?.skills) ? res.skills : [];
      return {
        title: 'Workspace Skills',
        emptyMessage: 'No SKILL.md packages discovered. Press Ctrl+R to discover or run /skills discover.',
        primaryHint: 'read skill',
        items: list.map((s) => ({
          id: s.id,
          label: s.name,
          desc: s.id,
          status: 'ok' as const,
          detailLines: [s.description || 'Workspace SKILL.md package', '', `ID: ${s.id}`, 'Press Enter to read full SKILL.md instructions.'],
        })),
      };
    }
    case 'hooks': {
      const res = await callAutoEnableRpc<{
        rules?: Array<{ id: string; stage: string; toolPattern: string; action: string }>;
        hooks?: Array<{ id: string; stage: string; toolPattern: string; action: string }>;
      }>(tui, 'mod-hooks', 'hooks.list', {}).catch(() => ({ rules: [], hooks: [] }));
      const list = Array.isArray(res?.rules) ? res.rules : (Array.isArray(res?.hooks) ? res.hooks : []);
      return {
        title: 'Lifecycle Hooks',
        emptyMessage: 'No lifecycle hooks registered. Use /hooks add <stage> <pattern> <action> <msg>.',
        deleteHint: 'remove',
        items: list.map((h) => ({
          id: h.id,
          label: `${h.stage}: ${h.toolPattern}`,
          desc: h.action,
          right: h.stage,
          status: 'ok' as const,
          detailLines: [`Stage: ${h.stage}`, `Tool pattern: ${h.toolPattern}`, `Action: ${h.action}`, `ID: ${h.id}`, '', 'Press Ctrl+D to remove this hook.'],
        })),
      };
    }
    case 'workflows': {
      const res = await callAutoEnableRpc<{ workflows?: Array<{ id: string; name: string }> }>(tui, 'mod-workflows', 'workflows.list', {}).catch(() => ({ workflows: [] }));
      const list = Array.isArray(res?.workflows) ? res.workflows : [];
      return {
        title: 'DAG Workflows',
        emptyMessage: 'No workflows defined yet.',
        primaryHint: 'run workflow',
        items: list.map((w) => ({
          id: w.id,
          label: w.name,
          desc: w.id,
          status: 'ok' as const,
          detailLines: [`Workflow ID: ${w.id}`, '', 'Press Enter to execute this workflow now.'],
        })),
      };
    }
    case 'schedules': {
      const res = await callAutoEnableRpc<{ schedules?: Array<{ id: string; name: string; cron: string; enabled: boolean }> }>(tui, 'mod-schedules', 'schedules.list', {}).catch(() => ({ schedules: [] }));
      const list = Array.isArray(res?.schedules) ? res.schedules : [];
      return {
        title: 'Cron Schedules',
        emptyMessage: 'No cron schedules configured.',
        primaryHint: 'toggle on/off',
        deleteHint: 'delete',
        items: list.map((s) => ({
          id: s.id,
          label: s.name,
          desc: s.cron,
          right: s.enabled ? 'on' : 'off',
          status: s.enabled ? ('ok' as const) : ('off' as const),
          detailLines: [`Cron: ${s.cron}`, `Status: ${s.enabled ? 'enabled' : 'disabled'}`, `ID: ${s.id}`, '', 'Press Enter to toggle enabled state, or Ctrl+D to delete.'],
        })),
      };
    }
    case 'channels': {
      const res = await callAutoEnableRpc<{ profiles?: Array<{ id: string; kind: string; label: string; enabled: boolean }> }>(tui, 'mod-channels', 'channels.listProfiles', {}).catch(() => ({ profiles: [] }));
      const list = Array.isArray(res?.profiles) ? res.profiles : [];
      return {
        title: 'Messaging Channels',
        emptyMessage: 'No messaging channels configured.',
        items: list.map((c) => ({
          id: c.id,
          label: c.label || c.id,
          desc: c.kind,
          right: c.enabled ? 'on' : 'off',
          status: c.enabled ? ('ok' as const) : ('off' as const),
          detailLines: [`Kind: ${c.kind}`, `ID: ${c.id}`, `Status: ${c.enabled ? 'enabled' : 'disabled'}`, '', 'Use /channels send <channelId> <message> to send a message.'],
        })),
      };
    }
    case 'templates': {
      const res = await callAutoEnableRpc<{ templates?: Array<{ id: string; name: string; variables?: readonly string[] }> }>(tui, 'mod-templates', 'templates.list', {}).catch(() => ({ templates: [] }));
      const list = Array.isArray(res?.templates) ? res.templates : [];
      return {
        title: 'Prompt Templates',
        emptyMessage: 'No prompt templates saved.',
        deleteHint: 'delete',
        items: list.map((t) => {
          const vars = Array.isArray(t.variables) ? t.variables : [];
          return {
            id: t.id,
            label: t.name,
            desc: t.id,
            right: vars.length > 0 ? `${vars.length} vars` : 'static',
            status: 'ok' as const,
            detailLines: [
              `Variables: ${vars.length > 0 ? vars.join(', ') : 'none'}`,
              `ID: ${t.id}`,
              '',
              'Use /templates render <name> [k=v...] to render, or Ctrl+D to delete.',
            ],
          };
        }),
      };
    }
    case 'browser': {
      const res = await callAutoEnableRpc<{ pages?: Array<{ pageId: string; title: string; url: string }> }>(tui, 'mod-browser', 'browser.list', {}).catch(() => ({ pages: [] }));
      const list = Array.isArray(res?.pages) ? res.pages : [];
      return {
        title: 'Browser Pages',
        emptyMessage: 'No open browser pages. Use /browser open <url>.',
        deleteHint: 'close page',
        items: list.map((p) => ({
          id: p.pageId,
          label: p.title || p.pageId,
          desc: p.url,
          status: 'ok' as const,
          detailLines: [`URL: ${p.url}`, `Page ID: ${p.pageId}`, '', 'Press Ctrl+D to close this browser page.'],
        })),
      };
    }
    case 'ssh': {
      const res = await callAutoEnableRpc<{ hosts?: Array<{ id: string; label: string; username: string; host: string; port: number }> }>(tui, 'mod-ssh', 'ssh.hosts.list', {}).catch(() => ({ hosts: [] }));
      const list = Array.isArray(res?.hosts) ? res.hosts : [];
      return {
        title: 'SSH Hosts',
        emptyMessage: 'No SSH hosts registered.',
        items: list.map((h) => ({
          id: h.id,
          label: h.label || h.id,
          desc: `${h.username}@${h.host}:${h.port}`,
          status: 'ok' as const,
          detailLines: [`Host: ${h.username}@${h.host}:${h.port}`, `ID: ${h.id}`, '', 'Use /ssh exec <hostId> <command> to run a remote command.'],
        })),
      };
    }
    case 'cluster': {
      const res = await callAutoEnableRpc<{ nodes?: Array<{ id: string; label: string; online: boolean; draining: boolean; loadScore: number }> }>(tui, 'mod-cluster', 'cluster.listNodes', {}).catch(() => ({ nodes: [] }));
      const list = Array.isArray(res?.nodes) ? res.nodes : [];
      return {
        title: 'Cluster Nodes',
        emptyMessage: 'No cluster worker nodes registered.',
        items: list.map((n) => ({
          id: n.id,
          label: n.label || n.id,
          desc: n.id,
          right: `load ${n.loadScore}`,
          status: n.online ? (n.draining ? ('warn' as const) : ('ok' as const)) : ('off' as const),
          detailLines: [`Status: ${n.online ? (n.draining ? 'online (draining)' : 'online') : 'stale'}`, `Load score: ${n.loadScore}`, `ID: ${n.id}`],
        })),
      };
    }
    case 'worktrees': {
      if (tui.deps.sshActive) {
        return {
          title: 'Git Worktrees',
          emptyMessage: 'Local Git worktrees are disabled while --ssh is active.',
          items: [],
        };
      }
      const res = await tui.client.call<{ worktrees?: Array<{ branch: string; path: string; isMain: boolean }> }>('git.worktree.list', { cwd: tui.cwd }).catch(() => ({ worktrees: [] }));
      const list = Array.isArray(res?.worktrees) ? res.worktrees : [];
      return {
        title: 'Git Worktrees',
        emptyMessage: 'No Git worktrees found.',
        deleteHint: 'remove',
        items: list.map((w) => ({
          id: w.path,
          label: `${w.branch}${w.isMain ? ' (main)' : ''}`,
          desc: w.path,
          right: w.isMain ? 'main' : 'linked',
          status: w.isMain ? ('ok' as const) : ('warn' as const),
          detailLines: [`Branch: ${w.branch}`, `Path: ${w.path}`, '', w.isMain ? 'Primary worktree.' : 'Press Ctrl+D to remove this linked worktree.'],
        })),
      };
    }
    case 'work': {
      const res = await callAutoEnableRpc<{ contracts?: Array<{ id: string; title: string; status: string }> }>(tui, 'mod-contracts', 'contracts.list', {}).catch(() => ({ contracts: [] }));
      const list = Array.isArray(res?.contracts) ? res.contracts : [];
      return {
        title: 'Work Contracts',
        emptyMessage: 'No autonomous work contracts yet. Use /work create <title> :: <goal>.',
        items: list.map((c) => ({
          id: c.id,
          label: c.title,
          desc: c.id,
          right: c.status,
          status: c.status === 'active' || c.status === 'completed' ? ('ok' as const) : ('warn' as const),
          detailLines: [`Status: ${c.status}`, `Contract ID: ${c.id}`],
        })),
      };
    }
    case 'checkpoints': {
      const cps = tui.client.getState().checkpointsBySession[tui.activeSessionId] ?? [];
      return {
        title: 'Git Checkpoints',
        emptyMessage: 'No checkpoints in active session. Run /checkpoint to save one.',
        primaryHint: 'restore',
        items: cps.map((cp) => ({
          id: cp.id,
          label: cp.label || cp.id,
          desc: cp.commitSha.slice(0, 8),
          right: safeFormatIsoTime(cp.createdAt),
          status: 'ok' as const,
          detailLines: [`Commit: ${cp.commitSha}`, `Ref: ${cp.refName}`, `ID: ${cp.id}`, '', 'Press Enter to restore workspace to this checkpoint.'],
        })),
      };
    }
  }
};


export async function loadRecentCommits(tui: TuiSessionState): Promise<string[]> {
  if (tui.deps.sshActive) return [];
  try {
    const res = await runContained(['git', 'log', '-n', '5', '--oneline'], {
      cwd: tui.cwd,
      workspaceRoot: tui.cwd,
      timeoutMs: 3_000,
      maxOutputBytes: 16 * 1024,
      useBubblewrap: false,
    });
    if (res.exitCode === 0 && res.stdout.trim()) {
      return res.stdout.trim().split('\n').slice(0, 5);
    }
  } catch { /* non-git directory or git unavailable */ }
  return [];
}

export async function loadChangesModalFiles(tui: TuiSessionState, scope: ChangesViewScope): Promise<ChangedFileEntry[]> {
  if (tui.deps.sshActive) return [];
  const mode = scope === 'staged' ? 'staged' : scope === 'head' ? 'head' : 'unstaged';
  const [statusRes, diffRes] = await Promise.all([
    tui.client.call<{
      files?: Array<{ path: string; indexStatus?: string; worktreeStatus?: string; staged?: boolean }>;
    }>('git.status', { cwd: tui.cwd }).catch(() => null),
    tui.client.call<{ diff?: string }>('git.diff', { cwd: tui.cwd, mode }).catch(() => null),
  ]);
  const diffText = diffRes?.diff ?? '';
  // Parse unified diff into per-file sections so hunks, first-hunk patch, and semantic diffs are accurate per file
  const byPath = new Map<string, {
    added: number;
    removed: number;
    hunks: string[];
    before: string[];
    after: string[];
    oldHeader?: string;
    newHeader?: string;
    firstHunkLines: string[];
    inFirstHunk: boolean;
    sawFirstHunk: boolean;
  }>();
  let curPath: string | null = null;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const parsedHdr = parseDiffGitHeader(line);
      if (!parsedHdr || !parsedHdr.newPath) {
        // Never allow an unrecognized header to bleed hunks onto the previous file.
        curPath = null;
        continue;
      }
      curPath = parsedHdr.newPath;
      if (!byPath.has(curPath)) {
        byPath.set(curPath, {
          added: 0,
          removed: 0,
          hunks: [],
          before: [],
          after: [],
          firstHunkLines: [],
          inFirstHunk: false,
          sawFirstHunk: false,
        });
      }
      continue;
    }
    if (!curPath) continue;
    const entry = byPath.get(curPath)!;
    if (line.startsWith('--- ')) {
      if (!entry.oldHeader) entry.oldHeader = line;
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (!entry.newHeader) entry.newHeader = line;
      continue;
    }
    if (line.startsWith('@@')) {
      entry.hunks.push(line);
      if (!entry.sawFirstHunk) {
        entry.sawFirstHunk = true;
        entry.inFirstHunk = true;
        entry.firstHunkLines.push(line);
      } else {
        entry.inFirstHunk = false;
      }
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      entry.added += 1;
      entry.hunks.push(line);
      entry.after.push(line.slice(1));
      if (entry.inFirstHunk) entry.firstHunkLines.push(line);
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      entry.removed += 1;
      entry.hunks.push(line);
      entry.before.push(line.slice(1));
      if (entry.inFirstHunk) entry.firstHunkLines.push(line);
    } else if (line.startsWith(' ')) {
      entry.before.push(line.slice(1));
      entry.after.push(line.slice(1));
      if (entry.inFirstHunk) entry.firstHunkLines.push(line);
    } else if (line === '\\ No newline at end of file') {
      if (entry.inFirstHunk) entry.firstHunkLines.push(line);
    } else if (entry.inFirstHunk) {
      entry.inFirstHunk = false;
    }
  }

  const stagedByPath = new Map<string, boolean>();
  for (const f of statusRes?.files ?? []) {
    const cleanPath = unquoteGitPath(f.path);
    const isStaged = f.staged ?? (Boolean(f.indexStatus) && f.indexStatus !== ' ' && f.indexStatus !== '?');
    const hasWorktreeChange = Boolean(f.worktreeStatus) && f.worktreeStatus !== ' ';
    const isUntracked = f.indexStatus === '?' || f.worktreeStatus === '?';
    stagedByPath.set(cleanPath, isStaged);
    const includeForScope =
      scope === 'staged'
        ? isStaged
        : scope === 'head'
          ? (isStaged || hasWorktreeChange || isUntracked)
          : (hasWorktreeChange || isUntracked);
    if (includeForScope && !byPath.has(cleanPath)) {
      byPath.set(cleanPath, {
        added: 0,
        removed: 0,
        hunks: [],
        before: [],
        after: [],
        firstHunkLines: [],
        inFirstHunk: false,
        sawFirstHunk: false,
      });
    }
  }

  const files: ChangedFileEntry[] = [];
  for (const [path, info] of byPath.entries()) {
    // `session` scope restricts to paths modified by tools in the active session
    if (scope === 'session') {
      const normalized = path.replace(/^\.\//, '');
      if (!tui.sessionTouchedPaths.has(normalized) && !tui.sessionTouchedPaths.has(path)) {
        continue;
      }
    }
    const staged = stagedByPath.get(path) ?? (scope === 'staged');
    const sem = info.before.length > 0 || info.after.length > 0
      ? computeSemanticDiff(info.before.join('\n'), info.after.join('\n'))
      : undefined;
    const firstHunkPatch = info.oldHeader && info.newHeader && info.firstHunkLines.length >= 2
      ? `${[info.oldHeader, info.newHeader, ...info.firstHunkLines].join('\n')}\n`
      : undefined;
    files.push({
      path,
      added: info.added,
      removed: info.removed,
      staged,
      ...(sem && sem.totalChanges > 0 ? { semanticDiff: sem } : {}),
      ...(info.hunks.length > 0 ? { hunks: info.hunks.slice(0, 30) } : {}),
      ...(firstHunkPatch ? { firstHunkPatch } : {}),
    });
  }
  return files;
}

export function getSettingsTopics(entries: readonly SettingsModalEntry[]): string[] {
  const presentCats = new Set(entries.map((e) => e.category));
  const ordered: string[] = SETTINGS_TOPICS.filter((t) => presentCats.has(t));
  for (const cat of presentCats) {
    if (!ordered.includes(cat as SettingsTopic)) ordered.push(cat);
  }
  return ordered;
}

const modalMutationSeqMap = new WeakMap<ActiveWorkspaceModal, Map<string, number>>();
const inspectorRefreshTicketMap = new WeakMap<ActiveWorkspaceModal, number>();
const modalConfirmMap = new WeakMap<ActiveWorkspaceModal, { readonly key: string; readonly expiresAt: number }>();
const modalInFlightMap = new WeakMap<ActiveWorkspaceModal, Set<string>>();
const mcpFormGenMap = new WeakMap<ActiveWorkspaceModal, number>();
const mcpConfirmRemoveExpiresMap = new WeakMap<ActiveWorkspaceModal, number>();

const DESTRUCTIVE_CONFIRM_MS = 5_000;
const MCP_REDACTED_MARKER_RE = /\[REDACTED(?::[^\]]*)?\]/;

function redactMcpTargetForDisplay(transport: 'stdio' | 'http' | 'sse', rawTarget: string): string {
  if (transport !== 'stdio') {
    try {
      const parsed = new URL(rawTarget);
      const authMasked = parsed.username || parsed.password ? '[REDACTED]@' : '';
      const queryMasked = parsed.search ? '?[REDACTED]' : '';
      const hashMasked = parsed.hash ? '#[REDACTED]' : '';
      return redactLocalText(`${parsed.protocol}//${authMasked}${parsed.host}${parsed.pathname}${queryMasked}${hashMasked}`);
    } catch {
      // Fall through to generic secret redaction
    }
  }
  return redactLocalText(rawTarget)
    .replace(/(--?(?:api[-_]?key|token|secret|password|auth|bearer)\s*[=\s]\s*)([^\s]+)/gi, '$1[REDACTED]')
    .replace(/(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL)[A-Z0-9_]*=)([^\s]+)/gi, '$1[REDACTED]');
}

function isModalInFlight(wm: ActiveWorkspaceModal, opKey: string): boolean {
  return modalInFlightMap.get(wm)?.has(opKey) ?? false;
}

function setModalInFlight(wm: ActiveWorkspaceModal, opKey: string, active: boolean): void {
  let set = modalInFlightMap.get(wm);
  if (!set) {
    if (!active) return;
    set = new Set<string>();
    modalInFlightMap.set(wm, set);
  }
  if (active) set.add(opKey);
  else set.delete(opKey);
}

function checkOrArmModalConfirm(wm: ActiveWorkspaceModal, key: string): boolean {
  const now = Date.now();
  const cur = modalConfirmMap.get(wm);
  if (cur && cur.key === key && now <= cur.expiresAt) {
    modalConfirmMap.delete(wm);
    return true;
  }
  modalConfirmMap.set(wm, { key, expiresAt: now + DESTRUCTIVE_CONFIRM_MS });
  return false;
}

function clearModalConfirm(wm: ActiveWorkspaceModal): boolean {
  const cur = modalConfirmMap.get(wm);
  modalConfirmMap.delete(wm);
  return cur !== undefined && Date.now() <= cur.expiresAt;
}

function bumpMcpFormGen(wm: ActiveWorkspaceModal): number {
  const next = (mcpFormGenMap.get(wm) ?? 0) + 1;
  mcpFormGenMap.set(wm, next);
  return next;
}

function reconcileProviderSelection(
  wm: Extract<ActiveWorkspaceModal, { kind: 'providers' }>,
  preferredId: string | undefined,
): void {
  const nextFiltered = filterProviderModalEntries(wm.providers, wm.query, wm.filter);
  const keptIdx = preferredId ? nextFiltered.findIndex((p) => p.id === preferredId) : -1;
  wm.selectedIndex = keptIdx >= 0
    ? keptIdx
    : Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
}

function nextModalEntrySeq(wm: ActiveWorkspaceModal, key: string): number {
  let map = modalMutationSeqMap.get(wm);
  if (!map) {
    map = new Map<string, number>();
    modalMutationSeqMap.set(wm, map);
  }
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

function isLatestModalEntrySeq(wm: ActiveWorkspaceModal, key: string, seq: number): boolean {
  return modalMutationSeqMap.get(wm)?.get(key) === seq;
}

export function activateSettingsEntry(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'settings' }>,
  entry: SettingsModalEntry,
  delta: -1 | 1 = 1,
): void {
  if (entry.id !== 'cycle:autonomy') {
    wm.pendingYoloConfirm = false;
  }
  if (entry.kind === 'action') {
    const target = entry.id.slice('open:'.length) as WorkspaceModalKind;
    void actions.openWorkspaceModal(target).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
    });
    return;
  }
  if (entry.kind === 'info') {
    wm.statusNotice = 'Edit this setting inside the Onboarding & Setup Wizard (System → Onboarding & Setup Wizard)';
    actions.renderNow();
    return;
  }
  const hostGen = tui.hostGen;
  const rawIdx = wm.entries.findIndex((e) => e.id === entry.id);
  if (entry.kind === 'toggle' && entry.settingKey) {
    const seq = nextModalEntrySeq(wm, entry.id);
    const prevShowThinking = tui.showThinking;
    const prevShowUsage = tui.showUsage;
    const nextBool = entry.value !== 'on';
    const nextVal = nextBool ? 'on' : 'off';
    if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextVal };
    if (entry.id === 'toggle:showThinking') tui.showThinking = nextBool;
    if (entry.id === 'toggle:showUsage') tui.showUsage = nextBool;
    wm.statusNotice = `${entry.label}: ${nextVal}`;
    void tui.client.call('settings.set', { key: entry.settingKey, value: nextBool })
      .then(() => {
        if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
        actions.setTransientStatus(`${entry.label}: ${nextVal}`);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
        if (rawIdx >= 0) wm.entries[rawIdx] = entry;
        if (entry.id === 'toggle:showThinking') tui.showThinking = prevShowThinking;
        if (entry.id === 'toggle:showUsage') tui.showUsage = prevShowUsage;
        const msg = `Setting error: ${err instanceof Error ? err.message : String(err)}`;
        if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
      });
    actions.renderNow();
    return;
  }
  if (entry.kind === 'cycle' && entry.choices && entry.choices.length > 0) {
    const curIdx = Math.max(0, entry.choices.indexOf(entry.value));
    if (entry.id === 'cycle:autonomy') {
      // Never wrap `←` from `off` to `yolo`, and treat `←` during pending YOLO confirmation as cancel.
      if (delta < 0) {
        if (wm.pendingYoloConfirm) {
          wm.pendingYoloConfirm = false;
          wm.statusNotice = 'Cancelled YOLO! confirmation';
          actions.renderNow();
          return;
        }
        if (curIdx === 0) {
          wm.statusNotice = `${entry.label}: off (already at minimum)`;
          actions.renderNow();
          return;
        }
      }
      const nextIdx = delta < 0
        ? Math.max(0, curIdx - 1)
        : (curIdx + 1) % entry.choices.length;
      const nextLvl = entry.choices[nextIdx] as AutonomyLevel;
      if (nextLvl === 'yolo' && !wm.pendingYoloConfirm) {
        wm.pendingYoloConfirm = true;
        wm.statusNotice = 'Press Enter/→ again to confirm YOLO! (← to cancel; hard floor still enforced)';
        actions.renderNow();
        return;
      }
      const seq = nextModalEntrySeq(wm, entry.id);
      wm.pendingYoloConfirm = false;
      if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextLvl };
      wm.statusNotice = `${entry.label}: ${nextLvl === 'yolo' ? 'YOLO!' : nextLvl}`;
      actions.syncSpinner();
      void actions.applyAutonomyLevel(nextLvl)
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          const appliedLvl = getCurrentAutonomyLevel(tui);
          if (rawIdx >= 0 && wm.entries[rawIdx]?.id === entry.id) {
            wm.entries[rawIdx] = { ...entry, value: appliedLvl };
          }
          if (tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `${entry.label}: ${appliedLvl === 'yolo' ? 'YOLO!' : appliedLvl}`;
            actions.renderNow();
          }
          void tui.client.call<{ fallbackActive?: boolean; decisionModelAvailable?: boolean }>('autonomy.get', {})
            .then((res) => {
              if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && isLatestModalEntrySeq(wm, entry.id, seq) && res) {
                wm.decisionModelAvailable = res.decisionModelAvailable;
                tui.autonomyFallbackActive = Boolean(res.fallbackActive);
                actions.renderNow();
              }
            })
            .catch(() => {});
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          const msg = `Autonomy error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.syncSpinner();
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
      actions.renderNow();
      return;
    }
    const nextChoice = entry.choices[(curIdx + delta + entry.choices.length) % entry.choices.length]!;
    if (entry.id === 'cycle:driver' && tui.deps.sshActive && nextChoice !== 'native') {
      wm.statusNotice = 'Only the "native" driver is allowed while --ssh is active (external harnesses run locally).';
      actions.renderNow();
      return;
    }
    const seq = nextModalEntrySeq(wm, entry.id);
    wm.pendingYoloConfirm = false;
    if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextChoice };
    wm.statusNotice = `${entry.label}: ${nextChoice}`;
    if (entry.id === 'cycle:theme') {
      const prevThemeId = tui.themeId;
      actions.setThemeId(nextChoice);
      void tui.client.call('settings.set', { key: 'display.theme', value: nextChoice })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          actions.setTransientStatus(`Theme set to "${nextChoice}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          actions.setThemeId(prevThemeId);
          const msg = `Theme error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
    } else if (entry.id === 'cycle:driver') {
      const targetSessionId = wm.sessionId ?? tui.activeSessionId;
      void tui.client.call('session.update', { sessionId: targetSessionId, driverId: nextChoice as DriverId })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          void tui.client.call('settings.set', { key: 'drivers.default', value: nextChoice }).catch(() => {});
          actions.setTransientStatus(`Driver set to "${nextChoice}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          const msg = `Driver error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
    } else if (entry.settingKey) {
      const parsedVal = entry.settingKey === 'context.autoCompactThreshold' ? Number(nextChoice) : nextChoice;
      void tui.client.call('settings.set', { key: entry.settingKey, value: parsedVal })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          actions.setTransientStatus(`${entry.label}: ${nextChoice}`);
          if (entry.settingKey === 'decision.policy') {
            void tui.client.call<{ fallbackActive?: boolean; decisionModelAvailable?: boolean }>('autonomy.get', {})
              .then((res) => {
                if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && isLatestModalEntrySeq(wm, entry.id, seq) && res) {
                  wm.decisionModelAvailable = res.decisionModelAvailable;
                  tui.autonomyFallbackActive = Boolean(res.fallbackActive);
                  actions.renderNow();
                }
              })
              .catch(() => {});
          }
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          const msg = `Setting error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
    }
    actions.renderNow();
  }
}

export function toggleModuleEntry(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'modules' }>,
  picked: ModuleModalEntry,
): void {
  if (tui.deps.sshActive) {
    const msg = 'Opt-in modules cannot be enabled or disabled while --ssh remote-only isolation is active.';
    wm.statusNotice = msg;
    actions.setTransientStatus(msg);
    actions.renderNow();
    return;
  }
  const hostGen = tui.hostGen;
  const seq = nextModalEntrySeq(wm, `module:${picked.id}`);
  const nextEnabled = !picked.enabled;
  const rawIdx = wm.modules.findIndex((m) => m.id === picked.id);
  if (rawIdx >= 0) wm.modules[rawIdx] = { ...picked, enabled: nextEnabled };
  wm.statusNotice = `${nextEnabled ? 'Enabled' : 'Disabled'} ${picked.id}`;
  actions.renderNow();
  void tui.client.call('modules.setEnabled', { moduleId: picked.id, enabled: nextEnabled })
    .then(() => {
      if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, `module:${picked.id}`, seq)) return;
      actions.setTransientStatus(`${nextEnabled ? 'Enabled' : 'Disabled'} module "${picked.id}"`);
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, `module:${picked.id}`, seq)) return;
      if (rawIdx >= 0) wm.modules[rawIdx] = picked;
      const msg = `Module error: ${err instanceof Error ? err.message : String(err)}`;
      if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
      actions.setTransientStatus(msg);
      actions.renderNow();
    });
}

export function switchChangesScope(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'changes' }>,
  nextScope: ChangesViewScope,
): void {
  const hostGen = tui.hostGen;
  const ticket = ++tui.changesLoadSeq;
  wm.scope = nextScope;
  wm.selectedIndex = 0;
  wm.diffScrollOffset = 0;
  wm.statusNotice = undefined;
  actions.renderNow();
  void loadChangesModalFiles(tui, nextScope)
    .then((refreshed) => {
      if (
        !tui.closed
        && tui.hostGen === hostGen
        && tui.activeWorkspaceModal === wm
        && wm.scope === nextScope
        && tui.changesLoadSeq === ticket
      ) {
        wm.files = refreshed;
        actions.renderNow();
      }
    })
    .catch((err) => {
      if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && tui.changesLoadSeq === ticket) {
        wm.statusNotice = `Refresh failed: ${err instanceof Error ? err.message : String(err)}`;
        actions.renderNow();
      }
    });
}

export function handleWorkspaceModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  ev: Extract<TerminalEvent, { kind: 'key' }>,
  nav: ReturnType<KeybindingsManager['translateNavigation']>,
): void {
  const wm = tui.activeWorkspaceModal;
  if (!wm) return;

  if (nav === 'back' || (ev.ctrl && ev.name === 'c')) {
    if (wm.kind === 'settings' && wm.query.length > 0 && !(ev.ctrl && ev.name === 'c')) {
      wm.query = '';
      wm.selectedIndex = 0;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
      return;
    }
    if (
      !(ev.ctrl && ev.name === 'c')
      && clearModalConfirm(wm)
    ) {
      if ('statusNotice' in wm) {
        wm.statusNotice = 'Cancelled confirmation';
      } else {
        actions.setTransientStatus('Cancelled confirmation');
      }
      actions.renderNow();
      return;
    }
    if (wm.kind === 'changes' && wm.commentMode) {
      wm.commentMode = false;
      wm.commentDraft = '';
      actions.renderNow();
      return;
    }
    if (wm.kind === 'changes' && wm.commitMode) {
      wm.commitMode = false;
      wm.commitDraft = '';
      actions.renderNow();
      return;
    }
    if (wm.kind === 'mcp' && wm.mode === 'form') {
      bumpMcpFormGen(wm);
      wm.mode = 'browse';
      wm.editingId = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'mcp' && wm.confirmRemoveId) {
      wm.confirmRemoveId = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'autonomy' && wm.confirmingYolo) {
      wm.confirmingYolo = false;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'model' && wm.selectedProvider && !(ev.ctrl && ev.name === 'c')) {
      wm.selectedProvider = null;
      wm.query = '';
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'providers' && (wm.mode === 'set-key' || wm.mode === 'oauth-pending') && !(ev.ctrl && ev.name === 'c')) {
      actions.cancelSubscriptionAuth(wm.mode === 'oauth-pending');
      wm.mode = 'browse';
      wm.keyDraft = '';
      wm.codeDraft = '';
      wm.setKeyTarget = undefined;
      wm.oauthInfo = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'permissions' && wm.addingNeverRun && !(ev.ctrl && ev.name === 'c')) {
      wm.addingNeverRun = false;
      wm.neverRunDraft = '';
      actions.renderNow();
      return;
    }
    if (wm.kind === 'theme') {
      actions.setThemeId(wm.originalThemeId);
    }
    actions.closeModal(null);
    return;
  }

  if (wm.kind === 'settings') {
    const searching = wm.query.trim().length > 0;
    const presentTopics = getSettingsTopics(wm.entries);
    const sidebarVisible = isSettingsSidebarVisible(tui.getSize().cols, presentTopics.length, searching);
    if (!sidebarVisible && wm.focusRegion === 'topics') {
      wm.focusRegion = 'rows';
    }
    const activeTopic = presentTopics[Math.max(0, Math.min(presentTopics.length - 1, wm.topicIndex))];
    const filtered = filterSettingsEntries(wm.entries, wm.query, searching ? undefined : activeTopic);

    if (ev.name === 'tab' && !searching) {
      if (sidebarVisible) {
        wm.focusRegion = wm.focusRegion === 'topics' ? 'rows' : 'topics';
      } else if (presentTopics.length > 1) {
        const delta = ev.shift ? presentTopics.length - 1 : 1;
        wm.topicIndex = (wm.topicIndex + delta) % presentTopics.length;
        wm.selectedIndex = 0;
        wm.focusRegion = 'rows';
      }
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'u') {
      wm.query = '';
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
      return;
    }
    if (ev.name === 'backspace') {
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
      return;
    }

    // Strictly isolate left topic-rail navigation so Left/Space/etc. NEVER leak into right-pane settings!
    if (!searching && wm.focusRegion === 'topics') {
      if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
        wm.topicIndex = Math.max(0, wm.topicIndex - step);
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        actions.renderNow();
      } else if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
        wm.topicIndex = Math.min(Math.max(0, presentTopics.length - 1), wm.topicIndex + step);
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        actions.renderNow();
      } else if (nav === 'move-right' || nav === 'choose' || ev.name === 'space' || ev.char === ' ') {
        wm.focusRegion = 'rows';
        wm.pendingYoloConfirm = false;
        actions.renderNow();
      } else if (nav === 'move-left') {
        // Already on left topic rail — do nothing!
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        wm.query += ev.char;
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        actions.renderNow();
      }
      return;
    }

    // Right pane (`rows`) or active search results
    if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
      return;
    }
    if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
      return;
    }
    if (nav === 'move-left') {
      const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (entry?.kind === 'cycle') {
        activateSettingsEntry(tui, actions, wm, entry, -1);
      } else if (!searching && sidebarVisible) {
        wm.focusRegion = 'topics';
        wm.statusNotice = undefined;
        wm.pendingYoloConfirm = false;
        actions.renderNow();
      }
      return;
    }
    if (nav === 'move-right') {
      const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (entry?.kind === 'cycle') {
        activateSettingsEntry(tui, actions, wm, entry, 1);
      }
      return;
    }
    if (nav === 'choose' || ((ev.name === 'space' || ev.char === ' ') && wm.query.length === 0)) {
      const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (!entry) return;
      activateSettingsEntry(tui, actions, wm, entry, 1);
      return;
    }
    if (ev.char && !ev.ctrl && !ev.alt) {
      wm.query += ev.char;
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
    }
    return;
  }

  if (wm.kind === 'autonomy') {
    if (nav === 'move-up' || nav === 'move-left' || ev.name === 'home') {
      wm.selectedIndex = ev.name === 'home' ? 0 : Math.max(0, wm.selectedIndex - 1);
      wm.confirmingYolo = false;
      actions.syncSpinner();
      actions.renderNow();
      return;
    }
    if (nav === 'move-down' || nav === 'move-right' || ev.name === 'end') {
      wm.selectedIndex = ev.name === 'end' ? AUTONOMY_LEVELS.length - 1 : Math.min(AUTONOMY_LEVELS.length - 1, wm.selectedIndex + 1);
      wm.confirmingYolo = false;
      actions.syncSpinner();
      actions.renderNow();
      return;
    }
    if (nav === 'choose' || ev.name === 'space' || ev.char === ' ') {
      const nextLvl = AUTONOMY_LEVELS[Math.max(0, Math.min(AUTONOMY_LEVELS.length - 1, wm.selectedIndex))]!;
      if (nextLvl === 'yolo' && !wm.confirmingYolo) {
        wm.confirmingYolo = true;
        actions.syncSpinner();
        actions.renderNow();
        return;
      }
      actions.closeModal(null);
      void actions.applyAutonomyLevel(nextLvl).catch((err) => actions.setTransientStatus(err instanceof Error ? err.message : String(err)));
    }
    return;
  }

  if (wm.kind === 'theme') {
    if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      const previewTheme = wm.themes[wm.selectedIndex];
      if (previewTheme) actions.setThemeId(previewTheme.id);
      actions.renderNow();
      return;
    }
    if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, wm.themes.length - 1), wm.selectedIndex + step);
      const previewTheme = wm.themes[wm.selectedIndex];
      if (previewTheme) actions.setThemeId(previewTheme.id);
      actions.renderNow();
      return;
    }
    if (nav === 'choose') {
      const chosen = wm.themes[wm.selectedIndex];
      actions.closeModal(null);
      if (chosen) {
        actions.setThemeId(chosen.id);
        void tui.client.call('settings.set', { key: 'display.theme', value: chosen.id }).catch(() => {});
        actions.setTransientStatus(`Theme set to "${chosen.name}"`);
      }
    }
    return;
  }

  if (wm.kind === 'sessions') {
    const filtered = filterSessionModalEntries(wm.sessions, wm.query);
    if (ev.ctrl && ev.name === 'u') {
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      actions.renderNow();
      return;
    }
    if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
      actions.renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'n') {
      actions.closeModal(null);
      tui.lineChain = tui.lineChain
        .then(() => actions.executeSlashLine('/new'))
        .catch((err) => {
          if (!tui.closed) actions.setTransientStatus(`New session error: ${err instanceof Error ? err.message : String(err)}`);
        });
      return;
    }
    if (ev.name === 'backspace') {
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (nav === 'choose') {
      const picked = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (picked && tui.deps.sshActive && picked.driverId !== 'native') {
        actions.setTransientStatus(`Refused switching to "${picked.title}" (driver "${picked.driverId}") while --ssh is active`);
        return;
      }
      actions.closeModal(null);
      if (picked) {
        const hostGen = tui.hostGen;
        const switchGen = ++tui.sessionSwitchGen;
        void tui.client.loadSessionDetail(picked.id).then((detail) => {
          if (tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen) return;
          if (tui.deps.sshActive && (!detail?.session || detail.session.driverId !== 'native')) {
            actions.setTransientStatus(`Refused switching to "${picked.title}" while --ssh is active (non-native or unknown driver)`);
            return;
          }
          tui.activeModeOverride = undefined;
          actions.setSessionId(picked.id);
          actions.setTransientStatus(`Switched to "${picked.title}"`);
        }).catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen) return;
          actions.setTransientStatus(`Switch session error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return;
    }
    if (ev.char && !ev.ctrl && !ev.alt) {
      wm.query += ev.char;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
    return;
  }

  if (wm.kind === 'modules') {
    const filtered = filterModuleModalEntries(wm.modules, wm.query);
    if (ev.ctrl && ev.name === 'u') {
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (ev.name === 'backspace') {
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (nav === 'choose' || ((ev.name === 'space' || ev.char === ' ') && wm.query.length === 0)) {
      const picked = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (!picked) return;
      toggleModuleEntry(tui, actions, wm, picked);
      return;
    }
    if (ev.char && !ev.ctrl && !ev.alt) {
      wm.query += ev.char;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
    return;
  }

  if (wm.kind === 'context') {
    const ctxData = getContextInspectorData(tui);
    const { cols, rows } = tui.getSize();
    const { maxScrollBack } = measureContextInspectorScroll(
      ctxData.messages.length,
      cols,
      rows,
      ctxData.warnCompact,
    );
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      const step = ev.name === 'home' ? maxScrollBack : ev.name === 'pageup' ? 5 : 1;
      wm.scrollBack = Math.min(maxScrollBack, wm.scrollBack + step);
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      const step = ev.name === 'end' ? maxScrollBack : ev.name === 'pagedown' ? 5 : 1;
      wm.scrollBack = Math.max(0, Math.min(maxScrollBack, wm.scrollBack) - step);
      actions.renderNow();
    } else if (ev.char === 'c') {
      actions.closeModal(null);
      tui.lineChain = tui.lineChain
        .then(() => actions.executeSlashLine('/compact'))
        .catch((err) => {
          if (!tui.closed) actions.setTransientStatus(`Compact error: ${err instanceof Error ? err.message : String(err)}`);
        });
    } else if (ev.char === 'q') {
      actions.closeModal(null);
    }
    return;
  }

  if (wm.kind === 'compaction') {
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      clearModalConfirm(wm);
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      clearModalConfirm(wm);
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, wm.entries.length - 1), wm.selectedIndex + step);
      actions.renderNow();
    } else if (nav === 'choose' || ev.name === 'return') {
      const snap = wm.entries[wm.selectedIndex];
      if (!snap) {
        actions.setTransientStatus('No compaction snapshot selected');
        return;
      }
      const opKey = `compaction:restore:${snap.snapshotId}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!checkOrArmModalConfirm(wm, opKey)) {
        actions.setTransientStatus(
          `Press Enter again within 5s to confirm restoring compaction snapshot "${snap.snapshotId}" (Esc to cancel)`,
          DESTRUCTIVE_CONFIRM_MS,
        );
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      const targetSid = wm.sessionId ?? tui.activeSessionId;
      setModalInFlight(wm, opKey, true);
      actions.closeModal(null);
      void tui.client.call('compaction.restore', { sessionId: targetSid, snapshotRef: snap.snapshotId })
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeSessionId !== targetSid) return;
          await tui.client.loadSessionDetail(targetSid).catch(() => {});
          if (tui.closed || tui.hostGen !== hostGen || tui.activeSessionId !== targetSid) return;
          hydrateSessionTranscript(tui, targetSid);
          actions.setTransientStatus(`Restored compaction snapshot "${snap.snapshotId}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          actions.setTransientStatus(`Compaction restore failed: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    } else if (ev.char === 'q') {
      clearModalConfirm(wm);
      actions.closeModal(null);
    }
    return;
  }

  if (wm.kind === 'changes') {
    if (wm.commentMode) {
      if (ev.name === 'return') {
        const activeFile = wm.files[wm.selectedIndex];
        if (activeFile && wm.commentDraft.trim()) {
          wm.comments.push({ path: activeFile.path, comment: wm.commentDraft.trim() });
          const steerMsg = buildSteerMessageFromReviewComments(wm.comments);
          wm.commentMode = false;
          wm.commentDraft = '';
          actions.closeModal(null);
          tui.composer.setValue(stripAllAnsi(steerMsg));
          actions.setTransientStatus('Loaded diff review comments into composer');
          actions.renderNow();
          return;
        }
        wm.commentMode = false;
        actions.renderNow();
      } else if (ev.name === 'backspace') {
        wm.commentDraft = deleteLastCodePoint(wm.commentDraft);
        actions.renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        wm.commentDraft += ev.char;
        actions.renderNow();
      }
      return;
    }
    if (wm.commitMode) {
      if (ev.name === 'return') {
        const msg = wm.commitDraft.trim();
        wm.commitMode = false;
        wm.commitDraft = '';
        if (tui.deps.sshActive) {
          const notice = 'Local Git commit is disabled while --ssh is active.';
          wm.statusNotice = notice;
          actions.setTransientStatus(notice);
          actions.renderNow();
          return;
        }
        if (msg && !isModalInFlight(wm, 'changes:commit')) {
          const hostGen = tui.hostGen;
          const reqScope = wm.scope;
          const ticket = ++tui.changesLoadSeq;
          setModalInFlight(wm, 'changes:commit', true);
          void tui.client.call('git.commit', { cwd: tui.cwd, message: msg })
            .then(async () => {
              if (tui.closed || tui.hostGen !== hostGen) return;
              const [refreshed, commits] = await Promise.all([
                loadChangesModalFiles(tui, reqScope),
                loadRecentCommits(tui),
              ]);
              if (tui.closed || tui.hostGen !== hostGen) return;
              if (tui.activeWorkspaceModal === wm && wm.scope === reqScope && tui.changesLoadSeq === ticket) {
                wm.files = refreshed;
                wm.recentCommits = commits;
                wm.selectedIndex = Math.min(wm.selectedIndex, Math.max(0, refreshed.length - 1));
                wm.statusNotice = `Committed: ${msg.slice(0, 60)}`;
              }
              actions.refreshGitDirty();
              actions.setTransientStatus(`Committed: ${msg.slice(0, 60)}`);
            })
            .catch((err) => {
              if (tui.closed || tui.hostGen !== hostGen) return;
              const m = `Git commit error: ${err instanceof Error ? err.message : String(err)}`;
              if (tui.activeWorkspaceModal === wm) wm.statusNotice = m;
              actions.setTransientStatus(m);
            })
            .finally(() => {
              setModalInFlight(wm, 'changes:commit', false);
            });
        }
        actions.renderNow();
      } else if (ev.name === 'backspace') {
        wm.commitDraft = deleteLastCodePoint(wm.commitDraft);
        actions.renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        wm.commitDraft += ev.char;
        actions.renderNow();
      }
      return;
    }
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      clearModalConfirm(wm);
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      wm.diffScrollOffset = 0;
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      clearModalConfirm(wm);
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, wm.files.length - 1), wm.selectedIndex + step);
      wm.diffScrollOffset = 0;
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-left' || ev.name === 'left') {
      clearModalConfirm(wm);
      wm.diffScrollOffset = Math.max(0, wm.diffScrollOffset - 4);
      actions.renderNow();
    } else if (nav === 'move-right' || ev.name === 'right') {
      clearModalConfirm(wm);
      const { cols, rows } = tui.getSize();
      const maxHunks = measureChangesDiffMaxScroll({
        files: wm.files,
        selectedIndex: wm.selectedIndex,
        recentCommits: wm.recentCommits,
        commentDraft: wm.commentMode ? wm.commentDraft : undefined,
        commitDraft: wm.commitMode ? wm.commitDraft : undefined,
        statusNotice: wm.statusNotice,
        cols,
        rows,
      });
      wm.diffScrollOffset = Math.min(maxHunks, wm.diffScrollOffset + 4);
      actions.renderNow();
    } else if (ev.name === 'tab' || ev.char === 'v') {
      clearModalConfirm(wm);
      const scopes: readonly ChangesViewScope[] = ['working', 'staged', 'head', 'session'];
      const delta = ev.name === 'tab' && ev.shift ? scopes.length - 1 : 1;
      const nextScope = scopes[(scopes.indexOf(wm.scope) + delta) % scopes.length]!;
      switchChangesScope(tui, actions, wm, nextScope);
    } else if (ev.char === 's') {
      clearModalConfirm(wm);
      if (tui.deps.sshActive) {
        const notice = 'Local Git staging is disabled while --ssh is active.';
        wm.statusNotice = notice;
        actions.setTransientStatus(notice);
        actions.renderNow();
        return;
      }
      const cur = wm.files[wm.selectedIndex];
      if (cur) {
        const opKey = `changes:stage:${cur.path}`;
        if (isModalInFlight(wm, opKey)) return;
        const hostGen = tui.hostGen;
        const reqScope = wm.scope;
        const targetMethod = cur.staged ? 'git.unstage' : 'git.stage';
        setModalInFlight(wm, opKey, true);
        void tui.client.call(targetMethod, { cwd: tui.cwd, paths: [cur.path] })
          .then(() => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            if (tui.activeWorkspaceModal === wm && wm.scope === reqScope) {
              const idx = wm.files.findIndex((f) => f.path === cur.path);
              if (idx >= 0) {
                wm.files[idx] = { ...wm.files[idx]!, staged: !cur.staged };
              }
              const msg = `${cur.staged ? 'Unstaged' : 'Staged'} ${cur.path}`;
              wm.statusNotice = msg;
              actions.setTransientStatus(msg);
            }
          })
          .catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const m = `Git stage error: ${err instanceof Error ? err.message : String(err)}`;
            if (tui.activeWorkspaceModal === wm) wm.statusNotice = m;
            actions.setTransientStatus(m);
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      }
    } else if (ev.char === 'r' && !ev.ctrl && !ev.alt) {
      if (tui.deps.sshActive) {
        const notice = 'Local Git revert is disabled while --ssh is active.';
        wm.statusNotice = notice;
        actions.setTransientStatus(notice);
        actions.renderNow();
        return;
      }
      const cur = wm.files[wm.selectedIndex];
      if (cur) {
        const revertingHunk = Boolean(cur.firstHunkPatch && wm.scope !== 'staged');
        const opKey = `changes:revert:${wm.scope}:${cur.path}:${revertingHunk ? 'hunk' : 'file'}`;
        if (isModalInFlight(wm, opKey)) return;
        if (!checkOrArmModalConfirm(wm, opKey)) {
          wm.statusNotice = `Press "r" again within 5s to confirm reverting ${revertingHunk ? 'first hunk in' : 'ALL changes to'} ${cur.path} (Esc to cancel)`;
          actions.renderNow();
          return;
        }
        const hostGen = tui.hostGen;
        const reqScope = wm.scope;
        const ticket = ++tui.changesLoadSeq;
        setModalInFlight(wm, opKey, true);
        wm.statusNotice = `Reverting ${revertingHunk ? 'hunk in ' : ''}${cur.path}…`;
        actions.renderNow();
        const revertPromise = revertingHunk
          ? tui.client.call('git.revertHunk', { cwd: tui.cwd, patch: cur.firstHunkPatch })
          : tui.client.call('git.revertFile', { cwd: tui.cwd, filePath: cur.path });
        void revertPromise
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const refreshed = await loadChangesModalFiles(tui, reqScope);
            if (tui.closed || tui.hostGen !== hostGen) return;
            if (tui.activeWorkspaceModal === wm && wm.scope === reqScope && tui.changesLoadSeq === ticket) {
              wm.files = refreshed;
              wm.selectedIndex = Math.min(wm.selectedIndex, Math.max(0, refreshed.length - 1));
              wm.statusNotice = `Reverted ${revertingHunk ? 'hunk in ' : ''}${cur.path}`;
            }
            actions.refreshGitDirty();
            actions.setTransientStatus(`Reverted ${revertingHunk ? 'hunk in ' : ''}${cur.path}`);
          })
          .catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const m = `Git revert error: ${err instanceof Error ? err.message : String(err)}`;
            if (tui.activeWorkspaceModal === wm) wm.statusNotice = m;
            actions.setTransientStatus(m);
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      }
    } else if (ev.char === 'e') {
      clearModalConfirm(wm);
      if (tui.deps.sshActive) {
        const notice = 'Opening local $EDITOR is disabled while --ssh is active.';
        wm.statusNotice = notice;
        actions.setTransientStatus(notice);
        actions.renderNow();
        return;
      }
      const cur = wm.files[wm.selectedIndex];
      if (cur) {
        try {
          const fullPath = assertWithinWorkspace(tui.cwd, cur.path);
          const rawEditor = (process.env['VISUAL'] || process.env['EDITOR'] || 'vi').trim();
          const argv = parseEditorCommand(rawEditor);
          if (argv.length > 0 && argv[0]) {
            actions.runWithSuspendedTty(() => {
              runInteractiveTtyCommand([...argv, fullPath], { cwd: tui.cwd, env: process.env });
            });
            tui.compositor.invalidate();
            const hostGen = tui.hostGen;
            const reqScope = wm.scope;
            const ticket = ++tui.changesLoadSeq;
            void loadChangesModalFiles(tui, reqScope)
              .then((refreshed) => {
                if (
                  !tui.closed
                  && tui.hostGen === hostGen
                  && tui.activeWorkspaceModal === wm
                  && wm.scope === reqScope
                  && tui.changesLoadSeq === ticket
                ) {
                  wm.files = refreshed;
                  wm.selectedIndex = Math.max(
                    0,
                    Math.min(wm.selectedIndex, refreshed.length - 1),
                  );
                  actions.renderNow();
                }
              })
              .catch((err) => {
                if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && tui.changesLoadSeq === ticket) {
                  wm.statusNotice = `Refresh failed: ${err instanceof Error ? err.message : String(err)}`;
                  actions.renderNow();
                }
              });
            actions.setTransientStatus(`Edited ${cur.path} in ${argv[0]}`);
          }
        } catch (err) {
          actions.setTransientStatus(`Cannot open file: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else if (ev.char === 'm') {
      clearModalConfirm(wm);
      const cur = wm.files[wm.selectedIndex];
      if (cur) {
        const nextRev = !cur.reviewed;
        wm.files[wm.selectedIndex] = { ...cur, reviewed: nextRev };
        wm.statusNotice = `${nextRev ? 'Marked reviewed' : 'Cleared reviewed'}: ${cur.path}`;
        actions.renderNow();
      }
    } else if (ev.char === 'g') {
      clearModalConfirm(wm);
      wm.commitMode = true;
      wm.commitDraft = '';
      actions.renderNow();
    } else if (ev.char === 'c') {
      clearModalConfirm(wm);
      wm.commentMode = true;
      wm.commentDraft = '';
      actions.renderNow();
    } else if (ev.char === 'q') {
      clearModalConfirm(wm);
      actions.closeModal(null);
    }
    return;
  }

  if (wm.kind === 'bookmarks') {
    const filtered = filterBookmarks(tui.bookmarks.list(), wm.query);
    if (ev.ctrl && ev.name === 'u') {
      clearModalConfirm(wm);
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      clearModalConfirm(wm);
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      clearModalConfirm(wm);
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
      actions.renderNow();
    } else if (nav === 'choose' || ev.name === 'return') {
      clearModalConfirm(wm);
      const item = filtered[wm.selectedIndex];
      actions.closeModal(null);
      if (item) {
        const savedPath = tui.bookmarks.savedFileFor(item.key);
        if (savedPath) {
          try {
            const content = readSafeSavedBookmarkFile(tui.bookmarks.savedDir, savedPath);
            void copyToClipboard(content, { writeTerminal: tui.writeStdout, cwd: tui.cwd })
              .then((outcome) => actions.setTransientStatus(formatCopyReceipt(outcome, `bookmark "${item.key}"`)))
              .catch(() => actions.setTransientStatus(`Clipboard copy failed for bookmark "${item.key}"`));
          } catch {
            actions.setTransientStatus(`Refused unsafe or unreadable bookmark path for "${item.key}"`);
          }
        } else {
          actions.setTransientStatus(`Selected bookmark "${item.label}" [${item.key}]`);
        }
      }
    } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
      if (wm.query.length > 0 && ev.name === 'delete') {
        actions.setTransientStatus('Clear search (Ctrl+U) before pressing Delete, or press Ctrl+D twice to remove bookmark');
        actions.renderNow();
        return;
      }
      const item = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (item) {
        if (!checkOrArmModalConfirm(wm, `bookmark:del:${item.key}`)) {
          actions.setTransientStatus(`Press ${ev.name === 'delete' ? 'Delete' : 'Ctrl+D'} again within 5s to confirm removing bookmark "${item.label}" (Esc to cancel)`);
          actions.renderNow();
          return;
        }
        tui.bookmarks.remove(item.key);
        const nextFiltered = filterBookmarks(tui.bookmarks.list(), wm.query);
        wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
        actions.setTransientStatus(`Removed bookmark "${item.label}"`);
        actions.renderNow();
      }
    } else if (ev.name === 'backspace') {
      clearModalConfirm(wm);
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      clearModalConfirm(wm);
      wm.query += ev.char;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
    return;
  }

  if (wm.kind === 'mcp') {
    const readSavedMcpScopes = async (): Promise<Record<string, 'project' | 'global'>> => {
      const res = await tui.client.call<{ value?: unknown }>('settings.get', { key: 'mcp.serverScopes' }).catch(() => null);
      const out: Record<string, 'project' | 'global'> = {};
      if (res?.value && typeof res.value === 'object' && !Array.isArray(res.value)) {
        for (const [k, v] of Object.entries(res.value as Record<string, unknown>)) {
          if (v === 'global' || v === 'project') out[k] = v;
        }
      }
      return out;
    };
    const persistMcpScope = async (
      serverId: string,
      scope: 'project' | 'global' | null,
      removedId?: string,
    ): Promise<void> => {
      const next = await readSavedMcpScopes();
      if (removedId && removedId !== serverId) delete next[removedId];
      if (scope === null) delete next[serverId];
      else next[serverId] = scope;
      await tui.client.call('settings.set', { key: 'mcp.serverScopes', value: next }).catch(() => {});
    };

    if (wm.confirmRemoveId) {
      const expiresAt = mcpConfirmRemoveExpiresMap.get(wm) ?? 0;
      if (expiresAt > 0 && Date.now() > expiresAt) {
        wm.confirmRemoveId = undefined;
        mcpConfirmRemoveExpiresMap.delete(wm);
        wm.statusNotice = 'MCP removal confirmation expired — press Ctrl+D to try again';
        actions.renderNow();
        return;
      }
      if (ev.char === 'y' || ev.char === 'Y' || ev.name === 'return') {
        const hostGen = tui.hostGen;
        const id = wm.confirmRemoveId;
        const opKey = `mcp:remove:${id}`;
        if (isModalInFlight(wm, opKey)) return;
        wm.confirmRemoveId = undefined;
        mcpConfirmRemoveExpiresMap.delete(wm);
        setModalInFlight(wm, opKey, true);
        actions.renderNow();
        void tui.client.call('mcp.servers.remove', { id })
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            await persistMcpScope(id, null);
            if (tui.closed || tui.hostGen !== hostGen) return;
            if (tui.activeWorkspaceModal === wm) {
              wm.servers = wm.servers.filter((s) => s.id !== id);
              const nextFiltered = filterMcpServers(wm.servers, wm.query);
              wm.selectedIndex = Math.max(
                0,
                Math.min(wm.selectedIndex, nextFiltered.length - 1),
              );
              wm.statusNotice = `Removed MCP server "${id}"`;
            }
            actions.setTransientStatus(`Removed MCP server "${id}"`);
            actions.renderNow();
          })
          .catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const msg = `MCP remove failed: ${err instanceof Error ? err.message : String(err)}`;
            if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
            actions.setTransientStatus(msg);
            actions.renderNow();
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      } else if (ev.char === 'n' || ev.char === 'N') {
        wm.confirmRemoveId = undefined;
        mcpConfirmRemoveExpiresMap.delete(wm);
        actions.renderNow();
      }
      return;
    }
    if (wm.mode === 'form') {
      if (ev.name === 'tab') {
        wm.formField = ((wm.formField + (ev.shift ? 3 : 1)) % 4) as 0 | 1 | 2 | 3;
        actions.renderNow();
      } else if (ev.name === 'up') {
        wm.formField = ((wm.formField + 3) % 4) as 0 | 1 | 2 | 3;
        actions.renderNow();
      } else if (ev.name === 'down') {
        wm.formField = ((wm.formField + 1) % 4) as 0 | 1 | 2 | 3;
        actions.renderNow();
      } else if ((ev.char === ' ' || ev.name === 'left' || ev.name === 'right') && (wm.formField === 1 || wm.formField === 2)) {
        if (wm.formField === 1) {
          wm.form.scope = wm.form.scope === 'project' ? 'global' : 'project';
        } else {
          const transports: ReadonlyArray<'stdio' | 'http' | 'sse'> = ['stdio', 'http', 'sse'];
          const idx = transports.indexOf(wm.form.transport);
          const delta = ev.name === 'left' ? transports.length - 1 : 1;
          wm.form.transport = transports[(idx + delta) % transports.length]!;
        }
        actions.renderNow();
      } else if (ev.name === 'return') {
        if (tui.deps.sshActive) {
          const msg = 'Local MCP servers cannot be added or modified while --ssh remote-only isolation is active.';
          wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
          return;
        }
        if (isModalInFlight(wm, 'mcp:save')) return;
        const id = wm.form.name.trim();
        const target = wm.form.target.trim();
        const scope = wm.form.scope;
        const transport = wm.form.transport;
        const editingId = wm.editingId;
        if (id && target) {
          if (MCP_REDACTED_MARKER_RE.test(target)) {
            const msg = 'Target contains redacted display text — enter the full command/URL before saving';
            wm.statusNotice = msg;
            actions.setTransientStatus(msg);
            actions.renderNow();
            return;
          }
          const hostGen = tui.hostGen;
          const submitGen = mcpFormGenMap.get(wm) ?? 0;
          setModalInFlight(wm, 'mcp:save', true);
          wm.statusNotice = editingId ? `Saving MCP server "${id}"…` : `Connecting MCP server "${id}"…`;
          const rpcPayload = transport === 'stdio'
            ? {
                id,
                transport: 'stdio' as const,
                command: parseEditorCommand(target),
                ...(scope === 'project' ? { cwd: tui.cwd } : {}),
              }
            : { id, transport, url: target };
          const saveFlow = async (): Promise<void> => {
            if (editingId === id) {
              // Atomic in-place upsert: preserves existing secrets and never disconnects before replacement connects
              await tui.client.call('mcp.servers.add', { ...rpcPayload, replace: true });
            } else if (editingId && editingId !== id) {
              // Fail closed if vault secret inspection fails so we never orphan/delete stored credentials on rename.
              const secretsRes = await tui.client
                .call<{ secrets?: Array<{ key: string }> }>('secrets.list', {});
              if (!Array.isArray(secretsRes?.secrets)) {
                throw new Error(
                  `Cannot verify vault credentials for "${editingId}" before renaming; refusing destructive rename`,
                );
              }
              const expectedOAuthKey = mcpOAuthSecretKey(editingId);
              const legacyOAuthKey = `GOODVIBES_MCP_OAUTH_${editingId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
              const hasOldSecrets = secretsRes.secrets.some(
                (s) =>
                  s.key === `mcp.${editingId}.headers`
                  || s.key === `mcp.${editingId}.env`
                  || s.key === expectedOAuthKey
                  || s.key === legacyOAuthKey,
              );
              if (hasOldSecrets) {
                throw new Error(
                  `Cannot rename "${editingId}" in place while vault credentials are stored; add "${id}" separately and migrate credentials first`,
                );
              }
              // Rename: add new entry FIRST and only remove old entry after replacement succeeds
              await tui.client.call('mcp.servers.add', rpcPayload);
              await tui.client.call('mcp.servers.remove', { id: editingId }).catch(() => {});
            } else {
              await tui.client.call('mcp.servers.add', rpcPayload);
            }
            await persistMcpScope(id, scope, editingId);
          };
          void saveFlow()
            .then(async () => {
              if (tui.closed || tui.hostGen !== hostGen) return;
              const [listedRes, savedScopes] = await Promise.all([
                tui.client.call<{
                  servers?: Array<{ id: string; scope?: string; transport?: string; toolCount?: number; status?: string; target?: string; oauthConnected?: boolean }>;
                }>('mcp.servers.list', {}).catch(() => null),
                readSavedMcpScopes(),
              ]);
              if (tui.closed || tui.hostGen !== hostGen) return;
              const msg = `${editingId ? 'Updated' : 'Connected & saved'} MCP server "${id}" (${scope})`;
              if (tui.activeWorkspaceModal === wm) {
                if (Array.isArray(listedRes?.servers)) {
                  wm.servers = listedRes.servers.map((srv) => mapRpcMcpServerEntry(srv, savedScopes));
                } else {
                  wm.servers = [
                    ...wm.servers.filter((s) => s.id !== id && s.id !== editingId),
                    {
                      id,
                      scope,
                      transport,
                      status: 'connected',
                      toolCount: 0,
                      target: redactMcpTargetForDisplay(transport, target),
                    },
                  ];
                }
                const nextFiltered = filterMcpServers(wm.servers, wm.query);
                wm.selectedIndex = Math.max(
                  0,
                  Math.min(wm.selectedIndex, nextFiltered.length - 1),
                );
                if ((mcpFormGenMap.get(wm) ?? 0) === submitGen) {
                  wm.mode = 'browse';
                  wm.editingId = undefined;
                }
                wm.statusNotice = msg;
              }
              actions.setTransientStatus(msg);
              actions.renderNow();
            })
            .catch((err) => {
              if (tui.closed || tui.hostGen !== hostGen) return;
              const msg = `MCP save failed: ${err instanceof Error ? err.message : String(err)}`;
              if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
              actions.setTransientStatus(msg);
              actions.renderNow();
            })
            .finally(() => {
              setModalInFlight(wm, 'mcp:save', false);
            });
        } else {
          const msg = 'MCP server requires both Name and Command/URL';
          wm.statusNotice = msg;
          actions.setTransientStatus(msg);
        }
        actions.renderNow();
      } else if (ev.name === 'backspace') {
        if (wm.formField === 0) wm.form.name = deleteLastCodePoint(wm.form.name);
        else if (wm.formField === 3) wm.form.target = deleteLastCodePoint(wm.form.target);
        if (!isModalInFlight(wm, 'mcp:save')) wm.statusNotice = undefined;
        actions.renderNow();
      } else if (ev.char && !ev.ctrl && !ev.alt) {
        if (wm.formField === 0) wm.form.name += ev.char;
        else if (wm.formField === 3) wm.form.target += ev.char;
        if (!isModalInFlight(wm, 'mcp:save')) wm.statusNotice = undefined;
        actions.renderNow();
      }
      return;
    }
    const filtered = filterMcpServers(wm.servers, wm.query);
    if (ev.ctrl && ev.name === 'u') {
      clearModalConfirm(wm);
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      clearModalConfirm(wm);
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      clearModalConfirm(wm);
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (ev.ctrl && ev.name === 'n') {
      clearModalConfirm(wm);
      if (tui.deps.sshActive) {
        const msg = 'Local MCP servers cannot be added while --ssh remote-only isolation is active.';
        wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
        return;
      }
      bumpMcpFormGen(wm);
      wm.mode = 'form';
      wm.editingId = undefined;
      wm.form = { name: '', scope: 'project', transport: 'stdio', target: '' };
      wm.formField = 0;
      actions.renderNow();
    } else if (ev.ctrl && ev.name === 'e') {
      clearModalConfirm(wm);
      if (tui.deps.sshActive) {
        const msg = 'Local MCP servers cannot be edited while --ssh remote-only isolation is active.';
        wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
        return;
      }
      const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (cur) {
        bumpMcpFormGen(wm);
        wm.mode = 'form';
        wm.editingId = cur.id;
        wm.form = { name: cur.id, scope: cur.scope, transport: cur.transport, target: cur.target };
        wm.formField = 0;
        if (MCP_REDACTED_MARKER_RE.test(cur.target)) {
          wm.statusNotice = 'Target is redacted for display — re-enter full command/URL before saving';
        }
        actions.renderNow();
      }
    } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
      clearModalConfirm(wm);
      if (wm.query.length > 0 && ev.name === 'delete') {
        wm.statusNotice = 'Clear search (Ctrl+U) before pressing Delete, or press Ctrl+D to remove';
        actions.renderNow();
        return;
      }
      const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
      if (cur) {
        wm.confirmRemoveId = cur.id;
        mcpConfirmRemoveExpiresMap.set(wm, Date.now() + DESTRUCTIVE_CONFIRM_MS);
        actions.renderNow();
      }
    } else if (ev.ctrl && ev.name === 'o') {
      if (tui.deps.sshActive) {
        const msg = 'Importing local .mcp.json servers is disabled while --ssh remote-only isolation is active.';
        wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
        return;
      }
      if (isModalInFlight(wm, 'mcp:import')) return;
      if (!checkOrArmModalConfirm(wm, 'mcp:import')) {
        wm.statusNotice = 'Press Ctrl+O again within 5s to confirm importing & spawning MCP servers from .mcp.json (Esc to cancel)';
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      const ticket = ++tui.mcpLoadSeq;
      setModalInFlight(wm, 'mcp:import', true);
      wm.statusNotice = 'Importing MCP servers from .mcp.json…';
      actions.renderNow();
      void tui.client.call<{ imported?: string[]; warnings?: string[] }>('mcp.servers.importProjectConfig', { workspaceRoot: tui.cwd })
        .then(async (imp) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const [mcpRes, savedScopes] = await Promise.all([
            tui.client.call<{
              servers: Array<{ id: string; scope?: string; transport?: string; toolCount?: number; status?: string; target?: string; oauthConnected?: boolean }>;
            }>('mcp.servers.list', {}).catch(() => ({ servers: [] })),
            readSavedMcpScopes(),
          ]);
          if (tui.closed || tui.hostGen !== hostGen) return;
          const count = imp?.imported?.length ?? 0;
          const warn = imp?.warnings?.[0];
          const msg = count > 0
            ? `Imported ${count} MCP server${count === 1 ? '' : 's'} from .mcp.json`
            : (warn ?? 'No servers imported from .mcp.json');
          if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
            wm.servers = (mcpRes.servers ?? []).map((s) => mapRpcMcpServerEntry(s, savedScopes));
            const nextFiltered = filterMcpServers(wm.servers, wm.query);
            wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
            wm.statusNotice = msg;
          }
          actions.setTransientStatus(msg);
          actions.renderNow();
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const msg = `MCP import failed: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
        })
        .finally(() => {
          setModalInFlight(wm, 'mcp:import', false);
        });
    } else if (ev.ctrl && ev.name === 'r') {
      clearModalConfirm(wm);
      const hostGen = tui.hostGen;
      const ticket = ++tui.mcpLoadSeq;
      void Promise.all([
        tui.client.call<{
          servers: Array<{ id: string; scope?: string; transport?: string; toolCount?: number; status?: string; target?: string; oauthConnected?: boolean }>;
        }>('mcp.servers.list', {}),
        readSavedMcpScopes(),
      ])
        .then(([mcpRes, savedScopes]) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const msg = `Reloaded MCP runtime (${(mcpRes.servers ?? []).length} servers)`;
          if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
            wm.servers = (mcpRes.servers ?? []).map((s) => mapRpcMcpServerEntry(s, savedScopes));
            const nextFiltered = filterMcpServers(wm.servers, wm.query);
            wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
            wm.statusNotice = msg;
          }
          actions.setTransientStatus(msg);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const msg = `MCP reload failed: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
        });
      actions.renderNow();
    } else if (ev.name === 'backspace') {
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      wm.query += ev.char;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
    return;
  }

  if (wm.kind === 'model') {
    const view = resolveModelWorkspaceView(wm);
    const flat = view.flat;
    if (ev.ctrl && ev.name === 'r') {
      actions.triggerModelWorkspaceRefresh(wm, true);
      return;
    }
    if (ev.ctrl && ev.name === 'p') {
      const focused = flat[Math.max(0, Math.min(flat.length - 1, wm.selectedIndex))];
      const targetProv = wm.selectedProvider
        ?? (focused?.kind === 'provider' ? focused.provider.id : focused?.model.provider);
      void actions.openWorkspaceModal(
        'providers',
        targetProv && targetProv !== 'multi' ? { initialQuery: targetProv } : undefined,
      ).catch((err) => {
        if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    if (ev.ctrl && ev.name === 'u') {
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if ((nav === 'move-left' || ev.name === 'left') && wm.selectedProvider && wm.query === '') {
      wm.selectedProvider = null;
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      if (flat.length === 0) {
        wm.selectedIndex = 0;
      } else {
        const cur = Math.max(0, Math.min(flat.length - 1, wm.selectedIndex));
        if (ev.name === 'home') {
          wm.selectedIndex = 0;
        } else if (ev.name === 'pageup') {
          wm.selectedIndex = Math.max(0, cur - 5);
        } else {
          wm.selectedIndex = (cur - 1 + flat.length) % flat.length;
        }
      }
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      if (flat.length === 0) {
        wm.selectedIndex = 0;
      } else {
        const cur = Math.max(0, Math.min(flat.length - 1, wm.selectedIndex));
        if (ev.name === 'end') {
          wm.selectedIndex = flat.length - 1;
        } else if (ev.name === 'pagedown') {
          wm.selectedIndex = Math.min(flat.length - 1, cur + 5);
        } else {
          wm.selectedIndex = (cur + 1) % flat.length;
        }
      }
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'choose' || ev.name === 'return') {
      const chosen = flat[Math.max(0, Math.min(flat.length - 1, wm.selectedIndex))];
      if (!chosen) return;
      if (chosen.kind === 'provider') {
        wm.selectedProvider = chosen.provider.id;
        wm.query = '';
        wm.selectedIndex = 0;
        wm.statusNotice = undefined;
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      const targetSessionId = wm.sessionId ?? tui.activeSessionId;
      actions.closeModal(null);
      void tui.client.call('session.update', { sessionId: targetSessionId, model: chosen.model.id })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          void tui.client.call('settings.set', { key: 'model.default', value: chosen.model.id }).catch(() => {});
          actions.setTransientStatus(`Model set to "${chosen.model.id}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          actions.setTransientStatus(`Model error: ${err instanceof Error ? err.message : String(err)}`);
        });
    } else if (ev.ctrl && ev.name === 'g') {
      const order: readonly ModelGroupBy[] = ['provider', 'family', 'pricingTier', 'qualityTier'];
      wm.groupBy = order[(order.indexOf(wm.groupBy) + 1) % order.length]!;
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (ev.name === 'tab') {
      const cats: readonly ModelCategoryFilter[] = ['all', 'free', 'paid', 'subscription'];
      const delta = ev.shift ? cats.length - 1 : 1;
      wm.categoryFilter = cats[(cats.indexOf(wm.categoryFilter) + delta) % cats.length]!;
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (ev.ctrl && ev.name === 'a') {
      wm.availableOnly = !wm.availableOnly;
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (ev.name === 'backspace') {
      if (wm.query.length > 0) {
        wm.query = deleteLastCodePoint(wm.query);
        wm.selectedIndex = 0;
        actions.renderNow();
      } else if (wm.selectedProvider) {
        wm.selectedProvider = null;
        wm.selectedIndex = 0;
        actions.renderNow();
      }
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      wm.query += ev.char;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
    return;
  }

  if (wm.kind === 'providers') {
    const filtered = filterProviderModalEntries(wm.providers, wm.query, wm.filter);
    const focused = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (wm.mode === 'set-key') {
      if (ev.name === 'return') {
        const val = wm.keyDraft.trim();
        const targetProv = wm.setKeyTarget ?? focused;
        wm.mode = 'browse';
        wm.keyDraft = '';
        wm.setKeyTarget = undefined;
        if (targetProv && val) {
          const hostGen = tui.hostGen;
          const ticket = ++tui.modelCatalogLoadSeq;
          wm.loadTicket = ticket;
          const keyName = targetProv.apiKeyEnv ?? `${targetProv.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
          wm.statusNotice = `Saving ${keyName} & refreshing models…`;
          wm.refreshing = true;
          actions.renderNow();
          void tui.client.call('secrets.set', { key: keyName, value: val })
            .then(async () => {
              if (tui.closed || tui.hostGen !== hostGen) return;
              await tui.client.call('models.refresh', { force: true, providerId: targetProv.id }).catch(() => {});
              if (tui.closed || tui.hostGen !== hostGen) return;
              const updated = await actions.loadProvidersForModal();
              if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
                const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
                wm.providers = updated;
                reconcileProviderSelection(wm, currentFocusedId ?? targetProv.id);
                wm.refreshing = false;
                wm.statusNotice = `✓ Saved ${keyName} and refreshed ${targetProv.displayName}`;
                actions.renderNow();
              }
            })
            .catch((err) => {
              if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
                wm.refreshing = false;
                wm.statusNotice = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
                actions.renderNow();
              }
            });
        } else {
          actions.renderNow();
        }
        return;
      }
      if (ev.name === 'backspace') {
        wm.keyDraft = deleteLastCodePoint(wm.keyDraft);
        actions.renderNow();
        return;
      }
      if (ev.ctrl && ev.name === 'u') {
        wm.keyDraft = '';
        actions.renderNow();
        return;
      }
      if (ev.char && !ev.ctrl && !ev.alt) {
        wm.keyDraft += ev.char;
        actions.renderNow();
      }
      return;
    }
    if (wm.mode === 'oauth-pending') {
      const oi = wm.oauthInfo;
      if (ev.ctrl && ev.name === 'y' && oi) {
        const toCopy = oi.kind === 'device-code' ? (oi.userCode ?? oi.verificationUri ?? '') : (oi.authorizationUrl ?? '');
        if (toCopy) {
          void copyToClipboard(toCopy, { writeTerminal: tui.writeStdout, cwd: tui.cwd })
            .then(() => {
              if (tui.activeWorkspaceModal === wm) {
                wm.statusNotice = oi.kind === 'device-code' ? `✓ Copied code "${toCopy}"` : '✓ Copied sign-in URL to clipboard';
                actions.renderNow();
              }
            })
            .catch(() => {});
        }
        return;
      }
      if (oi && oi.kind !== 'device-code') {
        if (ev.name === 'return') {
          const flowId = oi.flowId;
          const opKey = `oauth:${flowId}`;
          if (isModalInFlight(wm, opKey)) return;
          const rawCode = wm.codeDraft.trim();
          if (!rawCode) return;
          // Clear secret OAuth callback/code draft immediately so it never lingers on screen or after failure.
          wm.codeDraft = '';
          const hostGen = tui.hostGen;
          setModalInFlight(wm, opKey, true);
          wm.statusNotice = 'Completing OAuth sign-in…';
          actions.renderNow();
          void tui.client.call<{ status: string; message?: string }>('auth.subscription.complete', {
            flowId,
            codeOrUrl: rawCode,
          })
            .then(async (res) => {
              if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
              // Guard against stale OAuth callbacks hijacking another active OAuth flow or switching
              // out of `set-key` mode (which would leak subsequent API key keystrokes into `wm.query`!).
              const stillSameOAuthFlow = wm.mode === 'oauth-pending' && wm.oauthInfo?.flowId === flowId;
              if (res.status === 'pending') {
                if (stillSameOAuthFlow) {
                  wm.statusNotice = res.message ?? `Code submitted for ${oi.provider}; waiting for sign-in confirmation…`;
                  actions.renderNow();
                }
                return;
              }
              if (res.status !== 'authorized') {
                if (stillSameOAuthFlow) {
                  actions.cancelSubscriptionAuth(false);
                  wm.mode = 'browse';
                  wm.oauthInfo = undefined;
                  wm.codeDraft = '';
                  wm.statusNotice = `Sign-in failed: ${res.message ?? `unexpected status "${res.status}"`}`;
                  actions.renderNow();
                }
                return;
              }
              if (stillSameOAuthFlow) {
                actions.cancelSubscriptionAuth(false);
                wm.mode = 'browse';
                wm.oauthInfo = undefined;
                wm.codeDraft = '';
              }
              const ticket = ++tui.modelCatalogLoadSeq;
              wm.loadTicket = ticket;
              const updated = await actions.loadProvidersForModal();
              if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
              const prevFocused = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
              wm.providers = updated;
              wm.refreshing = false;
              if (stillSameOAuthFlow || wm.mode === 'browse') {
                reconcileProviderSelection(wm, prevFocused);
                wm.statusNotice = res.message ?? `✓ Signed in to ${oi.provider}`;
              }
              actions.renderNow();
            })
            .catch((err) => {
              if (
                !tui.closed
                && tui.hostGen === hostGen
                && tui.activeWorkspaceModal === wm
                && wm.mode === 'oauth-pending'
                && wm.oauthInfo?.flowId === flowId
              ) {
                wm.codeDraft = '';
                wm.statusNotice = `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`;
                actions.renderNow();
              }
            })
            .finally(() => {
              setModalInFlight(wm, opKey, false);
            });
          return;
        }
        if (ev.name === 'backspace') {
          wm.codeDraft = deleteLastCodePoint(wm.codeDraft);
          actions.renderNow();
          return;
        }
        if (ev.ctrl && ev.name === 'u') {
          wm.codeDraft = '';
          actions.renderNow();
          return;
        }
        if (ev.char && !ev.ctrl && !ev.alt) {
          wm.codeDraft += ev.char;
          actions.renderNow();
        }
      }
      return;
    }
    if (ev.ctrl && ev.name === 'u') {
      clearModalConfirm(wm);
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'x' && focused) {
      const targetId = focused.id;
      const opKey = `prov:rm:${targetId}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!focused.subscriptionProvider && focused.localOnly) {
        wm.statusNotice = `${focused.displayName} is a local provider (no stored API key to remove)`;
        actions.renderNow();
        return;
      }
      if (!checkOrArmModalConfirm(wm, opKey)) {
        wm.statusNotice = `Press Ctrl+X again within 5s to confirm removing credentials for ${focused.displayName} (Esc to cancel)`;
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      const ticket = ++tui.modelCatalogLoadSeq;
      wm.loadTicket = ticket;
      setModalInFlight(wm, opKey, true);
      if (focused.subscriptionProvider) {
        void tui.client.call('auth.subscription.logout', { provider: focused.subscriptionProvider })
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
            const updated = await actions.loadProvidersForModal();
            if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
            const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
            wm.providers = updated;
            reconcileProviderSelection(wm, currentFocusedId ?? targetId);
            wm.refreshing = false;
            wm.statusNotice = `Signed out of ${focused.displayName}`;
            actions.renderNow();
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
              wm.refreshing = false;
              wm.statusNotice = `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`;
              actions.renderNow();
            }
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      } else {
        const keyName = focused.apiKeyEnv ?? `${focused.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
        const keysToDelete = [
          keyName,
          ...(focused.altApiKeyEnv && focused.altApiKeyEnv !== keyName ? [focused.altApiKeyEnv] : []),
        ];
        void Promise.all(
          keysToDelete.map(async (k) => {
            const res = await tui.client.call<{ deleted?: boolean } | null>('secrets.delete', { key: k });
            return { key: k, deleted: Boolean(res?.deleted) };
          }),
        )
          .then(async (results) => {
            if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
            const updated = await actions.loadProvidersForModal();
            if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
            const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
            wm.providers = updated;
            reconcileProviderSelection(wm, currentFocusedId ?? targetId);
            wm.refreshing = false;
            const removedKeys = results.filter((r) => r.deleted).map((r) => r.key);
            wm.statusNotice = `Removed ${(removedKeys.length > 0 ? removedKeys : keysToDelete).join(', ')}`;
            actions.renderNow();
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
              wm.refreshing = false;
              wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
              actions.renderNow();
            }
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      }
      return;
    }
    if (ev.ctrl && ev.name === 'o') {
      clearModalConfirm(wm);
      void actions.openWorkspaceModal('model', focused ? { initialQuery: focused.id } : undefined).catch((err) => {
        if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    if (ev.ctrl && ev.name === 'r') {
      clearModalConfirm(wm);
      const hostGen = tui.hostGen;
      const focusedId = focused?.id;
      const ticket = ++tui.modelCatalogLoadSeq;
      wm.loadTicket = ticket;
      wm.refreshing = true;
      wm.statusNotice = focused ? `⟳ Refreshing live models for ${focused.displayName}…` : '⟳ Refreshing live models…';
      actions.renderNow();
      void tui.client.call<RpcModelCatalogResponse>('models.refresh', {
        force: true,
        ...(focused ? { providerId: focused.id } : {}),
      })
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          const updated = await actions.loadProvidersForModal();
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
            const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
            wm.providers = updated;
            reconcileProviderSelection(wm, currentFocusedId ?? focusedId);
            wm.refreshing = false;
            wm.statusNotice = focused ? `✓ Refreshed ${focused.displayName}` : '✓ Refreshed all configured providers';
            actions.renderNow();
          }
        })
        .catch(() => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
            wm.refreshing = false;
            wm.statusNotice = 'Refresh unavailable — using cached catalog';
            actions.renderNow();
          }
        });
      return;
    }
    if (ev.name === 'tab') {
      clearModalConfirm(wm);
      const order: readonly ProviderFilterTab[] = ['all', 'subscriptions', 'configured', 'unconfigured'];
      const delta = ev.shift ? order.length - 1 : 1;
      wm.filter = order[(order.indexOf(wm.filter) + delta) % order.length]!;
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      clearModalConfirm(wm);
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      clearModalConfirm(wm);
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'choose' || ev.name === 'return') {
      clearModalConfirm(wm);
      if (!focused) return;
      if (focused.subscriptionProvider) {
        actions.startSubscriptionAuthFlow(wm, focused.subscriptionProvider);
      } else if (focused.localOnly) {
        void actions.openWorkspaceModal('model', { initialQuery: focused.id }).catch((err) => {
          if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
        });
      } else {
        // Invalidate any in-flight OAuth start/poll and any concurrent openWorkspaceModal RPC before
        // entering masked `set-key` mode so stale callbacks can never flip `wm.mode` or swap modals mid-keystroke.
        tui.modalGen += 1;
        actions.cancelSubscriptionAuth(true);
        wm.mode = 'set-key';
        wm.keyDraft = '';
        wm.setKeyTarget = {
          id: focused.id,
          displayName: focused.displayName,
          apiKeyEnv: focused.apiKeyEnv,
        };
        wm.statusNotice = undefined;
        actions.renderNow();
      }
    } else if (ev.name === 'backspace') {
      clearModalConfirm(wm);
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      clearModalConfirm(wm);
      wm.query += ev.char;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
    return;
  }

  if (wm.kind === 'drivers') {
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, wm.drivers.length - 1), wm.selectedIndex + step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'choose' || ev.name === 'return') {
      const picked = wm.drivers[wm.selectedIndex];
      if (!picked) return;
      if (picked.e2eTestingPaused || picked.id === 'antigravity') {
        wm.statusNotice = 'Antigravity driver is paused pending Terms of Service clarification.';
        actions.renderNow();
        return;
      }
      if (tui.deps.sshActive && picked.id !== 'native') {
        wm.statusNotice = 'Only the "native" driver is allowed while --ssh is active (external harnesses run locally).';
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      const targetSessionId = wm.sessionId ?? tui.activeSessionId;
      actions.closeModal(null);
      void tui.client.call('session.update', { sessionId: targetSessionId, driverId: picked.id as DriverId })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          void tui.client.call('settings.set', { key: 'drivers.default', value: picked.id }).catch(() => {});
          actions.setTransientStatus(`Session harness switched to "${picked.displayName}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          actions.setTransientStatus(`Driver switch error: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    return;
  }

  if (wm.kind === 'permissions') {
    if (wm.addingNeverRun) {
      if (ev.name === 'return') {
        const pattern = wm.neverRunDraft.trim();
        wm.addingNeverRun = false;
        wm.neverRunDraft = '';
        if (pattern) {
          const hostGen = tui.hostGen;
          void tui.client.call('permissions.neverRun.add', { pattern })
            .then(async () => {
              if (tui.closed || tui.hostGen !== hostGen) return;
              const nr = await tui.client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.list', {}).catch(() => ({ patterns: wm.neverRun }));
              if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
                wm.neverRun = nr.patterns ?? [];
                wm.statusNotice = `Added hard-deny pattern "${pattern}"`;
                actions.renderNow();
              }
            })
            .catch((err) => {
              if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
                wm.statusNotice = `Add failed: ${err instanceof Error ? err.message : String(err)}`;
                actions.renderNow();
              }
            });
        } else {
          actions.renderNow();
        }
        return;
      }
      if (ev.name === 'backspace') {
        wm.neverRunDraft = deleteLastCodePoint(wm.neverRunDraft);
        actions.renderNow();
        return;
      }
      if (ev.ctrl && ev.name === 'u') {
        wm.neverRunDraft = '';
        actions.renderNow();
        return;
      }
      if (ev.char && !ev.ctrl && !ev.alt) {
        wm.neverRunDraft += ev.char;
        actions.renderNow();
      }
      return;
    }
    const tabsOrder: readonly PermissionsTab[] = ['rules', 'never-run', 'exposure'];
    const listLen = wm.tab === 'rules' ? wm.rules.length : wm.tab === 'never-run' ? wm.neverRun.length : wm.exposures.length;
    if (ev.name === 'tab' || ev.name === 'left' || ev.name === 'right') {
      clearModalConfirm(wm);
      const delta = ev.name === 'left' || (ev.name === 'tab' && ev.shift) ? tabsOrder.length - 1 : 1;
      wm.tab = tabsOrder[(tabsOrder.indexOf(wm.tab) + delta) % tabsOrder.length]!;
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      clearModalConfirm(wm);
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      clearModalConfirm(wm);
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, listLen - 1), wm.selectedIndex + step);
      actions.renderNow();
    } else if (wm.tab === 'never-run' && ev.char === 'a') {
      clearModalConfirm(wm);
      wm.addingNeverRun = true;
      wm.neverRunDraft = '';
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (wm.tab === 'exposure' && ev.char === 'c') {
      const reqTab: PermissionsTab = wm.tab;
      const targetSessionId = wm.sessionId ?? tui.activeSessionId;
      const opKey = `perm:exposure:${targetSessionId}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!checkOrArmModalConfirm(wm, opKey)) {
        wm.statusNotice = 'Press c again within 5s to confirm clearing session untrusted-content exposure (Esc to cancel)';
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      setModalInFlight(wm, opKey, true);
      void tui.client.call<{ cleared: boolean }>('exposure.clear', { sessionId: targetSessionId })
        .then((res) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            if (tui.activeSessionId === targetSessionId) {
              wm.exposures = [];
              if (wm.tab === reqTab) wm.selectedIndex = 0;
            }
            wm.statusNotice = res.cleared ? 'Cleared untrusted external-content exposure.' : 'No active exposure to clear.';
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Clear failed: ${err instanceof Error ? err.message : String(err)}`;
            actions.renderNow();
          }
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    } else if ((ev.char === 'd' || ev.name === 'delete') && wm.tab === 'rules') {
      const reqTab: PermissionsTab = wm.tab;
      const target = wm.rules[wm.selectedIndex];
      if (target) {
        const opKey = `perm:rule:${target.id}`;
        if (isModalInFlight(wm, opKey)) return;
        if (!checkOrArmModalConfirm(wm, opKey)) {
          wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'd'} again within 5s to confirm revoking rule for "${target.toolName}" (Esc to cancel)`;
          actions.renderNow();
          return;
        }
        const hostGen = tui.hostGen;
        setModalInFlight(wm, opKey, true);
        void tui.client.call('permissions.rules.revoke', { id: target.id })
          .then(() => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.rules = wm.rules.filter((r) => r.id !== target.id);
              if (wm.tab === reqTab) {
                wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, wm.rules.length - 1));
              }
              wm.statusNotice = `Revoked rule for "${target.toolName}"`;
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = `Revoke failed: ${err instanceof Error ? err.message : String(err)}`;
              actions.renderNow();
            }
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      }
    } else if ((ev.char === 'd' || ev.name === 'delete') && wm.tab === 'never-run') {
      const reqTab: PermissionsTab = wm.tab;
      const target = wm.neverRun[wm.selectedIndex];
      if (target) {
        const opKey = `perm:neverRun:${target.id}`;
        if (isModalInFlight(wm, opKey)) return;
        if (!checkOrArmModalConfirm(wm, opKey)) {
          wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'd'} again within 5s to confirm removing hard-deny pattern "${target.pattern}" (Esc to cancel)`;
          actions.renderNow();
          return;
        }
        const hostGen = tui.hostGen;
        setModalInFlight(wm, opKey, true);
        void tui.client.call('permissions.neverRun.remove', { id: target.id })
          .then(() => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.neverRun = wm.neverRun.filter((n) => n.id !== target.id);
              if (wm.tab === reqTab) {
                wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, wm.neverRun.length - 1));
              }
              wm.statusNotice = `Removed pattern "${target.pattern}"`;
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
              actions.renderNow();
            }
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      }
    }
    return;
  }

  if (wm.kind === 'inspector') {
    const filtered = filterInspectorItems(wm.items, wm.query);
    const focused = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (ev.ctrl && ev.name === 'u') {
      clearModalConfirm(wm);
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'r') {
      clearModalConfirm(wm);
      const hostGen = tui.hostGen;
      const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
      inspectorRefreshTicketMap.set(wm, ticket);
      wm.statusNotice = 'Refreshing…';
      actions.renderNow();
      const refreshTask = wm.resourceKind === 'skills'
        ? callAutoEnableRpc(tui, 'mod-skills', 'skills.discover', { projectRoot: tui.cwd }).catch(() => {}).then(() => loadResourceInspector(tui, wm.resourceKind))
        : loadResourceInspector(tui, wm.resourceKind);
      void refreshTask
        .then((fresh) => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || inspectorRefreshTicketMap.get(wm) !== ticket) return;
          wm.items = fresh.items;
          const nextFiltered = filterInspectorItems(wm.items, wm.query);
          wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
          wm.statusNotice = `✓ Refreshed (${fresh.items.length} items)`;
          actions.renderNow();
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
            wm.statusNotice = `Refresh failed: ${err instanceof Error ? err.message : String(err)}`;
            actions.renderNow();
          }
        });
      return;
    }
    if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
      clearModalConfirm(wm);
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
      clearModalConfirm(wm);
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
      wm.statusNotice = undefined;
      actions.renderNow();
    } else if ((nav === 'choose' || ev.name === 'return') && focused) {
      if (wm.resourceKind !== 'checkpoints') {
        clearModalConfirm(wm);
      }
      const hostGen = tui.hostGen;
      if (wm.resourceKind === 'schedules') {
        const nextEnabled = focused.status !== 'ok';
        const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
        inspectorRefreshTicketMap.set(wm, ticket);
        void callAutoEnableRpc(tui, 'mod-schedules', 'schedules.toggle', { id: focused.id, enabled: nextEnabled })
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const fresh = await loadResourceInspector(tui, 'schedules');
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
              wm.items = fresh.items;
              const nextFiltered = filterInspectorItems(wm.items, wm.query);
              wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
              wm.statusNotice = `${focused.label}: ${nextEnabled ? 'enabled' : 'disabled'}`;
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = `Toggle failed: ${err instanceof Error ? err.message : String(err)}`;
              actions.renderNow();
            }
          });
      } else if (wm.resourceKind === 'workflows') {
        const wfOpKey = `wf:run:${focused.id}`;
        if (isModalInFlight(wm, wfOpKey)) return;
        setModalInFlight(wm, wfOpKey, true);
        wm.statusNotice = `Running workflow "${focused.label}"…`;
        actions.renderNow();
        void callAutoEnableRpc<{ runId: string; status: string }>(tui, 'mod-workflows', 'workflows.run', { workflowId: focused.id })
          .then((run) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = `Run ${run.runId}: ${run.status}`;
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = `Run failed: ${err instanceof Error ? err.message : String(err)}`;
              actions.renderNow();
            }
          })
          .finally(() => {
            setModalInFlight(wm, wfOpKey, false);
          });
      } else if (wm.resourceKind === 'skills') {
        void callAutoEnableRpc<{ content: string }>(tui, 'mod-skills', 'skills.read', { id: focused.id })
          .then((res) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              const lines = stripAllAnsi(res.content).split(/\r?\n/).slice(0, 14);
              wm.items = wm.items.map((item) => item.id === focused.id ? { ...item, detailLines: lines } : item);
              wm.statusNotice = `Loaded ${focused.label}`;
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = `Read failed: ${err instanceof Error ? err.message : String(err)}`;
              actions.renderNow();
            }
          });
      } else if (wm.resourceKind === 'checkpoints') {
        if (tui.deps.sshActive) {
          const msg = 'Restoring local Git checkpoints is disabled while --ssh is active.';
          wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
          return;
        }
        const targetSessionId = wm.sessionId ?? tui.activeSessionId;
        const cps = tui.client.getState().checkpointsBySession[targetSessionId] ?? [];
        const target = cps.find((c) => c.id === focused.id);
        if (target) {
          const opKey = `insp:restore:${target.id}`;
          if (isModalInFlight(wm, opKey)) return;
          if (!checkOrArmModalConfirm(wm, opKey)) {
            wm.statusNotice = `Press Enter again within 5s to confirm restoring checkpoint "${target.id}" (Esc to cancel)`;
            actions.renderNow();
            return;
          }
          setModalInFlight(wm, opKey, true);
          actions.closeModal(null);
          const st = tui.client.getState();
          const activeSess = st.sessions.find((s) => s.id === targetSessionId);
          const activeProj = activeSess?.projectId
            ? st.projects.find((p) => p.id === activeSess.projectId)
            : undefined;
          const restoreCwd = activeSess?.worktreePath ?? activeProj?.path ?? tui.cwd;
          void tui.client.call('git.checkpoint.restore', { cwd: restoreCwd, checkpoint: target })
            .then(() => {
              if (!tui.closed && tui.hostGen === hostGen) actions.setTransientStatus(`Restored checkpoint ${target.id}`);
            })
            .catch((err) => {
              if (!tui.closed && tui.hostGen === hostGen) actions.setTransientStatus(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
            })
            .finally(() => {
              setModalInFlight(wm, opKey, false);
            });
        }
      }
    } else if (((ev.ctrl && ev.name === 'd') || ev.name === 'delete') && focused) {
      if (wm.query.length > 0 && ev.name === 'delete') {
        wm.statusNotice = 'Clear search (Ctrl+U) before pressing Delete, or press Ctrl+D twice to remove';
        actions.renderNow();
        return;
      }
      const deletableKinds = new Set(['memory', 'knowledge', 'hooks', 'schedules', 'templates', 'browser', 'worktrees']);
      if (!deletableKinds.has(wm.resourceKind)) return;
      const opKey = `insp:del:${wm.resourceKind}:${focused.id}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!checkOrArmModalConfirm(wm, opKey)) {
        wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'Ctrl+D'} again within 5s to confirm removing "${focused.label}" (Esc to cancel)`;
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
      inspectorRefreshTicketMap.set(wm, ticket);
      setModalInFlight(wm, opKey, true);
      const doDelete = async (): Promise<void> => {
        if (wm.resourceKind === 'memory') await callAutoEnableRpc(tui, 'mod-memory', 'memory.delete', { id: focused.id });
        else if (wm.resourceKind === 'knowledge') await callAutoEnableRpc(tui, 'mod-knowledge', 'knowledge.deleteNode', { id: focused.id });
        else if (wm.resourceKind === 'hooks') await callAutoEnableRpc(tui, 'mod-hooks', 'hooks.remove', { id: focused.id });
        else if (wm.resourceKind === 'schedules') await callAutoEnableRpc(tui, 'mod-schedules', 'schedules.delete', { id: focused.id });
        else if (wm.resourceKind === 'templates') await callAutoEnableRpc(tui, 'mod-templates', 'templates.delete', { id: focused.id });
        else if (wm.resourceKind === 'browser') await callAutoEnableRpc(tui, 'mod-browser', 'browser.close', { pageId: focused.id });
        else if (wm.resourceKind === 'worktrees') {
          if (tui.deps.sshActive) {
            throw new Error('Removing local Git worktrees is disabled while --ssh is active.');
          }
          await tui.client.call('git.worktree.remove', { repoRoot: tui.cwd, worktreePath: focused.id });
        }
        else return;
        if (tui.closed || tui.hostGen !== hostGen) return;
        const fresh = await loadResourceInspector(tui, wm.resourceKind);
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
          wm.items = fresh.items;
          const nextFiltered = filterInspectorItems(wm.items, wm.query);
          wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
          wm.statusNotice = `Removed "${focused.label}"`;
          actions.renderNow();
        }
      };
      void doDelete()
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
            actions.renderNow();
          }
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    } else if (ev.name === 'backspace') {
      clearModalConfirm(wm);
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      clearModalConfirm(wm);
      wm.query += ev.char;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
    return;
  }

  // `setup` (Onboarding Wizard)
  const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
  const fields = wm.fieldsByTopic[topic] ?? [];
  if (nav === 'move-left' || ev.name === 'left') {
    wm.pendingYoloConfirm = false;
    wm.topicIndex = (wm.topicIndex - 1 + ONBOARDING_TOPICS.length) % ONBOARDING_TOPICS.length;
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (nav === 'move-right' || ev.name === 'right') {
    wm.pendingYoloConfirm = false;
    wm.topicIndex = (wm.topicIndex + 1) % ONBOARDING_TOPICS.length;
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (nav === 'move-up' || ev.name === 'up') {
    wm.pendingYoloConfirm = false;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down') {
    wm.pendingYoloConfirm = false;
    wm.selectedIndex = Math.min(Math.max(0, fields.length - 1), wm.selectedIndex + 1);
    actions.renderNow();
  } else if (ev.char === ' ' || nav === 'choose' || ev.name === 'return') {
    const f = fields[wm.selectedIndex];
    if (f) {
      wm.pendingYoloConfirm = false;
      if (typeof f.value === 'boolean') {
        fields[wm.selectedIndex] = { ...f, value: !f.value, dirty: true, validationError: undefined };
      } else if (f.id === 'autonomy') {
        const curIdx = AUTONOMY_LEVELS.indexOf(f.value as AutonomyLevel);
        const next = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
        fields[wm.selectedIndex] = { ...f, value: next, dirty: true, validationError: undefined };
        if (next === 'yolo') {
          actions.setTransientStatus('YOLO! selected — saving will require pressing Ctrl+S twice to confirm.');
        }
      } else if (f.id === 'driver') {
        const allowed: readonly DriverId[] = tui.deps.sshActive
          ? ['native']
          : DRIVER_IDS.filter((d) => d !== 'antigravity');
        const curIdx = allowed.indexOf(f.value as DriverId);
        fields[wm.selectedIndex] = { ...f, value: allowed[(curIdx + 1) % allowed.length]!, dirty: true, validationError: undefined };
      } else if (f.id === 'theme') {
        const themeChoices = ['auto', ...getAllTuiThemes(tui.dataDir).map((t) => t.id)];
        const curIdx = themeChoices.indexOf(String(f.value));
        fields[wm.selectedIndex] = { ...f, value: themeChoices[(curIdx + 1) % themeChoices.length]!, dirty: true, validationError: undefined };
      } else if (f.id === 'model.reasoningEffort') {
        const curIdx = REASONING_EFFORTS.indexOf(String(f.value) as (typeof REASONING_EFFORTS)[number]);
        fields[wm.selectedIndex] = { ...f, value: REASONING_EFFORTS[(curIdx + 1) % REASONING_EFFORTS.length]!, dirty: true, validationError: undefined };
      } else if (f.id === 'model') {
        const quickModels = ['auto', 'gpt-5', 'claude-sonnet-4-6', 'gemini-2.5-pro', 'o3'];
        const curIdx = quickModels.indexOf(String(f.value));
        fields[wm.selectedIndex] = { ...f, value: quickModels[(curIdx + 1) % quickModels.length]!, dirty: true, validationError: undefined };
      } else if (ev.char === ' ' && typeof f.value === 'string' && f.kind === 'text') {
        fields[wm.selectedIndex] = { ...f, value: `${f.value} `, dirty: true, validationError: undefined };
      }
      actions.renderNow();
    }
  } else if (ev.name === 'backspace') {
    const f = fields[wm.selectedIndex];
    if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
      wm.pendingYoloConfirm = false;
      fields[wm.selectedIndex] = { ...f, value: deleteLastCodePoint(f.value), dirty: true, validationError: undefined };
      actions.renderNow();
    }
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    const f = fields[wm.selectedIndex];
    if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
      wm.pendingYoloConfirm = false;
      fields[wm.selectedIndex] = { ...f, value: f.value + ev.char, dirty: true, validationError: undefined };
      actions.renderNow();
    }
  } else if (ev.ctrl && ev.name === 's') {
    const allowedDrivers: readonly DriverId[] = tui.deps.sshActive
      ? ['native']
      : DRIVER_IDS.filter((d) => d !== 'antigravity');
    const allowedThemes = ['auto', 'system', ...getAllTuiThemes(tui.dataDir).map((t) => t.id)];
    let firstInvalid: { readonly topicIdx: number; readonly fieldIdx: number; readonly label: string; readonly error: string } | null = null;

    for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
      const topicKey = ONBOARDING_TOPICS[tIdx]!;
      const topicFields = wm.fieldsByTopic[topicKey] ?? [];
      for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
        const f = topicFields[fIdx]!;
        if (!f.dirty) {
          if (f.validationError) topicFields[fIdx] = { ...f, validationError: undefined };
          continue;
        }
        let validationError: string | undefined;
        if (f.id === 'driver') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!allowedDrivers.includes(val as DriverId)) {
            validationError = `Invalid driver "${val}". Allowed: ${allowedDrivers.join(', ')}`;
          }
        } else if (f.id === 'autonomy') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!parseAutonomyLevel(val)) {
            validationError = `Invalid autonomy "${val}". Allowed: ${AUTONOMY_LEVELS.join(', ')}`;
          }
        } else if (f.id === 'model.reasoningEffort') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!REASONING_EFFORTS.includes(val as (typeof REASONING_EFFORTS)[number])) {
            validationError = `Invalid reasoning effort "${val}". Allowed: ${REASONING_EFFORTS.join(', ')}`;
          }
        } else if (f.id === 'context.autoCompactThreshold') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          const num = Number(val);
          if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 1 || num > 100) {
            validationError = `Invalid auto-compact threshold "${val}". Enter an integer percentage from 1 to 100.`;
          }
        } else if (f.id === 'theme') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!allowedThemes.includes(val)) {
            validationError = `Invalid theme "${val}". Allowed: ${allowedThemes.join(', ')}`;
          }
        }
        topicFields[fIdx] = { ...f, validationError };
        if (validationError && !firstInvalid) {
          firstInvalid = { topicIdx: tIdx, fieldIdx: fIdx, label: f.label, error: validationError };
        }
      }
    }

    if (firstInvalid) {
      wm.pendingYoloConfirm = false;
      wm.topicIndex = firstInvalid.topicIdx;
      wm.selectedIndex = firstInvalid.fieldIdx;
      actions.setTransientStatus(`Validation error (${firstInvalid.label}): ${firstInvalid.error}`);
      actions.renderNow();
      return;
    }

    // Require explicit 2-step Ctrl+S confirmation before enabling YOLO! autonomy in /setup.
    let pendingYoloLocation: { readonly topicIdx: number; readonly fieldIdx: number } | null = null;
    for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
      const topicKey = ONBOARDING_TOPICS[tIdx]!;
      const topicFields = wm.fieldsByTopic[topicKey] ?? [];
      for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
        const f = topicFields[fIdx]!;
        if (f.dirty && f.id === 'autonomy' && typeof f.value === 'string' && parseAutonomyLevel(f.value.trim()) === 'yolo') {
          pendingYoloLocation = { topicIdx: tIdx, fieldIdx: fIdx };
          break;
        }
      }
      if (pendingYoloLocation) break;
    }
    if (pendingYoloLocation && !wm.pendingYoloConfirm) {
      wm.pendingYoloConfirm = true;
      wm.topicIndex = pendingYoloLocation.topicIdx;
      wm.selectedIndex = pendingYoloLocation.fieldIdx;
      actions.setTransientStatus('Confirm YOLO! autonomy (skips confirmations; hard floor enforced): press Ctrl+S again to apply, or edit Autonomy to cancel.');
      actions.renderNow();
      return;
    }
    if (isModalInFlight(wm, 'setup:save')) return;
    wm.pendingYoloConfirm = false;

    const hostGen = tui.hostGen;
    const targetSessionId = wm.sessionId ?? tui.activeSessionId;
    const saveTasks: Array<{
      readonly topicIdx: number;
      readonly fieldIdx: number;
      readonly label: string;
      readonly submittedValue: unknown;
      readonly run: () => Promise<unknown>;
      readonly onSuccess?: () => void;
    }> = [];

    for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
      const topicKey = ONBOARDING_TOPICS[tIdx]!;
      const topicFields = wm.fieldsByTopic[topicKey] ?? [];
      for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
        const f = topicFields[fIdx]!;
        if (!f.dirty) continue;
        if (f.id === 'driver' && typeof f.value === 'string') {
          const driverVal = f.value.trim() as DriverId;
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: () => tui.client.call('session.update', { sessionId: targetSessionId, driverId: driverVal }),
            onSuccess: () => {
              if (!tui.closed && tui.hostGen === hostGen) {
                void tui.client.call('settings.set', { key: 'drivers.default', value: driverVal }).catch(() => {});
              }
            },
          });
        } else if (f.id === 'model' && typeof f.value === 'string') {
          const nextModel = f.value.trim();
          const modelParam = !nextModel || nextModel === 'auto' ? null : nextModel;
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: () => tui.client.call('session.update', { sessionId: targetSessionId, model: modelParam }),
            onSuccess: () => {
              if (!tui.closed && tui.hostGen === hostGen) {
                void tui.client.call('settings.set', { key: 'model.default', value: modelParam }).catch(() => {});
              }
            },
          });
        } else if (f.id === 'theme' && typeof f.value === 'string') {
          const nextTheme = f.value.trim();
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: () => tui.client.call('settings.set', { key: 'display.theme', value: nextTheme }),
            onSuccess: () => { actions.setThemeId(nextTheme); },
          });
        } else if (f.id === 'autonomy' && typeof f.value === 'string') {
          const parsedLvl = parseAutonomyLevel(f.value.trim());
          if (parsedLvl) {
            let appliedLvl: AutonomyLevel = parsedLvl;
            let appliedMode: PermissionMode = autonomyLevelToPermissionMode(parsedLvl);
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              submittedValue: f.value,
              run: async () => {
                const res = await tui.client.call<{ level?: string; permissionMode?: PermissionMode } | null>('autonomy.set', { level: parsedLvl });
                if (tui.closed || tui.hostGen !== hostGen) return;
                appliedLvl = (res?.level ? parseAutonomyLevel(res.level) : null) ?? parsedLvl;
                appliedMode = res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLvl);
                if (tui.activeModeOverride !== undefined && tui.activeSessionId === targetSessionId) {
                  await tui.client.call('session.setOverrides', {
                    sessionId: targetSessionId,
                    permissionMode: appliedMode,
                    autonomyLevel: appliedLvl,
                  });
                }
              },
              onSuccess: () => {
                tui.explicitAutonomyOverride = appliedLvl;
                tui.deps.onAutonomyLevelChanged?.(appliedLvl);
                if (tui.activeModeOverride !== undefined && tui.activeSessionId === targetSessionId) {
                  tui.activeModeOverride = appliedMode;
                  tui.deps.onModeOverrideChanged?.(appliedMode);
                }
              },
            });
          }
        } else {
          const rawVal = typeof f.value === 'string' ? f.value.trim() : f.value;
          const settingVal = f.id === 'context.autoCompactThreshold' ? Number(rawVal) : rawVal;
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: () => tui.client.call('settings.set', { key: f.id, value: settingVal }),
          });
        }
      }
    }

    if (saveTasks.length === 0) {
      actions.closeModal(null);
      actions.setTransientStatus('No onboarding changes to save');
      return;
    }

    setModalInFlight(wm, 'setup:save', true);
    void Promise.allSettled(saveTasks.map((t) => t.run())).then((results) => {
      setModalInFlight(wm, 'setup:save', false);
      if (tui.closed || tui.hostGen !== hostGen) return;
      const failures: Array<{ readonly task: (typeof saveTasks)[number]; readonly error: string }> = [];
      for (let i = 0; i < results.length; i += 1) {
        const res = results[i]!;
        const task = saveTasks[i]!;
        const topicKey = ONBOARDING_TOPICS[task.topicIdx]!;
        const targetFields = wm.fieldsByTopic[topicKey];
        const curField = targetFields?.[task.fieldIdx];
        if (res.status === 'fulfilled') {
          task.onSuccess?.();
          // Preserve `dirty: true` if the user edited this field while the save RPC was in flight.
          if (targetFields && curField && curField.value === task.submittedValue) {
            targetFields[task.fieldIdx] = { ...curField, dirty: false, validationError: undefined };
          }
        } else {
          const errMsg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          failures.push({ task, error: errMsg });
          if (targetFields && curField && curField.value === task.submittedValue) {
            targetFields[task.fieldIdx] = { ...curField, validationError: errMsg };
          }
        }
      }
      if (failures.length === 0) {
        const hasRemainingDirty = ONBOARDING_TOPICS.some((k) =>
          (wm.fieldsByTopic[k] ?? []).some((f) => f.dirty),
        );
        if (tui.activeWorkspaceModal === wm && !hasRemainingDirty) {
          actions.closeModal(null);
          actions.setTransientStatus('Saved Onboarding Wizard configuration');
        } else {
          actions.setTransientStatus('Saved earlier changes — unsaved edits remain (press Ctrl+S to save)');
          actions.renderNow();
        }
        return;
      }
      const firstFail = failures[0]!;
      if (tui.activeWorkspaceModal === wm) {
        wm.topicIndex = firstFail.task.topicIdx;
        wm.selectedIndex = firstFail.task.fieldIdx;
      }
      actions.setTransientStatus(`Onboarding save failed (${failures.length}): ${firstFail.error}`);
      actions.renderNow();
    }).finally(() => {
      setModalInFlight(wm, 'setup:save', false);
    });
  }
};

