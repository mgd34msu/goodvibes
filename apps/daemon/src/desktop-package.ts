/** The package of the desktop app that this service came in: where it is, and how a newer one takes its place. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { runCommand, type CommandResult } from '@goodvibes/driver-core';
import { ensurePrivateDir, removeTreeSync, STUCK_AFTER_MS } from '@goodvibes/sandbox';
import { OWN_APPIMAGE, type AppImage } from './own-appimage.ts';

/** What the programs are called in each of the packages, side by side. */
const APP = 'goodvibes-desktop';
const SERVICE = 'goodvibes-daemon';

/** What each kind of package ends with in a release. */
const ENDINGS = { appimage: 'AppImage', app: 'dmg', system: 'deb' } as const;

export interface DesktopPackage {
  /** `system`: a package manager of the system has put the programs in the folders of the system. */
  readonly kind: keyof typeof ENDINGS;
  /** What a newer version takes the place of: the AppImage, the app on a Mac, or the service in a folder of the system. */
  readonly place: string;
}

/** The file itself, where there is only a link to it. */
function realFile(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The package that `program` came in. */
export function desktopPackageOf(program: string, appImage: AppImage | undefined): DesktopPackage | undefined {
  if (appImage) return { kind: 'appimage', place: realFile(appImage.file) };
  const app = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(program)?.[1];
  if (app !== undefined) return { kind: 'app', place: app };
  const beside = (name: string): boolean => existsSync(join(dirname(program), name));
  // The archive of a release has `goodvibes` as well, and is updated by itself.
  return basename(program) === SERVICE && beside(APP) && !beside('goodvibes') ? { kind: 'system', place: program } : undefined;
}

/** The package this service came in, if it was one of the desktop app. */
export const OWN_PACKAGE = desktopPackageOf(process.execPath, OWN_APPIMAGE);

export function desktopAsset({ kind }: DesktopPackage, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${APP}-v4-${platform}-${arch}.${ENDINGS[kind]}`;
}

// --- Packages that are kept -------------------------------------------------------------------------------------------

/** Holds what the user is to install themselves, and the packages that are gone back to where the system installs them. */
export const packagesFolder = (dataDir: string): string => join(dataDir, 'cache', 'desktop-app');

export const packageFile = (folder: string, kind: DesktopPackage['kind'], version: string): string => join(folder, `${APP}-${version}.${ENDINGS[kind]}`);

/** Puts a package that is there from before at `to`, when it is what the release has. Says whether it was. */
export async function takeKept(file: string, sha256: string, to: string): Promise<boolean> {
  if (!existsSync(file)) return false;
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part as Buffer);
  if (hash.digest('hex') !== sha256) return false;
  renameSync(file, to);
  return true;
}

/** Deletes the packages of all versions that are not wanted any more. */
export function keepPackages(folder: string, isWanted: (version: string) => boolean): void {
  if (!existsSync(folder)) return;
  for (const name of readdirSync(folder)) {
    const version = /^goodvibes-desktop-(.+)\.(?:AppImage|dmg|deb)$/.exec(name)?.[1];
    if (version !== undefined && !isWanted(version)) rmSync(join(folder, name), { force: true });
  }
}

// --- Commands of the system -------------------------------------------------------------------------------------------

/** Only the user's system itself may put programs here. */
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export function ownEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  return env;
}

const environment = (): Record<string, string> => ({ ...ownEnvironment(), PATH, LC_ALL: 'C' });

function reasonOf(argv: readonly string[], { exitCode, stderr }: Pick<CommandResult, 'exitCode' | 'stderr'>): string {
  const lines = stderr.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  const said = lines.find((line) => line.startsWith('E: '))?.slice('E: '.length) ?? lines.at(-1);
  return firstChars(said?.replace(/\.$/, '') ?? `${argv[0]} ended with ${exitCode}`, 300);
}

async function run(argv: readonly string[], signal: AbortSignal, onLine?: (line: string) => void): Promise<string> {
  const result = await runCommand(argv, { env: environment(), signal, stuckAfterMs: STUCK_AFTER_MS, ...(onLine ? { onLine } : {}) });
  if (result.stopped) throw new Error(`${argv[0]} does not get on with its work`);
  if (result.exitCode !== 0) throw new Error(reasonOf(argv, result));
  return result.stdout;
}

// --- A new version ----------------------------------------------------------------------------------------------------

export interface PackagedProgram {
  readonly name: string;
  /** Has it say its version. */
  readonly command: readonly string[];
}

/** What starts the service of the package that is in place now. */
export const serviceIn = ({ kind, place }: DesktopPackage): readonly string[] => (kind === 'appimage' ? [place, '--service'] : [process.execPath]);

/** Throws when there is nothing a newer version could take the place of. For the system it gives the name of the package. */
export async function whatCanBeUpdated({ kind, place }: DesktopPackage, signal: AbortSignal): Promise<string | undefined> {
  // A Mac runs an app from a place of its own, which nobody can change, until the user has put it into a folder.
  if (kind === 'app' && (place.startsWith('/Volumes/') || place.includes('/AppTranslocation/'))) {
    throw new Error('GoodVibes runs from the disk image it came in. Put it into the Applications folder and open it there, then it can be updated');
  }
  return kind === 'system' ? expectDebianPackage(place, signal) : undefined;
}

/** Whether GoodVibes can put a new version in its place by itself. */
export function canPutInPlace({ kind, place }: DesktopPackage): boolean {
  if (kind === 'system') return false;
  try {
    accessSync(dirname(place), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Unpacks a package of the release into a new folder, and says what to start of it to see whether it runs here. */
export async function unpackPackage(own: DesktopPackage, file: string, stage: string, signal: AbortSignal): Promise<readonly PackagedProgram[]> {
  mkdirSync(stage, { mode: 0o700 });
  if (own.kind === 'appimage') {
    const staged = join(stage, basename(own.place));
    renameSync(file, staged);
    return [{ name: APP, command: [staged, '--version'] }, { name: SERVICE, command: [staged, '--service', '--version'] }];
  }
  const programsIn = (folder: string): readonly PackagedProgram[] =>
    [APP, SERVICE].map((name) => ({ name, command: [join(folder, name), '--version'] }));
  if (own.kind === 'system') {
    await run(['dpkg-deb', '--extract', file, stage], signal);
    return programsIn(join(stage, 'usr', 'bin'));
  }
  const image = `${stage}.image`;
  mkdirSync(image, { mode: 0o700 });
  await run(['hdiutil', 'attach', file, '-nobrowse', '-readonly', '-mountpoint', image], signal);
  try {
    const app = readdirSync(image).find((name) => name.endsWith('.app'));
    if (app === undefined) throw new Error('there is no app in the disk image');
    const staged = join(stage, basename(own.place));
    await run(['ditto', join(image, app), staged], signal);
    return programsIn(join(staged, 'Contents', 'MacOS'));
  } finally {
    // It is over also when this start of the service is.
    await run(['hdiutil', 'detach', image, '-force'], AbortSignal.timeout(STUCK_AFTER_MS)).catch(() => {});
  }
}

/** What the user can do themselves with a package that was downloaded and checked. */
function commandFor({ kind, place }: DesktopPackage, file: string): string {
  const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;
  switch (kind) {
    case 'appimage': return `sudo install -m 755 ${quoted(file)} ${quoted(place)}`;
    case 'app': return `open ${quoted(file)}`;
    case 'system': return `sudo apt install ${quoted(file)}`;
  }
}

/** For the user, after "4.5.1 is downloaded and checked." */
export function whatToDo(own: DesktopPackage, file: string): string {
  const command = commandFor(own, file);
  return own.kind === 'app' ? `To install it, open it and put GoodVibes into the Applications folder: ${command}` : `To install it, run: ${command}`;
}

// --- Packages of Debian and Ubuntu ------------------------------------------------------------------------------------

/** What the package manager calls the package that `program` is of. Throws when it isn't one it could update. */
async function expectDebianPackage(program: string, signal: AbortSignal): Promise<string> {
  const said = await run(['dpkg-query', '--search', program], signal).catch(() => '');
  const name = /^([a-z0-9][a-z0-9+.-]*)(?::[a-z0-9-]+)?: /m.exec(said)?.[1];
  if (name !== undefined) return name;
  throw new Error('the desktop app was not installed from a package of a release, but by another program, such as the package manager of this computer. Update it there');
}

/** `apt-get` waits until no other program installs something. */
const installCommand = (file: string): readonly string[] => [
  'pkexec', '--disable-internal-agent', 'apt-get', 'install', '--yes', '--allow-downgrades', '-o', 'DPkg::Lock::Timeout=-1', file,
];
/** Whoever was asked has not entered the password, or there is nobody who could ask for it. */
const NOT_ALLOWED: ReadonlySet<number | null> = new Set([126, 127]);

/** Has the system install a package, for which it asks for the user's password. Says whether it was allowed to. */
export async function installPackage(file: string, signal: AbortSignal): Promise<boolean> {
  const argv = installCommand(file);
  let result: CommandResult;
  try {
    result = await runCommand(argv, { env: environment(), signal });
  } catch {
    return false; // There is no such dialog here
  }
  if (result.stopped) throw new Error('GoodVibes was ended');
  if (NOT_ALLOWED.has(result.exitCode)) return false;
  if (result.exitCode !== 0) throw new Error(reasonOf(argv, result));
  return true;
}

/** The same for the package of the version before, while a start goes back to it. Nothing else runs then. */
export function installPackageBefore(file: string): void {
  const [program = '', ...args] = installCommand(file);
  const { status, stderr, error } = spawnSync(program, args, { env: environment(), stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  if (error || NOT_ALLOWED.has(status)) throw new Error('the password was not entered');
  if (status !== 0) throw new Error(reasonOf([program], { exitCode: status ?? 1, stderr }));
}

const FIELDS = ['Package', 'Version', 'Architecture', 'Maintainer', 'Depends', 'Section', 'Priority', 'Installed-Size', 'Description'];

/** Makes a package of what is installed of `name`, to go back to. The one it was installed from may be gone. */
export async function packInstalled(name: string, to: string, signal: AbortSignal): Promise<void> {
  const tree = `${to}.tree`;
  const part = `${to}.part`;
  removeTreeSync(tree);
  try {
    ensurePrivateDir(tree);
    const paths: string[] = [];
    await run(['dpkg-query', '--listfiles', name], signal, (line) => paths.push(line));
    for (const path of paths.filter((line) => line.startsWith('/') && line !== '/.')) {
      const copy = join(tree, path);
      if (lstatSync(path).isDirectory()) mkdirSync(copy, { recursive: true });
      else cpSync(path, copy, { verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    }
    const fields = await run(['dpkg-query', '--show', '--showformat', FIELDS.map((field) => `${field}: \${${field}}\\n`).join(''), name], signal);
    mkdirSync(join(tree, 'DEBIAN'));
    // A field without a value is an error in a package.
    writeFileSync(join(tree, 'DEBIAN', 'control'), fields.split('\n').filter((line) => !/^[\w-]+: *$/.test(line)).join('\n'), { mode: 0o644 });
    await run(['dpkg-deb', '--build', '--root-owner-group', '-Zgzip', '-z1', tree, part], signal);
    renameSync(part, to);
  } finally {
    removeTreeSync(tree);
    rmSync(part, { force: true });
  }
}
