import { relative, resolve } from 'node:path';
import { channelListener, contractRounds, missingSecretsText, readWholeList, unchangeableReason, whyNotLoaded, type ChangeableContract, type MessagingChannel } from '@goodvibes/client-runtime';
import {
  hookEndText,
  parseDiffLines,
  SCHEDULES_AND_WATCHERS,
  scheduleTimeText,
  takesTime,
  unrefTimer,
  type ListedHook,
  type McpServerStanding,
  type McpServerVariable,
  type ProjectRecord,
  type ScheduleList,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { runContained } from '@goodvibes/sandbox';
import type { ResourceInspectorModalKind } from '../../commands.ts';
import { isOnThisComputer } from '../../session-folder.ts';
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
import { loadChangedFiles } from '../git-changes.ts';
import { describeTool } from '../tool-words.ts';
import type { doneNotice } from '../modals/notice.ts';
import { PRESS_AGAIN_MS } from '../one-press.ts';
import { sessionFolder, type ActiveWorkspaceModal, type TuiSessionActions, type TuiSessionState } from '../tui-state.ts';

export type ModalKeyEvent = Extract<TerminalEvent, { kind: 'key' }>;
export type ModalNav = ReturnType<KeybindingsManager['translateNavigation']>;

/** How far a key goes through a list: Home and End to its first and last entry, however many there are. */
export function listStep(ev: ModalKeyEvent): number {
  if (ev.name === 'home' || ev.name === 'end') return Number.POSITIVE_INFINITY;
  return ev.name === 'pageup' || ev.name === 'pagedown' ? 5 : 1;
}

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

interface RpcMcpServer extends McpServerStanding {
  readonly id: string;
  readonly project?: string | undefined;
  readonly transport?: string | undefined;
  readonly toolCount?: number | undefined;
  readonly target?: string | undefined;
  readonly lastError?: string | undefined;
  readonly changedTools?: readonly string[] | undefined;
  readonly variables?: readonly McpServerVariable[] | undefined;
}

/** The servers for the MCP window, or why they could not be read. */
export interface McpServersRead {
  readonly servers?: McpWorkspaceServerEntry[] | undefined;
  readonly problem?: string | undefined;
}

export async function readMcpServers(tui: TuiSessionState): Promise<McpServersRead> {
  try {
    const listed = await tui.client.call<{ servers?: RpcMcpServer[] }>('mcp.servers.list', {});
    const here = projectFolder(tui);
    return { servers: (listed.servers ?? []).map((srv) => mapRpcMcpServerEntry(srv, here)) };
  } catch (err) {
    return { problem: `The MCP servers could not be loaded: ${whyNotLoaded(err)}` };
  }
}

/** The selected server stays selected. When the servers could not be read, those it had stay, and it says so. */
export function showMcpServers(wm: Extract<ActiveWorkspaceModal, { kind: 'mcp' }>, { servers, problem }: McpServersRead): void {
  wm.problem = problem;
  if (!servers) return;
  const selected = filterMcpServers(wm.servers, wm.query)[wm.selectedIndex]?.id;
  wm.servers = servers;
  const shown = filterMcpServers(servers, wm.query);
  const at = shown.findIndex((srv) => srv.id === selected);
  wm.selectedIndex = at === -1 ? Math.max(0, Math.min(wm.selectedIndex, shown.length - 1)) : at;
}

const MCP_REFRESH_MS = 3_000;
/** While a server is being started. */
const MCP_STARTING_REFRESH_MS = 500;

/** A server can end or come back at any time: the open window shows it. */
export function keepMcpModalUpToDate(
  tui: TuiSessionState,
  wm: Extract<ActiveWorkspaceModal, { kind: 'mcp' }>,
  renderNow: () => void,
): void {
  let isReading = false;
  let readAt = Date.now();
  const timer = setInterval(() => {
    if (tui.closed || tui.activeWorkspaceModal !== wm) {
      clearInterval(timer);
      return;
    }
    if (isReading || wm.mode !== 'browse') return;
    if (Date.now() - readAt < MCP_REFRESH_MS && !wm.servers.some((srv) => srv.isStarting)) return;
    isReading = true;
    readAt = Date.now();
    const { hostGen, mcpLoadSeq } = tui;
    void readMcpServers(tui)
      .then((read) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.mcpLoadSeq !== mcpLoadSeq || tui.activeWorkspaceModal !== wm) return;
        showMcpServers(wm, read);
        renderNow();
      })
      .finally(() => {
        isReading = false;
      });
  }, MCP_STARTING_REFRESH_MS);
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
  return {
    id: srv.id,
    scope: srv.project ? 'project' : 'global',
    ...(srv.project && srv.project !== here ? { otherProject: srv.project } : {}),
    transport,
    status: srv.status === 'reconnecting' || srv.status === 'offline' ? srv.status : 'connected',
    isStarting: srv.isStarting,
    toolCount: srv.toolCount ?? 0,
    target: redactLocalText(srv.target ?? ''),
    needsSignIn: srv.needsSignIn,
    needsKey: srv.needsKey,
    key: srv.key,
    variables: srv.variables,
    signedIn: srv.signedIn,
    signIn: srv.signIn,
    afterCalls: srv.afterCalls,
    notEnded: srv.notEnded,
    ...(typeof srv.lastError === 'string' && srv.lastError.length > 0
      ? { lastError: redactLocalText(srv.lastError) }
      : {}),
    ...(typeof srv.nextRetryAt === 'number' ? { nextRetryAt: srv.nextRetryAt } : {}),
    ...(srv.changedTools ? { changedTools: srv.changedTools } : {}),
  };
}

