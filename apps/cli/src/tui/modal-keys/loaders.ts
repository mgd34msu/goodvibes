import { basename, dirname, relative, resolve } from 'node:path';
import { channelKindName, channelListener, contractRounds, isUnknownMethod, listeningText, listTemplates, missingAddress, missingSecretsText, readWholeList, unchangeableReason, whyNotDone, whyNotLoaded, type ChangeableContract, type MessagingChannel } from '@goodvibes/client-runtime';
import {
  DATE_LANGUAGE,
  firstChars,
  hiddenPartLine,
  hookEndText,
  hookText,
  isMcpServerLeaving,
  mayCall,
  MCP_LOOK_EVERY_MS,
  parseDiffLines,
  pastHookRunText,
  SCHEDULES_AND_WATCHERS,
  scheduleTimeText,
  takesTime,
  unrefTimer,
  type CheckpointRecord,
  type ListedHook,
  type McpServerStanding,
  type McpServerVariable,
  type PastHookRun,
  type ProjectRecord,
  type ScheduleList,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { runContained } from '@goodvibes/sandbox';
import type { ResourceInspectorModalKind } from '../../commands.ts';
import { isOnThisComputer } from '../../session-folder.ts';
import { checkpointsOf } from '../../tree-and-checkpoints.ts';
import { isByItself } from '../screen-auto-refresh.ts';
import type { TerminalEvent } from '../compositor.ts';
import type { KeybindingsManager } from '../keybindings.ts';
import {
  filterMcpServers,
  filterProviderModalEntries,
  SETTINGS_TOPICS,
  type ChangesViewScope,
  type McpWorkspaceServerEntry,
  type ResourceInspectorItem,
  type SettingsModalEntry,
  type SettingsTopic,
} from '../modals.ts';
import { loadChangedFiles, type ChangedFiles } from '../git-changes.ts';
import { mcpFormAfter, mcpPlaceAfter, type McpForm } from '../mcp-form.ts';
import { describeTool } from '@goodvibes/client-runtime/tool-call-text';
import type { ListedWorkflow } from '../modals/inspectors.ts';
import { dayOrTime, oneLine } from '../modals/mail.ts';
import { failure, type doneNotice } from '../modals/notice.ts';
import { PRESS_AGAIN_MS } from '../keypress-guard.ts';
import { WORKTREES_OVER_SSH } from '../settings-toggles.ts';
import { sessionFolder, type ActiveWorkspaceModal, type TuiSessionActions, type TuiSessionState } from '../tui-state.ts';

export type ModalKeyEvent = Extract<TerminalEvent, { kind: 'key' }>;
export type ModalNav = ReturnType<KeybindingsManager['translateNavigation']>;

/** How far a key goes through a list: Home and End to its first and last entry, however many there are. */
export function listStep(ev: ModalKeyEvent): number {
  if (ev.name === 'home' || ev.name === 'end') return Number.POSITIVE_INFINITY;
  return ev.name === 'pageup' || ev.name === 'pagedown' ? 5 : 1;
}

function projectName(tui: TuiSessionState, projectId: string | undefined): string | undefined {
  return tui.client.getState().projects.find((p) => p.id === projectId)?.name;
}

/** Who does what a schedule is for, or where that runs. */
function whoOrWhere(tui: TuiSessionState, projectId: string | undefined): { readonly assistant: string } | { readonly place: string } {
  const { assistantProject } = tui.client.getState();
  if (projectId !== undefined && projectId === assistantProject?.id) return { assistant: assistantProject.name };
  return { place: projectId === undefined ? 'the project used last' : projectName(tui, projectId) ?? 'another project' };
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
    return { problem: whyNotDone('The MCP servers could not be loaded', whyNotLoaded(err)) };
  }
}

type McpScreen = Extract<ActiveWorkspaceModal, { kind: 'mcp' }>;

