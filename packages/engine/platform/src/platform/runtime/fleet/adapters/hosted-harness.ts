/**
 * Hosted CLI Harness (`claude`, `codex app-server`, `agy acp`, `opencode acp`)
 * -> Fleet `ProcessNode` adapter.
 *
 * Surfaces live ToS-safe hosted CLI harness sessions alongside ACP host rows as
 * steerable, interruptible, stoppable Fleet nodes. Interactive sessions waiting
 * on a tool/command approval surface `state: 'awaiting-approval'` with
 * `needsAttention: { reason: 'approval', detail }`.
 */
import type { HostedHarnessManager, HostedHarnessSessionSnapshot } from '../../../harnesses/index.js';
import type { ProcessNode, ProcessState } from '../types.js';

export interface HostedHarnessFleetRaw {
  readonly kind: 'hosted-harness';
  readonly snapshot: HostedHarnessSessionSnapshot;
}

export function hostedHarnessNodeId(sessionId: string): string {
  return `harness:${sessionId}`;
}

export function isHostedHarnessRaw(raw: unknown): raw is HostedHarnessFleetRaw {
  if (!raw || typeof raw !== 'object') return false;
  return (raw as { kind?: unknown }).kind === 'hosted-harness';
}

function mapHarnessState(snapshot: HostedHarnessSessionSnapshot): ProcessState {
  switch (snapshot.state) {
    case 'starting':
      return 'queued';
    case 'idle':
      return 'idle';
    case 'running':
      return 'executing-tool';
    case 'awaiting-approval':
      return 'awaiting-approval';
    case 'failed':
      return 'failed';
    case 'stopped':
      return 'killed';
  }
}

function harnessActivity(snapshot: HostedHarnessSessionSnapshot, now: number): ProcessNode['currentActivity'] {
  if (snapshot.error) {
    return {
      kind: 'output-line',
      text: `${snapshot.error.stage} failed: ${snapshot.error.message}`.slice(0, 200),
      at: snapshot.completedAt ?? now,
    };
  }
  if (snapshot.pendingApproval) {
    return {
      kind: 'tool',
      text: snapshot.pendingApproval.summary.slice(0, 200),
      toolName: snapshot.pendingApproval.toolName,
      at: now,
    };
  }
  if (snapshot.progress) {
    return {
      kind: 'output-line',
      text: snapshot.progress.slice(-200),
      at: snapshot.progressAt ?? now,
    };
  }
  return undefined;
}

/** Adapt a HostedHarnessSessionSnapshot into a Fleet ProcessNode. */
export function adaptHostedHarness(snapshot: HostedHarnessSessionSnapshot, now: number): ProcessNode {
  const state = mapHarnessState(snapshot);
  const live = snapshot.state !== 'failed' && snapshot.state !== 'stopped';
  const activity = harnessActivity(snapshot, now);
  return {
    id: hostedHarnessNodeId(snapshot.id),
    kind: 'acp-agent',
    serves: 'you',
    label: snapshot.title,
    task: snapshot.cwd,
    state,
    startedAt: snapshot.startedAt,
    ...(snapshot.completedAt !== undefined ? { completedAt: snapshot.completedAt } : {}),
    elapsedMs: Math.max(0, (snapshot.completedAt ?? now) - snapshot.startedAt),
    usage: undefined,
    ...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
    provider: snapshot.harnessId,
    costUsd: null,
    costState: 'unpriced',
    ...(activity !== undefined ? { currentActivity: activity } : {}),
    capabilities: {
      interruptible: live,
      killable: live,
      pausable: false,
      resumable: false,
      steerable: live && snapshot.state !== 'running',
    },
    ...(snapshot.pendingApproval
      ? {
          needsAttention: {
            reason: 'approval' as const,
            detail: snapshot.pendingApproval.summary.slice(0, 200),
          },
        }
      : {}),
    ...(snapshot.threadId ? { sessionRef: { sessionId: snapshot.threadId } } : {}),
    ...(snapshot.cwd ? { projectRoot: snapshot.cwd } : {}),
    raw: { kind: 'hosted-harness', snapshot } satisfies HostedHarnessFleetRaw,
  };
}

/** Fleet steer dispatch for a hosted CLI harness node. */
export function steerHostedHarnessNode(
  manager: Pick<HostedHarnessManager, 'steer'> | undefined,
  node: ProcessNode,
  text: string,
): { readonly queued: true; readonly messageId: string } | { readonly queued: false; readonly reason: string } {
  if (!isHostedHarnessRaw(node.raw)) {
    return { queued: false, reason: 'node is not a hosted harness session' };
  }
  if (!manager) {
    return { queued: false, reason: 'no hosted harness manager configured' };
  }
  const result = manager.steer(node.raw.snapshot.id, text);
  return result.queued
    ? { queued: true, messageId: crypto.randomUUID() }
    : { queued: false, reason: result.reason };
}

/** Fleet interrupt dispatch for a hosted CLI harness node. */
export function interruptHostedHarnessNode(
  manager: Pick<HostedHarnessManager, 'interrupt'> | undefined,
  node: ProcessNode,
  onError: (id: string, error: unknown) => void,
): boolean {
  if (!isHostedHarnessRaw(node.raw) || !manager) return false;
  const sessionId = node.raw.snapshot.id;
  void manager.interrupt(sessionId).catch((error) => onError(sessionId, error));
  return true;
}

/** Fleet kill dispatch for a hosted CLI harness node. */
export function killHostedHarnessNode(
  manager: Pick<HostedHarnessManager, 'stop'> | undefined,
  node: ProcessNode,
  onError: (id: string, error: unknown) => void,
): string[] {
  if (!isHostedHarnessRaw(node.raw) || !manager) return [];
  const sessionId = node.raw.snapshot.id;
  void manager.stop(sessionId).catch((error) => onError(sessionId, error));
  return [node.id];
}