export function callAutoEnableRpc<T>(
  tui: TuiSessionState,
  moduleId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  return withModule(tui, moduleId, () => tui.client.call<T>(method, params));
}

/** Asks a module, and turns it on first when it is off. */
export async function withModule<T>(tui: TuiSessionState, moduleId: string, ask: () => Promise<T>): Promise<T> {
  if (tui.deps.sshActive) {
    throw new Error(`The module ${moduleId} cannot be used while GoodVibes works over --ssh.`);
  }
  try {
    return await ask();
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found')) {
      await tui.client.call('modules.setEnabled', { moduleId, enabled: true });
      return ask();
    }
    throw err;
  }
}

/** The code the channel waits for, while it is on. */
export function waitingCode({ enabled, accountRequired, accountCode }: MessagingChannel): string | undefined {
  return enabled && accountRequired ? accountCode : undefined;
}

export function needsAccount({ enabled, accountRequired, allowedSenderIds }: MessagingChannel): boolean {
  return enabled && accountRequired === true && (allowedSenderIds?.length ?? 0) === 0;
}

/** Whether you can write to GoodVibes in a channel that takes only added accounts, and the code to send if one waits. */
export function channelAccountLines(channel: MessagingChannel): string[] {
  if (!channel.enabled || !channel.accountRequired) return [];
  const code = waitingCode(channel);
  const listener = channelListener(channel);
  // The code comes first: a small window has room for the first lines only.
  return [
    ...(code
      ? [
          `Send this code once in the channel from your own account: ${code}`,
          ...(listener && !channel.listenerActive && !channel.missingSecrets?.length
            ? [`Start listening first, so that it can arrive${channel.kind === 'slack' ? ', unless Slack sends messages here by webhook' : ''}.`]
            : []),
          'GoodVibes then remembers that account as yours. The code works once, and the agent does not see it.',
        ]
      : []),
    needsAccount(channel)
      ? 'Nobody can write to GoodVibes here yet, you included. Your own account has to be added first.'
      : `Your accounts: ${(channel.allowedSenderIds ?? []).join(', ')}`,
  ];
}

/** The project the messages of a channel go to. */
export function channelProjectText({ projectId }: MessagingChannel, projects: readonly Pick<ProjectRecord, 'id' | 'name'>[]): string {
  if (!projectId) return 'Auto';
  return projects.find(({ id }) => id === projectId)?.name ?? 'project is gone';
}

