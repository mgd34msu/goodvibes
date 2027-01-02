/** Bringing in what an agent has done in its copy of the project, as every app says it. */
import { worksInCopy, type SessionRecord } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';

export const BRING_IN = 'agents.bringIn';

/** Whose files count where the project and the agent have both changed the same place. */
export type WhoseFiles = 'project' | 'agent';

/** What came of it. Nothing has come in when it isn't `ok`, and with `conflicts` it can be done again with `WhoseFiles`. */
export interface BroughtIn {
  readonly ok: boolean;
  readonly text: string;
  readonly conflicts: readonly string[];
}

export const BRING_IN_WORDS = {
  label: 'Bring into the project',
  doing: 'Bringing it in',
  project: "Take the project's files",
  agent: "Take the agent's files",
} as const;

/** The chat of an agent with a copy on this computer. What one does on another machine comes into the project by itself. */
export const agentWithCopy = (
  sessions: readonly SessionRecord[],
  { sessionId, hostNodeId }: { readonly sessionId?: string | undefined; readonly hostNodeId?: string | undefined },
): SessionRecord | undefined => (sessionId === undefined || hostNodeId !== undefined ? undefined : sessions.find((session) => session.id === sessionId && worksInCopy(session)));

export const bringIn = async (call: ProgramRpcCall, sessionId: string, conflicts?: WhoseFiles): Promise<BroughtIn> =>
  await call(BRING_IN, { sessionId, ...(conflicts === undefined ? {} : { conflicts }) }) as BroughtIn;
