/**
 * work-tree-sources.ts, the live facts the conversation work tree reads that
 * the message snapshot does not carry.
 *
 * A message snapshot says which tools were called and what they returned. It
 * does not say when they ran, which agent a call started or how that agent is
 * doing, or which call a permission prompt is holding. Those come from here,
 * read at render time, so the work tree states them without the transcript
 * format changing. Every field is optional: with no sources the work tree
 * still draws, just without times, agent lanes or waiting beads.
 */
import type { ContractView } from '@goodvibes/engine/platform/platform/contract';
import type { ConversationMessageSnapshot } from '@goodvibes/engine/platform/platform/core';
import type { ProcessNode } from '@goodvibes/engine/platform/platform/runtime/fleet';
import type {
    DelegatedWorkActivityEntry,
    DelegatedWorkChildSummary,
    DelegatedWorkRunView,
} from '@goodvibes/engine/platform/platform/tools';
export type { DelegatedWorkActivityEntry };
type Message = ConversationMessageSnapshot;
export interface CallTiming {
    /** Epoch ms the call started executing. */
    readonly startedAt?: number | undefined;
    /** Set once it settled. */
    readonly durationMs?: number | undefined;
}
/** How a finished turn ended. A completed turn's header says nothing extra; the others say so. */
export type TurnOutcome = 'completed' | 'failed' | 'cancelled';
export interface TurnTiming {
    readonly startedAt: number;
    readonly endedAt?: number | undefined;
    /** Set once the turn ended. */
    readonly outcome?: TurnOutcome | undefined;
    /**
     * userMessageFingerprint() of the user message the turn answered, when
     * known. A record whose fingerprint does not match the message now at its
     * index (the transcript was compacted, reset or replaced) is not this turn's.
     */
    readonly fingerprint?: string | undefined;
}
/**
 * A short identity for a user message: its length and opening text. Enough to
 * tell whether the message at an index is still the one a record was made
 * for, without hashing whole messages on every build.
 */
export function userMessageFingerprint(message: Message | undefined): string | undefined {
    if (!message || message.role !== 'user')
        return undefined;
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    return `${text.length}:${text.slice(0, 80)}`;
}
/** What the work tree needs about a spawned agent to draw its lane. */
export interface AgentLaneInfo {
    readonly id: string;
    /** The template or role name ("engineer", "tester"). */
    readonly name: string;
    readonly task: string;
    readonly status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
    readonly startedAt?: number | undefined;
    readonly completedAt?: number | undefined;
    readonly toolCallCount: number;
    /** Real cost in dollars when priced; undefined when not. */
    readonly costUsd?: number | undefined;
    /** The cost is an estimate (some of it had no exact price). */
    readonly costEstimated?: boolean | undefined;
    readonly error?: string | undefined;
    /** The agent's own transcript (its tool calls become beads in its lane). */
    readonly messages: readonly Message[];
    /** The public contract view, only on its owner agent; lifecycle and tree facts remain authoritative. */
    readonly contract?: ContractView | undefined;
    /** Latest operator progress line reported for this agent (including daemon-delegated work). */
    readonly progress?: string | undefined;
    /** The daemon work id this agent record follows when delegated to the daemon. */
    readonly delegatedWorkId?: string | undefined;
    /** Latest structured delegated run snapshot (steps, status line, held note, active children). */
    readonly delegatedRun?: DelegatedWorkRunView | undefined;
    /** Live daemon child agent ProcessNodes executing steps of this agent's delegated contract. */
    readonly daemonChildren?: readonly ProcessNode[] | undefined;
    /** When rendering a daemon child agent directly, its live fleet ProcessNode. */
    readonly daemonNode?: ProcessNode | undefined;
    /** When rendering a daemon child agent directly, its delegated run summary. */
    readonly daemonChildSummary?: DelegatedWorkChildSummary | undefined;
    /** Rolling chronological activity feed for a daemon child agent. */
    readonly activityFeed?: readonly DelegatedWorkActivityEntry[] | undefined;
    /** The harness name for an agent run by a hosted harness ("Claude Code"): it names the lane. */
    readonly hostedLabel?: string | undefined;
}

