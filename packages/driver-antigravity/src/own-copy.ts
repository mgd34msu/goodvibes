/** A copy of `agy` that GoodVibes fetches from Google for itself, where Google's installer does not work. */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { unrefTimer } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { acpInitializeParams, type AcpSubprocessLike } from '@goodvibes/driver-acp';
import type { FetchOptions } from '@goodvibes/driver-core';
import { readLines, stopProgram } from './agy-process.ts';
import { antigravitySetupEnvironment } from './environment.ts';
import { AntigravityError } from './error.ts';
import { parseAntigravityVersion } from './version.ts';

const MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const FILES = 'https://storage.googleapis.com/antigravity-public/antigravity-cli';
const PROGRAM = process.platform === 'win32' ? 'agy.exe' : 'agy';
/** What the program is called inside Google's archive. */
const ARCHIVED_PROGRAM = 'antigravity';

const MANIFEST_LIMIT_MS = 10_000;
const DOWNLOAD_LIMIT_MS = 45 * 60_000;
const SILENCE_LIMIT_MS = 60_000;
const PAUSES_MS = [1_000, 3_000, 7_000];
/** It unpacks itself when it starts, which takes some machines more than a minute. */
const START_LIMIT_MS = 90_000;
const MAX_BYTES = 512 * 1024 * 1024;
const SPACE_LEFT_BYTES = 256 * 1024 * 1024;

export interface AntigravityRelease {
  readonly version: string;
  readonly url: string;
  readonly sha512: string;
}

/** A download that may work when it is tried once more. */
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
export async function offeredAntigravity(fetchImpl: typeof fetch): Promise<AntigravityRelease> {
  const machine = forThisMachine();
  if (!machine) throw new AntigravityError('Google offers no Antigravity for this kind of machine.');
  let manifest: unknown;
  try {
    const answer = await fetchImpl(machine.manifest, { signal: AbortSignal.timeout(MANIFEST_LIMIT_MS) });
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    manifest = await answer.json();
  } catch (err) {
    throw new AntigravityError(`Google's list of Antigravity releases could not be read: ${err instanceof Error ? err.message : String(err)}`);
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
  const { bavail, bsize } = statfsSync(dir);
  const missing = bytes + SPACE_LEFT_BYTES - bavail * bsize;
  if (missing <= 0) return;
  throw new AntigravityError(`There is not enough room on the disk for Antigravity: ${Math.ceil(missing / 1024 / 1024)} MB more are needed in ${dir}.`);
}

/** One attempt at the download. */
async function downloadOnce(release: AntigravityRelease, file: string, dir: string, fetchImpl: typeof fetch, options: FetchOptions): Promise<void> {
  const silent = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heard = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => silent.abort(), SILENCE_LIMIT_MS);
    unrefTimer(timer);
  };
  heard();
  const hash = createHash('sha512');
  const out = await open(file, 'w', 0o600);
  try {
    const answer = await fetchImpl(release.url, { signal: AbortSignal.any([options.signal, silent.signal]) });
    if (answer.status >= 500 || answer.status === 429) throw new Interrupted(`HTTP ${answer.status}`);
    if (!answer.ok || !answer.body) throw new AntigravityError(`Google did not give Antigravity ${release.version}: HTTP ${answer.status}.`);
    const size = Number(answer.headers.get('content-length')) || 0;
    requireSpace(dir, size);
    const reader = answer.body.getReader();
    let bytes = 0;
    let shown = -1;
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      heard();
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new AntigravityError(`Antigravity ${release.version} is larger than GoodVibes takes (${MAX_BYTES / 1024 / 1024} MB).`);
      hash.update(chunk);
      await out.write(chunk);
      const percent = size > 0 ? Math.floor((bytes / size) * 100) : 0;
      if (percent === shown) continue;
      shown = percent;
      options.onProgress(`Downloading Antigravity ${release.version}${size > 0 ? `: ${percent}%` : ''}`);
    }
    if (size > 0 && bytes < size) throw new Interrupted('the connection was closed early');
  } catch (err) {
    if (options.signal.aborted || err instanceof AntigravityError || err instanceof Interrupted) throw err;
    if (isDiskFull(err)) throw new AntigravityError('The disk filled up while Antigravity was downloaded.');
    throw new Interrupted(silent.signal.aborted ? 'nothing arrived for a minute' : err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    await out.close();
  }
  if (hash.digest('hex') !== release.sha512) {
    throw new AntigravityError(`The downloaded Antigravity ${release.version} is not the file Google names. Nothing was changed.`);
  }
}

function isDiskFull(err: unknown): boolean {
  return err instanceof Error && 'code' in err && (err.code === 'ENOSPC' || err.code === 'EDQUOT');
}

async function download(release: AntigravityRelease, file: string, dir: string, fetchImpl: typeof fetch, options: FetchOptions): Promise<void> {
  const late = AbortSignal.timeout(DOWNLOAD_LIMIT_MS);
  const limited = { ...options, signal: AbortSignal.any([options.signal, late]) };
  for (const [attempt, wait] of [...PAUSES_MS, undefined].entries()) {
    try {
      return await downloadOnce(release, file, dir, fetchImpl, limited);
    } catch (err) {
      options.signal.throwIfAborted();
      if (late.aborted) throw new AntigravityError(`Antigravity could not be downloaded within ${DOWNLOAD_LIMIT_MS / 60_000} minutes.`);
      if (!(err instanceof Interrupted)) throw err;
      if (wait === undefined) throw new AntigravityError(`Antigravity could not be downloaded: ${err.message}.`);
      options.onProgress(`The download broke off (${err.message}). Trying again, ${attempt + 2} of ${PAUSES_MS.length + 1}.`);
      await pause(wait, limited.signal);
    }
  }
}