/** One channel in the list. A narrow window shows only the row, so the code to send and the project are in it too. */
function channelItem(channel: MessagingChannel, projects: readonly ProjectRecord[]): ResourceInspectorItem {
  const { id, kind, label, enabled, projectId, accountRequired } = channel;
  const code = waitingCode(channel);
  const project = channelProjectText(channel, projects);
  const accountLines = channelAccountLines(channel);
  const missing = missingSecretsText(channel);
  return {
    id,
    label: label || id,
    desc: [kind, ...(code ? [`send ${code}`] : []), project].join(' · '),
    // Two names would leave no room for the label.
    right: missingSecretsText({ missingSecrets: channel.missingSecrets?.slice(0, 1) })
      ?? (needsAccount(channel) ? 'no account' : !enabled ? 'off' : !channelListener(channel) ? 'on' : channel.listenerActive ? 'listening' : 'not listening'),
    status: missing || channel.missedProblem || needsAccount(channel) ? 'warn' : enabled ? 'ok' : 'off',
    channel,
    detailLines: [
      ...(missing ? [`${missing}.`] : []),
      ...(channel.missedProblem ? [channel.missedProblem] : []),
      ...accountLines,
      ...(missing || channel.missedProblem || accountLines.length > 0 ? [''] : []),
      projectId ? (project === 'project is gone' ? 'Its project is no longer in GoodVibes.' : `Project: ${project}`) : 'Project: Auto, the one you used last',
      `Kind: ${kind}`,
      `ID: ${id}`,
      `Status: ${enabled ? 'enabled' : 'disabled'}`,
      '',
      `Press Enter to choose its project${accountRequired ? ', add your account' : ''} or send a message.`,
    ],
  };
}

export interface MemoryEntry {
  readonly id: string;
  readonly title: string;
  readonly content: string;
}

export function memoryItem(m: MemoryEntry): ResourceInspectorItem {
  return {
    id: m.id,
    label: m.title,
    desc: m.id,
    status: 'ok',
    detailLines: [m.content, '', `ID: ${m.id}`, 'Press Ctrl+D to delete this memory.'],
  };
}

function contractItem(contract: ChangeableContract): ResourceInspectorItem {
  const { id, title, goal, status, structuredCriteria } = contract;
  return {
    id,
    label: title,
    desc: id,
    right: status,
    status: status === 'failed' ? 'warn' : ['running', 'verifying', 'completed'].includes(status) ? 'ok' : 'off',
    detailLines: [
      `Status: ${status}, ${contractRounds(contract)}`,
      `Goal: ${goal}`,
      '',
      structuredCriteria.length > 0 ? 'Criteria:' : 'No criteria.',
      ...structuredCriteria.map(({ text }) => `- ${text}`),
      '',
      unchangeableReason(contract) ?? 'Press Enter to run or change the contract. A change gives it new rounds.',
    ],
  };
}

/** The page of the contracts that `cursor` asks for; an empty one asks for the first page. */
export async function readContractItems(tui: TuiSessionState, cursor: string): Promise<{ items: ResourceInspectorItem[]; nextCursor: string | undefined }> {
  const { contracts, nextCursor } = await callAutoEnableRpc<{ contracts: ChangeableContract[]; nextCursor?: string }>(
    tui, 'mod-contracts', 'contracts.list', cursor ? { cursor } : {},
  );
  return { items: contracts.map(contractItem), nextCursor };
}

export interface ResourceInspectorList {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly emptyMessage: string;
  readonly primaryHint?: string | undefined;
  readonly deleteHint?: string | undefined;
  readonly items: ResourceInspectorItem[];
  /** What asks for the items after these. `showContracts` reads them. */
  readonly nextCursor?: string | undefined;
  /** Why it could not be loaded. */
  readonly problem?: string | undefined;
}

export async function loadResourceInspector(tui: TuiSessionState, resourceKind: ResourceInspectorModalKind): Promise<ResourceInspectorList> {
  let problem: string | undefined;
  const list = await readResourceInspector(tui, resourceKind, (value) => (err) => {
    problem = whyNotLoaded(err);
    return value;
  });
  return problem === undefined ? list : { ...list, problem, subtitle: 'not loaded', emptyMessage: `This list could not be loaded: ${problem}` };
}