/** Narrow check that a fleet node's `raw` payload is a full `ContractView`. */
function isContractViewPayload(value: unknown): value is ContractView {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const rec = value as Record<string, unknown>;
    return typeof rec['id'] === 'string' && typeof rec['status'] === 'string' && Array.isArray(rec['units']) && Array.isArray(rec['groups']);
}

/** Resolve a live daemon `ContractView` from merged fleet nodes by contract id. */
export function resolveDaemonContractView(fleetNodes: readonly ProcessNode[], contractId: string | undefined): ContractView | undefined {
    if (!contractId)
        return undefined;
    const contractNodeId = `contract:${contractId}`;
    const node = fleetNodes.find((candidate) => candidate.kind === 'contract' && candidate.id === contractNodeId);
    return node && isContractViewPayload(node.raw) ? node.raw : undefined;
}

/** Collect live daemon child `agent` ProcessNodes belonging to a delegated contract (excluding the synthetic owner). */
export function resolveDaemonContractChildren(fleetNodes: readonly ProcessNode[], contractId: string | undefined): readonly ProcessNode[] {
    if (!contractId)
        return [];
    const contractParent = `contract:${contractId}`;
    const unitPrefix = `unit:${contractId}:`;
    const groupPrefix = `group:${contractId}:`;
    const children: ProcessNode[] = [];
    for (const node of fleetNodes) {
        if (node.kind !== 'agent')
            continue;
        const raw = typeof node.raw === 'object' && node.raw !== null ? node.raw as Record<string, unknown> : undefined;
        if (raw?.['contractRole'] === 'owner')
            continue;
        const parent = node.parentId;
        const matchesContract = raw?.['contractId'] === contractId
            || parent === contractParent
            || (parent !== undefined && (parent.startsWith(unitPrefix) || parent.startsWith(groupPrefix)));
        if (matchesContract)
            children.push(node);
    }
    return children;
}

const ACTIVE_FLEET_AGENT_STATES: ReadonlySet<string> = new Set([
    'thinking',
    'executing-tool',
    'streaming',
    'stalled',
    'retrying',
    'queued',
    'awaiting-approval',
]);

const TERMINAL_CHILD_STATES: ReadonlySet<string> = new Set([
    'done',
    'completed',
    'passed',
    'failed',
    'killed',
    'cancelled',
    'stopped',
    'interrupted',
    'idle',
]);

export interface ActiveAgentCountInput {
    readonly localAgents: ReadonlyArray<{ readonly id: string; readonly delegatedRun?: DelegatedWorkRunView | undefined }>;
    readonly runtimeAgents: ReadonlyArray<{ readonly id: string }>;
    readonly fleetNodes: readonly ProcessNode[];
}

export interface ActiveAgentCounts {
    readonly activeCount: number;
    readonly stalledCount: number;
}

/** Count unique active agents across local, runtime, daemon fleet nodes, and delegated children, plus genuinely stalled ones. */
export function countActiveAgentsAndStalled(input: ActiveAgentCountInput): ActiveAgentCounts {
    const activeIds = new Set<string>();
    const stalledIds = new Set<string>();
    for (const agent of input.localAgents) {
        activeIds.add(agent.id);
        for (const child of agent.delegatedRun?.activeChildren ?? []) {
            if (!TERMINAL_CHILD_STATES.has(child.state))
                activeIds.add(child.id);
        }
    }
    for (const agent of input.runtimeAgents) {
        activeIds.add(agent.id);
    }
    for (const node of input.fleetNodes) {
        if (node.kind !== 'agent')
            continue;
        const raw = typeof node.raw === 'object' && node.raw !== null ? node.raw as Record<string, unknown> : undefined;
        if (raw?.['contractRole'] === 'owner')
            continue;
        if (ACTIVE_FLEET_AGENT_STATES.has(node.state)) {
            activeIds.add(node.id);
            if (node.state === 'stalled' || node.stall !== undefined)
                stalledIds.add(node.id);
        }
    }
    return { activeCount: activeIds.size, stalledCount: stalledIds.size };
}
export interface WorkTreeSources {
    /** Lightweight owner lookup; does not clone an agent transcript. */
    readonly contract?: ((agentId: string) => ContractView | undefined) | undefined;
    readonly callTiming?: ((callId: string) => CallTiming | undefined) | undefined;
    /** Wall time of the turn answering the user message at this absolute index. */
    readonly turnTiming?: ((userMessageIndex: number) => TurnTiming | undefined) | undefined;
    readonly agent?: ((agentId: string) => AgentLaneInfo | null) | undefined;
    /** Call ids a permission prompt is holding right now. */
    readonly waitingCallIds?: (() => ReadonlySet<string>) | undefined;
    /** Whether the main conversation is working on a turn right now. */
    readonly turnActive?: (() => boolean) | undefined;
    /**
     * How the turn answering the user message at this index ended, when it is
     * known from a live turn-end event or the session's saved record. Checked
     * against the message's fingerprint by the model.
     */
    readonly turnOutcome?: ((userMessageIndex: number) => {
        readonly outcome: TurnOutcome;
        readonly fingerprint: string;
    } | undefined) | undefined;
    readonly now?: (() => number) | undefined;
}
/** Most calls whose timing is kept; the oldest go first. */
const MAX_CALLS = 5000;
/** Most turns whose timing is kept. */
const MAX_TURNS = 1000;
/**
 * Tool and turn timings, fed by the runtime's tool and turn events. Bounded:
 * a long session keeps the most recent MAX_CALLS calls and MAX_TURNS turns,
 * and a call that falls out simply renders without a time.
 */
