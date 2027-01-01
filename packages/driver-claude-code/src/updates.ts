/** How the user's Claude Code was installed, and so what updates it. Nothing here changes anything. */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { whyFetchFailed } from '@goodvibes/contracts/connection-failure-text';
import {
  getKnownBinarySearchDirs,
  ProgramChecks,
  resolveHarnessBinary,
  runCommand,
  versionIn,
  type CommandRunner,
  type FoundProgram,
  type ProgramInstaller,
  type UpdateWay,
} from '@goodvibes/driver-core';
import { readBoundedTextStrict, requestUntilSilent } from '@goodvibes/sandbox';
import { claudeConfigDir, managedClaudeSettings, readClaudeSettings } from './claude-settings.ts';

const PACKAGE = '@anthropic-ai/claude-code';
const RELEASES = 'https://downloads.claude.ai/claude-code-releases';
const REGISTRY = `https://registry.npmjs.org/${PACKAGE}/latest`;
const START_LIMIT_MS = 30_000;
/** A place that names its newest release needs far less. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** From here on pnpm runs a package's own setup only when it is told to. */
const PNPM_ASKS_FOR_BUILDS = '10.4.0';

type Env = Readonly<Record<string, string>>;

export interface ClaudeInstallation {
  readonly env: Env;
  readonly run: CommandRunner;
  readonly fetch: typeof fetch;
}

const slashes = (path: string): string => path.replaceAll('\\', '/');

/** The file behind all links, with forward slashes. */
function realPath(path: string): string {
  try {
    return slashes(realpathSync(path));
  } catch {
    return slashes(path);
  }
}

function parseJson(json: string | undefined): unknown {
  try {
    return json === undefined ? undefined : JSON.parse(json);
  } catch {
    return undefined;
  }
}