async function readResourceInspector(
  tui: TuiSessionState,
  resourceKind: ResourceInspectorModalKind,
  /** What a list goes on with when it could not be loaded. */
  otherwise: <T>(value: T) => (err: unknown) => T,
): Promise<ResourceInspectorList> {
  switch (resourceKind) {
    case 'memory': {
      const list = await readWholeList(async (offset) => {
        const res = await callAutoEnableRpc<{ memories: MemoryEntry[]; total?: number }>(
          tui, 'mod-memory', 'memory.list', { limit: 500, offset },
        );
        // A daemon up to 4.4.0 gives no total, and always the first 500
        return { items: res.memories, total: res.total ?? 0 };
      }).catch(otherwise([]));
      return {
        title: 'Memories',
        emptyMessage: 'No memories saved yet. Use /memory save <title> :: <content>.',
        deleteHint: 'delete',
        items: list.map(memoryItem),
      };
    }
    case 'knowledge': {
      const list = await readWholeList(async (offset) => {
        const res = await callAutoEnableRpc<{
          nodes: Array<{
            id: string; title: string; body: string; revision: number; updatedAt: number; writtenBy?: string; sourceUri?: string;
            // Missing from a service of 4.4.0
            links?: ReadonlyArray<{ title: string; relation: string; direction: 'outgoing' | 'incoming' }>;
            aliases?: readonly string[];
          }>;
          total: number;
        }>(tui, 'mod-knowledge', 'knowledge.list', { limit: 500, offset, withConnections: true });
        return { items: res.nodes, total: res.total };
      }).catch(otherwise([]));
      return {
        title: 'Knowledge',
        emptyMessage: 'No entries yet. Use /knowledge save <title> :: <text>.',
        deleteHint: 'delete',
        items: list.map((n) => ({
          id: n.id,
          label: n.title,
          desc: n.id,
          right: `version ${n.revision}`,
          status: 'ok' as const,
          detailLines: [
            ...(n.body ? [n.body, ''] : []),
            ...(n.aliases?.length ? [`Also called ${n.aliases.join(', ')}`] : []),
            ...(n.links ?? []).map((link) => (link.direction === 'outgoing' ? `${link.relation} → ${link.title}` : `← ${link.relation} ${link.title}`)),
            `${n.revision > 1 ? `Version ${n.revision}, changed` : 'Saved'} ${new Date(n.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${n.writtenBy && n.writtenBy !== 'owner' ? ` by ${n.writtenBy}` : ''}`,
            ...(n.sourceUri ? [`From ${n.sourceUri}`] : []),
            `ID: ${n.id}`,
            'Press Ctrl+D to delete this entry.',
          ],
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
        }>;
      }>(tui, 'mod-skills', 'skills.list', { project: projectFolder(tui) }).catch(otherwise({ skills: [] }));
      const list = Array.isArray(res?.skills) ? res.skills : [];
      return {
        title: 'Skills',
        emptyMessage: 'There are no skills yet. A skill is a folder with a SKILL.md file. Press Ctrl+R to look for them.',
        primaryHint: 'read',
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
              s.description || 'It has no description.',
              '',
              `ID: ${s.id}`,
              `Status: ${reviewState}, ${enabled ? 'on' : 'off'}`,
              'Enter: read · Ctrl+T: turn on or off · Ctrl+A: approve · Ctrl+X: reject',
            ],
          };
        }),
      };
    }
    case 'hooks': {
      const { rules } = await callAutoEnableRpc<{ rules: ListedHook[] }>(tui, 'mod-hooks', 'hooks.list', {}).catch(otherwise({ rules: [] }));
      return {
        title: 'Hooks',
        emptyMessage: 'There are no hooks yet.',
        primaryHint: 'when it ends and more',
        deleteHint: 'remove',
        items: rules.map((h) => ({
          id: h.id,
          label: `${h.stage}: ${h.toolPattern}`,
          desc: `${h.action} · ${h.name}`,
          right: h.stage,
          status: 'ok' as const,
          hook: h,
          detailLines: [
            `Name: ${h.name}`,
            `Stage: ${h.stage}`,
            `Tool pattern: ${h.toolPattern}`,
            `Action: ${h.action}`,
            `Message: ${h.message}`,
            ...(h.command ? [`Command: ${h.command}`] : []),
            ...(h.url ? [`Address: ${h.url}`] : []),
            ...(takesTime(h) ? [`It ${hookEndText(h.timeout)}`] : []),
            `ID: ${h.id}`,
            '',
            'Press Ctrl+D to remove this hook.',
          ],
        })),
      };
    }
    case 'workflows': {
      const res = await callAutoEnableRpc<{ workflows?: Array<{ id: string; name: string; projectId?: string }> }>(tui, 'mod-workflows', 'workflows.list', {}).catch(otherwise({ workflows: [] }));
      const list = Array.isArray(res?.workflows) ? res.workflows : [];
      return {
        title: 'Workflows',
        emptyMessage: 'There are no workflows yet.',
        primaryHint: 'run',
        items: list.map((w) => ({
          id: w.id,
          label: w.name,
          desc: w.id,
          right: projectName(tui, w.projectId) ?? 'this project',
          status: 'ok' as const,
          detailLines: [`Short name: ${w.id}`, `Runs in: ${projectName(tui, w.projectId) ?? 'the project you start it from'}`, '', 'Press Enter to run it now.'],
        })),
      };
    }
    case 'schedules': {
      const res = await callAutoEnableRpc<Partial<ScheduleList>>(tui, 'mod-schedules', 'schedules.list', {}).catch(otherwise(undefined));
      const list = Array.isArray(res?.schedules) ? res.schedules : [];
      const areOff = res?.areOn === false;
      return {
        title: 'Schedules',
        emptyMessage: 'There are no schedules yet.',
        primaryHint: 'history and more',
        deleteHint: 'delete',
        items: list.map((s) => {
          const when = scheduleTimeText(s, res?.defaultTimeZone);
          return {
            id: s.id,
            label: s.name,
            desc: `${when} · ${projectName(tui, s.projectId) ?? 'project used last'}`,
            right: s.enabled ? 'on' : 'off',
            status: s.enabled ? ('ok' as const) : ('off' as const),
            schedule: s,
            detailLines: [
              `When: ${when}`,
              `Runs in: ${projectName(tui, s.projectId) ?? 'the project used last'}`,
              `Status: ${s.enabled ? 'on' : 'off'}`,
              ...(areOff ? [`${SCHEDULES_AND_WATCHERS.whenOff} You turn them on in Settings.`] : []),
              `ID: ${s.id}`,
              '',
              ...s.prompt.split('\n'),
            ],
          };
        }),
      };
    }
    case 'channels': {
      const res = await callAutoEnableRpc<{ profiles?: MessagingChannel[] }>(tui, 'mod-channels', 'channels.listProfiles', {}).catch(otherwise({ profiles: [] }));
      const list = Array.isArray(res?.profiles) ? res.profiles : [];
      const { projects } = tui.client.getState();
      return {
        title: 'Channels',
        emptyMessage: 'No channel is set up yet.',
        ...(list.length > 0 ? { primaryHint: 'project and more' } : {}),
        items: list.map((channel) => channelItem(channel, projects)),
      };
    }
    case 'templates': {
      const res = await callAutoEnableRpc<{ templates?: Array<{ id: string; name: string; variables?: readonly string[] }> }>(tui, 'mod-templates', 'templates.list', {}).catch(otherwise({ templates: [] }));
      const list = Array.isArray(res?.templates) ? res.templates : [];
      return {
        title: 'Templates',
        emptyMessage: 'There are no templates yet.',
        deleteHint: 'delete',
        items: list.map((t) => {
          const vars = Array.isArray(t.variables) ? t.variables : [];
          return {
            id: t.id,
            label: t.name,
            desc: t.id,
            right: vars.length > 0 ? `${vars.length} to fill in` : '',
            status: 'ok' as const,
            detailLines: [
              vars.length > 0 ? `To fill in: ${vars.join(', ')}` : 'There is nothing to fill in.',
              `ID: ${t.id}`,
              '',
              '/templates render <name> [name=value ...] fills it in. Ctrl+D deletes it.',
            ],
          };
        }),
      };
    }
    case 'browser': {
      const res = await callAutoEnableRpc<{ pages?: Array<{ pageId: string; title: string; url: string }> }>(tui, 'mod-browser', 'browser.list', {}).catch(otherwise({ pages: [] }));
      const list = Array.isArray(res?.pages) ? res.pages : [];
      return {
        title: 'Pages in the Browser',
        emptyMessage: 'No page is open. The agent opens them here, and you do with /browser open <address>.',
        deleteHint: 'close it',
        items: list.map((p) => ({
          id: p.pageId,
          label: p.title || p.pageId,
          desc: p.url,
          status: 'ok' as const,
          detailLines: [`Address: ${p.url}`, `ID: ${p.pageId}`, '', 'Press Ctrl+D to close this page.'],
        })),
      };
    }
    case 'ssh': {
      const res = await callAutoEnableRpc<{ hosts?: Array<{ id: string; label: string; username: string; host: string; port: number }> }>(tui, 'mod-ssh', 'ssh.hosts.list', {}).catch(otherwise({ hosts: [] }));
      const list = Array.isArray(res?.hosts) ? res.hosts : [];
      return {
        title: 'SSH Hosts',
        emptyMessage: 'There are no SSH hosts yet.',
        items: list.map((h) => ({
          id: h.id,
          label: h.label || h.id,
          desc: `${h.username}@${h.host}:${h.port}`,
          status: 'ok' as const,
          detailLines: [`Host: ${h.username}@${h.host}:${h.port}`, `ID: ${h.id}`, '', `/ssh exec ${h.id} <command> runs a command there.`],
        })),
      };
    }
    case 'cluster': {
      const res = await callAutoEnableRpc<{ nodes?: Array<{ id: string; label: string; online: boolean; draining: boolean; loadScore: number }> }>(tui, 'mod-cluster', 'cluster.listNodes', {}).catch(otherwise({ nodes: [] }));
      const list = Array.isArray(res?.nodes) ? res.nodes : [];
      return {
        title: 'Cluster',
        emptyMessage: 'No other computer works for this one yet.',
        items: list.map((n) => ({
          id: n.id,
          label: n.label || n.id,
          desc: n.id,
          right: `load ${n.loadScore}`,
          status: n.online ? (n.draining ? ('warn' as const) : ('ok' as const)) : ('off' as const),
          detailLines: [n.online ? (n.draining ? 'Takes no new work' : 'Online') : 'Not heard of lately', `Load: ${n.loadScore}`, `ID: ${n.id}`],
        })),
      };
    }
    case 'worktrees': {
      if (tui.deps.sshActive) {
        return {
          title: 'Git Worktrees',
          emptyMessage: 'The worktrees of this computer cannot be used while GoodVibes works over --ssh.',
          items: [],
        };
      }
      let emptyMessage = 'No Git worktrees found.';
      const res = await tui.client.call<{ worktrees?: Array<{ branch: string; path: string; isMain: boolean }> }>('git.worktree.list', { cwd: sessionFolder(tui) }).catch((err: unknown) => {
        if (!/not a git repository/i.test(err instanceof Error ? err.message : String(err))) return otherwise({ worktrees: [] })(err);
        emptyMessage = 'This folder is not in a Git repository.';
        return { worktrees: [] };
      });
      const list = Array.isArray(res?.worktrees) ? res.worktrees : [];
      return {
        title: 'Git Worktrees',
        emptyMessage,
        deleteHint: 'remove',
        items: list.map((w) => ({
          id: w.path,
          label: `${w.branch}${w.isMain ? ' (main)' : ''}`,
          desc: w.path,
          right: w.isMain ? 'main' : 'linked',
          status: w.isMain ? ('ok' as const) : ('warn' as const),
          detailLines: [`Branch: ${w.branch}`, `Path: ${w.path}`, '', w.isMain ? 'Primary worktree.' : 'Press Ctrl+D to see what is only in it, and to remove it.'],
        })),
      };
    }
    case 'work': {
      const page = await readContractItems(tui, '').catch(otherwise({ items: [], nextCursor: undefined }));
      return {
        title: 'Work Contracts',
        emptyMessage: 'There are no work contracts yet. /work create <title> :: <goal> makes one.',
        primaryHint: 'open it',
        ...page,
      };
    }
    case 'checkpoints': {
      const cps = tui.client.getState().checkpointsBySession[tui.activeSessionId] ?? [];
      return {
        title: 'Checkpoints',
        emptyMessage: 'This chat has no checkpoints yet. In a Git repository GoodVibes keeps one with every message you send, and /checkpoint keeps one now.',
        primaryHint: 'restore',
        items: cps.map((cp) => ({
          id: cp.id,
          label: cp.label || cp.id,
          desc: cp.commitSha.slice(0, 8),
          right: safeFormatIsoTime(cp.createdAt),
          status: 'ok' as const,
          detailLines: [`Commit: ${cp.commitSha}`, `Ref: ${cp.refName}`, `ID: ${cp.id}`, '', 'Press Enter to put the files back as they were then.'],
        })),
      };
    }
  }
}

