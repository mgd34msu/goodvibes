/**
 * Git LFS as the filter of GoodVibes' own Git, when the person or the computer has set it up. It takes what lies in the Git folder for
 * the content of a file, and gives that to Git, and a command can have put a link there to what it can't read itself. So Git LFS runs in
 * the sandbox of the commands, and a server is reached for it from out here. Only the programs that the person has given it for
 * fetching files and for changing them run outside, as their other filters do.
 *
 * Git runs often, and seldom has a file for Git LFS. So the sandbox is made when Git asks for the first one, which waits for that.
 */
import { closeSync, constants, lstatSync, mkdirSync, openSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { detectBubblewrapPath, runBackendSyncProbe } from './backends.ts';
import { buildSanitizedEnv } from './env.ts';
import type { AsPerson } from './git-as-person.ts';
import { boxGit, hasGitBox, shownInEveryBox, type BoxedGit, type ForGit } from './git-box.ts';
import { everyGitSetting, inBytes, lineFor, quoted, type GitSettings } from './git-identity.ts';
import { FILES_HOST } from './git-over-http.ts';
import { betweenFolders, letRunAsPerson, makeRelay, NOT_HANDED_DOWN, RELAY_FOLDER, relayProgram } from './git-relay.ts';
import { inLfsConfig, leadToServers } from './git-remotes.ts';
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
  /** The commands that start it, each with what the sandbox has to show besides, so that its program runs. */
  readonly programs: () => readonly LfsProgram[];
  /** Where this repository finds what isn't in its own folder, the files of Git LFS too. */
  readonly shared: () => Shared;
  /**
   * What the settings of the repository name as places for files to come from, and undefined when they have it keep files outside the Git
   * folder, or go on in other files.
   */
  readonly addresses: () => readonly string[] | undefined;
  /** The commit that the repository is at, where that is quickly found. */
  readonly headCommit: () => string | undefined;
  /** What commands can't read. */
  readonly closed: () => readonly string[];
}

interface LfsProgram {
  readonly text: string;
  readonly shown: readonly string[];
  /** Where its program was found, which can be a link to it. */
  readonly found?: string | undefined;
}