function field(value: unknown, ...path: readonly (string | number)[]): unknown {
  return path.reduce<unknown>((at, key) => (at && typeof at === 'object' ? Reflect.get(at, key) : undefined), value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** What is asked of the package managers and of the places that publish Claude Code. */
class Questions {
  constructor(private readonly installation: ClaudeInstallation) {}

  /** What a command prints, however long it takes: some load their lists first. Undefined when it could not be run. */
  private async run(
    [name, ...args]: readonly string[],
    env?: Env,
  ): Promise<{ readonly printed: string; readonly hasFailed: boolean } | undefined> {
    const program = name && resolveHarnessBinary(name, { env: this.installation.env });
    if (!program) return undefined;
    try {
      const answer = await this.installation.run([program, ...args], { env: { ...this.installation.env, ...env } });
      return { printed: answer.stdout, hasFailed: answer.exitCode !== 0 };
    } catch {
      return undefined;
    }
  }

  async ask(argv: readonly string[]): Promise<string | undefined> {
    const answer = await this.run(argv);
    return answer?.hasFailed === false ? answer.printed : undefined;
  }

  /** For commands that end with an error code also when they have found something. */
  async askLoosely(argv: readonly string[], env?: Env): Promise<string | undefined> {
    return (await this.run(argv, env))?.printed;
  }

  async download(url: string): Promise<string> {
    const { hostname } = new URL(url);
    try {
      const answer = await requestUntilSilent(hostname, (signal) => this.installation.fetch(url, { signal }));
      if (!answer.ok) throw new Error(`${hostname} answered with HTTP ${answer.status}`);
      return await readBoundedTextStrict(answer, MAX_ANSWER_BYTES, `The answer of ${hostname}`);
    } catch (err) {
      throw new Error(`The newest version of Claude Code could not be found out: ${whyFetchFailed(err, url)}`, { cause: err });
    }
  }

  /** The newest version on npm. */
  async published(): Promise<string | undefined> {
    const answer = await this.ask(['npm', 'view', '--global', '--json', `${PACKAGE}@latest`, 'version']);
    return text(parseJson(answer)) ?? text(field(parseJson(await this.download(REGISTRY)), 'version'));
  }

  /**
   * The newest version the package manager itself would install: it can be set to leave out the
   * releases of the last days. When it names none, the installed one is as new as it gets.
   */
  async offered(outdated: readonly string[], list: readonly string[]): Promise<string | undefined> {
    const answer = await this.run(outdated);
    const named = text(field(parseJson(answer?.printed), PACKAGE, 'latest'));
    if (named) return named;
    const installed = answer?.hasFailed === false ? listedVersion(parseJson(await this.askLoosely(list))) : undefined;
    return installed ?? this.published();
  }

  /** The version an npm would download as the latest one, going by the user's settings. */
  async packed(npm: readonly string[]): Promise<string | undefined> {
    const answer = parseJson(await this.ask([...npm, 'pack', '--dry-run', '--json', `${PACKAGE}@latest`]));
    // By name since npm 12, before that a list.
    return text(field(answer, PACKAGE, 'version')) ?? text(field(answer, 0, 'version'));
  }
}

/** The version of Claude Code in a list of installed packages. pnpm has one for each folder it keeps them in. */
function listedVersion(listed: unknown): string | undefined {
  const folders: readonly unknown[] = Array.isArray(listed) ? listed : [listed];
  return folders.map((folder) => text(field(folder, 'dependencies', PACKAGE, 'version'))).find(Boolean);
}

/** Two tools put a `claude` of their own in front, which starts the next one on the PATH. */
function isDispatcher(path: string, env: Env): boolean {
  if (slashes(path).includes('/omarchy/agent-accounts/bin/')) return true;
  if (!isVitePlus(path)) return false;
  const config = join(env['XDG_CONFIG_HOME'] || join(env['HOME'] || homedir(), '.config'), 'vite-plus');
  return [dirname(dirname(path)), config].some((dir) => {
    const settings = join(dir, 'config.json');
    return existsSync(settings) && field(parseJson(readFileSync(settings, 'utf8')), 'shimMode') === 'system_first';
  });
}

function behindDispatchers(path: string, env: Env): string {
  if (!isDispatcher(path, env)) return path;
  return getKnownBinarySearchDirs(env)
    .map((dir) => join(dir, basename(path)))
    .find((other) => existsSync(other) && !isDispatcher(other, env)) ?? path;
}

/** Whether a file stands in one of these folders, which are written in small letters. */
function isBelow(path: string, folders: readonly string[]): boolean {
  const place = slashes(path).toLowerCase();
  return folders.some((folder) => place.includes(`/${folder}/`));
}

const VITE_PLUS_COMMANDS = ['.vite-plus/bin', '.local/share/vite-plus/bin', 'appdata/local/vite-plus/bin'];

const isVitePlus = (path: string): boolean => isBelow(path, VITE_PLUS_COMMANDS);

/** A link to mise, or a script of a few lines that has mise start Claude Code. */
function startsThroughMise(path: string): boolean {
  if (slashes(path).includes('/mise/shims/') || basename(realPath(path)).replace(/\.exe$/i, '') === 'mise') return true;
  try {
    return statSync(path).size < 4_096 && /\bmise\s+(?:x|exec)\b/.test(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
}

/** For the user to run in a terminal: it needs a password, or GoodVibes cannot tell whether it works. */
function byHand(...argv: readonly string[]): UpdateWay {
  return { argv, runsHere: false, updater: argv[0] ?? '' };
}

/** The copy mise keeps the program in, by its name there. */
async function miseCopy(program: string, questions: Questions): Promise<{ readonly tool: string; readonly isNewestWanted: boolean } | undefined> {
  const tools = parseJson(await questions.ask(['mise', 'ls', '--json', '--installed']));
  for (const [tool, copies] of Object.entries(tools && typeof tools === 'object' ? tools : {})) {
    for (const copy of Array.isArray(copies) ? copies : []) {
      const folder = text(field(copy, 'install_path'));
      if (!folder || !realPath(program).startsWith(`${realPath(folder)}/`)) continue;
      return { tool, isNewestWanted: field(copy, 'active') === true && field(copy, 'requested_version') === 'latest' };
    }
  }
  return undefined;
}

/** MacPorts keeps its own `port` beside the programs it installs. */
async function macPortsWay(path: string, questions: Questions): Promise<UpdateWay | undefined> {
  if (process.platform !== 'darwin') return undefined;
  for (let dir = dirname(realPath(path)); dirname(dir) !== dir; dir = dirname(dir)) {
    const port = join(dir, 'bin', 'port');
    if (!existsSync(port)) continue;
    const owner = /is provided by:\s*(\S+)/.exec(await questions.ask([port, 'provides', path]) ?? '')?.[1];
    return owner ? byHand('sudo', 'port', 'upgrade', owner) : undefined;
  }
  return undefined;
}

/** Which releases Claude Code follows; a company's settings win over the user's. */
function releaseChannel(env: Env): 'latest' | 'stable' {
  const own = readClaudeSettings(join(claudeConfigDir(env, env['HOME'] || homedir()), 'settings.json'));
  const chosen = [own, ...managedClaudeSettings(env)]
    .map((settings) => settings?.['autoUpdatesChannel'])
    .findLast((channel) => channel === 'latest' || channel === 'stable');
  return chosen === 'stable' ? 'stable' : 'latest';
}

async function homebrewWay(path: string, questions: Questions): Promise<UpdateWay | undefined> {
  const [, root, kind, name] = /^(.*)\/(Cellar|Caskroom)\/([^/]+)\//.exec(realPath(path)) ?? [];
  if (root === undefined || name === undefined) return undefined;
  const cask = kind === 'Caskroom' ? ['--cask'] : [];
  // A machine can have more than one Homebrew, and only that of the copy knows it.
  let brew: string | undefined;
  for (const candidate of ['brew', join(root, 'bin', 'brew')]) {
    const prefix = (await questions.ask([candidate, '--prefix']))?.trim();
    if (!prefix || realPath(prefix) !== root) continue;
    brew = candidate;
    break;
  }
  if (brew === undefined) return byHand('brew', 'upgrade', ...cask, name);
  const own = brew;
  return {
    argv: [own, 'upgrade', ...cask, name],
    runsHere: true,
    updater: 'brew',
    newest: async () => {
      // `brew info` only knows what the last update of Homebrew's own lists brought.
      const config = await questions.ask([own, 'config']);
      const isHeldBack = config?.split('\n').some((line) => line.trim() === 'HOMEBREW_NO_AUTO_UPDATE: set') === true;
      if (!isHeldBack) await questions.ask([own, 'update', '--auto-update']);
      const info = parseJson(await questions.ask([own, 'info', '--json=v2', ...cask, name]));
      const version = cask.length > 0 ? field(info, 'casks', 0, 'version') : field(info, 'formulae', 0, 'versions', 'stable');
      return versionIn(text(version) ?? '');
    },
  };
}

/** The JavaScript package managers, each by the folder it keeps global programs in. */
async function packageManagerWay(path: string, env: Env, questions: Questions): Promise<UpdateWay | undefined> {
  const real = realPath(path);
  const paths = [slashes(path), real];
  const latest = `${PACKAGE}@latest`;
  const way = (argv: readonly string[], newest: () => Promise<string | undefined>, more?: Partial<UpdateWay>): UpdateWay =>
    ({ argv, runsHere: true, updater: argv[0] ?? '', newest, ...more });

  if (isVitePlus(path)) {
    // The npm of the Node.js it keeps itself is the one it installs with.
    return way(['vp', 'i', '-g', PACKAGE], async () => await questions.packed(['vp', 'env', 'exec', 'npm']) ?? questions.published());
  }

  const bun = paths.map((p) => /^(.*\/\.bun)\/(?:bin|install)\//.exec(p)?.[1]).find(Boolean);
  if (bun) {
    const inFolder = { BUN_INSTALL: bun };
    return way(['bun', 'i', '-g', latest], async () => {
      const table = await questions.askLoosely(['bun', 'outdated', '-g', PACKAGE], { ...inFolder, FORCE_COLOR: '0' });
      const cells = table?.split('\n').find((line) => line.includes(PACKAGE))?.split(/[|│]/) ?? [];
      return versionIn(cells.findLast((cell) => versionIn(cell)) ?? '') ?? questions.published();
    }, { env: inFolder });
  }

  if (paths.some((p) => /\/(?:\.?local\/share|library|appdata\/local)\/pnpm\/|\/pnpm\/global\//i.test(p))) {
    const version = versionIn(await questions.ask(['pnpm', '--version']) ?? '');
    const mustAllow = version !== undefined && Bun.semver.order(version, PNPM_ASKS_FOR_BUILDS) >= 0;
    const command = ['pnpm', 'add', '-g', ...(mustAllow ? [`--allow-build=${PACKAGE}`] : [])];
    let known: string | undefined;
    return {
      ...way(command, async () => {
        known = await questions.offered(
          ['pnpm', 'outdated', '-g', '--format', 'json', PACKAGE],
          ['pnpm', 'ls', '-g', '--json', '--depth=0', PACKAGE],
        );
        return known;
      }),
      // Once pnpm has said which version is the newest for this user, that very one is installed.
      get argv() { return [...command, known === undefined ? latest : `${PACKAGE}@${known}`]; },
    };
  }

  const volta = env['VOLTA_HOME'] ? `${slashes(env['VOLTA_HOME'])}/` : '/.volta/';
  if (paths.some((p) => p.includes(volta))) return way(['volta', 'install', latest], () => questions.published());

  if (paths.some((p) => /\/yarn\/global\/node_modules\/|\/\.yarn\/bin\//i.test(p))) {
    return way(['yarn', 'global', 'add', latest], () => questions.published());
  }

  const folder = process.platform === 'win32' ? `/node_modules/${PACKAGE}/` : `/lib/node_modules/${PACKAGE}/`;
  const end = real.indexOf(folder);
  if (end < 0) return undefined;
  const prefix = real.slice(0, end) || '/';
  return way(
    ['npm', 'install', '-g', '--prefix', prefix, `--allow-scripts=${PACKAGE}`, latest],
    () => questions.offered(
      ['npm', 'outdated', '-g', '--prefix', prefix, '--json', PACKAGE],
      ['npm', 'ls', '-g', '--prefix', prefix, '--json', '--depth=0', PACKAGE],
    ),
    { updater: `npm ${prefix}` },
  );
}

/** What updates this copy of Claude Code. `undefined` when it cannot be told. */
export async function claudeUpdateWay(found: string, installation: ClaudeInstallation): Promise<UpdateWay | undefined> {
  const { env } = installation;
  const questions = new Questions(installation);
  let path = behindDispatchers(found, env);
  // There, `claude update` reports success without having done anything.
  if ([path, realPath(path)].some((p) => isBelow(p, ['microsoft/winget']))) return byHand('winget', 'upgrade', 'Anthropic.ClaudeCode');
  if (isBelow(realPath(path), ['chocolatey/bin', 'chocolatey/lib/claude-code/tools'])) return byHand('choco', 'upgrade', 'claude-code');

  const isShim = startsThroughMise(path);
  if (isShim || realPath(path).includes('/mise/installs/')) {
    const followsNewest = isShim || /\/installs\/[^/]+\/latest\//.test(slashes(path));
    if (isShim) {
      const started = (await questions.ask(['mise', 'which', 'claude']))?.trim();
      if (!started) return undefined;
      path = started;
    }
    const copy = await miseCopy(path, questions);
    // Installed with the npm of a Node that mise keeps, it is npm's to update.
    const isNpms = realPath(path).includes(`/node_modules/${PACKAGE}/`) && copy?.tool.includes('claude') !== true;
    if (!isNpms) {
      if (!copy?.isNewestWanted || !followsNewest) return undefined;
      return {
        argv: ['mise', 'upgrade', copy.tool],
        runsHere: true,
        updater: 'mise',
        newest: async () => versionIn(await questions.ask(['mise', 'latest', copy.tool]) ?? ''),
      };
    }
  }

  const real = realPath(path);
  if (real.startsWith('/nix/store/')) return undefined;
  const ported = await macPortsWay(path, questions);
  if (ported) return ported;
  if (!real.includes(`/node_modules/${PACKAGE}/`) && /\/\.local\/share\/claude\/|\/claude\/versions\/|\/\.local\/bin\/claude\.exe$/i.test(real)) {
    return {
      argv: [path, 'update'],
      runsHere: true,
      updater: 'claude',
      newest: async () => versionIn(await questions.download(`${RELEASES}/${releaseChannel(env)}`)),
    };
  }
  return (await homebrewWay(path, questions)) ?? packageManagerWay(path, env, questions);
}

/** Installing the user's own Claude Code with the model provider's own installer, and updating it. */
export function claudeInstaller(options: {
  /** The program conversations start. */
  readonly find: () => string | undefined;
  readonly env: () => Record<string, string>;
  readonly run?: CommandRunner | undefined;
  readonly fetch?: typeof fetch | undefined;
}): ProgramInstaller {
  const run = options.run ?? runCommand;
  const checks = new ProgramChecks(run);
  return {
    name: 'Claude Code',
    binary: 'claude',
    command: process.platform === 'win32'
      ? 'irm https://claude.ai/install.ps1 | iex'
      : 'curl -fsSL https://claude.ai/install.sh | bash',
    env: options.env,
    find: async (): Promise<FoundProgram | undefined> => {
      const path = options.find();
      if (!path) return undefined;
      const { version, failure } = await checks.check(path, { env: options.env(), timeoutMs: START_LIMIT_MS });
      return { path, version, problem: failure };
    },
    updateWay: ({ path }) => claudeUpdateWay(path, { env: options.env(), run, fetch: options.fetch ?? fetch }),
    forget: () => checks.forget(),
  };
}