/** The size of what is packed, which gzip writes in its last four bytes. */
async function unpackedSize(archive: string): Promise<number> {
  const file = await open(archive);
  try {
    const { size } = await file.stat();
    const { buffer } = await file.read(Buffer.alloc(4), 0, 4, Math.max(0, size - 4));
    return buffer.readUInt32LE(0);
  } finally {
    await file.close();
  }
}

/** Takes the program out of Google's archive, a tar file with little else in it. */
async function unpack(archive: string, program: string): Promise<void> {
  const out = await open(program, 'w', 0o700);
  const unzipped = createReadStream(archive).pipe(createGunzip());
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
            await out.write(mine);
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
        if (size > MAX_BYTES) throw new AntigravityError(`The program is larger than GoodVibes takes (${MAX_BYTES / 1024 / 1024} MB).`);
        isFound = true;
        wanted = size;
      }
      rest = data;
    }
  } catch (err) {
    if (isDiskFull(err)) throw new AntigravityError('The disk filled up while Antigravity was unpacked.');
    throw err instanceof AntigravityError ? err : new AntigravityError(`Antigravity could not be unpacked: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    unzipped.destroy();
    await out.close();
  }
  throw new AntigravityError('There is no program in the archive Google offers.');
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

/** Starts a fresh copy once in an empty home, so that one that does not run here never takes the place of one that does. */
async function requireStart(program: string, version: string, start: AntigravityStarter, signal: AbortSignal): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gv-agy-check-'));
  let answer: Record<string, unknown> | undefined;
  let stderr = '';
  let isLate = false;
  let proc: AcpSubprocessLike | undefined;
  const stop = (): void => { if (proc) void stopProgram(proc); };
  const timer = setTimeout(() => {
    isLate = true;
    stop();
  }, START_LIMIT_MS);
  unrefTimer(timer);
  signal.addEventListener('abort', stop, { once: true });
  try {
    proc = start([program, 'acp', '--gemini-dir', join(home, 'gemini'), '--app-data-dir', 'check'], {
      cwd: home,
      env: { ...antigravitySetupEnvironment(process.env, home), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    if (proc.stderr) void readLines(proc.stderr, (line) => { stderr = `${stderr}\n${line}`.slice(-16_384); });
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
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    if (proc) await stopProgram(proc);
    rmSync(home, { recursive: true, force: true });
  }
  signal.throwIfAborted();
  if (!answer) {
    throw new AntigravityError(machineProblem(stderr)
      ?? (isLate
        ? `Antigravity ${version} did not answer within ${START_LIMIT_MS / 1_000} seconds of its start.`
        : `Antigravity ${version} does not run on this machine.${stderr.trim() ? ` It said: ${stderr.trim().split('\n').at(-1)!.slice(0, 200)}` : ''}`));
  }
  const missing = lacking(answer, version);
  if (missing) throw new AntigravityError(`GoodVibes cannot use the Antigravity ${version} it downloaded: ${missing}.`);
}

/** The copies in one folder: each in a folder named after its version, and a file that names the one in use. */
export class AntigravityOwnCopy {
  private readonly inUse: string;

  constructor(
    readonly dir: string,
    private readonly start: AntigravityStarter,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.inUse = join(dir, 'in-use.json');
  }

  private version(): string | undefined {
    try {
      const { version } = JSON.parse(readFileSync(this.inUse, 'utf8')) as { readonly version?: unknown };
      return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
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
    const release = await offeredAntigravity(this.fetchImpl);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const fresh = join(this.dir, `new-${randomUUID()}`);
    const program = join(fresh, PROGRAM);
    const archive = join(fresh, 'download');
    try {
      mkdirSync(fresh, { mode: 0o700 });
      await download(release, archive, this.dir, this.fetchImpl, options);
      options.onProgress(`Unpacking Antigravity ${release.version}.`);
      if (release.url.endsWith('.tar.gz')) {
        requireSpace(this.dir, await unpackedSize(archive));
        await unpack(archive, program);
        rmSync(archive);
      } else {
        renameSync(archive, program);
      }
      chmodSync(program, 0o755);
      options.signal.throwIfAborted();
      options.onProgress(`Checking that Antigravity ${release.version} starts.`);
      await requireStart(program, release.version, this.start, options.signal);
      const folder = join(this.dir, release.version);
      rmSync(folder, { recursive: true, force: true });
      renameSync(fresh, folder);
      const before = this.version();
      this.use(release.version);
      this.removeOthers([release.version, before]);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  }

  private use(version: string): void {
    const file = `${this.inUse}.${randomUUID()}`;
    writeFileSync(file, `${JSON.stringify({ version })}\n`, { mode: 0o600 });
    renameSync(file, this.inUse);
  }

  /** The one before stays until the next, for a conversation that may still run on it. */
  private removeOthers(kept: readonly (string | undefined)[]): void {
    for (const name of readdirSync(this.dir)) {
      const isOld = /^\d+\.\d+\.\d+$/.test(name) && !kept.includes(name);
      // What a stopped daemon left of a download; a running one is younger.
      const isLeft = name.startsWith('new-') && Date.now() - statSync(join(this.dir, name)).mtimeMs > DOWNLOAD_LIMIT_MS;
      if (isOld || isLeft) rmSync(join(this.dir, name), { recursive: true, force: true });
    }
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