export async function loadRecentCommits(tui: TuiSessionState): Promise<string[]> {
  if (tui.deps.sshActive || !isOnThisComputer(tui.client)) return [];
  try {
    const cwd = sessionFolder(tui);
    const res = await runContained(['git', 'log', '-n', '5', '--oneline'], {
      cwd,
      workspaceRoot: cwd,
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
  const cwd = sessionFolder(tui);
  const [files, own] = await Promise.all([
    loadChangedFiles((method, params) => tui.client.call(method, params), cwd, scope),
    scope === 'session' ? filesOfSession(tui, cwd) : undefined,
  ]);
  return own ? files.filter((file) => own.has(file.path) || (file.oldPath !== undefined && own.has(file.oldPath))) : files;
}

const EDIT_TOOLS = new Set(['edit', 'write', 'multi_edit', 'undo_edit']);

/** The files that the tools of the open session changed, as paths in its folder. */
async function filesOfSession(tui: TuiSessionState, cwd: string): Promise<Set<string>> {
  const files = new Set<string>();
  const add = (path: string): void => { files.add(relative(cwd, resolve(cwd, path))); };
  const unnamed: Array<{ readonly turnId: string; readonly callIds: string[] }> = [];
  for (const message of tui.client.getState().messagesBySession[tui.activeSessionId] ?? []) {
    for (const tool of message.tools ?? []) {
      if (tool.status === 'error') continue;
      if (tool.output?.kind === 'diff') {
        if (tool.output.path) add(tool.output.path);
        // A change to several files names them in its text.
        else if (message.turnId) {
          const last = unnamed.at(-1);
          // One request takes 64 calls of one turn.
          if (last?.turnId === message.turnId && last.callIds.length < 64) last.callIds.push(tool.callId);
          else unnamed.push({ turnId: message.turnId, callIds: [tool.callId] });
        }
      } else if (!tool.output && EDIT_TOOLS.has(tool.toolName)) {
        // From before the outputs of tools were kept.
        const { arg } = describeTool(tool.toolName, tool.label);
        if (arg) add(arg);
      }
    }
  }
  await Promise.all(unnamed.map(async ({ turnId, callIds }) => {
    const { outputs = [] } = await tui.client.call<{ outputs?: ReadonlyArray<{ readonly text: string }> }>('session.toolOutputs', { sessionId: tui.activeSessionId, turnId, callIds });
    for (const { text } of outputs) for (const line of parseDiffLines(text.split('\n'))) if (line.kind === 'file') add(line.text);
  }));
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

/** Says in the window, when it is still open, and in the status line what became of a key press. */
export function tellOutcome(
  tui: TuiSessionState,
  actions: Pick<TuiSessionActions, 'setTransientStatus'>,
  wm: Extract<ActiveWorkspaceModal, { statusNotice?: string | undefined }>,
  mark: typeof doneNotice,
  text: string,
): void {
  if (tui.activeWorkspaceModal === wm) wm.statusNotice = mark(text);
  actions.setTransientStatus(text);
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

/** The first press asks, the second one confirms. A key that is held down does only the first. */
export function checkOrArmModalConfirm(tui: Pick<TuiSessionState, 'onePress'>, wm: ActiveWorkspaceModal, key: string): boolean {
  const now = Date.now();
  const cur = modalConfirmMap.get(wm);
  if (cur && cur.key === key && now <= cur.expiresAt) {
    modalConfirmMap.delete(wm);
    tui.onePress.spend();
    return true;
  }
  modalConfirmMap.set(wm, { key, expiresAt: now + DESTRUCTIVE_CONFIRM_MS });
  tui.onePress.spend(PRESS_AGAIN_MS);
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
