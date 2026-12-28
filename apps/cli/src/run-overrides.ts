/** What `--mode`, `--autonomy`, `--effort` and `--system-prompt` say: it holds for one chat, as long as this run works in it. */
import type { AutonomyLevel, PermissionMode, ReasoningEffort } from '@goodvibes/contracts';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

type Client = Pick<GoodVibesClient, 'call'>;

interface ChatOverrides {
  readonly permissionMode?: PermissionMode | undefined;
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly systemPrompt?: string | undefined;
}

export interface RunOverrides {
  readonly sessionId: string;
  readonly previous: ChatOverrides | null;
  /** What the run asked for, and what the chat had then. */
  readonly asked: ChatOverrides;
  readonly set: ChatOverrides;
}

interface OverridesAnswer {
  readonly previous?: ChatOverrides | null;
  readonly now?: ChatOverrides | null;
}

export async function setForRun(client: Client, sessionId: string, asked: ChatOverrides): Promise<RunOverrides> {
  const answer = await client.call<OverridesAnswer | null>('session.setOverrides', { sessionId, ...asked });
  return { sessionId, asked, previous: answer?.previous ?? null, set: answer?.now ?? asked };
}

/** Gives the chat back what it had. What was picked in it since stays. */
export async function takeBackFromRun(client: Client, { sessionId, asked, previous, set }: RunOverrides): Promise<void> {
  const answer = await client.call<OverridesAnswer | null>('session.setOverrides', { sessionId });
  const now = answer?.now === undefined ? set : answer.now ?? {};
  const isAsSet = (key: keyof ChatOverrides): boolean => now[key] === set[key];
  const back = {
    ...((asked.permissionMode || asked.autonomyLevel) && isAsSet('permissionMode') && isAsSet('autonomyLevel')
      ? previous?.permissionMode && !previous.autonomyLevel
        ? { permissionMode: previous.permissionMode }
        : { autonomyLevel: previous?.autonomyLevel ?? null }
      : {}),
    ...(asked.reasoningEffort && isAsSet('reasoningEffort') ? { reasoningEffort: previous?.reasoningEffort ?? null } : {}),
    ...(asked.systemPrompt && isAsSet('systemPrompt') ? { systemPrompt: previous?.systemPrompt ?? null } : {}),
  };
  if (Object.keys(back).length > 0) await client.call('session.setOverrides', { sessionId, ...back });
}
