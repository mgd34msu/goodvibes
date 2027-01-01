/** A copy of `agy` that GoodVibes fetches from Google for itself, where Google's installer does not work. */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncate,
  mkdtempSync,
  read,
  write,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { firstChars, lastChars } from '@goodvibes/contracts';
import { whyFetchFailed } from '@goodvibes/contracts/connection-failure-text';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { acpInitializeParams, type AcpSubprocessLike } from '@goodvibes/driver-acp';
import { SERVICE_ENDS, type FetchOptions } from '@goodvibes/driver-core';
import {
  freeSpaceIn, isDiskFull, readBoundedJsonStrict, removeTreeSync, requestUntilSilent, sizeText, writeWholeIn, type HeldFolder,
} from '@goodvibes/sandbox';
import { readLines, stopProgram } from './agy-process.ts';
import { antigravitySetupEnvironment } from './environment.ts';
import { AntigravityError } from './error.ts';
import { isMissing, openOwnFolder, readOwnFile } from './managed-folders.ts';
import { parseAntigravityVersion } from './version.ts';

const MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const FILES = 'https://storage.googleapis.com/antigravity-public/antigravity-cli';
const PROGRAM = process.platform === 'win32' ? 'agy.exe' : 'agy';
/** What the program is called inside Google's archive. */
const ARCHIVED_PROGRAM = 'antigravity';
/** How the folder of a release begins that isn't ready yet. */
const BEGUN = 'new-';
/** In that folder: what has arrived of Google's archive. */
const ARCHIVE = 'download';
const VERSION = /^\d+\.\d+\.\d+$/;
/** Names the version in use. */
const IN_USE = 'in-use.json';

/** The last one, where there is such a thing: opening a pipe would wait for who reads it. */
const TO_FILL = constants.O_RDWR | constants.O_CREAT | (constants.O_NONBLOCK ?? 0);
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;

/** A list of releases names one release. */
const MANIFEST_MAX_BYTES = 1024 * 1024;
/** Before the next try, as long as none has brought more than the ones before. */
const PAUSES_MS = [1_000, 3_000, 7_000];
/** What stays free on the disk for everything else, and after how much it is looked at again. */
const SPACE_LEFT_BYTES = 256 * 1024 * 1024;
const LOOK_AT_SPACE_BYTES = 16 * 1024 * 1024;

export interface AntigravityRelease {
  readonly version: string;
  readonly url: string;
  readonly sha512: string;
}

/** A download that can go on where it broke off. */
class Interrupted extends Error {}

function hasMusl(arch: string): boolean {
  return existsSync(`/lib/libc.musl-${arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`);
}

/** What Google calls the file for this machine, and the address it has to come from. */
function forThisMachine(): { readonly manifest: string; readonly address: RegExp } | undefined {
  const { platform, arch } = process;
  const system = platform === 'win32' ? 'windows' : platform;
  if (!['linux', 'darwin', 'windows'].includes(system) || !['x64', 'arm64'].includes(arch)) return undefined;
  const musl = platform === 'linux' && hasMusl(arch);
  const folder = `${system}-${arch === 'x64' ? 'x64' : 'arm'}${musl ? '-musl' : ''}`;
  const file = `cli_${platform === 'darwin' ? 'mac' : system}_${arch}${musl ? '_musl' : ''}${platform === 'win32' ? '.exe' : '.tar.gz'}`;
  return {
    manifest: `${MANIFESTS}/${system}_${arch === 'x64' ? 'amd64' : 'arm64'}${musl ? '_musl' : ''}.json`,
    address: new RegExp(`^${FILES.replaceAll('.', '\\.')}/(\\d+\\.\\d+\\.\\d+)-\\d+/${folder}/${file.replaceAll('.', '\\.')}$`),
  };
}

