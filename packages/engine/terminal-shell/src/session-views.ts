/**
 * session-views.ts, agents and background processes opened full screen.
 *
 * Owns the view state (core/session-focus.ts: which session shows, its
 * parent chain, the chips, the ctrl+x confirm), polls background process
 * output into timestamped lines (core/process-output-log.ts), and hands the
 * frame what changes inside a view:
 *
 *   header    the breadcrumb (main › engineer, the agent in its lane color)
 *             and that session's right side (its model; pid · uptime · port)
 *   chips     one row under the header listing every session, when there is
 *             more than one
 *   body      the agent's transcript as a lane graph, or the process output,
 *             with a thin bar in the session's color (dimmed) down column 0
 *   footer    the composer's bar and placeholder, the status line's keys
 *             (what the next Esc does first), and main kept in sight
 *
 * Main keeps running underneath all of it: a view never interrupts main, and
 * leaving one never stops what it shows. Stopping is ctrl+x twice.
 */
import { BeadContentCache } from './bead-content-cache.js';
import { MessageLineCache } from './conversation-line-cache.js';
import type { BlockMeta } from './work-tree-types.js';
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import type { Line } from '@goodvibes/engine/platform/platform/types';
import type { ContractRunner, ContractView } from '@goodvibes/engine/platform/platform/contract';
import { contractIsActive } from './work-tree-contract.js';
import {
    resolveDaemonContractChildren,
    resolveDaemonContractView,
    type AgentLaneInfo,
} from './work-tree-sources.js';
import type { SessionContractViews } from './work-tree-wiring.js';
import type { ConversationMessageSnapshot } from '@goodvibes/engine/platform/platform/core';
import type {
    AgentManager,
    DelegatedWorkActivityEntry,
    DelegatedWorkChildSummary,
    ProcessManager,
} from '@goodvibes/engine/platform/platform/tools';
import type { DaemonVerbCaller } from '@goodvibes/engine/platform/platform/runtime/client';
import type { ProcessNode, SteerResult } from '@goodvibes/engine/platform/platform/runtime/fleet';
import type { TerminalConversationManager } from './terminal-conversation.js';
import { SessionFocus, sameTarget, type SessionMark, type SessionTarget } from './session-focus.js';
import { ProcessOutputLog } from './process-output-log.js';
import type { createAgentViewRenderer } from './agent-view-render.js';
import type { ConversationRenderContext } from './conversation-render-context.js';
import type { HeaderView } from './renderer/header-line.js';
import { renderSessionChips, type SessionChip } from './renderer/session-chips.js';
import { processMatches, processMaxScroll, processRows, renderProcessView, type ProcessRow } from './renderer/process-view.js';
import { laneColor } from './renderer/lane-graph-paint.js';
import type { ShellFooterView } from './shell-footer-view.js';
import type { SessionViewControls } from './session-view-input.js';
import { activeTokens } from './renderer/theme.js';
import { formatElapsed, formatUsd } from './format.js';
import { interpolateColor, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { copyToClipboard } from './clipboard.js';
export interface SessionViewsDeps {
    readonly conversation: Pick<TerminalConversationManager, 'laneColorOf' | 'getWorkTreeSources' | 'getTreeGlyphSet'>;
    readonly agentManager: Pick<AgentManager, 'list' | 'getStatus' | 'getConversationSnapshot'>;
    readonly processManager: Pick<ProcessManager, 'list' | 'getStatus' | 'stop'>;
    readonly fleetNodes: () => readonly ProcessNode[];
    readonly steer: (agentId: string, text: string) => SteerResult | Promise<SteerResult>;
    /** Stop an agent and the agents it started. */
    readonly killAgent: (agentId: string) => readonly string[] | Promise<readonly string[]>;
    /** Owner views stop/reply through the contract runner, never by killing a synthetic owner agent. */
    readonly contractRunner?: Pick<ContractRunner, 'cancel' | 'reply'> | undefined;
    /** The session's cached contract snapshot; an owner record resolves the contract it names here. */
    readonly contracts?: Pick<SessionContractViews, 'byId'> | undefined;
    readonly mainBusy: () => boolean;
    /** The model main is serving (an agent with no model of its own runs on it). */
    readonly mainModel: () => string;
    /** The composer's text right now (the view's Esc hint depends on it). */
    readonly promptText: () => string;
    /** The keys bound to next-session / previous-session, drawn at the end of the session row. */
    readonly sessionKeys?: (() => { readonly next: string; readonly previous: string }) | undefined;
    readonly requestRender: () => void;
    readonly now?: (() => number) | undefined;
    /** Process output poll interval (ms); 0 disables the timer (tests poll by hand). */
    readonly pollMs?: number | undefined;
    /** Returns false when the text could not be sent; no return value counts as sent. */
    readonly copy?: ((text: string) => boolean | void) | undefined;
}
/** What the frame draws while a view is open. */
export interface SessionViewFrame {
    readonly header: Line;
    readonly body: (height: number) => Line[];
    readonly footer: ShellFooterView;
}
const NOTICE_MS = 4000;
const STEER_FORGET_MS = 10 * 60000;
const MAX_RECENT_DAEMON_CHILDREN = 32;
const MAX_DAEMON_ACTIVITY_FEED = 40;
const TERMINAL_DAEMON_STATES: ReadonlySet<string> = new Set([
    'done', 'completed', 'passed', 'failed', 'killed', 'cancelled', 'stopped', 'interrupted',
]);
const WAITING_DAEMON_STATES: ReadonlySet<string> = new Set([
    'awaiting-approval', 'awaiting-owner', 'needs-you', 'plan-waiting', 'queued', 'paused', 'pending',
]);
// The input area says only what the input area is; the keys are the status line's.
const NO_STDIN_REASON = 'No input here: GoodVibes cannot write to this process\'s stdin';
const DELEGATED_SUMMARY_NO_INPUT_REASON = 'No direct input on contract summary — switch to a running agent tab (ctrl+g n) to steer it.';
const DELEGATED_WAITING_IN_WORK_REASON = 'Waiting on you in Work — open Ctrl+G then m → Work and agents to answer or approve.';
type AgentRecord = NonNullable<ReturnType<AgentManager['getStatus']>>;
interface ResolvedDaemonChild {
    readonly id: string;
    readonly name: string;
    readonly label: string;
    readonly parentLocalAgentId: string | null;
    readonly contractId?: string | undefined;
    readonly model?: string | undefined;
    readonly state: string;
    readonly running: boolean;
    readonly task: string;
    readonly startedAt?: number | undefined;
    readonly completedAt?: number | undefined;
    readonly elapsedMs?: number | undefined;
    readonly costUsd?: number | undefined;
    readonly costEstimated?: boolean | undefined;
    readonly node?: ProcessNode | undefined;
    readonly summary?: DelegatedWorkChildSummary | undefined;
}
function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
    return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<T>).then === 'function';
}
function recordObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function isDaemonChildRunning(state: string): boolean {
    return !TERMINAL_DAEMON_STATES.has(state) && state !== 'idle';
}
function daemonChildMark(state: string): SessionMark {
    if (state === 'done' || state === 'completed' || state === 'passed')
        return 'ok';
    if (state === 'failed')
        return 'err';
    if (state === 'killed' || state === 'cancelled' || state === 'stopped' || state === 'interrupted')
        return 'cancel';
    if (WAITING_DAEMON_STATES.has(state))
        return 'wait';
    return 'run';
}
function daemonChildLaneStatus(state: string): AgentLaneInfo['status'] {
    if (state === 'done' || state === 'completed' || state === 'passed')
        return 'completed';
    if (state === 'failed')
        return 'failed';
    if (state === 'killed' || state === 'cancelled' || state === 'stopped' || state === 'interrupted')
        return 'cancelled';
    if (state === 'queued' || state === 'pending' || state === 'paused')
        return 'pending';
    return 'running';
}
function extractContractIdFromNode(node: ProcessNode): string | undefined {
    const raw = recordObject(node.raw);
    if (typeof raw?.['contractId'] === 'string' && raw['contractId'].trim())
        return raw['contractId'].trim();
    const parent = node.parentId;
    if (!parent)
        return undefined;
    if (parent.startsWith('contract:'))
        return parent.slice('contract:'.length) || undefined;
    if (parent.startsWith('unit:')) {
        const rest = parent.slice('unit:'.length);
        const sep = rest.indexOf(':');
        return sep > 0 ? rest.slice(0, sep) : rest || undefined;
    }
    if (parent.startsWith('group:')) {
        const rest = parent.slice('group:'.length);
        const sep = rest.indexOf(':');
        return sep > 0 ? rest.slice(0, sep) : rest || undefined;
    }
    return undefined;
}
function conciseDaemonChildLabel(id: string, label: string | undefined, role: string | undefined, raw: Record<string, unknown> | undefined): string {
    const rawRole = (
        role
        || (typeof raw?.['template'] === 'string' ? raw['template'] : '')
        || (typeof raw?.['contractRole'] === 'string' ? raw['contractRole'] : '')
    ).replace(/\s+/g, ' ').trim();
    const rawLabel = (label ?? '').replace(/\s+/g, ' ').trim();
    if (rawRole === 'planner' || rawLabel.toLowerCase() === 'planner')
        return rawLabel && rawLabel.toLowerCase() !== 'planner' && rawLabel !== id && rawLabel.length <= 20
            ? `planner · ${rawLabel}`
            : 'planner';
    if (rawLabel && rawRole) {
        const lowLabel = rawLabel.toLowerCase();
        const lowRole = rawRole.toLowerCase();
        if (lowLabel === lowRole || lowLabel.startsWith(lowRole) || rawRole === 'unit')
            return rawLabel;
        if (rawLabel !== id && rawLabel.length <= 18)
            return `${rawRole} · ${rawLabel}`;
        return rawLabel;
    }
    return rawLabel || rawRole || id;
}

