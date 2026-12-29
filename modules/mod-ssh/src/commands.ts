/**
 * Commands on the registered SSH hosts. Each runs until it is done or stopped, however long that takes, and what it writes
 * can be read as it comes and afterwards.
 */
import { randomUUID } from 'node:crypto';
import { constants, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { lastChars } from '@goodvibes/contracts';
import { sshHostKeyText, type SshHostKey, type SshRun, type SshRunOutput } from '@goodvibes/contracts/ssh-runs';
import { ensurePrivateSafeTmpCwd, LongOutput, overSsh, runContained, unrefTimer, wholeCharacters } from '@goodvibes/sandbox';

/** What the agent gets of an output, as from its commands on this machine. */
const SHOWN_BYTES = 64 * 1024;
/** So many commands that are over stay in the list, with their output. */
const KEPT_RUNS = 50;
/** One answer has no more than this of an output. */
const PART_BYTES = 256 * 1024;
/** Each change between the two streams takes 8 bytes of memory. After so many, everything counts as normal output. */
const MANY_CHANGES = 1_000_000;
/** The script that ends a command gives up after about 5 s. The rest is for the way there and back. */
const STOP_WITHIN_MS = 15_000;
/** After it has ended, how long ssh may take to hand over the last of its output. */
const LAST_OUTPUT_MS = 2_000;

/** A registered host, as it is reached for one command. */
export interface SshTarget {
  readonly hostId: string;
  /** What the person calls it. */
  readonly host: string;
  /** Where its output comes from, for the record of what a conversation has read. */
  readonly origin: string;
  readonly username: string;
  readonly port: number;
  /** The name that its key is stored under, with its port where that is not 22. */
  readonly knownAs: string;
  /** The addresses to try, one after the other until one answers. */
  readonly addresses: readonly string[];
  /** What `ssh` is told about the host. */
  readonly options: readonly string[];
}

export interface SshProgramOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs?: number | undefined;
  readonly input?: Uint8Array | undefined;
  readonly onOutput: (piece: Uint8Array) => Promise<void> | void;
  readonly onErrorOutput: (piece: Uint8Array) => Promise<void> | void;
}

/** Runs `ssh`. Output comes in pieces, or for a stand-in with the answer. */
export type SshRunner = (args: readonly string[], options: SshProgramOptions) => Promise<{
  readonly exitCode: number;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
}>;

export const runSsh: SshRunner = (args, options) =>
  runContained(['ssh', ...args], { cwd: ensurePrivateSafeTmpCwd('goodvibes-ssh'), ...options });

/**
 * For a shell on the host, which is started over the connection of the command: ends all that is below that connection,
 * and what is in the process groups of it. It reads this from its input, so no shell of the user's changes anything in it.
 */
const END_COMMAND = String.raw`
top=$PPID known= live= isRead=
list() {
  ps -A -o pid= -o ppid= -o pgid= -o stat= 2>/dev/null | awk -v top="$top" -v me="$$" -v known="$known" '
    { pid[NR] = $1; parent[$1] = $2; group[$1] = $3; if ($4 ~ /^Z/) over[$1] = 1 }
    END {
      if (NR == 0) exit
      count = split(known, word, " ")
      for (i = 1; i <= count; i++) if (word[i] ~ /^g/) groups[substr(word[i], 2)] = 1; else mine[word[i]] = 1
      do {
        more = 0
        for (i = 1; i <= NR; i++) {
          p = pid[i]
          if (p == me || p == top || p <= 1) continue
          if (!(p in mine) && ((parent[p] == top) || (parent[p] in mine) || (group[p] in groups))) { mine[p] = 1; more = 1 }
          if ((p in mine) && group[p] != group[top] && !(group[p] in groups)) { groups[group[p]] = 1; more = 1 }
        }
      } while (more)
      print "read"
      for (p in mine) if ((p in parent) && !(p in over)) print p
      for (g in groups) print "g" g
    }'
}
look() {
  live= isRead=
  for one in $(list); do
    case $one in
      read) isRead=1 ;;
      g*) known="$known $one" ;;
      *) known="$known $one"; live="$live $one" ;;
    esac
  done
}
nap() { sleep 0.1 2>/dev/null || { sleep 1; n=$((n + 9)); }; n=$((n + 1)); }
n=0; look
while [ -z "$live" ] && [ $n -lt 10 ]; do nap; look; done
for signal in TERM KILL; do
  [ -n "$live" ] && kill -s $signal $live 2>/dev/null
  n=0
  while [ -n "$live" ] && [ $n -lt 20 ]; do nap; look; done
done
[ -n "$isRead" ] && [ -z "$live" ] && echo ENDED
# The text of a long command, which it couldn't delete itself when it had to be killed.
rm -f "${'$'}{TMPDIR:-/tmp}/gv-$top-"????????
exit 0
`;

