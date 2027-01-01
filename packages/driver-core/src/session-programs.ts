/**
 * Which programs run for which session. A driver starts its program somewhere below the call that opened
 * the session or sent a message, so the session is taken from there and not from the driver.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  argumentsOf, isInUnit, listensOnPort, OUT_OF_MEMORY, readProcesses, watchMemory, withChildren, type SeenProcess,
} from '@goodvibes/sandbox';
import type { DriverBackgroundWork } from './background-work.ts';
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

interface Started {
  /** Everything below the program, without itself. */
  readonly own: readonly SeenProcess[];
  /** Whether it ran before the first message. */
  readonly isOlder: (one: SeenProcess) => boolean;
}

/** What each program of the session has started and still runs. */
async function startedBy(sessionId: string): Promise<readonly Started[]> {
  const programs = [...running.get(sessionId) ?? []].filter(({ firstMessageAt }) => firstMessageAt !== undefined);
  if (programs.length === 0) return [];
  const seen = await readProcesses();
  return Promise.all(programs.map(async (program): Promise<Started> => {
    const isOwn = await Promise.all(seen.map(async (one) =>
      belongsTo(one, program) || (program.unit !== undefined && isInUnit(one.pid, program.unit))));
    return {
      own: seen.filter((one, i) => isOwn[i] && one.pid !== program.pid),
      isOlder: (one) => one.startedAt < program.firstMessageAt!,
    };
  }));
}

/** Whether something the agent started for the user, such as a development server, listens on a TCP port. */
export async function hasServerRunning(sessionId: string): Promise<boolean> {
  const found = await Promise.all((await startedBy(sessionId)).map(({ own, isOlder }) => {
    const forTheUser = own.filter((one) => !isOlder(one) && !own.some((parent) => parent.pid === one.parentPid && isOlder(parent)));
    return listensOnPort(forTheUser.map(({ pid }) => pid));
  }));
  return found.includes(true);
}

/** The words of a command, however a shell was given them. */
const bare = (command: string): string => command.replace(/[\s'"\\]+/g, '');

/**
 * What of this work of the session's program comes to an end. A command does not when what it has started listens on a TCP
 * port, as a server does.
 */
export async function withoutServers(sessionId: string, work: readonly DriverBackgroundWork[]): Promise<readonly DriverBackgroundWork[]> {
  const commands = work.flatMap(({ id, command }) => (command === undefined ? [] : [{ id, text: bare(command) }]));
  if (commands.length === 0) return work;
  const recent = (await startedBy(sessionId)).flatMap(({ own, isOlder }) => own.filter((one) => !isOlder(one)));
  const roots = recent.filter((one) => !recent.some(({ pid }) => pid === one.parentPid));
  const shells = await Promise.all(roots.map(async (root) => {
    const all = withChildren(recent, (one) => one === root);
    const [isServer, texts] = await Promise.all([
      listensOnPort(all.map(({ pid }) => pid)),
      Promise.all(all.map(async (one) => bare((await argumentsOf(one)).join(' ')))),
    ]);
    return { isServer, texts: texts.filter(Boolean) };
  }));
  // A shell can put the command in its own place, and then only the end of the text is left.
  const runs = (texts: readonly string[], text: string): boolean => texts.some((one) => one.includes(text) || text.endsWith(one));
  const isServer = new Set<string>();
  const isOpen = new Set(shells);
  const unfound: string[] = [];
  for (const { id, text } of commands) {
    const own = text ? shells.filter(({ texts }) => runs(texts, text)) : [];
    for (const shell of own) isOpen.delete(shell);
    if (own.length === 0) unfound.push(id);
    else if (own.every((shell) => shell.isServer)) isServer.add(id);
  }
  // Those that show their text nowhere are servers when everything else that runs is one.
  if (isOpen.size >= unfound.length && [...isOpen].every((shell) => shell.isServer)) for (const id of unfound) isServer.add(id);
  return work.filter(({ id }) => !isServer.has(id));
}