/** The release Google offers for this machine now. */
export async function offeredAntigravity(fetchImpl: typeof fetch, stop?: AbortSignal): Promise<AntigravityRelease> {
  const machine = forThisMachine();
  if (!machine) throw new AntigravityError('Google offers no Antigravity for this kind of machine.');
  let manifest: unknown;
  try {
    const answer = await requestUntilSilent('Google', (signal) => fetchImpl(machine.manifest, { signal }), stop);
    if (!answer.ok) throw new Error(`Google answered with HTTP ${answer.status}`);
    manifest = await readBoundedJsonStrict(answer, MANIFEST_MAX_BYTES, 'Google');
  } catch (err) {
    throw new AntigravityError(`Google's list of Antigravity releases could not be read: ${whyFetchFailed(err, machine.manifest)}`);
  }
  const { version, url, sha512 } = (manifest ?? {}) as Partial<Record<keyof AntigravityRelease, unknown>>;
  if (
    typeof version !== 'string'
    || typeof url !== 'string'
    || typeof sha512 !== 'string'
    || !/^[0-9a-f]{128}$/i.test(sha512)
    || machine.address.exec(url)?.[1] !== version
  ) throw new AntigravityError("Google's list of Antigravity releases has a form GoodVibes does not know.");
  return { version, url, sha512: sha512.toLowerCase() };
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function requireSpace(dir: string, bytes: number): void {
  const missing = bytes + SPACE_LEFT_BYTES - (freeSpaceIn(dir) ?? Number.POSITIVE_INFINITY);
  if (missing <= 0) return;
  throw new AntigravityError(`There is not enough room on the disk for Antigravity: ${sizeText(missing)} more are needed in ${dir}.`);
}

const [readSome, writeSome, cutTo] = [promisify(read), promisify(write), promisify(ftruncate)];
const READ_AT_ONCE = 256 * 1024;

/** Writes all of it, from `from` on or else at the end: a full disk may take only a part. */
async function writeAll(fd: number, bytes: Uint8Array, from?: number): Promise<void> {
  for (let at = 0; at < bytes.length;) {
    at += (await writeSome(fd, bytes, at, bytes.length - at, from === undefined ? null : from + at)).bytesWritten;
  }
}

/** What has arrived of the archive, to go on with. Anything else in its place gives way to a new file. */
function openArchive(folder: HeldFolder): number {
  try {
    const fd = folder.open(ARCHIVE, TO_FILL);
    const info = fstatSync(fd);
    // With a second name, it may be a file of the person's.
    if (info.isFile() && info.nlink === 1) return fd;
    closeSync(fd);
  } catch {
    // A link or a folder.
  }
  folder.removeNow(ARCHIVE);
  return folder.open(ARCHIVE, TO_FILL | constants.O_EXCL);
}

/** The archive as far as it has arrived, also in an earlier try. */
class PartialArchive {
  bytes = 0;
  /** It comes from more than one answer. */
  isPieced = false;
  /** Google gives the rest alone, instead of the whole file again. */
  canGoOn = true;
  private hash = createHash('sha512');

  private constructor(private readonly fd: number) {}

  static async open(folder: HeldFolder): Promise<PartialArchive> {
    const archive = new PartialArchive(openArchive(folder));
    try {
      for await (const piece of archive.pieces()) {
        archive.hash.update(piece);
        archive.bytes += piece.length;
      }
      return archive;
    } catch (err) {
      archive.close();
      throw err;
    }
  }

  /** All of it, from the beginning. Not as a stream of the file, which closes it when it is stopped early. */
  async *pieces(): AsyncGenerator<Buffer> {
    for (let at = 0; ;) {
      const { bytesRead, buffer } = await readSome(this.fd, Buffer.allocUnsafe(READ_AT_ONCE), 0, READ_AT_ONCE, at);
      if (bytesRead === 0) return;
      at += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
  }

  async add(chunk: Uint8Array): Promise<void> {
    this.hash.update(chunk);
    await writeAll(this.fd, chunk, this.bytes);
    this.bytes += chunk.length;
  }

  async startAnew(): Promise<void> {
    await cutTo(this.fd, 0);
    this.hash = createHash('sha512');
    this.bytes = 0;
    this.isPieced = false;
  }

  /** The sum over all of it. Nothing can be added any more. */
  sum(): string {
    return this.hash.digest('hex');
  }

  close(): void {
    closeSync(this.fd);
  }
}

/** Fetches what is missing, over one connection. */
async function fetchRest(release: AntigravityRelease, archive: PartialArchive, dir: string, fetchImpl: typeof fetch, options: FetchOptions): Promise<void> {
  try {
    const from = archive.bytes;
    const headers = { 'accept-encoding': 'identity', ...(from > 0 ? { range: `bytes=${from}-` } : {}) };
    const answer = await requestUntilSilent('Google', (signal) => fetchImpl(release.url, { headers, signal }), options.signal);
    archive.isPieced ||= from > 0;
    // Nothing is missing any more
    if (from > 0 && answer.status === 416) return;
    if (answer.status >= 500 || answer.status === 408 || answer.status === 429) throw new Interrupted(`Google answered with HTTP ${answer.status}.`);
    if (!answer.ok || !answer.body) throw new AntigravityError(`Google did not give Antigravity ${release.version}: HTTP ${answer.status}.`);
    if (answer.status !== 206) {
      archive.canGoOn = from === 0;
      await archive.startAnew();
    } else if (/^bytes (\d+)-/.exec(answer.headers.get('content-range') ?? '')?.[1] !== String(from)) {
      await archive.startAnew();
      throw new Interrupted('Google sent another part of the file.');
    }
    const missing = Number(answer.headers.get('content-length')) || 0;
    const whole = missing > 0 ? archive.bytes + missing : 0;
    let looksAt = 0;
    let shown = -1;
    const pieces = answer.body.getReader();
    try {
      for (let piece = await pieces.read(); !piece.done; piece = await pieces.read()) {
        if (archive.bytes >= looksAt) {
          requireSpace(dir, Math.max(0, whole - archive.bytes));
          looksAt = archive.bytes + LOOK_AT_SPACE_BYTES;
        }
        await archive.add(piece.value);
        const percent = whole > 0 ? Math.floor((archive.bytes / whole) * 100) : 0;
        if (percent === shown) continue;
        shown = percent;
        options.onProgress(`Downloading Antigravity ${release.version}${whole > 0 ? `: ${percent}%` : ''}`);
      }
    } finally {
      void pieces.cancel().catch(() => {});
    }
    if (archive.bytes < whole) throw new Interrupted('Google closed the connection early.');
  } catch (err) {
    if (options.signal.aborted || err instanceof AntigravityError || err instanceof Interrupted) throw err;
    if (isDiskFull(err)) throw new AntigravityError('The disk filled up while Antigravity was downloaded.');
    throw new Interrupted(whyFetchFailed(err, release.url));
  }
}

/** Goes on after each break, and gives up only when several tries in a row brought nothing more. */
async function fetchWhole(release: AntigravityRelease, archive: PartialArchive, dir: string, fetchImpl: typeof fetch, options: FetchOptions): Promise<void> {
  let furthest = archive.bytes;
  for (let inVain = 0; ;) {
    try {
      return await fetchRest(release, archive, dir, fetchImpl, options);
    } catch (err) {
      options.signal.throwIfAborted();
      if (!(err instanceof Interrupted)) throw err;
      if (archive.bytes > furthest) inVain = 0;
      furthest = Math.max(furthest, archive.bytes);
      const wait = PAUSES_MS[inVain];
      inVain += 1;
      if (wait === undefined) {
        const isKept = archive.bytes > 0 && archive.canGoOn;
        throw new Interrupted(`Antigravity could not be downloaded: ${err.message}${isKept ? ' What has arrived is kept, and the next try goes on from there.' : ''}`);
      }
      options.onProgress(`${err.message} Trying again.`);
      await pause(wait, options.signal);
    }
  }
}

async function download(release: AntigravityRelease, archive: PartialArchive, dir: string, fetchImpl: typeof fetch, options: FetchOptions): Promise<void> {
  await fetchWhole(release, archive, dir, fetchImpl, options);
  if (archive.sum() === release.sha512) return;
  const wasPieced = archive.isPieced;
  await archive.startAnew();
  if (wasPieced) {
    // The parts do not fit together
    await fetchWhole(release, archive, dir, fetchImpl, options);
    if (archive.sum() === release.sha512) return;
  }
  throw new AntigravityError(`The downloaded Antigravity ${release.version} is not the file Google names. Nothing was changed.`);
}

/** Takes the program out of Google's archive, a tar file with little else in it, and writes it to `out`. */
async function unpack(archive: PartialArchive, out: number, dir: string): Promise<void> {
  const zipped = Readable.from(archive.pieces());
  const unzipped = zipped.pipe(createGunzip());
  zipped.on('error', (err) => unzipped.destroy(err));
  /** Bytes that still belong to the file at hand, its filling to a full block included. */
  let inFile = 0;
  /** Those of them that are the program's. */
  let wanted = 0;
  let isFound = false;
  let rest: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of unzipped) {
      let data = Buffer.concat([rest, chunk as Buffer]);
      while (data.length > 0) {
        if (inFile > 0) {
          const part = data.subarray(0, inFile);
          if (wanted > 0) {
            const mine = part.subarray(0, wanted);
            await writeAll(out, mine);
            wanted -= mine.length;
          }
          inFile -= part.length;
          data = data.subarray(part.length);
          if (isFound && wanted === 0) return;
          continue;
        }
        if (data.length < 512) break;
        const name = data.toString('utf8', 0, 100).replace(/\0.*$/s, '');
        const size = Number.parseInt(data.toString('latin1', 124, 136), 8) || 0;
        const isFile = data[156] === 0 || data[156] === 0x30;
        data = data.subarray(512);
        inFile = Math.ceil(size / 512) * 512;
        if (!isFile || size === 0 || basename(name) !== ARCHIVED_PROGRAM) continue;
        requireSpace(dir, size);
        isFound = true;
        wanted = size;
      }
      rest = data;
    }
  } catch (err) {
    if (isDiskFull(err)) throw new AntigravityError('The disk filled up while Antigravity was unpacked.');
    throw err instanceof AntigravityError ? err : new AntigravityError(`Antigravity could not be unpacked: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    zipped.destroy();
    unzipped.destroy();
  }
  throw new AntigravityError('There is no program in the archive Google offers.');
}

/** Downloads a release into its folder, where the program is ready to be started afterwards. */
async function fetchInto(folder: HeldFolder, release: AntigravityRelease, dir: string, fetchImpl: typeof fetch, options: FetchOptions): Promise<void> {
  const archive = await PartialArchive.open(folder);
  try {
    await download(release, archive, dir, fetchImpl, options);
    options.onProgress(`Unpacking Antigravity ${release.version}.`);
    folder.removeNow(PROGRAM);
    if (!release.url.endsWith('.tar.gz')) {
      folder.rename(ARCHIVE, PROGRAM);
      folder.chmod(PROGRAM, 0o755);
      return;
    }
    const program = folder.open(PROGRAM, NEW_FILE, 0o700);
    try {
      await unpack(archive, program, dir);
      fchmodSync(program, 0o755);
    } finally {
      closeSync(program);
    }
  } finally {
    archive.close();
  }
  folder.removeNow(ARCHIVE);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** What an answer to the opening message lacks for GoodVibes to work with it. */
function lacking(answer: Record<string, unknown> | undefined, version: string): string | undefined {
  const info = asRecord(answer?.['agentInfo']);
  const can = asRecord(answer?.['agentCapabilities']);
  const methods = answer?.['authMethods'];
  if (info?.['name'] !== 'Antigravity ACP Server') return 'it is not Antigravity';
  if (parseAntigravityVersion(info['version'])?.join('.') !== version) return `it says it is version ${String(info['version'])}`;
  if (can?.['loadSession'] !== true || !asRecord(can['sessionCapabilities'])?.['resume']) return 'it cannot reopen conversations';
  if (!asRecord(can['auth'])?.['logout']) return 'it cannot sign out';
  if (!Array.isArray(methods) || !methods.some((method) => asRecord(method)?.['id'] === 'oauth-personal')) return 'it has no sign-in with Google';
  return undefined;
}

/** Why it did not start, for two kinds of machine Google does not build it for. */
function machineProblem(stderr: string): string | undefined {
  if (/AF_INET6|enforce_kernel_ipv6_support/.test(stderr)) {
    return 'Antigravity needs a Linux kernel with IPv6. Turn it on, or start this machine without `ipv6.disable=1`.';
  }
  if (/page-size\.cc|Compile-time page size does not match/.test(stderr)) {
    return 'The memory pages of this Linux kernel are too large for Antigravity. Start a kernel with pages of 4 KiB, if your system offers one.';
  }
  return undefined;
}

export type AntigravityStarter = (
  argv: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string> },
) => AcpSubprocessLike;

/**
 * Starts a fresh copy once in an empty home, so that one that does not run here never takes the place of one that does.
 * It unpacks itself first, which takes some machines more than a minute.
 */
async function requireStart(program: string, version: string, start: AntigravityStarter, signal: AbortSignal): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gv-agy-check-'));
  let answer: Record<string, unknown> | undefined;
  let stderr = '';
  let proc: AcpSubprocessLike | undefined;
  const stop = (): void => { if (proc) void stopProgram(proc); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    proc = start([program, 'acp', '--gemini-dir', join(home, 'gemini'), '--app-data-dir', 'check'], {
      cwd: home,
      env: { ...antigravitySetupEnvironment(process.env, home), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    if (proc.stderr) void readLines(proc.stderr, (line) => { stderr = lastChars(`${stderr}\n${line}`, 16_384); });
    proc.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: acpInitializeParams({ version: GOODVIBES_VERSION, readsFiles: false, promptSuggestions: false }),
    })}\n`);
    proc.stdin.flush?.();
    await readLines(proc.stdout, (line) => {
      try {
        const message = asRecord(JSON.parse(line));
        if (message?.['id'] !== 1) return;
        answer = asRecord(message['result']);
        return true;
      } catch {
        return;
      }
    });
  } catch (err) {
    throw new AntigravityError(`Antigravity ${version} could not be started: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    signal.removeEventListener('abort', stop);
    if (proc) await stopProgram(proc);
    removeTreeSync(home);
  }
  signal.throwIfAborted();
  if (!answer) {
    throw new AntigravityError(machineProblem(stderr)
      ?? `Antigravity ${version} does not run on this machine.${stderr.trim() ? ` It said: ${firstChars(stderr.trim().split('\n').at(-1)!, 200)}` : ''}`);
  }
  const missing = lacking(answer, version);
  if (missing) throw new AntigravityError(`GoodVibes cannot use the Antigravity ${version} it downloaded: ${missing}.`);
}

/** The copies in one folder: each in a folder named after its version, and a file that names the one in use. */
export class AntigravityOwnCopy {
  constructor(
    readonly dir: string,
    private readonly start: AntigravityStarter,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private version(): string | undefined {
    try {
      const version = asRecord(JSON.parse(readOwnFile(this.dir, join(this.dir, IN_USE))?.toString('utf8') ?? 'null'))?.['version'];
      return typeof version === 'string' && VERSION.test(version) ? version : undefined;
    } catch {
      return undefined;
    }
  }

  path(): string | undefined {
    const version = this.version();
    const program = version && join(this.dir, version, PROGRAM);
    return program && existsSync(program) ? program : undefined;
  }

  async newest(): Promise<string> {
    return (await offeredAntigravity(this.fetchImpl)).version;
  }

  /** Fetches the release Google offers. The copy in use stays when anything goes wrong. */
  async fetch(options: FetchOptions): Promise<void> {
    const release = await offeredAntigravity(this.fetchImpl, options.signal);
    const all = openOwnFolder(this.dir, this.dir, 'make');
    try {
      await this.fetchAmong(all, release, options);
    } finally {
      all.close();
    }
  }

  private async fetchAmong(all: HeldFolder, release: AntigravityRelease, options: FetchOptions): Promise<void> {
    const { version } = release;
    const fresh = `${BEGUN}${version}`;
    // What is left of downloads of other releases.
    for (const name of all.names()) if (name.startsWith(BEGUN) && name !== fresh) await all.removeAll(name);
    try {
      const folder = all.folder(fresh, 'replace', 0o700);
      try {
        await fetchInto(folder, release, this.dir, this.fetchImpl, options);
      } finally {
        folder.close();
      }
      options.signal.throwIfAborted();
      options.onProgress(`Checking that Antigravity ${version} starts.`);
      await requireStart(join(this.dir, fresh, PROGRAM), version, this.start, options.signal);
      await all.removeAll(version);
      all.rename(fresh, version);
      const before = this.version();
      writeWholeIn(all, IN_USE, Buffer.from(`${JSON.stringify({ version })}\n`), 0o600);
      // The one before stays until the next, for a conversation that may still run on it.
      for (const name of all.names()) if (VERSION.test(name) && name !== version && name !== before) await all.removeAll(name);
    } catch (err) {
      if (!(err instanceof Interrupted) && options.signal.reason !== SERVICE_ENDS) await all.removeAll(fresh);
      throw err;
    }
  }

  /** Deletes all copies. The folder itself stays: the person may have moved it to another drive, beside things of their own. */
  remove(): void {
    let all: HeldFolder;
    try {
      all = openOwnFolder(this.dir);
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
    try {
      for (const name of all.names()) if (VERSION.test(name) || name.startsWith(BEGUN) || name.startsWith(IN_USE)) all.removeNow(name);
    } finally {
      all.close();
    }
  }
}
