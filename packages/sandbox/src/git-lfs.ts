/**
 * Git LFS as the filter of GoodVibes' own Git, when the person or the computer has set it up. It takes what lies in the Git folder for
 * the content of a file, and gives that to Git, and a command can have put a link there to what it can't read itself. So Git LFS runs in
 * the sandbox of the commands, and a server is reached for it from out here. Only the programs that the person has given it for
 * fetching files and for changing them run outside, as their other filters do.
 *
 * Git runs often, and seldom has a file for Git LFS. So the sandbox is made when Git asks for the first one, which waits for that.
 */
import { closeSync, constants, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { detectBubblewrapPath } from './backends.ts';
import { buildSanitizedEnv } from './env.ts';
import { everyGitSetting, inBytes, lineFor, quoted, type GitSettings } from './git-identity.ts';
import { NOT_HANDED_DOWN, RELAY_FOLDER, relayProgram } from './git-relay.ts';
import { inLfsConfig } from './git-remotes.ts';
import { openGitServers, type GitServers } from './git-servers.ts';
import type { Shared } from './git-settings.ts';
import { makePipe } from './held-folder.ts';
import { isPathAtOrInside } from './paths.ts';
import type { PrivateFolder } from './private-folder.ts';
import { outOfSight, temporaryPath } from './session-folder.ts';
import { quote } from './shell.ts';
import { wrapContainedCommand, type WrappedCommand } from './wrap.ts';

export interface LfsPlaces {
  /** The folder with the files. */
  readonly worktree: string;
  readonly gitDir: string;
  readonly commonDir: string;
  /** What stands in for `commonDir`, see `makeCommonFolder`. */
  readonly common: string;
  /** The settings of the person for a Git that starts none of their programs. */
  readonly settings: Pick<GitSettings, 'withoutPrograms' | 'folders' | 'lfsStorage'>;
  /** The environment of the shell that starts it. */
  readonly before: Readonly<Record<string, string>>;
  /** Where that shell is asked for a program, see `makeRelay`. */
  readonly relay: { readonly folder: string; readonly pipes: string };
  /** What the sandbox has to show besides, so that its program runs. */
  readonly programs: () => readonly string[];
  /** Where this repository finds what isn't in its own folder, the files of Git LFS too. */
  readonly shared: () => Shared;
}

const [SCRIPT, ASKED, ANSWER] = ['lfs', 'lfs-asked', 'lfs-answer'];

/**
 * What starts the program of such a filter, for the shell outside. Each byte is one character, in `program` too, see `relayProgram`. When
 * GoodVibes was killed, there is no other end for the pipes, and nothing may wait for one.
 */
export const lfsScript = (folder: string, program: string): string => `gv_in=${inBytes(quote(folder))}
if ! [ -e "$gv_in/${SCRIPT}" ]; then
  exec 8<> "$gv_in/${ANSWER}" 7< "$gv_in/${ANSWER}"
  echo 1<> "$gv_in/${ASKED}"
  exec 8>&-
  read -r gv_none <&7
  exec 7<&-
fi
[ -e "$gv_in/${SCRIPT}" ] || exit 1
exec /bin/sh "$gv_in/${SCRIPT}" ${quote(program)} "$@"
`;

const isName = (name: string): boolean => /^[A-Za-z_]\w*$/.test(name);
const withoutSignIn = (text: string): string => text.replace(/(https?:\/\/)[^/@\s]*@/gi, '$1');
/** The address of a proxy can go without a scheme. */
const PROXY_SIGN_IN = /^(\s*(?:[a-z][\w+.-]*:\/\/)?)[^/]*@/i;

/** Git LFS takes the text apart at the spaces, and no shell reads it. */
const ASK_FOR_EXTENSION = `/bin/sh -c exec\${IFS}/bin/sh\${IFS}"$${RELAY_FOLDER}/ask"\${IFS}"$0"\${IFS}"$@"`;
const asExtension = (command: string): string =>
  command.trim().split(' ').map((part) => part.split('%f').map(quote).join('"$1"')).join(' ');

/** What the person has set for Git LFS, for the one in the sandbox. */
interface OwnSettings {
  readonly text: string;
  /** What runs outside, by the name that the shell there has for it. */
  readonly programs: ReadonlyMap<string, string>;
}

/** How the person gets to servers. Where GoodVibes goes there for Git LFS, it sees to that itself. */
const WAYS = /^http\.(?:[^]*\.)?(?:proxy|proxyauthmethod|sslcainfo|sslcapath|sslverify)$/;

function ownSettings(folder: string, goesAlone: boolean): OwnSettings {
  const programs = new Map<string, string>();
  const lines: string[] = [];
  const transfers = new Map<string, { path?: string; args?: string }>();
  const nameFor = (program: string): string => {
    const name = `t${programs.size + 1}`;
    programs.set(name, program);
    return name;
  };
  for (const { key, value } of everyGitSetting(folder)) {
    if (!key.startsWith('lfs.') && !(goesAlone && WAYS.test(key))) continue;
    const [, transfer, part] = /^lfs\.customtransfer\.([^]+)\.(path|args)$/.exec(key) ?? [];
    if (transfer !== undefined) transfers.set(transfer, { ...transfers.get(transfer), [part!]: value ?? '' });
    else if (value?.trim() && /^lfs\.extension\.[^]+\.(?:clean|smudge)$/.test(key)) {
      lines.push(lineFor(key, `${ASK_FOR_EXTENSION} ${nameFor(relayProgram(asExtension(value), true))} %f`));
    } else lines.push(lineFor(withoutSignIn(key), value === null ? null : withoutSignIn(key.endsWith('.proxy') ? value.replace(PROXY_SIGN_IN, '$1') : value)));
  }
  for (const [transfer, { path, args = '' }] of transfers) {
    if (!path) continue;
    const name = nameFor(relayProgram(`${quote(path)} ${args}`, true));
    lines.push(lineFor(`lfs.customtransfer.${transfer}.path`, '/bin/sh'), lineFor(`lfs.customtransfer.${transfer}.args`, `"$${RELAY_FOLDER}/ask" ${name}`));
  }
  return { text: lines.join(''), programs };
}

/** Where the person has Git LFS keep its files, for all repositories. */
function storageOf({ lfsStorage }: LfsPlaces['settings']): string | undefined {
  const path = lfsStorage?.replace(/^~(?=\/)/, process.env['HOME']?.trim() || homedir());
  return path !== undefined && isAbsolute(path) ? path : undefined;
}

/** To be opened, when commands don't get there otherwise. A new folder is made: not every sandbox can make one in the home folder. */
function openStorage(path: string | undefined): readonly string[] {
  if (path === undefined) return [];
  try {
    mkdirSync(path, { recursive: true });
    return outOfSight([path]);
  } catch {
    return []; // Git LFS says what is wrong with it.
  }
}

/**
 * What stands before a program that runs outside. Git LFS moves the file that it says to its place, so that has to lie where Git LFS in
 * the sandbox sees it and can move it. A link that is there leads such a program nowhere.
 */
const inTemporary = (folder: string): string => `gv_temp=${inBytes(quote(folder))}
if (cd -P -- "$gv_temp" && [ "$PWD" = "$gv_temp" ]) 2>/dev/null; then
  export TMPDIR="$gv_temp" TEMP="$gv_temp" TMP="$gv_temp"
fi
`;

export class LfsSandbox {
  private answer: number | undefined;
  private isOver = false;
  private pid: number | undefined;
  private wrapped: WrappedCommand | undefined;
  private servers: GitServers | undefined;
  private readonly stopListening: () => void;

  /** `place` is where the shell outside finds what to start. */
  constructor(private readonly place: PrivateFolder, private readonly places: LfsPlaces) {
    for (const name of [ASKED, ANSWER]) makePipe(join(place.path, name));
    const how = constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const asked = openSync(join(place.path, ASKED), how);
    this.answer = openSync(join(place.path, ANSWER), how);
    const reader = Bun.file(asked).stream().getReader();
    const listen = async (): Promise<void> => {
      if (!(await reader.read()).done && !this.isOver) await this.make();
    };
    const listening = listen().catch(() => {}).finally(() => {
      closeSync(asked);
      this.letGo();
    });
    this.stopListening = () => { void reader.cancel().catch(() => {}).then(() => listening); };
  }

  /** Whoever waits goes on. */
  private letGo(): void {
    if (this.answer !== undefined) closeSync(this.answer);
    this.answer = undefined;
  }

  private async make(): Promise<void> {
    let script: string;
    try {
      script = await this.script();
    } catch (err) {
      const why = `GoodVibes runs Git LFS only in its sandbox, and that could not be set up: ${err instanceof Error ? err.message : String(err)}`;
      script = `echo ${quote(why)} >&2\nexit 1\n`;
    }
    if (this.isOver) return;
    const file = join(this.place.path, SCRIPT);
    writeFileSync(`${file}-new`, script, { flag: 'wx', mode: 0o600 });
    renameSync(`${file}-new`, file);
  }

  /** Its first argument is the program, and the others are for that. */
  private async script(): Promise<string> {
    const { place, places: { worktree, gitDir, commonDir, common, settings, before, relay, programs, shared } } = this;
    // The sandbox could show it another repository.
    if (!isPathAtOrInside(gitDir, commonDir)) throw new Error('the Git folder of this repository is spread over several places.');
    const { folders, links } = shared();
    const filesAt = inLfsConfig(worktree, gitDir, { folders: [commonDir, ...folders], links });
    const servers = await openGitServers({ folders: [worktree], mayPush: () => false, namesGit: true, isOwn: true, filesAt });
    this.servers = servers;
    if (this.isOver) {
      servers.end();
      return '';
    }
    const own = ownSettings(worktree, servers.folder === undefined);
    const storage = storageOf(settings);
    const temporary = join(storage ?? join(commonDir, 'lfs'), 'tmp');
    for (const [name, program] of own.programs) {
      writeFileSync(join(place.path, name), Buffer.from(`${inTemporary(temporary)}${program}`, 'latin1'), { flag: 'wx', mode: 0o600 });
    }
    const folder = place.makeShared('lfs-settings');
    const file = join(folder, 'config');
    writeFileSync(file, Buffer.from(`[include]\n\tpath = ${quoted(inBytes(settings.withoutPrograms))}\n${own.text}`, 'latin1'), { flag: 'wx', mode: 0o600 });
    const sessionFolder = place.makeSessionFolder();
    const temp = detectBubblewrapPath() ? '/tmp' : temporaryPath(sessionFolder);
    const asks = own.programs.size > 0;
    const start = [`export TMPDIR=${quote(temp)} TEMP=${quote(temp)} TMP=${quote(temp)}`, ...(asks ? [`mkdir -p -- ${quote(temporary)} 2>/dev/null`] : []), 'gv_program=$1', 'shift', 'eval "$gv_program"'];
    const wrapped = this.wrapped = wrapContainedCommand(
      ['/bin/sh', '-c', start.join('\n'), 'sh'],
      {
        cwd: worktree,
        boundary: 'required',
        extraRwBinds: [commonDir, ...openStorage(storage)],
        // What is in sight already would be read-only as a mount of its own.
        extraRoBinds: outOfSight([...programs(), ...folders]),
        privateTmpDir: join(sessionFolder, 'tmp'),
        sessionFolder,
        serversFolder: servers.folder,
        forGit: { settings: file, reads: [folder, common, ...settings.folders, ...(asks ? [relay.folder] : [])], writes: [], pipes: asks ? [relay.pipes] : [] },
      },
    );
    if (this.pid !== undefined) wrapped.keepFor?.(this.pid);
    const env: Record<string, string> = { ...buildSanitizedEnv(process.env), GIT_TERMINAL_PROMPT: '0' };
    servers.addTo(env, wrapped);
    Object.assign(env, { GIT_DIR: gitDir, GIT_COMMON_DIR: common, GIT_WORK_TREE: worktree, ...(asks ? { [RELAY_FOLDER]: relay.folder } : {}) });
    const gone = new Set([...NOT_HANDED_DOWN.split(' '), ...Object.keys(before).filter((name) => isName(name) && !(name in env))]);
    const given = Object.entries(env).filter(([name, value]) => isName(name) && name !== 'PATH' && (gone.has(name) || before[name] !== value));
    return `unset ${[...gone].join(' ')}\nexport ${given.map(([name, value]) => `${name}=${quote(value)}`).join(' ')}\nexec ${wrapped.cmd.map(quote).join(' ')} "$@"\n`;
  }

  begun(pid: number): void {
    this.pid = pid;
    this.wrapped?.keepFor?.(pid);
  }

  /** Why GoodVibes could not reach a server for it, and what helps. */
  reasons(): readonly string[] {
    return this.servers?.reasons() ?? [];
  }

  /** Once Git has ended. */
  finish(): void {
    if (this.isOver) return;
    this.isOver = true;
    this.stopListening();
    this.letGo();
    this.servers?.end();
    for (const note of this.wrapped?.release?.() ?? []) console.warn(`[goodvibes:sandbox] ${note}`);
  }
}
