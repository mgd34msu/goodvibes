/**
 * What a Git in the sandbox asks a server for over SSH. The keys of the person and their SSH agent stay outside, so SSH runs there:
 * for the repositories that the command may reach, and for nothing but what Git and Git LFS want of them.
 */
import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import { unrefTimer } from '@goodvibes/contracts';
import { ONLY_NAMED, type CommandAccess } from './git-access.ts';
import { standInFor } from './git-over-http.ts';
import { PushReport } from './git-push-report.ts';
import { addressOf, type ServerRepository } from './git-remotes.ts';
import { NEEDS_BASH, onlyFolder, partsOf, placeOverSsh, portFlags, sshArgv, sshOfPerson, targetName, whatHelpsSsh } from './git-ssh.ts';
import type { Arriving } from './pinned-http-request.ts';
import { write } from './http-passthrough.ts';
import { quote } from './shell.ts';

export interface Opened {
  readonly socket: Socket;
  readonly arriving: Arriving;
}

/** The file beside the one with `sshScript` that says how it finds GoodVibes: the port, and in the next line who asks. */
export const ASKS_BY = 'asks';

const NOT_STARTED = `[ "\${BASH_VERSION-}" ] || echo '${NEEDS_BASH}' >&2
  echo 'GoodVibes has not started SSH for this.' >&2
  exit 128`;

/**
 * Git starts this in place of `ssh`. Only bash can open a connection by itself. Whatever GoodVibes doesn't do for a command goes to
 * the `ssh` of the sandbox, which has none of the person's keys. For a Git of GoodVibes itself, `isOwn`, it goes nowhere: what that runs
 * in can let it get to them. The connections: 3 says how it goes, 4 is what Git sends, 5 what the server answers, and 6 what SSH has to
 * say.
 *
 * `cat` can't hand them on: the one of Ubuntu since 26.04 has the kernel move what comes from a connection into a pipe, and that keeps
 * the pipe locked while it waits for more. Git would wait for ever to read what is in there already.
 */
export const sshScript = (isOwn: boolean): string => `#!/bin/sh
gv_other() {
  ${isOwn ? NOT_STARTED : 'exec ssh "$@"'}
}
if [ -z "\${BASH_VERSION-}" ]; then
  command -v bash > /dev/null 2>&1 && exec bash "$0" "$@"
  gv_other "$@"
fi
set +o posix
{ read -r gv_port && read -r gv_token; } 2> /dev/null < "\${0%/*}/${ASKS_BY}"
gv_at=/dev/tcp/127.0.0.1/$gv_port
case "$*" in *$'\\n'*) gv_other "$@" ;; esac
{ exec 3<> "$gv_at"; } 2> /dev/null || gv_other "$@"
printf '%s\\n' "SSH $gv_token $# \${GIT_PROTOCOL:--}" "$@" >&3
read -r gv_said gv_id <&3
case $gv_said in
  yes) ;;
  refused) printf '%s\\n' "$gv_id" >&2; exit 128 ;;
  *) exec 3>&-; gv_other "$@" ;;
esac
exec 4<> "$gv_at" 5<> "$gv_at" 6<> "$gv_at" || exit 255
printf 'IN %s\\n' "$gv_token $gv_id" >&4
printf 'OUT %s\\n' "$gv_token $gv_id" >&5
printf 'ERR %s\\n' "$gv_token $gv_id" >&6
exec 7<&0
dd bs=65536 <&7 >&4 2> /dev/null 3>&- 5>&- 6>&- &
gv_in=$!
exec 4>&- 7<&-
dd bs=65536 <&6 >&2 2> /dev/null 3>&- 5>&- &
gv_err=$!
dd bs=65536 <&5 2> /dev/null 3>&- 6>&-
wait "$gv_err"
read -r gv_code <&3
kill "$gv_in" 2> /dev/null
exit "\${gv_code:-255}"
`;

/**
 * Has the program speak over connections to GoodVibes: Bun would keep in memory all that it says before somebody takes it. There is
 * one for each way, because Bun closes both ways at once. It reads where and who it is: other programs can see the arguments and the
 * environment of a process.
 */
const START = `read -r gv_port && read -r gv_far || exit 255
exec 3<> "/dev/tcp/127.0.0.1/$gv_port" 4<> "/dev/tcp/127.0.0.1/$gv_port" || exit 255
printf 'TO %s\\n' "$gv_far" >&3
printf 'FROM %s\\n' "$gv_far" >&4
exec "$@" <&3 >&4 3>&- 4>&-`;

/** The first three are those of the script in the sandbox, and the others those of SSH out here. */
type Part = 'IN' | 'OUT' | 'ERR' | 'TO' | 'FROM';
/** Who waits for a connection of this name. */
const expected = new Map<string, (opened: Opened) => void>();

