/** Agents that a program starts over `goodvibes mcp serve`. They work in the GoodVibes that runs, where the user sees them. */
import { Database } from 'bun:sqlite';
import { basename, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { isRefused } from '@goodvibes/client-runtime';
import { AGENT_MODEL_SETTINGS, storedAgentModels, type AgentModel, type PermissionMode } from '@goodvibes/contracts';
import type { DelegateBringRequest, DelegateToolRequest, DelegateToolResponse, DelegateWaitRequest, DelegateWaitResponse } from '@goodvibes/tools-core';
import { toldOfBroughtIn, type BroughtIn } from '../../daemon/src/agent-copies.ts';
import { toldOfAgentModels, type ModelsForTools } from '../../daemon/src/rpc-agent-models.ts';
import { runningService, withDaemonRpcSession, type CallRpc } from './cli-daemon-bootstrap.ts';
import type { StartedIn } from './session-folder.ts';

/** Between two questions to a GoodVibes that is ending. */
const ASK_AGAIN_MS = 500;

type Begun = Pick<DelegateToolResponse, 'sessionId' | 'worktreePath' | 'branchName' | 'hostNodeId' | 'summary'>;

interface ModelsThere {
  readonly models: readonly AgentModel[];
  readonly usable?: readonly AgentModel[];
}

export interface AgentsInService {
  /** Which models the user wants for agents, in words. It is read where they are stored, so GoodVibes needn't run for it. */
  readonly modelsForAgents: () => string;
  readonly models: ModelsForTools;
  readonly onDelegate: (req: DelegateToolRequest) => Promise<DelegateToolResponse>;
  readonly onDelegateWait: (req: DelegateWaitRequest) => Promise<DelegateWaitResponse>;
  readonly onDelegateBring: (req: DelegateBringRequest) => Promise<string>;
}

function toldOfModels(dataDir: string): string {
  let db: Database | undefined;
  try {
    db = new Database(join(dataDir, 'goodvibes.db'), { readonly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    const rows = db.query<{ key: string; value_json: string }, [string, string]>('SELECT key, value_json FROM settings WHERE substr(key, 1, length(?)) = ?').all(AGENT_MODEL_SETTINGS, AGENT_MODEL_SETTINGS);
    return toldOfAgentModels(storedAgentModels(rows.map((row) => [row.key.slice(AGENT_MODEL_SETTINGS.length), JSON.parse(row.value_json) as unknown])).map(({ entry }) => entry));
  } catch {
    // Without a database there are none yet. Agents get what the service gives them in any case.
    return '';
  } finally {
    db?.close();
  }
}

/** @param level what the program itself may do, which goes for its agents too */
export function agentsInService(dataDir: string, level: PermissionMode, errOut: (text: string) => void): AgentsInService {
  const inService = async <T>(work: (callRpc: CallRpc) => Promise<T>): Promise<T> => {
    if (!await runningService(dataDir)) throw new Error('Agents work in GoodVibes, and it is not running. Start it with `goodvibes serve`, then try again.');
    return withDaemonRpcSession({ standalone: false, dataDir, errOut, requireLiveDaemon: true }, work);
  };
  const modelsThere = (withUsable: boolean, signal?: AbortSignal): Promise<ModelsThere> => inService((callRpc) => callRpc('agents.models', { withUsable }, { signal }));
  const changeModels = (change: { readonly add?: AgentModel; readonly remove?: AgentModel }): Promise<void> => inService(async (callRpc) => {
    await callRpc('agents.changeModels', change);
  });
  return {
    modelsForAgents: () => toldOfModels(dataDir),
    models: {
      all: async () => (await modelsThere(false)).models,
      usable: async (signal) => (await modelsThere(true, signal)).usable ?? [],
      add: (add) => changeModels({ add }),
      remove: ({ driverId, model }) => changeModels({ remove: { driverId, model } }),
    },
    onDelegate: ({ folder, title, prompt, driverId, model: named, targetNodeId, placement, signal }) => inService(async (callRpc) => {
      const project = await callRpc<StartedIn>('project.upsert', { name: basename(folder) || 'workspace', path: folder, orProjectAbove: true }, { signal });
      // Of a program that is named alone it is the model the user has chosen for agents.
      const model = named ?? (driverId ? (await callRpc<ModelsThere>('agents.models', {}, { signal })).models.find((one) => one.driverId === driverId)?.model : undefined);
      const begun = await callRpc<Begun>('delegate.spawn', {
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
      return { ...begun, status: 'running' };
    }),
    onDelegateBring: ({ childSessionId: sessionId, conflicts }) => inService(async (callRpc) =>
      toldOfBroughtIn(await callRpc<BroughtIn>('agents.bringIn', { sessionId, ...(conflicts === undefined ? {} : { conflicts }) }))),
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
