import { readWholeList } from '@goodvibes/client-runtime';
import { unrefTimer } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { runContained } from '@goodvibes/sandbox';
import type { ResourceInspectorModalKind } from '../../commands.ts';
import type { TerminalEvent } from '../compositor.ts';
import type { KeybindingsManager } from '../keybindings.ts';
import {
  filterMcpServers,
  filterProviderModalEntries,
  SETTINGS_TOPICS,
  type ChangedFileEntry,
  type ChangesViewScope,
  type McpWorkspaceServerEntry,
  type ResourceInspectorItem,
  type SettingsModalEntry,
  type SettingsTopic,
} from '../modals.ts';
import { computeSemanticDiff } from '../semantic-diff.ts';
import type { ActiveWorkspaceModal, TuiSessionState } from '../tui-state.ts';

export type ModalKeyEvent = Extract<TerminalEvent, { kind: 'key' }>;
export type ModalNav = ReturnType<KeybindingsManager['translateNavigation']>;

function safeFormatIsoTime(ts: unknown): string {
  const d = new Date(typeof ts === 'number' || typeof ts === 'string' ? ts : NaN);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toISOString().slice(11, 19);
}

function projectName(tui: TuiSessionState, projectId: string | undefined): string | undefined {
  return tui.client.getState().projects.find((p) => p.id === projectId)?.name;
}

/** The folder of the project the open session belongs to. */
export function projectFolder(tui: TuiSessionState): string {
  const { sessions, projects } = tui.client.getState();
  const projectId = sessions.find((session) => session.id === tui.activeSessionId)?.projectId;
  return projects.find((project) => project.id === projectId)?.path ?? tui.cwd;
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

interface RpcMcpServer {
  readonly id: string;
  readonly project?: string | undefined;
  readonly transport?: string | undefined;
  readonly toolCount?: number | undefined;
  readonly status?: string | undefined;
  readonly target?: string | undefined;
  readonly oauthConnected?: boolean | undefined;
  readonly lastError?: string | undefined;
  readonly lastAttemptAt?: number | undefined;
  readonly nextRetryAt?: number | undefined;
  readonly attemptCount?: number | undefined;
  readonly changedTools?: readonly string[] | undefined;
}

/** The servers for the MCP window. */
export async function readMcpServers(tui: TuiSessionState): Promise<McpWorkspaceServerEntry[]> {
  const listed = await tui.client.call<{ servers?: RpcMcpServer[] }>('mcp.servers.list', {});
  const here = projectFolder(tui);
  return (listed.servers ?? []).map((srv) => mapRpcMcpServerEntry(srv, here));
}

const MCP_REFRESH_MS = 3_000;

/** A server can end or come back at any time: the open window shows it. */
export function keepMcpModalUpToDate(
  tui: TuiSessionState,
  wm: Extract<ActiveWorkspaceModal, { kind: 'mcp' }>,
  renderNow: () => void,
): void {
  let isReading = false;
  const timer = setInterval(() => {
    if (tui.closed || tui.activeWorkspaceModal !== wm) {
      clearInterval(timer);
      return;
    }
    if (isReading || wm.mode !== 'browse') return;
    isReading = true;
    const { hostGen, mcpLoadSeq } = tui;
    void readMcpServers(tui)
      .then((servers) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.mcpLoadSeq !== mcpLoadSeq || tui.activeWorkspaceModal !== wm) return;
        const selected = filterMcpServers(wm.servers, wm.query)[wm.selectedIndex]?.id;
        wm.servers = servers;
        const at = filterMcpServers(servers, wm.query).findIndex((srv) => srv.id === selected);
        if (at !== -1) wm.selectedIndex = at;
        renderNow();
      })
      .catch(() => {})
      .finally(() => {
        isReading = false;
      });
  }, MCP_REFRESH_MS);
  unrefTimer(timer);
}