/** A connection that belongs to a run that is there already. */
export function joinSsh(part: Part, id: string, opened: Opened): void {
  const name = `${part} ${id}`;
  const take = expected.get(name);
  expected.delete(name);
  if (take) take(opened);
  else opened.socket.destroy();
}

interface Call {
  readonly options: readonly string[];
  readonly user?: string | undefined;
  readonly host: string;
  readonly port?: string | undefined;
  readonly command: string;
}

/** What Git and Git LFS say to `ssh`. Undefined for anything else. */
function readCall(args: readonly string[]): Call | undefined {
  const options: string[] = [];
  let port: string | undefined;
  let at = 0;
  for (; args[at]?.startsWith('-'); at += 1) {
    const one = args[at]!;
    if (one === '--') {
      at += 1;
      break;
    }
    if (one === '-p') port = args[at += 1];
    // The versions of Git's protocol, and one connection for several runs of Git LFS.
    else if (one === '-o') at += 1;
    else if (one === '-4' || one === '-6') options.push(one);
    else if (!/^-o(?:SendEnv|Control\w+)=/i.test(one)) return undefined;
  }
  const [, user, host] = /^(?:([^@]+)@)?([^@]+)$/.exec(args[at] ?? '') ?? [];
  const command = args.slice(at + 1).join(' ');
  return host === undefined || command === '' ? undefined : { options, user, host, port, command };
}

const inGitsQuotes = (path: string): string => `'${path.replace(/['!]/g, (sign) => `'\\${sign}'`)}'`;

/** What is asked of a repository, just as GoodVibes would say it itself. */
function commandFor({ path }: ServerRepository, asked: string): { readonly command: string; readonly isWrite: boolean; readonly tellsPlace: boolean } | undefined {
  for (const program of ['git-upload-pack', 'git-receive-pack', 'git-upload-archive']) {
    const command = `${program} ${inGitsQuotes(path)}`;
    if (command === asked) return { command, isWrite: program === 'git-receive-pack', tellsPlace: false };
  }
  if (!asked.startsWith('git-lfs-')) return undefined;
  for (const program of ['git-lfs-authenticate', 'git-lfs-transfer']) {
    for (const operation of ['download', 'upload']) {
      for (const one of [path, path.replace(/^\/+/, '')]) {
        for (const named of [...(/^[\w./~@%+-]+$/.test(one) ? [one] : []), inGitsQuotes(one), quote(one)]) {
          const command = `${program} ${named} ${operation}`;
          if (command === asked) return { command, isWrite: operation === 'upload', tellsPlace: program === 'git-lfs-authenticate' };
        }
      }
    }
  }
  return undefined;
}

/** Hands on what comes, as fast as it is taken. */
async function pass(from: Arriving, to: Socket, report?: PushReport): Promise<void> {
  try {
    for await (const part of report ? report.of(from.toTheEnd()) : from.toTheEnd()) await write(to, part);
  } catch {
    // Whoever has spoken is gone.
  } finally {
    to.end();
  }
}

/** In place of the address and the sign-in that the server gives for the files of Git LFS. */
function withoutSignIn(access: CommandAccess, text: string, repository: ServerRepository, mayWrite: boolean): string {
  let said: unknown;
  try {
    said = JSON.parse(text);
  } catch {
    return '';
  }
  if (typeof said !== 'object' || said === null || !('href' in said) || typeof said.href !== 'string' || !URL.canParse(said.href)) return '';
  const { href, ...rest } = said;
  const header = 'header' in said ? said.header : undefined;
  return JSON.stringify({ ...rest, header: {}, href: standInFor(access, href, header, { isService: true, mayWrite, repository }) });
}