/** One that only goes when its running calls have ended is no longer there for anything else. */
export const mcpServerNamed = ({ servers }: Pick<McpScreen, 'servers'>, id: string | undefined): McpWorkspaceServerEntry | undefined =>
  servers.find((srv) => srv.id === id && !isMcpServerLeaving(srv));

/** The selected server stays selected. When the servers could not be read, those it had stay, and it says so. */
export function showMcpServers(wm: McpScreen, { servers, problem }: McpServersRead): void {
  wm.problem = problem;
  if (!servers) return;
  const selected = filterMcpServers(wm.servers, wm.query)[wm.selectedIndex]?.id;
  wm.servers = servers;
  const shown = filterMcpServers(servers, wm.query);
  const at = shown.findIndex((srv) => srv.id === selected);
  wm.selectedIndex = at === -1 ? Math.max(0, Math.min(wm.selectedIndex, shown.length - 1)) : at;
  if (wm.confirmRemoveId && !mcpServerNamed(wm, wm.confirmRemoveId)) {
    wm.confirmRemoveId = undefined;
    mcpConfirmRemoveExpiresMap.delete(wm);
  }
  // What is being saved can be in the list before the answer is here
  if (!isModalInFlight(wm, 'mcp:save')) showInMcpForm(wm);
}

/** Takes over in the open form what was changed elsewhere. */
export function showInMcpForm(wm: McpScreen): void {
  const { mode, form: before, editing: was } = wm;
  if (mode !== 'form' || !was) return;
  const { form, editing } = mcpFormAfter(before, was, mcpServerNamed(wm, was.id));
  const hiddenLine = ({ target, transport }: McpForm): string | undefined => hiddenPartLine(target, transport === 'stdio');
  if (wm.statusNotice !== undefined && wm.statusNotice === hiddenLine(was.saved)) wm.statusNotice = hiddenLine(form);
  wm.formField = mcpPlaceAfter(before, wm.formField, form);
  wm.form = form;
  wm.editing = editing;
}

/** The windows whose servers are being read, and whether something changed since that began. */
const mcpUnderWay = new WeakMap<ActiveWorkspaceModal, { isDue: boolean }>();

/**
 * Reads the servers again for the window that is open, when they were changed anywhere or stand differently. Once at a
 * time, so that they are also shown while they go on changing.
 */
export async function refreshMcpServers(tui: TuiSessionState, renderNow: () => void): Promise<void> {
  const wm = tui.activeWorkspaceModal;
  if (wm?.kind !== 'mcp' && !(wm?.kind === 'settings' && wm.mcpServerCount !== undefined)) return;
  const running = mcpUnderWay.get(wm);
  if (running) {
    running.isDue = true;
    return;
  }
  const reading = { isDue: true };
  mcpUnderWay.set(wm, reading);
  const { hostGen } = tui;
  const isShown = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm;
  while (reading.isDue && isShown()) {
    reading.isDue = false;
    const { mcpLoadSeq } = tui;
    const read = await readMcpServers(tui);
    if (!isShown()) break;
    if (tui.mcpLoadSeq !== mcpLoadSeq) {
      // It may have been read before what was done here meanwhile
      reading.isDue = true;
      continue;
    }
    if (wm.kind === 'mcp') showMcpServers(wm, read);
    else if (read.servers) showMcpServerCount(wm, read.servers.length);
    renderNow();
  }
  mcpUnderWay.delete(wm);
}

/** The number at the row that opens the MCP servers. */
function showMcpServerCount(wm: Extract<ActiveWorkspaceModal, { kind: 'settings' }>, count: number): void {
  wm.mcpServerCount = count;
  wm.entries = wm.entries.map((entry) => (entry.id === 'open:mcp' ? { ...entry, value: String(count) } : entry));
}

