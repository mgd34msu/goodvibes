/**
 * Which programs run for which session. A driver starts its program somewhere below the call that opened
 * the session or sent a message, so the session is taken from there and not from the driver.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isInUnit, listensOnPort, OUT_OF_MEMORY, readProcesses, watchMemory, type SeenProcess } from '@goodvibes/sandbox';
import { belongsTo, type ProgramIdentity } from './orphan-process-cleanup.ts';

interface SessionProgram extends ProgramIdentity {
  readonly pid: number;
  /** When it got its first message. What it started before that, it needs for itself: MCP servers. */
  firstMessageAt?: number | undefined;
}

/** The end of a program can be seen this much later than what it did to the reply. */
const SEEN_LATER_MS = 1_000;

const currentSession = new AsyncLocalStorage<string>();
const running = new Map<string, Set<SessionProgram>>();
/** For each session that works on a reply: called when a program of it ends meanwhile. */
const onProgramEnd = new Map<string, () => void>();

/** The programs started during `work`, a reply, run for this session. When one of them ended for want of memory, the error says so. */
export async function workForSession<Result>(sessionId: string, work: () => Promise<Result>): Promise<Result> {
  const hasRunOut = watchMemory();
  const { promise: programEnd, resolve: noteEnd } = Promise.withResolvers<true>();
  const onEnd = (): void => noteEnd(true);
  onProgramEnd.set(sessionId, onEnd);
  try {
    return await currentSession.run(sessionId, work);
  } catch (err) {
    if (err instanceof Error && hasRunOut()) {
      const isSeen = await Promise.race([programEnd, new Promise((resolve) => { setTimeout(resolve, SEEN_LATER_MS); })]);
      // Not every error lets its message be set.
      if (isSeen) Object.defineProperty(err, 'message', { value: `${err.message.replace(/\.$/, '')}. ${OUT_OF_MEMORY}`, configurable: true, writable: true });
    }
    throw err;
  } finally {
    if (onProgramEnd.get(sessionId) === onEnd) onProgramEnd.delete(sessionId);
  }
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
    onProgramEnd.get(sessionId)?.();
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