function mapRpcMcpServerEntry(
  srv: RpcMcpServer,
  here: string,
): McpWorkspaceServerEntry {
  const transport: 'stdio' | 'http' | 'sse' =
    srv.transport === 'http'
      ? 'http'
      : srv.transport === 'sse' || srv.transport === 'http-sse'
        ? 'sse'
        : 'stdio';
  const status: McpWorkspaceServerEntry['status'] =
    srv.status === 'reconnecting'
      ? 'reconnecting'
      : srv.status === 'offline'
        ? 'offline'
        : srv.status === 'error'
          ? 'error'
          : srv.status === 'disconnected'
            ? 'disconnected'
            : 'connected';
  return {
    id: srv.id,
    scope: srv.project ? 'project' : 'global',
    ...(srv.project && srv.project !== here ? { otherProject: srv.project } : {}),
    transport,
    status,
    toolCount: srv.toolCount ?? 0,
    target: redactLocalText(srv.target ?? ''),
    ...(srv.oauthConnected ? { oauthConnected: true } : {}),
    ...(typeof srv.lastError === 'string' && srv.lastError.length > 0
      ? { lastError: redactLocalText(srv.lastError) }
      : {}),
    ...(typeof srv.lastAttemptAt === 'number' ? { lastAttemptAt: srv.lastAttemptAt } : {}),
    ...(typeof srv.nextRetryAt === 'number' ? { nextRetryAt: srv.nextRetryAt } : {}),
    ...(typeof srv.attemptCount === 'number' ? { attemptCount: srv.attemptCount } : {}),
    ...(srv.changedTools ? { changedTools: srv.changedTools } : {}),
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

interface ChannelProfileEntry {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly accountRequired?: boolean | undefined;
  readonly allowedSenderIds?: readonly string[] | undefined;
  readonly accountCode?: string | undefined;
}

/** One channel in the list. A narrow window shows only the row, so the code to send is in it too. */
function channelItem(c: ChannelProfileEntry): ResourceInspectorItem {
  const accounts = c.allowedSenderIds ?? [];
  const needsAccount = c.enabled && c.accountRequired === true && accounts.length === 0;
  const code = c.enabled && c.accountRequired ? c.accountCode : undefined;
  const accountLines = !c.enabled || !c.accountRequired ? [] : [
    needsAccount
      ? 'Nobody can write to GoodVibes here yet, you included. Your own account has to be added first.'
      : `Your accounts: ${accounts.join(', ')}`,
    '',
    ...(code
      ? [
          'Send this code once in the channel from your own account:',
          code,
          'GoodVibes then remembers that account as yours. The code works once, and the agent does not see it. Enter makes a new code.',
        ]
      : [`Press Enter for a code that adds ${needsAccount ? 'your account' : 'another account of yours'}.`]),
    ...(needsAccount ? ['You can also enter your account ID in the web app under Places, Channels.'] : []),
    '',
  ];
  return {
    id: c.id,
    label: c.label || c.id,
    desc: code ? `${c.kind} · send ${code}` : c.kind,
    right: needsAccount ? 'no account' : c.enabled ? 'on' : 'off',
    status: needsAccount ? 'warn' : c.enabled ? 'ok' : 'off',
    ...(code ? { accountCode: code } : {}),
    detailLines: [
      ...accountLines,
      `Kind: ${c.kind}`,
      `ID: ${c.id}`,
      `Status: ${c.enabled ? 'enabled' : 'disabled'}`,
      '',
      'Use /channels send <channelId> <message> to send a message.',
    ],
  };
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
      const list = await readWholeList(async (offset) => {
        const res = await callAutoEnableRpc<{
          nodes: Array<{ id: string; title: string; revision: number; body?: string }>;
          total: number;
        }>(tui, 'mod-knowledge', 'knowledge.list', { limit: 500, offset });
        return { items: res.nodes, total: res.total };
      }).catch(() => []);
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
      const res = await callAutoEnableRpc<{
        skills?: Array<{
          id: string;
          project?: string;
          name: string;
          description: string;
          enabled?: boolean;
          reviewState?: 'draft' | 'approved' | 'rejected';
          sourceTier?: string;
        }>;
      }>(tui, 'mod-skills', 'skills.list', { project: projectFolder(tui) }).catch(() => ({ skills: [] }));
      const list = Array.isArray(res?.skills) ? res.skills : [];
      return {
        title: 'Workspace Skills',
        emptyMessage: 'No SKILL.md packages discovered. Press Ctrl+R to discover or run /skills discover.',
        primaryHint: 'read skill',
        items: list.map((s) => {
          const reviewState = s.reviewState ?? 'approved';
          const enabled = s.enabled !== false;
          const itemStatus: 'ok' | 'off' | 'warn' = !enabled
            ? 'off'
            : reviewState === 'approved'
              ? 'ok'
              : 'warn';
          const where = s.project ? 'this project' : 'all projects';
          return {
            id: s.id,
            project: s.project ?? '',
            label: s.name,
            desc: `${s.id}, ${where}`,
            right: enabled ? reviewState : `${reviewState}, off`,
            status: itemStatus,
            detailLines: [
              s.description || 'Workspace SKILL.md package',
              '',
              `ID: ${s.id}`,
              `Status: ${reviewState} · ${enabled ? 'enabled' : 'disabled'}${s.sourceTier ? ` · ${s.sourceTier}` : ''}`,
              'Enter: read · Ctrl+T: toggle on/off · Ctrl+A: approve · Ctrl+X: reject',
            ],
          };
        }),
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
      const res = await callAutoEnableRpc<{ workflows?: Array<{ id: string; name: string; projectId?: string }> }>(tui, 'mod-workflows', 'workflows.list', {}).catch(() => ({ workflows: [] }));
      const list = Array.isArray(res?.workflows) ? res.workflows : [];
      return {
        title: 'DAG Workflows',
        emptyMessage: 'No workflows defined yet.',
        primaryHint: 'run workflow',
        items: list.map((w) => ({
          id: w.id,
          label: w.name,
          desc: w.id,
          right: projectName(tui, w.projectId) ?? 'this project',
          status: 'ok' as const,
          detailLines: [`Workflow ID: ${w.id}`, `Runs in: ${projectName(tui, w.projectId) ?? 'the project you start it from'}`, '', 'Press Enter to execute this workflow now.'],
        })),
      };
    }
    case 'schedules': {
      const res = await callAutoEnableRpc<{ schedules?: Array<{ id: string; name: string; projectId?: string; cron: string; enabled: boolean }> }>(tui, 'mod-schedules', 'schedules.list', {}).catch(() => ({ schedules: [] }));
      const list = Array.isArray(res?.schedules) ? res.schedules : [];
      return {
        title: 'Cron Schedules',
        emptyMessage: 'No cron schedules configured.',
        primaryHint: 'toggle on/off',
        deleteHint: 'delete',
        items: list.map((s) => ({
          id: s.id,
          label: s.name,
          desc: `${s.cron} · ${projectName(tui, s.projectId) ?? 'project used last'}`,
          right: s.enabled ? 'on' : 'off',
          status: s.enabled ? ('ok' as const) : ('off' as const),
          detailLines: [`Cron: ${s.cron}`, `Runs in: ${projectName(tui, s.projectId) ?? 'the project used last'}`, `Status: ${s.enabled ? 'enabled' : 'disabled'}`, `ID: ${s.id}`, '', 'Press Enter to toggle enabled state, or Ctrl+D to delete.'],
        })),
      };
    }
    case 'channels': {
      const res = await callAutoEnableRpc<{ profiles?: ChannelProfileEntry[] }>(tui, 'mod-channels', 'channels.listProfiles', {}).catch(() => ({ profiles: [] }));
      const list = Array.isArray(res?.profiles) ? res.profiles : [];
      return {
        title: 'Messaging Channels',
        emptyMessage: 'No messaging channels configured.',
        ...(list.some((c) => c.accountRequired) ? { primaryHint: 'code for your account' } : {}),
        items: list.map(channelItem),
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
}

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

export const modalMutationSeqMap = new WeakMap<ActiveWorkspaceModal, Map<string, number>>();
export const inspectorRefreshTicketMap = new WeakMap<ActiveWorkspaceModal, number>();
export const modalConfirmMap = new WeakMap<ActiveWorkspaceModal, { readonly key: string; readonly expiresAt: number }>();
export const modalInFlightMap = new WeakMap<ActiveWorkspaceModal, Set<string>>();
export const mcpFormGenMap = new WeakMap<ActiveWorkspaceModal, number>();
export const mcpConfirmRemoveExpiresMap = new WeakMap<ActiveWorkspaceModal, number>();

export const DESTRUCTIVE_CONFIRM_MS = 5_000;
export const MCP_REDACTED_MARKER_RE = /\[REDACTED(?::[^\]]*)?\]/;

export function redactMcpTargetForDisplay(transport: 'stdio' | 'http' | 'sse', rawTarget: string): string {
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

export function isModalInFlight(wm: ActiveWorkspaceModal, opKey: string): boolean {
  return modalInFlightMap.get(wm)?.has(opKey) ?? false;
}

export function setModalInFlight(wm: ActiveWorkspaceModal, opKey: string, active: boolean): void {
  let set = modalInFlightMap.get(wm);
  if (!set) {
    if (!active) return;
    set = new Set<string>();
    modalInFlightMap.set(wm, set);
  }
  if (active) set.add(opKey);
  else set.delete(opKey);
}

export function checkOrArmModalConfirm(wm: ActiveWorkspaceModal, key: string): boolean {
  const now = Date.now();
  const cur = modalConfirmMap.get(wm);
  if (cur && cur.key === key && now <= cur.expiresAt) {
    modalConfirmMap.delete(wm);
    return true;
  }
  modalConfirmMap.set(wm, { key, expiresAt: now + DESTRUCTIVE_CONFIRM_MS });
  return false;
}

export function clearModalConfirm(wm: ActiveWorkspaceModal): boolean {
  const cur = modalConfirmMap.get(wm);
  modalConfirmMap.delete(wm);
  return cur !== undefined && Date.now() <= cur.expiresAt;
}

export function bumpMcpFormGen(wm: ActiveWorkspaceModal): number {
  const next = (mcpFormGenMap.get(wm) ?? 0) + 1;
  mcpFormGenMap.set(wm, next);
  return next;
}

export function reconcileProviderSelection(
  wm: Extract<ActiveWorkspaceModal, { kind: 'providers' }>,
  preferredId: string | undefined,
): void {
  const nextFiltered = filterProviderModalEntries(wm.providers, wm.query, wm.filter);
  const keptIdx = preferredId ? nextFiltered.findIndex((p) => p.id === preferredId) : -1;
  wm.selectedIndex = keptIdx >= 0
    ? keptIdx
    : Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
}

export function nextModalEntrySeq(wm: ActiveWorkspaceModal, key: string): number {
  let map = modalMutationSeqMap.get(wm);
  if (!map) {
    map = new Map<string, number>();
    modalMutationSeqMap.set(wm, map);
  }
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

export function isLatestModalEntrySeq(wm: ActiveWorkspaceModal, key: string, seq: number): boolean {
  return modalMutationSeqMap.get(wm)?.get(key) === seq;
}