/** An address says nothing when it goes away: the open window looks for it now and then. */
export function keepMcpModalUpToDate(tui: TuiSessionState, wm: McpScreen, renderNow: () => void): void {
  const timer = setInterval(() => {
    if (tui.closed || tui.activeWorkspaceModal !== wm) clearInterval(timer);
    else void refreshMcpServers(tui, renderNow);
  }, MCP_LOOK_EVERY_MS);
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
    leftOutTools: srv.leftOutTools,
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

/** Asks a module, and turns it on first when it is off and a person has opened or chosen something. */
export async function withModule<T>(tui: TuiSessionState, moduleId: string, ask: () => Promise<T>): Promise<T> {
  if (tui.deps.sshActive) {
    throw new Error('This is about the computer here, and with --ssh you work on the other one only');
  }
  const open = tui.activeWorkspaceModal;
  const screen = open?.kind === 'pages' ? open : undefined;
  screen?.asks(moduleId);
  const answer = await ask().catch(async (err: unknown) => {
    if (!isUnknownMethod(err) || isByItself()) throw err;
    await tui.client.call('modules.setEnabled', { moduleId, enabled: true });
    return ask();
  });
  screen?.answeredBy(moduleId);
  return answer;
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
          ...(listener && !channel.listenerBegun && !channel.missingSecrets?.length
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

/** The project the messages of a channel go to, or the assistant once it is set up. */
export function channelProjectText({ projectId }: MessagingChannel, projects: readonly Pick<ProjectRecord, 'id' | 'name'>[], assistant: string | undefined): string {
  if (!projectId) return assistant ?? 'Auto';
  return projects.find(({ id }) => id === projectId)?.name ?? 'project is gone';
}

/** One channel in the list. A narrow window shows only the row, so the code to send and the project are in it too. */
function channelItem(channel: MessagingChannel, projects: readonly ProjectRecord[], assistant: string | undefined): ResourceInspectorItem {
  const { id, kind, label, enabled, projectId, accountRequired } = channel;
  const code = waitingCode(channel);
  const project = channelProjectText(channel, projects, assistant);
  const accountLines = channelAccountLines(channel);
  const missing = missingSecretsText(channel);
  const address = missingAddress(channel);
  const problems = [address?.problem, missing && `${missing}.`, channel.listenProblem, channel.missedProblem].filter((text) => text !== undefined);
  return {
    id,
    label: label || id,
    desc: [channelKindName(kind), ...(code ? [`send ${code}`] : []), project].join(' · '),
    // Two names would leave no room for the label. The code of an account can only arrive in one that is listened to.
    right: (address && 'address missing')
      ?? missingSecretsText({ kind, missingSecrets: channel.missingSecrets?.slice(0, 1) })
      ?? (needsAccount(channel) && !channel.listenProblem ? 'no account' : !enabled ? 'off' : !channelListener(channel) ? 'on' : listeningText(channel)),
    status: problems.length > 0 || needsAccount(channel) ? 'warn' : enabled ? 'ok' : 'off',
    channel,
    detailLines: [
      ...problems,
      ...accountLines,
      ...(problems.length > 0 || accountLines.length > 0 ? [''] : []),
      projectId ? (project === 'project is gone' ? 'Its project is no longer in GoodVibes.' : `Project: ${project}`)
        : assistant ? `Who answers there: ${assistant}` : 'Project: Auto, the one you used last',
      `Service: ${channelKindName(kind)}`,
      `ID: ${id}`,
      ...(enabled ? [] : ['It is turned off.']),
      '',
      `Press Enter to choose ${assistant ? 'who answers' : 'its project'}${accountRequired ? ', add your account' : ''} or send a message.`,
    ],
  };
}

export interface MemoryEntry {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  /** Why the user may want to look at it. */
  readonly toReview?: string | undefined;
}

/** How a text begins, for the row of a list. */
const beginningOf = (text: string): string => oneLine(firstChars(text, 200));

export function memoryItem(m: MemoryEntry): ResourceInspectorItem {
  return {
    id: m.id,
    label: m.title,
    beginning: beginningOf(m.content),
    ...(m.toReview ? { right: 'to review', status: 'warn' as const } : { status: 'ok' as const }),
    detailLines: [
      ...(m.toReview ? [`${m.toReview} Press Ctrl+A when it is right.`, ''] : []),
      m.content, '', `ID: ${m.id}`, 'Press Ctrl+D to delete this memory.',
    ],
  };
}

function contractItem(contract: ChangeableContract): ResourceInspectorItem {
  const { id, title, goal, status, structuredCriteria } = contract;
  return {
    id,
    label: title,
    desc: id,
    right: status,
    contract,
    status: status === 'failed' ? 'warn' : ['running', 'verifying', 'ready to take', 'completed'].includes(status) ? 'ok' : 'off',
    detailLines: [
      `Status: ${status}, ${contractRounds(contract)}`,
      `Goal: ${goal}`,
      '',
      structuredCriteria.length > 0 ? 'Criteria:' : 'No criteria.',
      ...structuredCriteria.map(({ text }) => `- ${text}`),
      '',
      unchangeableReason(contract) ?? 'Press Enter to run or change the contract. A change gives it new rounds.',
      'Press Ctrl+D to delete it.',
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
  readonly isOnlyShown?: boolean | undefined;
  readonly items: ResourceInspectorItem[];
  /** What asks for the items after these. `showContracts` reads them. */
  readonly nextCursor?: string | undefined;
  /** Why it could not be loaded. */
  readonly problem?: string | undefined;
}

/** Stands beside the worktree that can't be removed. */
export const MAIN_WORKTREE = 'main folder';

export async function loadResourceInspector(tui: TuiSessionState, resourceKind: ResourceInspectorModalKind): Promise<ResourceInspectorList> {
  let problem: string | undefined;
  let isOff = false;
  const list = await readResourceInspector(tui, resourceKind, (value) => (err) => {
    problem = whyNotLoaded(err);
    // A person who opens the list has its module switched on.
    isOff = isUnknownMethod(err) && isByItself();
    return value;
  });
  if (isOff) return { ...list, items: [], subtitle: 'switched off', emptyMessage: `${problem} Ctrl+R switches it on.` };
  return problem === undefined ? list : { ...list, problem, subtitle: 'not loaded', emptyMessage: whyNotDone('This list could not be loaded', problem) };
}

async function readResourceInspector(
  tui: TuiSessionState,
  resourceKind: ResourceInspectorModalKind,
  /** What a list goes on with when it could not be loaded. */
  otherwise: <T>(value: T) => (err: unknown) => T,
): Promise<ResourceInspectorList> {
  const mayChange = tui.client.getState().rights === undefined;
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
        emptyMessage: 'There are no memories yet.',
        deleteHint: 'delete',
        // Those to look at come first
        items: [...list.filter(({ toReview }) => toReview), ...list.filter(({ toReview }) => !toReview)].map(memoryItem),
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
        emptyMessage: 'There are no entries yet.',
        deleteHint: 'delete',
        items: list.map((n) => ({
          id: n.id,
          label: n.title,
          beginning: beginningOf(n.body),
          right: `version ${n.revision}`,
          status: 'ok' as const,
          detailLines: [
            ...(n.body ? [n.body, ''] : []),
            ...(n.aliases?.length ? [`Also called ${n.aliases.join(', ')}`] : []),
            ...(n.links ?? []).map(({ title, relation, direction }) => (direction === 'outgoing' ? `${relation.replaceAll('_', ' ')} ${title}` : `${title} ${relation.replaceAll('_', ' ')} this`)),
            `${n.revision > 1 ? `Version ${n.revision}, changed` : 'Saved'} ${new Date(n.updatedAt).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' })}${n.writtenBy && n.writtenBy !== 'owner' ? ` by ${n.writtenBy}` : ''}`,
            ...(n.sourceUri ? [`From ${n.sourceUri}`] : []),
            `ID: ${n.id}`,
            'Press Ctrl+D to delete this entry.',
          ],
        })),
      };
    }
    case 'skills': {
      const project = projectFolder(tui);
      interface SkillList {
        skills?: Array<{
          id: string;
          project?: string;
          name: string;
          description: string;
          enabled?: boolean;
          reviewState?: 'draft' | 'approved' | 'rejected';
          path: string;
          sourceTier?: string;
          problem?: string;
        }>;
        leftOut?: ReadonlyArray<{ path: string; why: string }>;
      }
      const res = await callAutoEnableRpc<SkillList>(tui, 'mod-skills', 'skills.list', { project }).catch(otherwise<SkillList>({ skills: [] }));
      // Files come and go without a word. What is known shows at once, and `followList` shows what is found now.
      void callAutoEnableRpc(tui, 'mod-skills', 'skills.discover', { projectRoot: project }).catch(() => {});
      const list = Array.isArray(res?.skills) ? res.skills : [];
      const notUsed = (res?.leftOut ?? []).map(({ path, why }): ResourceInspectorItem => ({
        id: `not-used:${path}`,
        isNote: true,
        label: basename(path) === 'SKILL.md' ? `${basename(dirname(path))}/SKILL.md` : basename(path),
        right: 'not used',
        status: 'warn',
        detailLines: [path, '', why],
      }));
      return {
        title: 'Skills',
        emptyMessage: 'There are no skills yet. A skill is a folder with a file named SKILL.md.',
        primaryHint: 'read',
        items: [...list.map((s) => {
          const reviewState = s.reviewState ?? 'approved';
          const enabled = s.enabled !== false;
          const itemStatus: 'ok' | 'off' | 'warn' = !enabled
            ? 'off'
            : reviewState === 'approved'
              ? 'ok'
              : 'warn';
          const where = s.project ? 'this project' : 'all projects';
          const file = s.sourceTier === 'db' ? undefined : s.path;
          return {
            id: s.id,
            project: s.project ?? '',
            file,
            label: s.name,
            desc: `for ${where}`,
            right: enabled ? reviewState : `${reviewState}, off`,
            status: itemStatus,
            detailLines: [
              s.description || 'It has no description.',
              '',
              ...(s.problem ? [s.problem, ''] : []),
              `ID: ${s.id}`,
              ...(file ? [`File: ${file}`] : []),
              `Status: ${reviewState}, ${enabled ? 'on' : 'off'}`,
              `Enter: read · Ctrl+T: turn on or off · Ctrl+A: approve · Ctrl+X: reject${file ? '' : ' · Ctrl+D: delete'}`,
            ],
          };
        }), ...notUsed],
      };
    }
    case 'hooks': {
      const [{ rules }, { traces }] = await Promise.all([
        callAutoEnableRpc<{ rules: ListedHook[] }>(tui, 'mod-hooks', 'hooks.list', {}).catch(otherwise({ rules: [] })),
        callAutoEnableRpc<{ traces: PastHookRun[] }>(tui, 'mod-hooks', 'hooks.traces', { limit: 500 }).catch(() => ({ traces: [] })),
      ]);
      const runsOf = (id: string): string[] => traces.filter(({ ruleId }) => ruleId === id).slice(0, 20).map((run) =>
        `${new Date(run.createdAt).toLocaleString(DATE_LANGUAGE)} · ${pastHookRunText(run)}${run.detail ? ` · ${oneLine(run.detail)}` : ''}`);
      return {
        title: 'Hooks',
        emptyMessage: 'There are no hooks yet.',
        primaryHint: 'when it ends and more',
        deleteHint: 'remove',
        items: rules.map((h) => ({
          id: h.id,
          label: h.name,
          desc: hookText(h),
          status: 'ok' as const,
          hook: h,
          detailLines: [
            `Message: ${h.message}`,
            ...(h.command ? [`Command: ${h.command}`] : []),
            ...(h.url ? [`Address: ${h.url}`] : []),
            ...(takesTime(h) ? [`It ${hookEndText(h.timeout)}`] : []),
            `ID: ${h.id}`,
            '',
            'Press Ctrl+D to remove this hook.',
            '',
            ...(runsOf(h.id).length > 0 ? ['Last runs:', ...runsOf(h.id)] : ['It has not run yet.']),
          ],
        })),
      };
    }
    case 'workflows': {
      const res = await callAutoEnableRpc<{ workflows?: ListedWorkflow[] }>(tui, 'mod-workflows', 'workflows.list', {}).catch(otherwise({ workflows: [] }));
      const list = Array.isArray(res?.workflows) ? res.workflows : [];
      return {
        title: 'Workflows',
        emptyMessage: 'There are no workflows yet.',
        primaryHint: mayCall(tui.client.getState().rights, 'workflows.start') ? 'run, steps and history' : 'steps and history',
        ...(mayChange ? { deleteHint: 'delete' } : { isOnlyShown: true }),
        items: list.map((w) => ({
          id: w.id,
          label: w.name,
          desc: w.id,
          right: projectName(tui, w.projectId) ?? 'this project',
          status: 'ok' as const,
          workflow: w,
          detailLines: [
            `Short name: ${w.id}`,
            `Runs in: ${projectName(tui, w.projectId) ?? 'the project you start it from'}`,
            '',
            ...w.steps.map(({ name }, at) => `${at + 1}. ${name}`),
          ],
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
        ...(mayChange ? { deleteHint: 'delete' } : { isOnlyShown: true }),
        items: list.map((s) => {
          const when = scheduleTimeText(s, res?.defaultTimeZone);
          const by = whoOrWhere(tui, s.projectId);
          return {
            id: s.id,
            label: s.name,
            desc: `${when} · ${'assistant' in by ? `${by.assistant} does it` : by.place}`,
            right: s.enabled ? 'on' : 'off',
            status: s.enabled ? ('ok' as const) : ('off' as const),
            schedule: s,
            detailLines: [
              `When: ${when}`,
              'assistant' in by ? `Who does it: ${by.assistant}` : `Runs in: ${by.place}`,
              `Status: ${s.enabled ? 'on' : 'off'}`,
              ...(areOff ? [`${SCHEDULES_AND_WATCHERS.whenOff}${mayChange ? ' You turn them on in Settings.' : ''}`] : []),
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
        ...(list.length > 0 ? { primaryHint: tui.assistant.inChannels ? 'who answers and more' : 'project and more' } : {}),
        items: list.map((channel) => channelItem(channel, projects, tui.assistant.inChannels)),
      };
    }
    case 'templates': {
      const templates = await listTemplates((method, params) => callAutoEnableRpc(tui, 'mod-templates', method, params)).catch(otherwise([]));
      return {
        title: 'Templates',
        emptyMessage: 'There are no templates yet.',
        primaryHint: 'use or change it',
        deleteHint: 'delete',
        items: templates.map((template) => {
          const { id, name, body, variables, projectId } = template;
          return {
            id,
            label: name,
            desc: projectId ? projectName(tui, projectId) ?? 'another project' : 'all projects',
            right: variables.length > 0 ? `${variables.length} to fill in` : '',
            status: 'ok' as const,
            template,
            detailLines: [
              variables.length > 0 ? `To fill in: ${variables.join(', ')}` : 'There is nothing to fill in.',
              `ID: ${id}`,
              '',
              ...body.split('\n'),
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
        emptyMessage: 'No page is open. The agent opens them here, and so can you.',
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
    case 'worktrees': {
      if (tui.deps.sshActive) {
        return {
          title: 'Git Worktrees',
          emptyMessage: WORKTREES_OVER_SSH,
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
        ...(mayChange ? { deleteHint: 'remove' } : { isOnlyShown: true }),
        items: list.map((w) => ({
          id: w.path,
          label: w.branch,
          desc: w.path,
          ...(w.isMain ? { right: MAIN_WORKTREE } : {}),
          status: 'ok' as const,
          detailLines: [
            w.isMain ? 'This is the main folder of the project.' : `Folder: ${w.path}`,
            ...(mayChange && !w.isMain ? ['Press Ctrl+D to see what is only in it, and to remove it.'] : []),
          ],
        })),
      };
    }
    case 'work': {
      const page = await readContractItems(tui, '').catch(otherwise({ items: [], nextCursor: undefined }));
      return {
        title: 'Work Contracts',
        emptyMessage: 'There are no work contracts yet.',
        primaryHint: 'open it',
        deleteHint: 'delete',
        ...page,
      };
    }
    case 'checkpoints': {
      const cps = await checkpointsOf(tui.client, tui.activeSessionId).catch(otherwise<readonly CheckpointRecord[]>([]));
      return {
        title: 'Checkpoints',
        emptyMessage: 'This chat has no checkpoints. In a Git repository GoodVibes keeps one with every message you send.',
        ...(mayChange ? { primaryHint: 'go back to it' } : {}),
        ...(mayCall(tui.client.getState().rights, 'git.checkpoint.create') ? {} : { isOnlyShown: true }),
        items: cps.map((cp) => ({
          id: cp.id,
          label: cp.label || cp.id,
          desc: cp.commitSha.slice(0, 8),
          right: dayOrTime(cp.createdAt),
          status: 'ok' as const,
          detailLines: [
            ...(cp.repoPath ? [`Folder: ${cp.repoPath}`] : []),
            `Commit: ${cp.commitSha}`, `ID: ${cp.id}`,
            ...(mayChange ? ['', 'Press Enter to put the files back as they were then. The chat goes back too, without the messages from after it. How the files are now is kept as a checkpoint of its own.'] : []),
          ],
        })),
      };
    }
  }
}

/** Undefined when it can't be known here. */
export async function loadRecentCommits(tui: TuiSessionState): Promise<readonly string[] | undefined> {
  if (tui.deps.sshActive || !isOnThisComputer(tui.client)) return undefined;
  try {
    const cwd = sessionFolder(tui);
    // Git would check signatures with the program that the settings of the project name.
    const res = await runContained(['git', 'log', '-n', '5', '--oneline', '--no-show-signature'], {
      cwd,
      workspaceRoot: cwd,
      maxOutputBytes: 16 * 1024,
      useBubblewrap: false,
    });
    if (res.exitCode === 0) return res.stdout.split('\n').filter(Boolean);
    // Without a commit, Git ends with this.
    return res.exitCode === 128 ? [] : undefined;
  } catch {
    return undefined;
  }
}

export async function loadChangesModalFiles(tui: TuiSessionState, scope: ChangesViewScope): Promise<ChangedFiles> {
  const cwd = sessionFolder(tui);
  const [{ files, isClean }, own] = await Promise.all([
    loadChangedFiles((method, params) => tui.client.call(method, params), cwd, scope),
    scope === 'session' ? filesOfSession(tui, cwd) : undefined,
  ]);
  return { files: own ? files.filter((file) => own.has(file.path) || (file.oldPath !== undefined && own.has(file.oldPath))) : files, isClean };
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

/** The same for a call that ended with an error. */
export function tellFailure(
  tui: TuiSessionState,
  actions: Pick<TuiSessionActions, 'setTransientStatus'>,
  wm: Extract<ActiveWorkspaceModal, { statusNotice?: string | undefined }>,
  what: string,
  err: unknown,
): void {
  if (tui.activeWorkspaceModal === wm) wm.statusNotice = failure(err, what);
  actions.setTransientStatus(whyNotDone(what, err));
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