/**
 * Shared local-sync / daemon-async fleet steer & stop dispatcher for both terminal products.
 * Local agents use the fast synchronous path; remote daemon children invoke `fleet.steer`
 * (`fleet.observed.steer` for observed-external nodes) and `fleet.stop`.
 */
export function createDaemonFleetActions(deps: {
    readonly hasLocalAgent: (id: string) => boolean;
    readonly hasLocalNode?: ((id: string) => boolean) | undefined;
    readonly localSteer: (id: string, text: string) => SteerResult;
    readonly localKill: (id: string, opts?: { readonly cascade?: boolean | undefined }) => readonly string[];
    readonly fleetNodes: () => readonly ProcessNode[];
    readonly daemonVerbs: Pick<DaemonVerbCaller, 'probe' | 'invoke'>;
}): {
    readonly steer: (id: string, text: string) => SteerResult | Promise<SteerResult>;
    readonly kill: (id: string, opts?: { readonly cascade?: boolean | undefined }) => readonly string[] | Promise<readonly string[]>;
} {
    const isLocalNode = (id: string): boolean => deps.hasLocalAgent(id) || deps.hasLocalNode?.(id) === true;
    return {
        steer(id, text) {
            if (isLocalNode(id))
                return deps.localSteer(id, text);
            const node = deps.fleetNodes().find((n) => n.id === id);
            const reach = deps.daemonVerbs.probe();
            if (!reach.available)
                return Promise.resolve({ queued: false, reason: reach.reason });
            if (node?.kind === 'observed-external') {
                return deps.daemonVerbs.invoke<SteerResult>('fleet.observed.steer', { id, text, submit: true })
                    .catch((error: unknown) => ({ queued: false, reason: summarizeError(error) }));
            }
            return deps.daemonVerbs.invoke<SteerResult>('fleet.steer', { id, text })
                .catch((error: unknown) => ({ queued: false, reason: summarizeError(error) }));
        },
        kill(id, opts = { cascade: true }) {
            const localStopped = deps.localKill(id, opts);
            if (localStopped.length > 0 || isLocalNode(id))
                return localStopped;
            const reach = deps.daemonVerbs.probe();
            if (!reach.available)
                return Promise.resolve([]);
            return deps.daemonVerbs.invoke<{ readonly affected?: readonly string[] | undefined }>('fleet.stop', {
                id,
                cascade: opts.cascade ?? true,
            }).then(
                (result) => Array.isArray(result?.affected) ? result.affected : [id],
                () => [],
            );
        },
    };
}
function agentMark(status: AgentRecord['status']): SessionMark {
    switch (status) {
        case 'running': return 'run';
        case 'pending': return 'wait';
        case 'completed': return 'ok';
        case 'failed': return 'err';
        case 'cancelled': return 'cancel';
    }
}
/** A process's mark from whether it ended (never parsed from the status text: a timeout or a kill does not read "done"). */
function processMark(p: Pick<NonNullable<ReturnType<ProcessManager['getStatus']>>, 'done' | 'exitCode' | 'signal' | 'timedOut'>): SessionMark {
    if (!p.done)
        return 'run';
    return p.exitCode === 0 && !p.signal && !p.timedOut ? 'ok' : 'err';
}
function shortCommand(cmd: string): string {
    const one = cmd.replace(/\s+/g, ' ').trim();
    return one.length > 28 ? `${one.slice(0, 27)}…` : one;
}
export interface SessionViewsPresentation {
    readonly renderHeader: (width: number, model: string, title?: string | undefined, version?: string | undefined, view?: HeaderView | undefined) => Line[];
    readonly renderAgentView: ReturnType<typeof createAgentViewRenderer>;
    readonly createLineCache: () => Pick<MessageLineCache<ConversationRenderContext>, 'renderInto' | 'clear'>;
    /** TUI work-tree snapshots can include live hosted messages. */
    readonly preferSourceMessages: boolean;
    /** The Agent's owner controls resolve the contract an owner record names before the owner-agent lookup. */
    readonly preferRunnerContract: boolean;
}
export class SessionViews implements SessionViewControls {
    readonly focus: SessionFocus;
    readonly log: ProcessOutputLog;
    private scrollBy = new Map<string, number>();
    /** The most each view could scroll at its last frame. */
    private maxScrollBy = new Map<string, number>();
    private readonly collapse = new Map<string, Map<string, boolean>>();
    private readonly pendingOwnerReplies = new Set<string>();
    private readonly steers: Array<{
        readonly agentId: string;
        readonly text: string;
        readonly at: number;
    }> = [];
    private notice: {
        readonly text: string;
        readonly tone: 'error' | 'info';
        readonly until: number;
    } | null = null;
    private search: {
        query: string;
        editing: boolean;
        current: number;
    } | null = null;
    private rowsCache: {
        key: string;
        rows: ProcessRow[];
    } | null = null;
    private readonly contractCaches = new Map<string, BeadContentCache>();
    private readonly agentCaches = new Map<string, Pick<MessageLineCache<ConversationRenderContext>, 'renderInto' | 'clear'>>();
    private readonly recentDaemonChildren = new Map<string, ResolvedDaemonChild>();
    private readonly daemonActivityFeed = new Map<string, DelegatedWorkActivityEntry[]>();
    private readonly endedDaemonSeen = new Set<string>();
    private headerTargets: Array<{
        start: number;
        end: number;
        target: SessionTarget;
    }> = [];
    private chipTargets: Array<{
        start: number;
        end: number;
        target: SessionTarget;
    }> = [];
    private pointerDown: {
        row: number;
        col: number;
    } | null = null;
    private shownBlocks: readonly BlockMeta[] = [];
    private bodyStart = 0;
    private bodyEnd = 0;
    private bodyPad = 0;
    private bodyOffset = 0;
    private lastPage = 10;
    private timer: ReturnType<typeof setInterval> | null = null;
    private readonly pollMs: number;
    private disposed = false;
    constructor(private readonly deps: SessionViewsDeps, private readonly presentation: SessionViewsPresentation) {
        this.log = new ProcessOutputLog(() => { this.rowsCache = null; if (this.kind === 'process')
            deps.requestRender(); });
        const agentName = (r: AgentRecord): string => (r.contractRole === 'owner' || this.contractOf(r.id) ? 'Contract' : r.template || 'agent');
        const mark = (r: AgentRecord): SessionMark => {
            const contract = this.contractOf(r.id);
            if (!contract)
                return agentMark(r.status);
            return contract.status === 'passed' ? 'ok' : contract.status === 'failed' ? 'err' : contract.status === 'cancelled' ? 'cancel' : contract.status === 'awaiting-owner' || contract.status === 'queued' ? 'wait' : 'run';
        };
        this.focus = new SessionFocus({
            liveAgents: () => {
                const localActive = deps.agentManager.list()
                    .filter((a) => { const contract = this.contractOf(a.id); return contract ? contractIsActive(contract) : a.status === 'running' || a.status === 'pending'; });
                const localActiveIds = new Set(localActive.map((a) => a.id));
                const liveChildren = this.listLiveDaemonChildren()
                    .filter((c) => !localActiveIds.has(c.id))
                    .slice()
                    .sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || a.id.localeCompare(b.id));
                const emittedChildren = new Set<string>();
                const ordered: Array<{ readonly id: string; readonly name: string; readonly mark: SessionMark }> = [];
                for (const a of localActive) {
                    const childrenOfA = liveChildren.filter((child) => child.parentLocalAgentId === a.id);
                    if (!this.isSuppressedDelegatedWrapper(a, childrenOfA))
                        ordered.push({ id: a.id, name: agentName(a), mark: mark(a) });
                    for (const child of childrenOfA) {
                        emittedChildren.add(child.id);
                        ordered.push({ id: child.id, name: child.name, mark: daemonChildMark(child.state) });
                    }
                }
                for (const child of liveChildren) {
                    if (!emittedChildren.has(child.id))
                        ordered.push({ id: child.id, name: child.name, mark: daemonChildMark(child.state) });
                }
                return ordered;
            },
            liveProcesses: () => deps.processManager.list()
                .filter((p) => deps.processManager.getStatus(p.id)?.done === false)
                .map((p) => ({ id: p.id, name: shortCommand(p.cmd), mark: 'run' as const })),
            agent: (id) => {
                const r = deps.agentManager.getStatus(id);
                if (r)
                    return { name: agentName(r), mark: mark(r) };
                const child = this.resolveDaemonChild(id);
                return child ? { name: child.name, mark: daemonChildMark(child.state) } : null;
            },
            process: (id) => {
                const p = deps.processManager.list().find((e) => e.id === id);
                const record = p ? deps.processManager.getStatus(p.id) : null;
                return p && record ? { name: shortCommand(p.cmd), mark: processMark(record) } : null;
            },
            parentAgent: (id) => {
                const parent = deps.fleetNodes().find((n) => n.id === id)?.parentId;
                if (parent) {
                    const parentLocal = deps.agentManager.getStatus(parent);
                    if (parentLocal) {
                        if (this.isSuppressedDelegatedWrapper(parentLocal, this.listLiveDaemonChildren()))
                            return null;
                        return parent;
                    }
                    if (this.resolveDaemonChild(parent))
                        return parent;
                }
                const child = this.resolveDaemonChild(id);
                if (child?.parentLocalAgentId) {
                    const parentLocal = deps.agentManager.getStatus(child.parentLocalAgentId);
                    if (parentLocal && !this.isSuppressedDelegatedWrapper(parentLocal, this.listLiveDaemonChildren()))
                        return child.parentLocalAgentId;
                }
                return null;
            },
            mainBusy: deps.mainBusy,
            ...(deps.now === undefined ? {} : { now: deps.now }),
        });
        this.pollMs = deps.pollMs ?? 500;
        this.focus.onChange(() => {
            this.search = null;
            this.shownBlocks = [];
            this.armPollTimerIfNeeded();
        });
        this.armPollTimerIfNeeded();
    }
    private hasActivePollWork(): boolean {
        if (this.active)
            return true;
        if (this.deps.processManager.list().some((p) => this.deps.processManager.getStatus(p.id)?.done === false))
            return true;
        if (this.deps.agentManager.list().some((a) => {
            const contract = this.contractOf(a.id);
            return contract ? contractIsActive(contract) : a.status === 'running' || a.status === 'pending';
        }))
            return true;
        return this.listLiveDaemonChildren().length > 0;
    }
    private disarmPollTimer(): void {
        if (this.timer)
            clearInterval(this.timer);
        this.timer = null;
    }
    private armPollTimerIfNeeded(): void {
        if (this.disposed || this.pollMs <= 0 || this.timer !== null)
            return;
        if (!this.hasActivePollWork())
            return;
        this.timer = setInterval(() => {
            const ended = this.noteEnded();
            // New output repaints the process view; a process ending repaints
            // wherever you are, since the chips and the status line count it.
            if ((this.poll() && this.kind === 'process') || ended)
                this.deps.requestRender();
            if (!this.hasActivePollWork())
                this.disarmPollTimer();
        }, this.pollMs);
        (this.timer as {
            unref?: (() => void) | undefined;
        }).unref?.();
    }
    dispose(): void {
        this.disposed = true;
        this.disarmPollTimer();
        void this.log.dispose();
        for (const cache of this.agentCaches.values())
            cache.clear();
        this.agentCaches.clear();
        this.contractCaches.clear();
    }
    private now(): number { return this.deps.now?.() ?? Date.now(); }
    private readonly endedSeen = new Set<string>();
    private isWaitingOnOwner(record: AgentRecord, contract: ContractView | undefined): boolean {
        const runState = record.delegatedRun?.state;
        if (runState === 'needs-you' || runState === 'plan-waiting')
            return true;
        return Boolean(contract?.escalations.some((entry) => entry.resolvedAt === undefined));
    }
    private canReplyLocallyToOwner(record: AgentRecord, contract: ContractView | undefined): boolean {
        if (!this.isWaitingOnOwner(record, contract) || !contract || !this.deps.contractRunner)
            return false;
        return contract.escalations.some((entry) => entry.resolvedAt === undefined);
    }
    private delegatedNoInputReason(record: AgentRecord, contract: ContractView | undefined): string | undefined {
        if (record.delegatedWorkId === undefined)
            return undefined;
        if (this.canReplyLocallyToOwner(record, contract))
            return undefined;
        if (this.isWaitingOnOwner(record, contract))
            return DELEGATED_WAITING_IN_WORK_REASON;
        return DELEGATED_SUMMARY_NO_INPUT_REASON;
    }
    private isSuppressedDelegatedWrapper(record: AgentRecord, liveChildren: readonly ResolvedDaemonChild[]): boolean {
        if (record.delegatedWorkId === undefined)
            return false;
        const contract = this.contractOf(record.id);
        if (this.isWaitingOnOwner(record, contract))
            return false;
        return liveChildren.some((child) => child.parentLocalAgentId === record.id);
    }
    private isKnownAgent(id: string): boolean {
        return Boolean(this.deps.agentManager.getStatus(id) || this.recentDaemonChildren.has(id) || this.resolveDaemonChild(id));
    }
    private recordDaemonActivity(agentId: string, entries: readonly DelegatedWorkActivityEntry[] | undefined, node: ProcessNode | undefined): void {
        let feed = this.daemonActivityFeed.get(agentId);
        const append = (entry: DelegatedWorkActivityEntry): void => {
            if (!entry.text.trim())
                return;
            if (!feed) {
                feed = [];
                this.daemonActivityFeed.set(agentId, feed);
            }
            const exists = feed.some((existing) => existing.at === entry.at && existing.text === entry.text);
            if (exists)
                return;
            const last = feed.at(-1);
            if (last && last.text === entry.text && Math.abs(entry.at - last.at) < 1000)
                return;
            feed.push(entry);
        };
        if (entries) {
            for (const entry of entries)
                append(entry);
        }
        if (node?.currentActivity?.text?.trim()) {
            const act = node.currentActivity;
            const actText = act.toolName && !act.text.startsWith(act.toolName)
                ? `${act.toolName}: ${act.text.trim()}`
                : act.text.trim();
            const actKind: DelegatedWorkActivityEntry['kind'] = act.kind === 'tool'
                ? 'tool'
                : act.kind === 'phase'
                    ? 'phase'
                    : act.kind === 'output-line'
                        ? 'message'
                        : undefined;
            append({
                at: act.at,
                text: actText,
                ...(actKind !== undefined ? { kind: actKind } : {}),
                state: node.state,
                agentId: node.id,
                agentLabel: node.label,
            });
        }
        if (feed && feed.length > 1) {
            feed.sort((a, b) => a.at - b.at);
            if (feed.length > MAX_DAEMON_ACTIVITY_FEED)
                feed.splice(0, feed.length - MAX_DAEMON_ACTIVITY_FEED);
        }
    }
    private rememberDaemonChild(child: ResolvedDaemonChild): void {
        this.recentDaemonChildren.delete(child.id);
        this.recentDaemonChildren.set(child.id, child);
        while (this.recentDaemonChildren.size > MAX_RECENT_DAEMON_CHILDREN) {
            const oldest = this.recentDaemonChildren.keys().next();
            if (oldest.done)
                break;
            // Never evict the currently focused agent tab while the user is inspecting it.
            if (this.focus.current.kind === 'agent' && this.focus.current.id === oldest.value) {
                const kept = this.recentDaemonChildren.get(oldest.value)!;
                this.recentDaemonChildren.delete(oldest.value);
                this.recentDaemonChildren.set(oldest.value, kept);
                if (this.recentDaemonChildren.size <= MAX_RECENT_DAEMON_CHILDREN)
                    break;
                const nextOldest = this.recentDaemonChildren.keys().next();
                if (nextOldest.done || nextOldest.value === oldest.value)
                    break;
                this.recentDaemonChildren.delete(nextOldest.value);
                continue;
            }
            this.recentDaemonChildren.delete(oldest.value);
        }
        this.recordDaemonActivity(child.id, child.summary?.recentActivity, child.node);
    }
    private buildResolvedDaemonChild(
        id: string,
        parentLocalAgentId: string | null,
        node: ProcessNode | undefined,
        summary: DelegatedWorkChildSummary | undefined,
        contractId: string | undefined,
    ): ResolvedDaemonChild {
        const raw = recordObject(node?.raw);
        const state = node?.state ?? summary?.state ?? 'running';
        const running = isDaemonChildRunning(state);
        const label = summary?.label || node?.label || id;
        const name = conciseDaemonChildLabel(id, label, summary?.role, raw);
        const model = node?.model ?? summary?.model;
        const task = node?.task?.trim()
            || (typeof raw?.['task'] === 'string' ? raw['task'].trim() : '')
            || summary?.activity?.trim()
            || label;
        const startedAt = node?.startedAt ?? summary?.startedAt;
        const completedAt = typeof raw?.['completedAt'] === 'number' && Number.isFinite(raw['completedAt'])
            ? raw['completedAt']
            : !running && startedAt !== undefined && node?.elapsedMs !== undefined
                ? startedAt + node.elapsedMs
                : undefined;
        const elapsedMs = node?.elapsedMs ?? summary?.elapsedMs;
        const costUsd = node && node.costState !== 'unpriced' && typeof node.costUsd === 'number' ? node.costUsd : undefined;
        const costEstimated = node?.costState === 'estimated';
        return {
            id,
            name,
            label,
            parentLocalAgentId,
            ...(contractId !== undefined ? { contractId } : {}),
            ...(model !== undefined ? { model } : {}),
            state,
            running,
            task,
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(completedAt !== undefined ? { completedAt } : {}),
            ...(elapsedMs !== undefined ? { elapsedMs } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...(costEstimated ? { costEstimated } : {}),
            ...(node !== undefined ? { node } : {}),
            ...(summary !== undefined ? { summary } : {}),
        };
    }
    private collectDaemonChildren(): Map<string, ResolvedDaemonChild> {
        const localRecords = this.deps.agentManager.list();
        const nodes = this.deps.fleetNodes();
        const localIds = new Set(localRecords.map((r) => r.id));
        const contractToLocal = new Map<string, string>();
        for (const r of localRecords) {
            if (r.contractId)
                contractToLocal.set(r.contractId, r.id);
            const runCid = r.delegatedRun?.contractId;
            if (runCid)
                contractToLocal.set(runCid, r.id);
        }
        const merged = new Map<string, {
            parentLocalAgentId: string | null;
            contractId?: string | undefined;
            node?: ProcessNode | undefined;
            summary?: DelegatedWorkChildSummary | undefined;
        }>();
        for (const r of localRecords) {
            const cid = r.contractId ?? r.delegatedRun?.contractId;
            for (const node of resolveDaemonContractChildren(nodes, cid)) {
                if (localIds.has(node.id))
                    continue;
                const prev = merged.get(node.id);
                merged.set(node.id, {
                    parentLocalAgentId: prev?.parentLocalAgentId ?? r.id,
                    contractId: prev?.contractId ?? cid,
                    node,
                    summary: prev?.summary,
                });
            }
            for (const summary of r.delegatedRun?.activeChildren ?? []) {
                if (localIds.has(summary.id))
                    continue;
                const prev = merged.get(summary.id);
                merged.set(summary.id, {
                    parentLocalAgentId: prev?.parentLocalAgentId ?? r.id,
                    contractId: prev?.contractId ?? cid,
                    node: prev?.node,
                    summary,
                });
            }
        }
        for (const node of nodes) {
            if (node.kind !== 'agent' || localIds.has(node.id))
                continue;
            const raw = recordObject(node.raw);
            if (raw?.['contractRole'] === 'owner')
                continue;
            const prev = merged.get(node.id);
            const cid = prev?.contractId ?? extractContractIdFromNode(node);
            const parentLocal = prev?.parentLocalAgentId
                ?? (node.parentId && localIds.has(node.parentId) ? node.parentId : cid ? (contractToLocal.get(cid) ?? null) : null);
            merged.set(node.id, {
                parentLocalAgentId: parentLocal,
                contractId: cid,
                node,
                summary: prev?.summary,
            });
        }
        const result = new Map<string, ResolvedDaemonChild>();
        for (const [id, entry] of merged) {
            const resolved = this.buildResolvedDaemonChild(id, entry.parentLocalAgentId, entry.node, entry.summary, entry.contractId);
            result.set(id, resolved);
            this.rememberDaemonChild(resolved);
        }
        return result;
    }
    private listLiveDaemonChildren(): ResolvedDaemonChild[] {
        const live: ResolvedDaemonChild[] = [];
        for (const child of this.collectDaemonChildren().values()) {
            if (child.running)
                live.push(child);
        }
        return live;
    }
    private resolveDaemonChild(id: string): ResolvedDaemonChild | null {
        const current = this.collectDaemonChildren().get(id);
        if (current)
            return current;
        const cached = this.recentDaemonChildren.get(id);
        if (!cached)
            return null;
        if (cached.running && cached.parentLocalAgentId) {
            const parent = this.deps.agentManager.getStatus(cached.parentLocalAgentId);
            if (parent && parent.status !== 'running' && parent.status !== 'pending') {
                const settled: ResolvedDaemonChild = {
                    ...cached,
                    state: parent.status === 'failed' ? 'failed' : parent.status === 'cancelled' ? 'cancelled' : 'done',
                    running: false,
                    completedAt: cached.completedAt ?? parent.completedAt ?? this.now(),
                };
                this.recentDaemonChildren.set(id, settled);
                return settled;
            }
        }
        return cached;
    }
    /** True when a process ended since the last call (by any means: exit, timeout, kill). */
    noteEnded(): boolean {
        let ended = false;
        const daemonChildren = this.collectDaemonChildren();
        for (const child of daemonChildren.values()) {
            if (!child.running && !this.endedDaemonSeen.has(child.id)) {
                this.endedDaemonSeen.add(child.id);
                ended = true;
            }
        }
        for (const id of this.endedDaemonSeen) {
            if (!this.isKnownAgent(id))
                this.endedDaemonSeen.delete(id);
        }
        for (const [id, cache] of this.agentCaches)
            if (!this.isKnownAgent(id)) {
                cache.clear();
                this.agentCaches.delete(id);
                this.contractCaches.delete(id);
                this.collapse.delete(id);
            }
        for (const id of this.daemonActivityFeed.keys())
            if (!this.isKnownAgent(id))
                this.daemonActivityFeed.delete(id);
        const known = new Set<string>();
        for (const p of this.deps.processManager.list()) {
            known.add(p.id);
            if (this.deps.processManager.getStatus(p.id)?.done === true && !this.endedSeen.has(p.id)) {
                this.endedSeen.add(p.id);
                ended = true;
            }
        }
        for (const id of this.endedSeen)
            if (!known.has(id))
                this.endedSeen.delete(id);
        // Scroll positions are per view: drop those of agents and processes that are gone.
        for (const map of [this.scrollBy, this.maxScrollBy])
            for (const key of map.keys()) {
                const [kind, ...rest] = key.split(':');
                const id = rest.join(':');
                if ((kind === 'process' && !known.has(id)) || (kind === 'agent' && !this.isKnownAgent(id)))
                    map.delete(key);
            }
        for (let i = this.steers.length - 1; i >= 0; i--)
            if (!this.isKnownAgent(this.steers[i]!.agentId))
                this.steers.splice(i, 1);
        return ended;
    }
    /** Read new process output; true when anything arrived. Only the process whose view is open gets a model reading. */
    poll(): boolean {
        const records = new Map<string, {
            stdout: readonly string[];
            stderr: readonly string[];
            done: boolean;
            identity: string;
            failed: boolean;
        }>();
        for (const p of this.deps.processManager.list()) {
            const rec = this.deps.processManager.getStatus(p.id);
            if (rec)
                records.set(p.id, { stdout: rec.stdout, stderr: rec.stderr, done: rec.done, identity: `${rec.pid}:${rec.startTime}`, failed: rec.done && processMark(rec) === 'err' });
        }
        const current = this.focus.current;
        return this.log.poll(records, this.now(), current.kind === 'process' ? current.id : undefined);
    }
    // ── SessionViewControls ────────────────────────────────────────────────────
    get kind(): 'main' | 'agent' | 'process' { return this.focus.current.kind; }
    get active(): boolean { return this.focus.active; }
    get searchEditing(): boolean { return this.search?.editing === true; }
    open(target: SessionTarget): boolean {
        const ok = this.focus.open(target);
        if (ok) {
            this.armPollTimerIfNeeded();
            this.deps.requestRender();
        }
        return ok;
    }
    /** Coordinates come from the frame that is actually on screen. */
    handleMouse(token: InputToken & {
        type: 'mouse';
    }): boolean {
        const row = token.row, col = token.col;
        const targets = row === 0 ? this.headerTargets : row === 1 ? this.chipTargets : [];
        const target = targets.find(hit => col >= hit.start && col < hit.end)?.target;
        const inBody = this.active && row >= this.bodyStart && row < this.bodyEnd;
        if (inBody && (token.button === 64 || token.button === 65)) {
            this.scroll(token.button === 64 ? 3 : -3);
            this.deps.requestRender();
            return true;
        }
        if (!target && !inBody) {
            this.pointerDown = null;
            return false;
        }
        if (token.button === 0 && token.action === 'press')
            this.pointerDown = { row, col };
        if (token.action === 'release') {
            const down = this.pointerDown;
            this.pointerDown = null;
            if (down && down.row === row && Math.abs(down.col - col) <= 1) {
                if (target)
                    return this.open(target);
                if (this.kind === 'agent' && row >= this.bodyStart + this.bodyPad && row < this.bodyEnd - this.bodyPad) {
                    const line = row + this.bodyOffset;
                    const block = this.shownBlocks.find(b => b.startLine === line);
                    const wt = block?.workTree;
                    if (wt?.agentId)
                        this.open({ kind: 'agent', id: wt.agentId });
                    else if (wt?.processId)
                        this.open({ kind: 'process', id: wt.processId });
                    else if (block && this.focus.current.kind === 'agent') {
                        const collapse = this.collapse.get(this.focus.current.id);
                        if (collapse)
                            collapse.set(block.collapseKey, wt ? wt.open : collapse.get(block.collapseKey) !== true);
                    }
                    this.deps.requestRender();
                }
            }
        }
        return true;
    }
    chipsVisible(): boolean { return this.focus.chipsVisible(); }
    cycle(delta: 1 | -1): void { this.focus.cycle(delta); }
    /**
     * Esc inside a view, one layer per press: close the process search, then
     * (scrolled back) return to the live bottom, then go up one level. Nothing
     * here ever stops the agent, the process or main.
     */
    escape(): void {
        if (this.search) {
            this.search = null;
            return;
        }
        if (this.scrolledBack()) {
            this.follow();
            return;
        }
        this.focus.back();
    }
    pressStop(): void {
        const target = this.focus.current;
        if (target.kind === 'main')
            return;
        const name = this.focus.nameOf(target);
        if (!this.stoppable(target)) {
            this.say(`${name} is not running: there is nothing to stop.`, 'info');
            return;
        }
        const press = this.focus.pressStop();
        if (press === 'armed')
            return; // the status line asks for the confirming press
        if (target.kind === 'agent') {
            const record = this.deps.agentManager.getStatus(target.id);
            const contract = record ? this.contractOf(target.id) : undefined;
            if (contract && !record?.delegatedWorkId) {
                if (!this.deps.contractRunner) {
                    this.say('Contract controls are unavailable.', 'error');
                    return;
                }
                const stopped = this.deps.contractRunner.cancel(contract.id, 'Stopped by the user from the contract view');
                this.say(stopped ? 'Stopped the contract and its agents.' : 'The contract could not be stopped.', stopped ? 'info' : 'error');
                this.deps.requestRender();
                return;
            }
            const reportStopped = (stopped: readonly string[]): void => {
                this.say(
                    stopped.length > 0
                        ? `Stopped ${name}${stopped.length > 1 ? ` and ${stopped.length - 1} agent${stopped.length === 2 ? '' : 's'} it started` : ''}.`
                        : `${name} could not be stopped.`,
                    stopped.length > 0 ? 'info' : 'error',
                );
            };
            const rawStopped = this.deps.killAgent(target.id);
            if (isPromiseLike(rawStopped)) {
                this.say(`Stopping ${name}…`, 'info');
                this.deps.requestRender();
                void rawStopped.then(
                    (stopped) => {
                        reportStopped(stopped);
                        this.deps.requestRender();
                    },
                    (error: unknown) => {
                        this.say(`Could not stop ${name}: ${error instanceof Error ? error.message : String(error)}`, 'error');
                        this.deps.requestRender();
                    },
                );
            }
            else {
                reportStopped(rawStopped);
            }
        }
        else {
            const stoppedProcess = this.deps.processManager.stop(target.id);
            this.say(stoppedProcess ? `Stopped ${name}.` : `${name} could not be stopped.`, stoppedProcess ? 'info' : 'error');
        }
    }
    scroll(rows: number): void {
        const key = this.scrollKey();
        // Clamped to what the last frame could show, so a scroll past the top
        // never leaves the view "scrolled back" with nothing further up.
        const max = this.maxScrollBy.get(key) ?? Number.POSITIVE_INFINITY;
        this.scrollBy.set(key, Math.max(0, Math.min(max, (this.scrollBy.get(key) ?? 0) + rows)));
    }
    /** The next Esc returns the scrolled-back view to its live bottom (no search open, an empty composer). */
    escGoesToBottom(): boolean {
        return this.scrolledBack() && !this.search && this.deps.promptText().length === 0;
    }
    /** The open view is scrolled away from its live bottom (the back-to-bottom pill shows). */
    scrolledBack(): boolean {
        return this.active && (this.scrollBy.get(this.scrollKey()) ?? 0) > 0;
    }
    pageRows(): number { return Math.max(1, this.lastPage - 2); }
    follow(): void { this.scrollBy.set(this.scrollKey(), 0); }
    steer(text: string, onFailure?: () => void): boolean {
        const target = this.focus.current;
        if (target.kind !== 'agent')
            return false;
        const name = this.focus.nameOf(target);
        const localRecord = this.deps.agentManager.getStatus(target.id);
        const contract = localRecord ? this.contractOf(target.id) : undefined;
        if (localRecord?.delegatedWorkId !== undefined) {
            if (contract && this.canReplyLocallyToOwner(localRecord, contract))
                return this.replyToOwner(contract, text, onFailure);
            this.say(this.delegatedNoInputReason(localRecord, contract) ?? DELEGATED_SUMMARY_NO_INPUT_REASON, 'info');
            return false;
        }
        if (contract)
            return this.replyToOwner(contract, text, onFailure);
        const applyResult = (result: SteerResult, asyncDelivery: boolean): boolean => {
            if (result.queued !== true) {
                this.say(`${name} did not take the message: ${result.reason ?? 'refused'}.`, 'error');
                if (asyncDelivery) {
                    onFailure?.();
                    this.deps.requestRender();
                }
                return false;
            }
            this.steers.push({ agentId: target.id, text, at: this.now() });
            this.follow();
            this.say(`Sent to ${name}: it arrives at its next turn. Main keeps running.`, 'info');
            if (asyncDelivery)
                this.deps.requestRender();
            return true;
        };
        const rawResult = this.deps.steer(target.id, text);
        if (isPromiseLike(rawResult)) {
            this.say(`Sending to ${name}…`, 'info');
            this.deps.requestRender();
            void rawResult.then(
                (result) => {
                    applyResult(result, true);
                },
                (error: unknown) => {
                    this.say(`Could not send to ${name}: ${error instanceof Error ? error.message : String(error)}`, 'error');
                    onFailure?.();
                    this.deps.requestRender();
                },
            );
            return true;
        }
        return applyResult(rawResult, false);
    }
    private contractOf(agentId: string): ContractView | undefined {
        // Chips, breadcrumbs and tab cycling call this several times per agent per
        // frame: every path is a map read into the cached snapshot, never a copy.
        const sources = this.deps.conversation.getWorkTreeSources();
        const record = this.deps.agentManager.getStatus(agentId);
        if (this.presentation.preferRunnerContract) {
            const current = record?.contractRole === 'owner' && record.contractId ? this.deps.contracts?.byId(record.contractId) : undefined;
            if (current)
                return current;
        }
        const fromSources = sources.contract ? sources.contract(agentId) : sources.agent?.(agentId)?.contract;
        if (fromSources)
            return fromSources;
        const contractId = record?.contractId ?? record?.delegatedRun?.contractId;
        return resolveDaemonContractView(this.deps.fleetNodes(), contractId);
    }
    private replyToOwner(contract: ContractView, text: string, onFailure?: () => void): boolean {
        const escalation = contract.escalations.filter((entry) => entry.resolvedAt === undefined).at(-1);
        const runner = this.deps.contractRunner;
        if (!runner || !escalation) {
            this.say(runner ? 'There is no open owner question. Message the unit agent to steer its work.' : 'Contract reply controls are unavailable.', 'info');
            return false;
        }
        if (this.pendingOwnerReplies.has(contract.id)) {
            this.say('The previous owner reply is still being processed.', 'info');
            return false;
        }
        this.pendingOwnerReplies.add(contract.id);
        this.say('Reading your reply to the owner question.', 'info');
        void runner.reply(contract.id, escalation.id, text).then((result) => {
            const messages = { approved: 'Owner reply accepted; the contract can continue.', amended: 'Owner reply changed the contract.', stopped: 'The contract stopped.', 'asked-again': 'The contract needs clarification; check the new owner question.', refused: 'The contract could not accept that reply; check the owner question.' };
            // A failed-turn question is answered retry or cancel; "changed the contract" would be untrue.
            const text = escalation.failurePause === true && (result.action === 'amended' || result.action === 'stopped')
                ? (result.action === 'amended' ? 'Retrying the failed turn.' : 'The contract is cancelled.')
                : messages[result.action];
            this.say(text, result.action === 'refused' ? 'error' : 'info');
            if (result.action === 'refused')
                onFailure?.();
        }, (error: unknown) => {
            this.say(`Owner reply failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
            onFailure?.();
        }).finally(() => { this.pendingOwnerReplies.delete(contract.id); this.deps.requestRender(); });
        return true;
    }
    startSearch(): void { this.search = { query: this.search?.query ?? '', editing: true, current: -1 }; }
    searchType(text: string): void { if (this.search) {
        this.search.query += text;
        this.search.current = -1;
        this.searchNext();
    } }
    searchBackspace(): void { if (this.search) {
        this.search.query = this.search.query.slice(0, -1);
        this.search.current = -1;
    } }
    searchNext(): void {
        const target = this.focus.current;
        if (!this.search || !this.search.query || target.kind !== 'process')
            return;
        const matches = processMatches(this.log.lines(target.id), this.search.query);
        if (matches.length === 0) {
            this.search.current = -1;
            return;
        }
        // Newest match first, then each older one, wrapping back to the newest.
        const at = matches.indexOf(this.search.current);
        this.search.current = at > 0 ? matches[at - 1]! : matches[matches.length - 1]!;
        // Bring the match into view, near the middle of the screen.
        const rows = this.rows(target.id, this.lastWidth);
        const rowIdx = rows.findIndex((r) => r.source === this.search!.current);
        if (rowIdx >= 0)
            this.scrollBy.set(this.scrollKey(), Math.max(0, rows.length - rowIdx - Math.floor(this.lastPage / 2)));
    }
    copyOutput(): void {
        const target = this.focus.current;
        if (target.kind !== 'process')
            return;
        const lines = this.log.lines(target.id);
        if (lines.length === 0 || lines.every((l) => l.text === '')) {
            this.say('Nothing to copy: this process has not printed any output.', 'info');
            return;
        }
        const sent = (this.deps.copy ?? copyToClipboard)(lines.map((l) => l.text).join('\n'));
        // OSC 52 has no acknowledgement: the terminal either honours it or drops it silently.
        this.say(sent === false ? 'The output could not be sent to the terminal clipboard.' : `Sent ${lines.length} lines of output to the terminal clipboard (needs OSC 52 support).`, sent === false ? 'error' : 'info');
    }
    restart(): void {
        this.say('Restart is not available: the process manager does not keep what it needs to start this process again.', 'info');
    }
    inputDisabled(): boolean {
        const target = this.focus.current;
        if (target.kind === 'process')
            return true;
        if (target.kind === 'agent') {
            const record = this.deps.agentManager.getStatus(target.id);
            if (!record)
                return false;
            return this.delegatedNoInputReason(record, this.contractOf(record.id)) !== undefined;
        }
        return false;
    }
    refuseText(): void {
        const target = this.focus.current;
        if (target.kind === 'agent') {
            const record = this.deps.agentManager.getStatus(target.id);
            const reason = record ? this.delegatedNoInputReason(record, this.contractOf(record.id)) : undefined;
            if (reason) {
                this.say(reason, 'info');
                return;
            }
        }
        this.say('No input here: this process\'s stdin is not reachable. / searches, y copies, esc goes back.', 'info');
    }
    // ── Frame ──────────────────────────────────────────────────────────────────
    private lastWidth = 80;
    /** Rows the header takes: the header row, plus the chips row when it shows. */
    headerRows(): number { return this.chipsVisible() ? 2 : 1; }
    /** The chips row, or null when there is only main. */
    chips(width: number): Line | null {
        this.armPollTimerIfNeeded();
        const sessions = this.focus.sessions();
        this.chipTargets = [];
        if (sessions.length < 2)
            return null;
        const t = activeTokens();
        const chips: SessionChip[] = sessions.map((s) => {
            const color = this.colorOf(s.target);
            const markFg = s.mark === 'ok' ? t.success : s.mark === 'err' ? t.error : s.mark === 'cancel' || (s.mark === 'idle') ? t.textFaint : s.mark === 'wait' ? t.warning : color;
            const glyph = s.target.kind === 'process' && s.mark === 'run' ? '▶'
                : s.mark === 'run' ? '◐' : s.mark === 'idle' ? '●' : s.mark === 'ok' ? '✓' : s.mark === 'err' ? '✕' : s.mark === 'cancel' ? '○' : '◌';
            return { mark: glyph, markFg, name: s.name, color, current: sameTarget(s.target, this.focus.current) };
        });
        const keys = this.deps.sessionKeys?.();
        return renderSessionChips(width, chips, (index, start, end) => { this.chipTargets.push({ start, end, target: sessions[index]!.target }); }, keys);
    }
    /** The session's own color: brand for main, the lane color for an agent, success for a process. */
    colorOf(target: SessionTarget): string {
        const t = activeTokens();
        if (target.kind === 'main')
            return t.brand;
        if (target.kind === 'process')
            return t.success;
        return laneColor(this.colorIndexOf(target.id));
    }
    private colorIndexOf(agentId: string): number {
        const known = this.deps.conversation.laneColorOf(agentId);
        if (known !== undefined)
            return known;
        const lanes = activeTokens().lanes.length;
        const slots = Math.max(1, lanes > 1 ? lanes - 1 : 6);
        let hash = 2166136261;
        for (let i = 0; i < agentId.length; i++) {
            hash ^= agentId.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return 1 + ((hash >>> 0) % slots);
    }
    /** What the frame draws inside a view, or null in main. */
    frame(width: number, version?: string | undefined): SessionViewFrame | null {
        this.armPollTimerIfNeeded();
        this.lastWidth = width;
        this.headerTargets = [];
        const target = this.focus.current;
        if (target.kind === 'agent') {
            const record = this.deps.agentManager.getStatus(target.id);
            if (record)
                return this.agentFrame(width, record, version);
            const daemonChild = this.resolveDaemonChild(target.id);
            if (daemonChild)
                return this.daemonChildFrame(width, daemonChild, version);
            this.focus.back();
            return null;
        }
        if (target.kind === 'process') {
            const rec = this.deps.processManager.getStatus(target.id);
            if (!rec) {
                this.focus.back();
                return null;
            }
            return this.processFrame(width, target.id, rec, version);
        }
        return null;
    }
    private crumbs(): Array<{
        text: string;
        fg: string;
        bold?: boolean | undefined;
    }> {
        const t = activeTokens();
        const path = this.focus.breadcrumb();
        return path.map((p, i) => i === path.length - 1
            ? { text: this.focus.nameOf(p), fg: this.colorOf(p), bold: true }
            : { text: this.focus.nameOf(p), fg: t.textMuted });
    }
    /** The Esc key's action as the status line states it. */
    private escHint(): readonly [
        string,
        string
    ] {
        if (this.search)
            return ['esc', 'close search'];
        if (this.deps.promptText().length > 0)
            return ['esc', 'clear input'];
        if (this.scrolledBack())
            return ['esc', 'back to bottom'];
        return ['esc', `back to ${this.focus.nameOf(this.focus.parentOf(this.focus.current))}`];
    }
    private footerNotice(name: string): ShellFooterView['notice'] {
        if (this.focus.stopArmed())
            return { text: `Press ctrl+x again to stop ${name}`, tone: 'error' };
        if (this.notice && this.notice.until > this.now())
            return { text: this.notice.text, tone: this.notice.tone };
        return null;
    }
    private mainTrail(): ShellFooterView['trail'] {
        const t = activeTokens();
        return this.deps.mainBusy() ? { text: '◐ main · working', fg: t.textMuted } : { text: '● main · idle', fg: t.textFaint };
    }
    private stoppable(target: SessionTarget): boolean {
        if (target.kind === 'agent') {
            const local = this.deps.agentManager.getStatus(target.id);
            if (local) {
                const contract = this.contractOf(target.id);
                if (contract)
                    return contractIsActive(contract);
                return local.status === 'running' || local.status === 'pending';
            }
            const daemonChild = this.resolveDaemonChild(target.id);
            return daemonChild?.running === true;
        }
        if (target.kind === 'process')
            return this.deps.processManager.getStatus(target.id)?.done === false;
        return false;
    }
    private queuedSteers(agentId: string, messages: readonly ConversationMessageSnapshot[], running: boolean): string[] {
        const now = this.now();
        const seen = (text: string): boolean => messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes(text));
        for (let i = this.steers.length - 1; i >= 0; i--) {
            const s = this.steers[i]!;
            if (s.agentId !== agentId)
                continue;
            if (!running || now - s.at > STEER_FORGET_MS || seen(s.text))
                this.steers.splice(i, 1);
        }
        return this.steers.filter((s) => s.agentId === agentId).map((s) => s.text);
    }
    private agentFrame(width: number, record: AgentRecord, version?: string | undefined): SessionViewFrame {
        const t = activeTokens();
        const name = this.focus.nameOf(this.focus.current);
        const colorIndex = this.colorIndexOf(record.id);
        const color = laneColor(colorIndex);
        const parent = this.focus.nameOf(this.focus.parentOf(this.focus.current));
        const contract = this.contractOf(record.id);
        const running = contract ? contractIsActive(contract) : record.status === 'running' || record.status === 'pending';
        const header = this.presentation.renderHeader(width, '', undefined, version, {
            crumbs: this.crumbs(),
            onCrumb: (index, start, end) => { const target = this.focus.breadcrumb()[index]; if (target)
                this.headerTargets.push({ start, end, target }); },
            right: record.model ?? this.deps.mainModel(),
        })[0]!;
        const keys: Array<readonly [
            string,
            string
        ]> = [this.escHint()];
        if (running)
            keys.push(['ctrl+x', contract ? 'stop contract' : 'stop agent']);
        const cost = this.deps.fleetNodes().find((n) => n.id === record.id);
        const canReplyLocally = this.canReplyLocallyToOwner(record, contract);
        const delegatedDisabledReason = this.delegatedNoInputReason(record, contract);
        const promptEmpty = this.deps.promptText().length === 0;
        const footer: ShellFooterView = {
            barColor: color,
            placeholder: canReplyLocally
                ? 'Reply to the contract owner question.'
                : delegatedDisabledReason !== undefined
                    ? delegatedDisabledReason
                    : contract && running
                        ? 'Message a unit agent to steer its work.'
                        : running
                            ? `Message ${name}. This steers it; main keeps running.`
                            : `${name} has finished; a message will not reach it.`,
            ...(delegatedDisabledReason !== undefined && promptEmpty ? { disabledReason: delegatedDisabledReason } : {}),
            keys,
            trail: this.mainTrail(),
            notice: this.footerNotice(name),
            cost: cost && cost.costState !== 'unpriced' && typeof cost.costUsd === 'number' ? `${name} ${formatUsd(cost.costUsd, { estimated: cost.costState === 'estimated' })}` : null,
        };
        const body = (height: number): Line[] => {
            this.lastPage = height;
            const info = this.deps.conversation.getWorkTreeSources().agent?.(record.id);
            const messages = (this.presentation.preferSourceMessages ? info?.messages : undefined) ?? this.deps.agentManager.getConversationSnapshot(record.id);
            const steers = this.queuedSteers(record.id, messages, running);
            const now = this.now();
            const frame = Math.floor(now / 150);
            let lineCache = this.agentCaches.get(record.id);
            if (!lineCache) {
                lineCache = this.presentation.createLineCache();
                this.agentCaches.set(record.id, lineCache);
            }
            const collapse = this.collapse.get(record.id) ?? new Map<string, boolean>();
            this.collapse.set(record.id, collapse);
            let contentCache = this.contractCaches.get(record.id);
            if (!contentCache) {
                contentCache = new BeadContentCache();
                this.contractCaches.set(record.id, contentCache);
            }
            const blocks: BlockMeta[] = [];
            const contractId = record.contractId ?? record.delegatedRun?.contractId;
            const allNodes = this.deps.fleetNodes();
            const byContract = resolveDaemonContractChildren(allNodes, contractId);
            const runChildIds = new Set((record.delegatedRun?.activeChildren ?? []).map((child) => child.id));
            const seenChildIds = new Set(byContract.map((node) => node.id));
            const extraChildren = runChildIds.size > 0
                ? allNodes.filter((node) => node.kind === 'agent' && runChildIds.has(node.id) && !seenChildIds.has(node.id))
                : [];
            const daemonChildren = info?.daemonChildren ?? (extraChildren.length > 0 ? [...byContract, ...extraChildren] : byContract);
            const fallbackAgent = {
                contract,
                id: record.id,
                name,
                task: record.task,
                status: record.status,
                startedAt: record.startedAt,
                completedAt: record.completedAt,
                toolCallCount: record.toolCallCount,
                error: record.error,
                messages: [],
                progress: record.progress,
                delegatedWorkId: record.delegatedWorkId,
                delegatedRun: record.delegatedRun,
                ...(daemonChildren.length > 0 ? { daemonChildren } : {}),
            };
            const lines = this.presentation.renderAgentView({
                width,
                agent: info
                    ? {
                        ...info,
                        contract,
                        progress: info.progress ?? record.progress,
                        delegatedWorkId: info.delegatedWorkId ?? record.delegatedWorkId,
                        delegatedRun: info.delegatedRun ?? record.delegatedRun,
                        ...(daemonChildren.length > 0 ? { daemonChildren } : {}),
                    }
                    : fallbackAgent,
                messages, colorIndex, parentName: parent, sources: this.deps.conversation.getWorkTreeSources(),
                collapse, glyphSet: this.deps.conversation.getTreeGlyphSet(), frame, now, queuedSteers: steers, lineCache, contentCache, blocks,
            });
            this.shownBlocks = blocks;
            return this.window(lines, height, width, interpolateColor(color, t.background || t.backgroundBase, 0.35));
        };
        return { header, body, footer };
    }
    private daemonChildFrame(width: number, child: ResolvedDaemonChild, version?: string | undefined): SessionViewFrame {
        const t = activeTokens();
        const name = this.focus.nameOf(this.focus.current);
        const colorIndex = this.colorIndexOf(child.id);
        const color = laneColor(colorIndex);
        const parent = this.focus.nameOf(this.focus.parentOf(this.focus.current));
        const running = child.running;
        const header = this.presentation.renderHeader(width, '', undefined, version, {
            crumbs: this.crumbs(),
            onCrumb: (index, start, end) => {
                const target = this.focus.breadcrumb()[index];
                if (target)
                    this.headerTargets.push({ start, end, target });
            },
            right: child.model ?? this.deps.mainModel(),
        })[0]!;
        const keys: Array<readonly [string, string]> = [this.escHint()];
        if (running)
            keys.push(['ctrl+x', 'stop agent']);
        const footer: ShellFooterView = {
            barColor: color,
            placeholder: running
                ? `Message ${name}. This nudges it on the daemon; main keeps running.`
                : `${name} has finished; a message will not reach it.`,
            keys,
            trail: this.mainTrail(),
            notice: this.footerNotice(name),
            cost: child.costUsd !== undefined
                ? `${name} ${formatUsd(child.costUsd, { estimated: child.costEstimated })}`
                : null,
        };
        const body = (height: number): Line[] => {
            this.lastPage = height;
            const steers = this.queuedSteers(child.id, [], running);
            const now = this.now();
            const frame = Math.floor(now / 150);
            const collapse = this.collapse.get(child.id) ?? new Map<string, boolean>();
            this.collapse.set(child.id, collapse);
            const blocks: BlockMeta[] = [];
            const feed = this.daemonActivityFeed.get(child.id);
            const toolCallCount = Math.max(child.node?.usage?.toolCallCount ?? 0, child.summary?.toolCalls ?? 0);
            const laneAgent: AgentLaneInfo = {
                id: child.id,
                name,
                task: child.task,
                status: daemonChildLaneStatus(child.state),
                startedAt: child.startedAt,
                completedAt: child.completedAt,
                toolCallCount,
                costUsd: child.costUsd,
                costEstimated: child.costEstimated,
                messages: [],
                daemonNode: child.node,
                daemonChildSummary: child.summary,
                ...(feed && feed.length > 0 ? { activityFeed: feed } : {}),
            };
            const lines = this.presentation.renderAgentView({
                width,
                agent: laneAgent,
                messages: [],
                colorIndex,
                parentName: parent,
                sources: this.deps.conversation.getWorkTreeSources(),
                collapse,
                glyphSet: this.deps.conversation.getTreeGlyphSet(),
                frame,
                now,
                queuedSteers: steers,
                blocks,
            });
            this.shownBlocks = blocks;
            return this.window(lines, height, width, interpolateColor(color, t.background || t.backgroundBase, 0.35));
        };
        return { header, body, footer };
    }
    private rows(id: string, width: number): ProcessRow[] {
        const lines = this.log.lines(id);
        const key = `${id}|${width}|${lines.length}|${this.log.dropped(id)}|${this.log.revision(id)}`;
        if (!this.rowsCache || this.rowsCache.key !== key)
            this.rowsCache = { key, rows: processRows(lines, width) };
        return this.rowsCache.rows;
    }
    private processFrame(width: number, id: string, rec: NonNullable<ReturnType<ProcessManager['getStatus']>>, version?: string | undefined): SessionViewFrame {
        const t = activeTokens();
        const name = this.focus.nameOf(this.focus.current);
        const color = t.success;
        const now = this.now();
        const port = this.log.port(id);
        const up = rec.done ? `ran ${formatElapsed((rec.completedAt ?? now) - rec.startTime)}` : `up ${formatElapsed(now - rec.startTime)}`;
        const header = this.presentation.renderHeader(width, '', undefined, version, {
            crumbs: this.crumbs(),
            onCrumb: (index, start, end) => { const target = this.focus.breadcrumb()[index]; if (target)
                this.headerTargets.push({ start, end, target }); },
            right: [`pid ${rec.pid}`, up, port !== undefined ? `:${port}` : ''].filter(Boolean).join(' · '),
            rightFg: t.textMuted,
        })[0]!;
        const keys: Array<readonly [
            string,
            string
        ]> = [this.escHint()];
        if (!rec.done)
            keys.push(['ctrl+x', 'stop (asks first)']);
        keys.push(['/', 'search'], ['y', 'copy']);
        const promptEmpty = this.deps.promptText().length === 0;
        const footer: ShellFooterView = {
            barColor: color,
            disabledReason: promptEmpty ? NO_STDIN_REASON : undefined,
            keys,
            trail: null,
            notice: this.footerNotice(name),
            noContext: true,
        };
        const ended = rec.done
            ? {
                text: rec.timedOut ? `stopped at its timeout · ${up}` : rec.signal ? `ended by ${rec.signal} · ${up}` : `exited with code ${rec.exitCode ?? '?'} · ${up}`,
                ok: rec.exitCode === 0,
            }
            : null;
        const body = (height: number): Line[] => {
            this.lastPage = height;
            this.poll();
            const rows = this.rows(id, width);
            const key = this.scrollKey();
            const inner = SessionViews.innerRows(height);
            const max = processMaxScroll(rows.length, inner, this.log.dropped(id));
            const scroll = Math.min(this.scrollBy.get(key) ?? 0, max);
            this.scrollBy.set(key, scroll);
            this.maxScrollBy.set(key, max);
            const lines = renderProcessView({
                width, height: inner, rows, scrollFromBottom: scroll, color, ended, dropped: this.log.dropped(id),
                search: this.search ? { query: this.search.query, editing: this.search.editing, current: this.search.current } : null,
            });
            return this.window(lines, height, width, interpolateColor(color, t.background || t.backgroundBase, 0.35));
        };
        return { header, body, footer };
    }
    /**
     * Rows the view's own content gets: the body less the blank row under the
     * chips and the blank row above the composer (the concept's agent and
     * process screens leave both empty, with no bar).
     */
    private static innerRows(height: number): number {
        return height >= 3 ? height - 2 : height;
    }
    /**
     * The body: a blank row, then the bottom rows of `all` (less the scroll)
     * with the view's bar down column 0 on every one of them, then a blank row.
     * The bar runs the full height of the block between the two blank rows,
     * the way the concept's agent and process screens draw it.
     */
    private window(all: readonly Line[], height: number, width: number, barColor: string): Line[] {
        const blank = (): Line => Array.from({ length: width }, () => ({ char: ' ', fg: '', bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false }));
        const inner = SessionViews.innerRows(height);
        const key = this.scrollKey();
        const maxScroll = Math.max(0, all.length - inner);
        const scroll = Math.min(this.scrollBy.get(key) ?? 0, maxScroll);
        if (this.kind === 'agent') {
            this.scrollBy.set(key, scroll);
            this.maxScrollBy.set(key, maxScroll);
        }
        const end = this.kind === 'agent' ? all.length - scroll : all.length;
        const first = Math.max(0, end - inner);
        const bodyPad = inner < height ? 1 : 0;
        this.bodyStart = this.headerRows();
        this.bodyEnd = this.bodyStart + height;
        this.bodyPad = bodyPad;
        this.bodyOffset = first - this.bodyStart - bodyPad;
        const shown = all.slice(first, end).map((l) => l.slice(0, width));
        while (shown.length < inner)
            shown.push(blank());
        for (const line of shown) {
            if (line.length > 0)
                line[0] = { char: '┃', fg: barColor, bg: '', bold: false, dim: false, underline: false, italic: false, strikethrough: false };
        }
        return inner < height ? [blank(), ...shown, blank()] : shown;
    }
    private scrollKey(): string {
        const c = this.focus.current;
        return c.kind === 'main' ? 'main' : `${c.kind}:${c.id}`;
    }
    private say(text: string, tone: 'error' | 'info'): void {
        this.notice = { text, tone, until: this.now() + NOTICE_MS };
    }
}