/** Runs SSH for the person. `control` is the connection on which the command hears how it goes. */
async function run(access: CommandAccess, control: Opened, listener: number, repository: ServerRepository, call: Call, what: NonNullable<ReturnType<typeof commandFor>>, protocol: string): Promise<void> {
  const id = randomBytes(16).toString('hex');
  const own = randomBytes(16).toString('hex');
  const all: Socket[] = [control.socket];
  const waiting = new Map<string, (why: Error) => void>();
  const wait = (part: Part, by: string): Promise<Opened> => {
    const opened = new Promise<Opened>((resolve, reject) => {
      waiting.set(`${part} ${by}`, reject);
      expected.set(`${part} ${by}`, (one) => {
        all.push(one.socket);
        resolve(one);
      });
    });
    opened.catch(() => {});
    return opened;
  };
  const [input, output, errors] = [wait('IN', `${access.token} ${id}`), wait('OUT', `${access.token} ${id}`), wait('ERR', `${access.token} ${id}`)];
  const [asking, saying] = [wait('TO', own), wait('FROM', own)];
  const { folder } = repository;
  const { host, port } = partsOf(repository);
  const ssh = sshOfPerson(folder);
  const proc = access.start(
    ['bash', '-c', START, 'bash', ...sshArgv(ssh.quiet, [...call.options, ...portFlags(ssh, port), targetName(repository, host), what.command])],
    folder, `${listener}\n${own}\n`, protocol === '' ? {} : { GIT_PROTOCOL: protocol },
  );
  let hasEnded = false;
  // Its connection may be noticed only after it has ended.
  const isOver = proc.exited.then(() => new Promise<undefined>((resolve) => { unrefTimer(setTimeout(() => resolve(undefined), 2_000)); }));
  const stop = (): void => {
    if (!hasEnded) try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* It has ended. */ }
    for (const socket of all) socket.destroy();
    for (const giveUp of waiting.values()) giveUp(new Error('it was stopped'));
  };
  access.signal.addEventListener('abort', stop, { once: true });
  // The one in the sandbox has ended.
  control.socket.on('close', stop);
  control.socket.on('end', stop);
  try {
    await write(control.socket, `yes ${id}\n`);
    const answering = (async (): Promise<void> => {
      const to = await output;
      const from = await Promise.race([saying, isOver]);
      if (!from) {
        to.socket.end();
        return;
      }
      const isPush = what.command.startsWith('git-receive-pack ');
      if (!what.tellsPlace) return pass(from.arriving, to.socket, isPush ? new PushReport({ afterList: true }, () => access.hasPushedTo(repository)) : undefined);
      const text: Uint8Array[] = [];
      for await (const part of from.arriving.toTheEnd()) text.push(part);
      await write(to.socket, withoutSignIn(access, Buffer.concat(text).toString(), repository, access.whyNotWritten(repository) === undefined && what.isWrite));
      to.socket.end();
    })();
    void Promise.all([input, asking]).then(([from, to]) => pass(from.arriving, to.socket)).catch(() => {});
    let said = '';
    const reading = (async (): Promise<void> => {
      const { socket } = await errors;
      const reader = proc.stderr.getReader();
      // A connection that SSH keeps for later runs, as the person has set it, holds this open.
      void proc.exited.then(() => setTimeout(() => void reader.cancel().catch(() => {}), 250));
      const decoder = new TextDecoder();
      for (let { value, done } = await reader.read(); !done; { value, done } = await reader.read()) {
        const text = access.hide(decoder.decode(value, { stream: true }));
        said = `${said}${text}`.slice(-16_384);
        await write(socket, text);
      }
    })();
    answering.catch(() => {});
    reading.catch(() => {});
    const code = await proc.exited;
    hasEnded = true;
    await Promise.all([answering, reading]);
    const helps = code === 0 ? undefined : whatHelpsSsh(said, repository);
    if (helps !== undefined) await write((await errors).socket, `${access.tell(helps)}\n`);
    (await errors).socket.end();
    control.socket.off('close', stop);
    control.socket.off('end', stop);
    await write(control.socket, `${code}\n`);
    control.socket.end();
  } finally {
    access.signal.removeEventListener('abort', stop);
    for (const name of waiting.keys()) expected.delete(name);
  }
}

/** Answers a `sshScript`, which was called with these arguments. `listener` is the port that it has called. */
export async function answerForSsh(control: Opened, args: readonly string[], protocol: string, access: CommandAccess, listener: number): Promise<void> {
  const { socket } = control;
  const call = readCall(args);
  const repository = call && access.find((one) => {
    const { host, port } = partsOf(one);
    return one.protocol === 'ssh' && one.user === call.user && host === call.host && (port ?? '22') === (call.port ?? '22') && commandFor(one, call.command) !== undefined;
  });
  const what = repository && commandFor(repository, call.command);
  if (!call || !repository || !what || !Bun.which('bash')) {
    if (call && !repository) access.tell(`${ONLY_NAMED} That leaves out what this command wanted of ${targetName(call, call.host)}: ${call.command}.`);
    socket.end('no\n');
    return;
  }
  try {
    let whyNot = what.isWrite ? access.whyNotWritten(repository) : undefined;
    if (whyNot === undefined) {
      const { folder } = await placeOverSsh(repository, access.signal);
      if (folder !== undefined) whyNot = onlyFolder(repository, folder);
    }
    if (whyNot !== undefined) {
      socket.end(`refused ${access.tell(whyNot)}\n`);
      return;
    }
    await run(access, control, listener, repository, call, what, /^version=[012]$/.test(protocol) ? protocol : '');
  } catch (err) {
    socket.end();
    if (!access.signal.aborted) access.tell(access.hide(`GoodVibes could not start SSH for ${addressOf(repository)}: ${err instanceof Error ? err.message : String(err)}`));
  }
}
