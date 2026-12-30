/** Agents that a program starts over `goodvibes mcp serve`. They work in the GoodVibes that runs, where the user sees them. */
import { basename } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { isRefused } from '@goodvibes/client-runtime';
import type { PermissionMode } from '@goodvibes/contracts';
import type { DelegateToolRequest, DelegateToolResponse, DelegateWaitRequest, DelegateWaitResponse } from '@goodvibes/tools-core';
import { runningService, withDaemonRpcSession, type CallRpc } from './cli-daemon-bootstrap.ts';
import type { StartedIn } from './session-folder.ts';

/** Between two questions to a GoodVibes that is ending. */
const ASK_AGAIN_MS = 500;

interface Begun extends Pick<DelegateToolResponse, 'sessionId' | 'worktreePath' | 'branchName' | 'hostNodeId'> {
  readonly warning?: string | undefined;
  readonly whyHere?: string | undefined;
}

export interface AgentsInService {
  readonly onDelegate: (req: DelegateToolRequest) => Promise<DelegateToolResponse>;
  readonly onDelegateWait: (req: DelegateWaitRequest) => Promise<DelegateWaitResponse>;
}

/** @param level what the program itself may do, which goes for its agents too */
export function agentsInService(dataDir: string, level: PermissionMode, errOut: (text: string) => void): AgentsInService {
  const inService = async <T>(work: (callRpc: CallRpc) => Promise<T>): Promise<T> => {
    if (!await runningService(dataDir)) throw new Error('Agents work in GoodVibes, and it is not running. Start it with `goodvibes serve`, then try again.');
    return withDaemonRpcSession({ standalone: false, dataDir, errOut, requireLiveDaemon: true }, work);
  };
  return {
    onDelegate: ({ folder, title, prompt, driverId, model, targetNodeId, placement, signal }) => inService(async (callRpc) => {
      const project = await callRpc<StartedIn>('project.upsert', { name: basename(folder) || 'workspace', path: folder, orProjectAbove: true }, { signal });
      const { warning, whyHere, ...begun } = await callRpc<Begun>('delegate.spawn', {
        projectId: project.id,
        ...(project.startIn ? { startIn: project.startIn } : {}),
        title,
        prompt,
        ...(driverId ? { driverId } : {}),
        ...(model ? { model } : {}),
        ...(targetNodeId ? { targetNodeId } : {}),
        ...(placement ? { placement } : {}),
        permissionMode: level,
      }, { signal });
      return { ...begun, status: 'running', summary: [title, warning, whyHere].filter(Boolean).join(' — ') };
    }),
    onDelegateWait: ({ childSessionId: sessionId, timeoutMs, signal }) => inService(async (callRpc) => {
      const endsAt = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
      // While GoodVibes is there it says itself that the time is over, with what the agent has written until then.
      const isOver = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs + ASK_AGAIN_MS);
      const stop = AbortSignal.any([signal, isOver].filter((one) => one !== undefined));
      for (;;) {
        const left = endsAt === undefined ? {} : { timeoutMs: Math.max(1, endsAt - Date.now()) };
        try {
          return await callRpc<DelegateWaitResponse>('delegate.wait', { sessionId, ...left }, { signal: stop, isRepeatable: true });
        } catch (err) {
          if (isOver?.aborted && !signal?.aborted) return { sessionId, status: 'timeout', content: '' };
          // It goes on with the agent once it has started again.
          if (!isRefused(err, 'CUT_OFF_BY_END')) throw err;
          await pause(ASK_AGAIN_MS);
        }
      }
    }),
  };
}