/** ssh's own words that say nothing about why it ended. */
const NOT_A_REASON = /^(?:Authenticated to |Transferred: |Bytes per second: |Warning: Permanently added |\*\*|@|debug\d)/;
export const NO_WAY_THERE = /(?:Connection refused|Network is unreachable|No route to host|Connection timed out|Operation timed out|Address family not supported|Can(?:not|'t) assign requested address)/i;
const LINE_BROKE = /(?:^client_loop: |^Connection (?:to .+ )?(?:closed|reset) by |^Timeout, server |Broken pipe|Connection reset|Connection timed out|Connection corrupted)/m;
/** This one ssh doesn't put with its other words, but behind what the command has written as errors. */
const CLOSED_THERE = /Connection to \S+ closed by remote host\.\r\n$/;
const KEY_REFUSED = /^Host key verification failed\./m;

export const reasonIn = (said: string): string =>
  lastChars(said.split('\n').map((line) => line.trim()).filter((line) => line && !NOT_A_REASON.test(line)).join(' ').replace(/^ssh: /, ''), 600);

/** What a command writes, in one file in the order it comes. */
class RunOutput {
  readonly whole: LongOutput;
  /** For whoever asks for both streams by themselves. */
  readonly streams: readonly [LongOutput, LongOutput] | undefined;
  private bytes = 0;
  /** A character that has only begun, for each stream. */
  private readonly begun: [Uint8Array, Uint8Array] = [new Uint8Array(), new Uint8Array()];
  /** The places in the file where the other stream goes on. It begins with the normal output. */
  private readonly changes: number[] = [];

  constructor(private readonly folder: string, shownOfEach: number | undefined) {
    this.whole = new LongOutput(SHOWN_BYTES, { folder, shownAs: '$TMPDIR', from: 0 });
    if (shownOfEach !== undefined) this.streams = [new LongOutput(shownOfEach), new LongOutput(shownOfEach)];
  }

  add(stream: 0 | 1, piece: Uint8Array): Promise<void> {
    void this.streams?.[stream].add(piece);
    const all = this.begun[stream].length > 0 ? Buffer.concat([this.begun[stream], piece]) : piece;
    const end = wholeCharacters(all);
    this.begun[stream] = Buffer.from(all.subarray(end));
    return this.write(stream, all.subarray(0, end));
  }

  async finish(): Promise<void> {
    for (const stream of [0, 1] as const) void this.write(stream, this.begun[stream]);
    await this.whole.finish();
  }

  private write(stream: 0 | 1, piece: Uint8Array): Promise<void> {
    if (piece.length > 0 && this.changes.length % 2 !== stream && this.changes.length < MANY_CHANGES) this.changes.push(this.bytes);
    this.bytes += piece.length;
    return this.whole.add(piece);
  }

  private get path(): string | undefined {
    const { path } = this.whole.all;
    return path && join(this.folder, basename(path));
  }

  /** From a place on, or with a negative one the last bytes, which begin with a line then. */
  async read(from: number): Promise<Omit<SshRunOutput, 'run'>> {
    const { path, whole: { bytesInFile } } = this;
    const start = from < 0 ? Math.max(0, bytesInFile + from) : Math.min(from, bytesInFile);
    const bytes = Buffer.alloc(Math.min(PART_BYTES, bytesInFile - start));
    if (!path || bytes.length === 0) return { from: start, next: start, pieces: [] };
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw new Error('The file with the output of this command is gone.'); });
    const { bytesRead } = await file.read(bytes, 0, bytes.length, start).finally(() => file.close());
    const end = start + bytesRead < bytesInFile ? wholeCharacters(bytes.subarray(0, bytesRead)) || bytesRead : bytesRead;
    let at = 0;
    if (from < 0 && start > 0) {
      const line = bytes.indexOf('\n') + 1;
      if (line > 0 && line < end) at = line;
      else while (at < 3 && ((bytes[at] ?? 0) & 0xc0) === 0x80) at += 1;
    }
    const pieces: Array<{ stream: 0 | 1; base64: string }> = [];
    const first = start + at;
    for (let change = this.changesUntil(first); at < end; change += 1) {
      const until = Math.min(end, (this.changes[change] ?? Infinity) - start);
      pieces.push({ stream: change % 2 === 0 ? 0 : 1, base64: bytes.toString('base64', at, until) });
      at = until;
    }
    return { from: first, next: start + end, pieces };
  }

  /** How many changes there are up to a place in the file, with one right there. */
  private changesUntil(place: number): number {
    let [low, high] = [0, this.changes.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((this.changes[middle] ?? 0) <= place) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  discard(): void {
    if (this.path) rmSync(this.path, { force: true });
  }
}

type StopReason = 'person' | 'time' | 'service';

/** One command, with all that is needed to end it. */
interface OwnRun {
  readonly id: string;
  readonly target: SshTarget;
  readonly command: string;
  readonly sessionId: string | undefined;
  readonly output: RunOutput;
  readonly startedAt: number;
  readonly controller: AbortController;
  /** Goes up with everything there is to know of it. */
  news: number;
  readonly waiting: Set<() => void>;
  /** The connection it has or tries, by the socket over which another shell can be started there. */
  way: { readonly to: string; readonly socket: string } | undefined;
  stopping: Promise<void> | undefined;
  stopReason: StopReason | undefined;
  /** Whether the script has seen that everything of it has ended on the host. */
  hasEndedThere: boolean;
  /** `ssh` has ended. */
  isOver: boolean;
  /** When everything about it was known. */
  endedAt: number | undefined;
  /** What `ssh` ended with, and what the command did, where that is known. */
  sshExitCode: number;
  exitCode: number | undefined;
  ending: string | undefined;
  /** The connection broke, and with it went what could have said that it has ended. */
  isLost: boolean;
  hostKey: SshHostKey | undefined;
  /** Never fails. */
  done: Promise<void>;
}

export interface SshResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Something in the middle is missing. */
  readonly truncated: boolean;
}

export interface SshStart {
  readonly sessionId?: string | undefined;
  /** The folder for its output. */
  readonly folder?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** How much of each stream is kept to be shown by itself. */
  readonly shownOfEach?: number | undefined;
}

export class SshCommands {
  private readonly runs = new Map<string, OwnRun>();
  private folder: string | undefined;
  private ownFolder: string | undefined;

  constructor(
    private readonly run: SshRunner = runSsh,
    private readonly onChange?: () => void,
    /** The key a host shows, when it is not one that is known for it. */
    private readonly unknownKeyAt?: (target: SshTarget, address: string, signal: AbortSignal) => Promise<SshHostKey | undefined>,
  ) {}

  start(target: SshTarget, command: string, { sessionId, folder, timeoutMs, shownOfEach }: SshStart = {}): SshRun {
    const run: OwnRun = {
      id: `run_${randomUUID().slice(0, 8)}`,
      target,
      command,
      sessionId,
      output: new RunOutput(folder ?? ensurePrivateSafeTmpCwd('goodvibes-ssh'), shownOfEach),
      startedAt: Date.now(),
      controller: new AbortController(),
      news: 0,
      waiting: new Set(),
      way: undefined,
      stopping: undefined,
      stopReason: undefined,
      hasEndedThere: false,
      isOver: false,
      endedAt: undefined,
      sshExitCode: 255,
      exitCode: undefined,
      ending: undefined,
      isLost: false,
      hostKey: undefined,
      done: Promise.resolve(),
    };
    this.runs.set(run.id, run);
    const limit = timeoutMs === undefined ? undefined : setTimeout(() => void this.end(run, 'time'), timeoutMs);
    run.done = this.follow(run)
      .catch((err: unknown) => { run.ending = `ssh could not run: ${err instanceof Error ? err.message : String(err)}`; })
      .then(async () => {
        run.isOver = true;
        clearTimeout(limit);
        // The connection can close before it is read here that all has ended there.
        await run.stopping;
        await run.output.finish();
        run.endedAt = Date.now();
        if (run.stopReason) run.ending = stopWords(run, timeoutMs);
        this.tell(run);
        this.forgetOld();
        this.onChange?.();
      });
    this.onChange?.();
    return this.shown(run);
  }

  /** The newest first. */
  list(sessionId?: string): SshRun[] {
    return [...this.runs.values()].filter((run) => sessionId === undefined || run.sessionId === sessionId).reverse().map((run) => this.shown(run));
  }

  get(id: string): SshRun {
    return this.shown(this.own(id));
  }

  find(id: string): SshRun | undefined {
    const run = this.runs.get(id);
    return run && this.shown(run);
  }

  originOf(id: string): string {
    return this.own(id).target.origin;
  }

  get areRunning(): boolean {
    return [...this.runs.values()].some(({ endedAt }) => endedAt === undefined);
  }

  /** Once it has ended. */
  async ended(id: string): Promise<SshRun> {
    const run = this.own(id);
    await run.done;
    return this.shown(run);
  }

  /** All of what it has written so far, or its beginning and its end with a note of where the rest is. */
  async textOf(id: string): Promise<string> {
    const { output: { whole } } = this.own(id);
    await whole.settled();
    return whole.text();
  }

  /**
   * For whoever wants both streams by themselves, which has to be known at the start. `elsewhere` says where the rest of
   * a long one is. The exit code is that of `ssh`: 255 for its own errors, and for a command that a signal ended.
   */
  resultOf(id: string, elsewhere: string): SshResult {
    const { exitCode, sshExitCode, stopReason, output: { streams = [] } } = this.own(id);
    const [stdout, stderr] = streams.map((stream) => stream.text(undefined, elsewhere));
    return {
      exitCode: exitCode ?? sshExitCode,
      stdout: stdout ?? '',
      stderr: stderr ?? '',
      timedOut: stopReason === 'time',
      truncated: streams.some(({ whole }) => whole !== undefined),
    };
  }

  /** What it has written from a place on. With nothing there yet, this waits for something new, at most `waitMs`. */
  async read(id: string, from: number, waitMs: number, signal?: AbortSignal): Promise<SshRunOutput> {
    const run = this.own(id);
    const { news } = run;
    const isOver = run.endedAt !== undefined;
    const part = await run.output.read(from);
    if (part.pieces.length > 0 || isOver || waitMs <= 0) return { run: this.shown(run), ...part };
    if (run.news === news) await nextNews(run, waitMs, signal);
    const next = await run.output.read(from < 0 ? part.next : from);
    return { run: this.shown(run), ...next };
  }

  /** Ends it with everything it has started on the host. */
  async stop(id: string): Promise<SshRun> {
    const run = this.own(id);
    await this.end(run, 'person');
    return this.shown(run);
  }

  /** Takes one that is over out of the list, with its output. */
  forget(id: string): void {
    const run = this.own(id);
    if (run.endedAt === undefined) throw new Error('This command still runs. Stop it first.');
    run.output.discard();
    this.runs.delete(id);
    this.onChange?.();
  }

  /** The key of a host was trusted, or the old one forgotten: what its commands say of it isn't true any more. */
  updateHostKeys(knownAs: string, now: (key: SshHostKey) => SshHostKey | undefined): void {
    for (const run of this.runs.values()) {
      if (run.hostKey && run.target.knownAs === knownAs) run.hostKey = now(run.hostKey);
    }
    this.onChange?.();
  }

  /** The same can have been done in a terminal. */
  async compareHostKeysAgain(compare: (target: SshTarget, key: string) => Promise<SshHostKey | undefined>): Promise<void> {
    const asked = new Map<string, Promise<SshHostKey | undefined>>();
    const changed = await Promise.all([...this.runs.values()].map(async (run) => {
      const { hostKey, target } = run;
      if (!hostKey) return false;
      const id = `${target.knownAs} ${hostKey.key}`;
      const answer = asked.get(id) ?? compare(target, hostKey.key);
      asked.set(id, answer);
      const now = await answer;
      // One that was trusted or forgotten meanwhile is newer
      if (run.hostKey !== hostKey || JSON.stringify(now) === JSON.stringify(hostKey)) return false;
      run.hostKey = now;
      return true;
    }));
    if (changed.includes(true)) this.onChange?.();
  }

  /** Ends all of them. */
  async dispose(): Promise<void> {
    await Promise.all([...this.runs.values()].map((run) => this.end(run, 'service')));
    for (const run of this.runs.values()) run.output.discard();
    this.runs.clear();
    if (this.ownFolder) rmSync(this.ownFolder, { recursive: true, force: true });
    this.ownFolder = this.folder = undefined;
  }

  private own(id: string): OwnRun {
    const run = this.runs.get(id);
    if (!run) throw new Error(`There is no command ${id} on an SSH host. They are known until GoodVibes ends.`);
    return run;
  }

  private shown(run: OwnRun): SshRun {
    return {
      id: run.id,
      hostId: run.target.hostId,
      host: run.target.host,
      command: run.command,
      sessionId: run.sessionId,
      state: run.endedAt !== undefined ? 'ended' : run.stopping ? 'stopping' : 'running',
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      exitCode: run.exitCode,
      ending: run.ending,
      mayStillRun: run.endedAt !== undefined && (run.isLost || (run.stopReason && !run.hasEndedThere)) ? true : undefined,
      hostKey: run.hostKey,
      bytes: run.output.whole.all.bytes,
      kept: run.output.whole.bytesInFile,
    };
  }

  private tell(run: OwnRun): void {
    run.news += 1;
    for (const wake of run.waiting) wake();
  }

  private forgetOld(): void {
    const old = [...this.runs.values()].filter(({ endedAt }) => endedAt !== undefined).slice(0, -KEPT_RUNS);
    for (const run of old) {
      run.output.discard();
      this.runs.delete(run.id);
    }
  }

  /** For the sockets of the connections, whose paths can't be longer than 103 bytes, 17 of which ssh needs itself. */
  private socketFolder(): string {
    if (this.folder) return this.folder;
    const usual = ensurePrivateSafeTmpCwd('goodvibes-ssh');
    if (Buffer.byteLength(usual) <= 70) this.folder = usual;
    else this.folder = this.ownFolder = mkdtempSync('/tmp/gv-ssh-');
    return this.folder;
  }

  /** Tries the addresses of the host, and runs the command over the first that answers. */
  private async follow(run: OwnRun): Promise<void> {
    const { target: { addresses, username, options, host }, output, command, controller } = run;
    let lastErrors = '';
    const add = async (stream: 0 | 1, piece: Uint8Array): Promise<void> => {
      if (stream === 1) lastErrors = (lastErrors + Buffer.from(piece.subarray(-400)).toString('latin1')).slice(-400);
      await output.add(stream, piece);
      this.tell(run);
    };
    for (const [index, address] of addresses.entries()) {
      if (run.stopping) {
        run.hasEndedThere = true;
        return;
      }
      const isLast = index === addresses.length - 1;
      const socket = join(this.socketFolder(), `${run.id.slice(4)}${index}`);
      const log = `${socket}.log`;
      run.way = { to: `${username}@${address}`, socket };
      const { command: started, input } = overSsh(command);
      const res = await this.run([
        ...options,
        ...(input ? [] : ['-n']),
        // While there is another address to try, one that says nothing is given up soon.
        '-o', `ConnectTimeout=${isLast ? 120 : 10}`,
        // The host has to answer, not the command to say something.
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=4',
        '-o', 'ControlMaster=yes',
        '-o', `ControlPath=${inOption(socket)}`,
        // What ssh itself says goes here, and not into the output of the command.
        '-o', 'LogLevel=VERBOSE',
        '-E', log,
        // Nothing after this is taken for an option.
        '--', run.way.to, started,
      ], { signal: controller.signal, ...(input ? { input } : {}), onOutput: (piece) => add(0, piece), onErrorOutput: (piece) => add(1, piece) })
        .finally(() => { run.way = undefined; });
      const said = `${takeText(log)}\n${CLOSED_THERE.exec(lastErrors)?.[0] ?? ''}`;
      const isConnected = /^Authenticated to /m.test(said);
      const words = `${said}\n${res.stderr ?? ''}`;
      if (res.exitCode === 255 && !isConnected && !isLast && !run.stopping && !res.stdout && NO_WAY_THERE.test(words)) continue;
      if (res.stdout) await add(0, Buffer.from(res.stdout));
      if (res.stderr) await add(1, Buffer.from(res.stderr));
      run.sshExitCode = res.exitCode;
      if (res.exitCode === 255 && !isConnected && !run.stopping && KEY_REFUSED.test(words)) {
        run.hostKey = await this.unknownKeyAt?.(run.target, address, controller.signal).catch(() => undefined);
      }
      if (run.stopping) {
        if (!isConnected) run.hasEndedThere = true;
      } else if (res.exitCode !== 255) {
        run.exitCode = res.exitCode;
        run.ending = res.exitCode === 0 ? 'Done.' : `Ended with exit code ${res.exitCode}.`;
      } else if (run.hostKey) {
        run.ending = `Nothing was run. ${sshHostKeyText(host, run.hostKey)}`;
      } else if (!isConnected) {
        run.ending = `There was no connection to ${host}: ${reasonIn(words) || 'ssh gave no reason'}`;
      } else if (LINE_BROKE.test(said)) {
        run.isLost = true;
        run.ending = `The connection to ${host} broke, so the command may still run there. ${reasonIn(said)}`;
      } else {
        run.exitCode = 255;
        run.ending = 'Ended with exit code 255, or by a signal.';
      }
      return;
    }
  }

  private async end(run: OwnRun, reason: StopReason): Promise<void> {
    if (run.endedAt !== undefined) return;
    // One that ended by itself just now was not stopped.
    if (!run.stopping && !run.isOver) {
      run.stopReason = reason;
      run.stopping = this.endThere(run);
      this.tell(run);
      this.onChange?.();
    }
    await run.stopping;
    await run.done;
  }

  private async endThere(run: OwnRun): Promise<void> {
    const { way, target, controller } = run;
    // Without the socket there is no connection yet, and nothing that could run there.
    if (way && existsSync(way.socket)) {
      let said = '';
      await this.run([
        ...target.options,
        '-o', 'ControlMaster=no',
        '-o', `ControlPath=${inOption(way.socket)}`,
        // Never over a connection of its own, where it would find nothing.
        '-o', 'ProxyCommand=false',
        '--', way.to, 'exec sh',
      ], {
        signal: controller.signal,
        timeoutMs: STOP_WITHIN_MS,
        input: Buffer.from(END_COMMAND),
        onOutput: (piece) => { said += Buffer.from(piece).toString('latin1'); },
        onErrorOutput: () => {},
      }).catch(() => {});
      run.hasEndedThere = /^ENDED$/m.test(said);
    }
    if (!run.hasEndedThere) {
      controller.abort();
      return;
    }
    // It ends by itself now, unless something that isn't below the connection any more still holds its output.
    unrefTimer(setTimeout(() => controller.abort(), LAST_OUTPUT_MS));
  }
}

function stopWords({ stopReason, hasEndedThere, target: { host } }: OwnRun, timeoutMs: number | undefined): string {
  const stopped = stopReason === 'time' && timeoutMs !== undefined ? `Stopped after its time limit of ${timeoutMs / 1000} s.` : 'Stopped.';
  return hasEndedThere ? stopped : `${stopped} It could not be made sure that it has ended on ${host}, for example because it runs as another user or the connection is gone.`;
}

function nextNews({ waiting }: OwnRun, ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const go = (): void => {
      clearTimeout(timer);
      waiting.delete(go);
      signal?.removeEventListener('abort', go);
      resolve();
    };
    const timer = setTimeout(go, ms);
    waiting.add(go);
    signal?.addEventListener('abort', go);
    if (signal?.aborted) go();
  });
}

/** A path as the value of an option of ssh, where % stands for something. */
export const inOption = (path: string): string => `"${path.replace(/["\\]/g, '\\$&').replaceAll('%', '%%')}"`;

export function takeText(path: string): string {
  try {
    const text = readFileSync(path, 'utf8');
    rmSync(path, { force: true });
    return text;
  } catch {
    return '';
  }
}