export class WorkTreeTimingStore {
    private readonly calls = new Map<string, {
        startedAt?: number | undefined;
        durationMs?: number | undefined;
    }>();
    private readonly turns = new Map<number, {
        startedAt: number;
        endedAt?: number | undefined;
        outcome?: TurnOutcome | undefined;
        fingerprint?: string | undefined;
    }>();
    private openTurn: number | undefined;
    callStarted(callId: string, startedAt: number): void {
        const known = this.calls.get(callId);
        this.calls.delete(callId);
        this.calls.set(callId, { ...known, startedAt });
        this.trim(this.calls, MAX_CALLS);
    }
    callSettled(callId: string, durationMs: number | undefined, endedAt: number): void {
        const known = this.calls.get(callId);
        const started = known?.startedAt ?? (durationMs !== undefined ? endedAt - durationMs : undefined);
        const duration = durationMs ?? (started !== undefined ? endedAt - started : undefined);
        this.calls.delete(callId);
        this.calls.set(callId, { startedAt: started, durationMs: duration });
        this.trim(this.calls, MAX_CALLS);
    }
    turnStarted(userMessageIndex: number, startedAt: number, fingerprint?: string | undefined): void {
        this.turns.delete(userMessageIndex);
        this.turns.set(userMessageIndex, fingerprint !== undefined ? { startedAt, fingerprint } : { startedAt });
        this.openTurn = userMessageIndex;
        this.trim(this.turns, MAX_TURNS);
    }
    /** Whether the turn answering this user message is still running. */
    isTurnOpen(userMessageIndex: number): boolean {
        return this.openTurn === userMessageIndex;
    }
    /**
     * Close the open turn with how it ended. Returns the closed turn's index and
     * record, or undefined when no turn was open.
     */
    turnEnded(endedAt: number, outcome: TurnOutcome = 'completed'): {
        readonly index: number;
        readonly timing: TurnTiming;
    } | undefined {
        if (this.openTurn === undefined)
            return undefined;
        const index = this.openTurn;
        const turn = this.turns.get(index);
        this.openTurn = undefined;
        if (!turn)
            return undefined;
        if (turn.endedAt === undefined) {
            turn.endedAt = endedAt;
            turn.outcome = outcome;
        }
        return { index, timing: turn };
    }
    callTiming(callId: string): CallTiming | undefined {
        return this.calls.get(callId);
    }
    turnTiming(userMessageIndex: number): TurnTiming | undefined {
        return this.turns.get(userMessageIndex);
    }
    clear(): void {
        this.calls.clear();
        this.turns.clear();
        this.openTurn = undefined;
    }
    private trim<K, V>(map: Map<K, V>, max: number): void {
        while (map.size > max) {
            const oldest = map.keys().next();
            if (oldest.done)
                return;
            map.delete(oldest.value);
        }
    }
}
