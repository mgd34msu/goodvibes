/**
 * Which programs run for which session. A driver starts its program somewhere below the call that opened
 * the session or sent a message, so the session is taken from there and not from the driver.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isInUnit, listensOnPort, readProcesses, type SeenProcess } from '@goodvibes/sandbox';
import { belongsTo, type ProgramIdentity } from './program-remains.ts';

interface SessionProgram extends ProgramIdentity {
  readonly pid: number;
  /** When it got its first message. What it started before that, it needs for itself: MCP servers. */
  firstMessageAt?: number | undefined;
}

const currentSession = new AsyncLocalStorage<string>();
const running = new Map<string, Set<SessionProgram>>();

/** The programs started during `work` run for this session. */
export function workForSession<Result>(sessionId: string, work: () => Result): Result {
  return currentSession.run(sessionId, work);
}

/** Call when a program has started. */
export function noteStart(program: ProgramIdentity & { readonly pid: number }, exited: Promise<unknown>): void {
  const sessionId = currentSession.getStore();
  if (sessionId === undefined) return;
  const programs = running.get(sessionId) ?? new Set<SessionProgram>();
  running.set(sessionId, programs);
  const entry: SessionProgram = { ...program };
  programs.add(entry);
  const remove = (): void => {
    programs.delete(entry);
    if (programs.size === 0 && running.get(sessionId) === programs) running.delete(sessionId);
  };
  void exited.then(remove, remove);
}

/** Call when a program of the session has got a message. */
export function noteMessage(sessionId: string): void {
  for (const program of running.get(sessionId) ?? []) program.firstMessageAt ??= Date.now();
}

/** Whether something the agent started for the user, such as a development server, listens on a TCP port. */
export async function hasServerRunning(sessionId: string): Promise<boolean> {
  const programs = [...running.get(sessionId) ?? []].filter(({ firstMessageAt }) => firstMessageAt !== undefined);
  if (programs.length === 0) return false;
  const seen = await readProcesses();
  const found = await Promise.all(programs.map(async (program) => {
    const isOwn = await Promise.all(seen.map(async (one) =>
      belongsTo(one, program) || (program.unit !== undefined && isInUnit(one.pid, program.unit))));
    const own = seen.filter((one, i) => isOwn[i] && one.pid !== program.pid);
    const isOlder = (one: SeenProcess): boolean => one.startedAt < program.firstMessageAt!;
    const forTheUser = own.filter((one) => !isOlder(one) && !own.some((parent) => parent.pid === one.parentPid && isOlder(parent)));
    return listensOnPort(forTheUser.map(({ pid }) => pid));
  }));
  return found.includes(true);
}