/** Git LFS called by its own name, or as a command of Git. */
const ITSELF = /^\s*((?:[^\s"'\\$`|&;<>()=*?[\]{}!#]*\/)?git-lfs|"[^"$`\\]*\/git-lfs"|git\s+lfs)\s+(?:filter-process|clean|smudge)(?=\s|$)/;
/** Whether it runs with no more in sight than its own file and the folders of the computer. By what starts it, and which file that is. */
const runsAlone = new Map<string, boolean>();

/** What stands for Git LFS there can also be something that needs more to find the real one, so it is tried once. */
function doesRunAlone({ text, shown, found }: LfsProgram, path: string): boolean {
  const [, command] = ITSELF.exec(text) ?? [];
  if (command === undefined || found === undefined) return false;
  try {
    const name = JSON.stringify([command, path, ...[found, ...shown].map((file) => [file, statSync(file).mtimeMs])]);
    let does = runsAlone.get(name);
    if (does === undefined) {
      const { cmd, env, ended } = boxGit(['/bin/sh', '-c', `${command} version`], '/', { reads: shown, writes: [], links: [found] });
      try {
        const all = { PATH: path, HOME: process.env['HOME']?.trim() || homedir(), ...env };
        const { exitCode, stdout } = runBackendSyncProbe(['env', '-i', ...Object.entries(all).map(([key, value]) => `${key}=${value}`), ...cmd], { stdout: 'pipe', stderr: 'ignore' });
        does = exitCode === 0 && new TextDecoder().decode(stdout).startsWith('git-lfs/');
      } finally {
        ended();
      }
      runsAlone.set(name, does);
    }
    return does;
  } catch {
    return false;
  }
}

const isRealFolder = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const [SCRIPT, ASKED, ANSWER, ACTIONS] = ['lfs', 'lfs-asked', 'lfs-answer', 'lfs-actions'];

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

/** What says how files are sent. All that Git LFS itself does of it goes by way of GoodVibes. */
const ABOUT_TRANSFERS = /^lfs\.(?:customtransfer\.[^]+|(?:[^]+\.)?standalonetransferagent|basictransfersonly|concurrenttransfers)$/;

/**
 * Starts a program of the person that sends or fetches files. Git LFS in the sandbox only knows an address of GoodVibes for a file, and no
 * sign-in, so what the server has really said is put in its place: that lies in `actions`, see `actionsAt` of `GitServersFor`. When the
 * program ends early, Git LFS has to hear of it at once, also when it has more to say itself.
 */
const transferProgram = (command: string, actions: string): string => `gv_at=${inBytes(quote(actions))}
exec 3<&0
mkfifo "$gv_at/in-$$" || exit 1
{
  LC_ALL=C
  while IFS= read -r gv_line || [ "$gv_line" ]; do
    case $gv_line in
      *',"action":{'*'https://${FILES_HOST}/'*)
        gv_id=\${gv_line##*',"action":{'}
        gv_id=\${gv_id#*'https://${FILES_HOST}/'}
        gv_id=\${gv_id%%[!0-9]*}
        [ -z "$gv_id" ] || [ ! -f "$gv_at/$gv_id" ] || gv_line=\${gv_line%',"action":{'*}',"action":'$(cat "$gv_at/$gv_id")'}'
        ;;
    esac
    printf '%s\\n' "$gv_line" || exit
  done
} <&3 > "$gv_at/in-$$" &
gv_feeds=$!
exec 3<&-
${relayProgram(`${command} < "$gv_at/in-$$"`, true)}gv_code=$?
kill "$gv_feeds" 2>/dev/null
rm -f "$gv_at/in-$$"
exit "$gv_code"
`;

function ownSettings(folder: string, isForIt: (key: string) => boolean, actions: string): OwnSettings {
  const programs = new Map<string, string>();
  const lines: string[] = [];
  const transfers = new Map<string, { path?: string; args?: string }>();
  const nameFor = (program: string): string => {
    const name = `t${programs.size + 1}`;
    programs.set(name, program);
    return name;
  };
  for (const { key, value } of everyGitSetting(folder)) {
    if (!isForIt(key)) continue;
    const [, transfer, part] = /^lfs\.customtransfer\.([^]+)\.(path|args)$/.exec(key) ?? [];
    if (transfer !== undefined) transfers.set(transfer, { ...transfers.get(transfer), [part!]: value ?? '' });
    else if (value?.trim() && /^lfs\.extension\.[^]+\.(?:clean|smudge)$/.test(key)) {
      lines.push(lineFor(key, `${ASK_FOR_EXTENSION} ${nameFor(relayProgram(asExtension(value), true))} %f`));
    } else lines.push(lineFor(withoutSignIn(key), value === null ? null : withoutSignIn(key.endsWith('.proxy') ? value.replace(PROXY_SIGN_IN, '$1') : value)));
  }
  for (const [transfer, { path, args = '' }] of transfers) {
    if (!path) continue;
    const name = nameFor(transferProgram(`${quote(path)} ${args}`, actions));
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

/** Puts the programs where the shell outside finds them, and gives back the file with the settings, in a folder of its own. */
function writeOwn(place: PrivateFolder, own: OwnSettings, settings: Pick<GitSettings, 'withoutPrograms'>, temporary: string): string {
  for (const [name, program] of own.programs) {
    writeFileSync(join(place.path, name), Buffer.from(`${inTemporary(temporary)}${program}`, 'latin1'), { flag: 'wx', mode: 0o600 });
  }
  const file = join(place.makeShared('lfs-settings'), 'config');
  const text = [`[include]\n\tpath = ${quoted(inBytes(settings.withoutPrograms))}\n`, ...betweenFolders.map(([key, value]) => lineFor(key, value)), own.text].join('');
  writeFileSync(file, Buffer.from(text, 'latin1'), { flag: 'wx', mode: 0o600 });
  return file;
}

/** For a Git LFS that sends files with programs of the person. */
export interface OwnTransfers {
  /** Holds the settings of the person for it. */
  readonly forGit: ForGit & { readonly settings: string };
  /** What starts it. The programs start from there, and get none of what `env` has only for Git LFS. */
  readonly around: (env: Readonly<Record<string, string>>) => readonly string[];
  readonly endMark: string;
  readonly env: Readonly<Record<string, string>>;
  /** More for its environment, that only the programs get. */
  readonly secrets: Readonly<Record<string, string>>;
  /** See `GitServersFor`. */
  readonly actionsAt: string;
}

/**
 * What the person has set for sending files, for a Git LFS that GoodVibes starts itself. Their programs run outside of its sandbox, as in a
 * terminal, and those that the repository names run in it. `common` makes the folder of `makeCommonFolder`. Undefined when they have none.
 */
export function ownTransfers(
  place: PrivateFolder,
  { worktree, gitDir, commonDir, common, settings, person }: Pick<LfsPlaces, 'worktree' | 'gitDir' | 'commonDir' | 'settings'> & { readonly common: () => string; readonly person: AsPerson | undefined },
): OwnTransfers | undefined {
  const actionsAt = join(place.path, ACTIONS);
  const own = ownSettings(worktree, (key) => ABOUT_TRANSFERS.test(key), actionsAt);
  if (own.programs.size === 0) return undefined;
  place.makeShared(ACTIONS);
  const file = writeOwn(place, own, settings, join(storageOf(settings) ?? join(commonDir, 'lfs'), 'tmp'));
  const relay = makeRelay(join(place.path, 'relay'), { filters: place.path, person, worktree, gitDir, common: common() }, [], undefined);
  return {
    forGit: { settings: file, reads: [dirname(file), ...settings.folders, relay.folder], writes: [], pipes: relay.pipes },
    around: (env) => {
      if (person) letRunAsPerson(place.path, person, [], env);
      return relay.start;
    },
    endMark: relay.endMark, env: relay.env, secrets: relay.secrets, actionsAt,
  };
}

export class LfsSandbox {
  private answer: number | undefined;
  private isOver = false;
  private pid: number | undefined;
  private wrapped: WrappedCommand | undefined;
  private boxed: BoxedGit | undefined;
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
    const { place, places: { worktree, gitDir, commonDir, common, settings, before, relay, shared } } = this;
    // The sandbox could show it another repository.
    if (!isPathAtOrInside(gitDir, commonDir)) throw new Error('the Git folder of this repository is spread over several places.');
    const { folders, links } = shared();
    const programs = this.places.programs();
    const filesAt = inLfsConfig(worktree, gitDir, { folders: [commonDir, ...folders], links }, this.places.headCommit());
    const actionsAt = place.makeShared(ACTIONS);
    const servers = await openGitServers({ folders: [worktree], mayPush: () => false, namesGit: true, isOwn: true, filesAt, actionsAt });
    this.servers = servers;
    if (this.isOver) {
      servers.end();
      return '';
    }
    const goesAlone = servers.folder === undefined;
    const own = ownSettings(worktree, (key) => key.startsWith('lfs.') || (goesAlone && WAYS.test(key)), actionsAt);
    const storage = storageOf(settings);
    const temporary = join(storage ?? join(commonDir, 'lfs'), 'tmp');
    const file = writeOwn(place, own, settings, temporary);
    const folder = dirname(file);
    const asks = own.programs.size > 0;
    const argvWith = (temp: string): readonly string[] => ['/bin/sh', '-c', [
      `export TMPDIR=${quote(temp)} TEMP=${quote(temp)} TMP=${quote(temp)}`, ...(asks ? [`mkdir -p -- ${quote(temporary)} 2>/dev/null`] : []), 'gv_program=$1', 'shift', 'eval "$gv_program"',
    ].join('\n'), 'sh'];
    const env: Record<string, string> = { ...buildSanitizedEnv(process.env), GIT_TERMINAL_PROMPT: '0' };
    const ownReads = [folder, common, ...settings.folders, ...(asks ? [relay.folder] : [])];
    const pipes = asks ? [relay.pipes] : [];
    const shown = [...programs.flatMap((program) => program.shown), ...folders];
    let cmd: readonly string[];
    if (storage === undefined && this.fitsInBox(programs, folders, filesAt, goesAlone)) {
      const temp = place.makeShared('lfs-temporary');
      const boxed = this.boxed = boxGit(argvWith(temp), worktree, {
        reads: [...new Set([worktree, commonDir, ...shown])], writes: [join(commonDir, 'lfs')],
        ownReads: [...ownReads, ...(servers.folder === undefined ? [] : [servers.folder])], ownWrites: [temp], pipes,
        links: [...links, ...programs.flatMap(({ found }) => found ?? [])],
      });
      servers.addTo(env, { sandboxedWithBwrap: false, containmentStatus: 'active' });
      Object.assign(env, { GIT_CONFIG_GLOBAL: file, ...boxed.env });
      cmd = boxed.cmd;
    } else {
      const sessionFolder = place.makeSessionFolder();
      const wrapped = this.wrapped = wrapContainedCommand(
        argvWith(detectBubblewrapPath() ? '/tmp' : temporaryPath(sessionFolder)),
        {
          cwd: worktree,
          boundary: 'required',
          extraRwBinds: [commonDir, ...openStorage(storage)],
          // What is in sight already would be read-only as a mount of its own.
          extraRoBinds: outOfSight(shown),
          privateTmpDir: join(sessionFolder, 'tmp'),
          sessionFolder,
          serversFolder: servers.folder,
          forGit: { settings: file, reads: ownReads, writes: [], pipes },
        },
      );
      if (this.pid !== undefined) wrapped.keepFor?.(this.pid);
      servers.addTo(env, wrapped);
      cmd = wrapped.cmd;
    }
    Object.assign(env, { GIT_DIR: gitDir, GIT_COMMON_DIR: common, GIT_WORK_TREE: worktree, ...(asks ? { [RELAY_FOLDER]: relay.folder } : {}) });
    const gone = new Set([...NOT_HANDED_DOWN.split(' '), ...Object.keys(before).filter((name) => isName(name) && !(name in env))]);
    const given = Object.entries(env).filter(([name, value]) => isName(name) && name !== 'PATH' && (gone.has(name) || before[name] !== value));
    return `unset ${[...gone].join(' ')}\nexport ${given.map(([name, value]) => `${name}=${quote(value)}`).join(' ')}\nexec ${cmd.map(quote).join(' ')} "$@"\n`;
  }

  /**
   * Whether the small sandbox of Git is enough, which takes a tenth of the time. It shows what it is given and nothing else, so nothing
   * that commands can't read may lie in that, and Git LFS may need nothing more. No program of the repository gets in there: in the
   * settings that Git LFS finds, GoodVibes has left them out.
   */
  private fitsInBox(programs: readonly LfsProgram[], folders: readonly string[], filesAt: readonly string[], goesAlone: boolean): boolean {
    const { worktree, commonDir, before, addresses, closed } = this.places;
    if (!hasGitBox() || !isRealFolder(join(commonDir, 'lfs'))) return false;
    const named = addresses();
    if (named === undefined) return false;
    const all = [...named, ...filesAt];
    if (goesAlone ? all.length > 0 : !leadToServers(worktree, all)) return false;
    const seen = [worktree, commonDir, ...folders, ...shownInEveryBox()];
    return !closed().some((path) => seen.some((folder) => isPathAtOrInside(path, folder))) && programs.every((program) => doesRunAlone(program, before['PATH'] ?? ''));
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
    this.boxed?.ended();
    for (const note of this.wrapped?.release?.() ?? []) console.warn(`[goodvibes:sandbox] ${note}`);
  }
}
