/**
 * The limits of a profile's Google account, as `agy usage` tells them. That command looks for its
 * sign-in only in the home folder, so it gets a home of its own with a copy of the profile's.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import type { DriverUsageLimits, DriverUsageWindow } from '@goodvibes/driver-core';
import { openFolder, removeTreeSync, type HeldFolder } from '@goodvibes/sandbox';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import { ANTIGRAVITY_SIGN_IN_FIRST, usesGoogleAccount, type AntigravityAuthMethod } from './auth.ts';
import { environmentForLimits } from './environment.ts';
import { endedWith } from './error.ts';
import { readFileIn, readOwnFile } from './managed-folders.ts';
import type { AntigravityProfilePaths } from './profile.ts';
import { isAntigravityAtLeast, type AntigravityVersion } from './version.ts';

const FIRST_WITH_USAGE: AntigravityVersion = [1, 5, 22];
const LIMIT_MS = 30_000;
const KEPT_ANSWER = 256 * 1024;
const KEPT_ERRORS = 16 * 1024;
const LOG = 'usage.log';

const PERSONAL_SIGN_IN = 'antigravity-oauth-token';
const UNIFIED_SIGN_IN = 'antigravity-oauth-token-unified';
/** Beside the unified sign-in while that one is in use. */
const UNIFIED_MARK = 'antigravity-oauth-token-unified-session';

const NOT_READ = 'Antigravity did not say how much of its limits is used.';

function without(summary: string, why: Pick<DriverUsageLimits, 'unauthenticated' | 'probeFailed'> = {}): DriverUsageLimits {
  return { driverId: 'antigravity', available: false, summary, windows: [], ...why };
}

function updateNeeded(): DriverUsageLimits {
  return without(`Antigravity shows its limits from version ${FIRST_WITH_USAGE.join('.')} on. Update it to see them.`, { probeFailed: true });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function records(value: unknown): readonly Record<string, unknown>[] {
  return (Array.isArray(value) ? value : []).map(asRecord).filter((entry) => entry !== undefined);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const KNOWN_WINDOWS: Readonly<Record<string, { readonly name: string; readonly minutes: number }>> = {
  '5h': { name: 'Session', minutes: 5 * 60 },
  weekly: { name: 'Weekly', minutes: 7 * 24 * 60 },
};

interface Limit {
  readonly family: string;
  readonly id: string;
  readonly window: DriverUsageWindow;
}

function readLimit(bucket: Record<string, unknown>, groupName: string | undefined): Limit | undefined {
  const left = bucket['remaining_fraction'];
  if (typeof left !== 'number' || !Number.isFinite(left)) return undefined;
  const id = text(bucket['id']) ?? '';
  const family = id.startsWith('gemini-') ? 'Gemini' : id.startsWith('3p-') ? 'Claude and GPT' : groupName?.replace(/ Models$/, '') ?? '';
  const known = KNOWN_WINDOWS[String(bucket['window'])];
  const name = known?.name ?? text(bucket['name']) ?? text(bucket['window']) ?? (id || 'Limit');
  const isPlain = family === 'Gemini' || !family || name.startsWith(family);
  const resetsAt = new Date(text(bucket['reset_time']) ?? Number.NaN);
  return {
    family,
    id,
    window: {
      label: isPlain ? name : `${family} ${known ? name.toLowerCase() : name}`,
      usedPct: Math.min(100, Math.max(0, Math.round(100 - left * 100))),
      ...(known ? { durationMinutes: known.minutes } : {}),
      // A window nobody has used yet has the time zero.
      ...(resetsAt.getTime() > Date.UTC(1971, 0) ? { resetsAt: resetsAt.toISOString() } : {}),
    },
  };
}

function inOrder(a: Limit, b: Limit): number {
  const rank = ({ family }: Limit): number => (family === 'Gemini' ? 0 : 1);
  const length = ({ window }: Limit): number => window.durationMinutes ?? Number.MAX_SAFE_INTEGER;
  return rank(a) - rank(b) || a.family.localeCompare(b.family) || length(a) - length(b) || a.id.localeCompare(b.id);
}

/** The limits in an answer of `agy usage --json`. */
export function antigravityLimits(output: string): DriverUsageLimits {
  let answer: Record<string, unknown> | undefined;
  try {
    answer = asRecord(JSON.parse(output));
  } catch {
    // Not an answer.
  }
  const command = asRecord(answer?.['command']);
  const groups = answer?.['status'] === 'SUCCESS' && command?.['name'] === 'usage' ? records(asRecord(command['data'])?.['groups']) : [];
  const windows = groups
    .flatMap((group) => records(group['buckets']).flatMap((bucket) => readLimit(bucket, text(group['name'])) ?? []))
    .sort(inOrder)
    .map(({ window }) => window);
  if (windows.length === 0) return without(NOT_READ, { probeFailed: true });
  return {
    driverId: 'antigravity',
    available: true,
    summary: windows.map(({ label, usedPct }) => `${label}: ${usedPct}%`).join(' · '),
    windows,
  };
}

interface SignInFile {
  readonly name: string;
  readonly content: Buffer;
  readonly hash: string;
  readonly mark?: Buffer | undefined;
}

/** Reads a stream to its end and keeps only the beginning. */
async function readStart(stream: ReadableStream<Uint8Array> | undefined, kept: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream?.getReader();
  try {
    for (let read = await reader?.read(); read?.value; read = await reader?.read()) {
      if (size < kept) chunks.push(read.value.subarray(0, kept - size));
      size += read.value.length;
    }
  } catch {
    // The program went away.
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class AntigravityUsage {
  /** The address `agy` named for a sign-in, which counts for as long as that one is in use. */
  private known: { readonly hash: string; readonly email: string } | undefined;

  constructor(
    private readonly paths: AntigravityProfilePaths,
    private readonly start: (args: readonly string[], options: { readonly cwd: string; readonly env: Record<string, string> }) => AcpSubprocessLike,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  private readFile(name: string): Buffer | undefined {
    return readOwnFile(this.paths.profileDir, join(this.paths.appDataDir, name));
  }

  private signInFile(): SignInFile | undefined {
    const isUnifiedOn = ['', '1', 'true', 'on'].includes(this.env['AGY_UNIFIED_LOGIN'] ?? '');
    const mark = isUnifiedOn ? this.readFile(UNIFIED_MARK) : undefined;
    const name = mark ? UNIFIED_SIGN_IN : PERSONAL_SIGN_IN;
    const content = this.readFile(name);
    return content && { name, content, hash: createHash('sha256').update(`${name}\n`).update(content).digest('hex'), mark };
  }

  private emailOf(signIn: SignInFile): string | undefined {
    if (this.known?.hash === signIn.hash) return this.known.email;
    try {
      return text(asRecord(JSON.parse(signIn.content.toString('utf8')))?.['id_token_email']);
    } catch {
      return undefined;
    }
  }

  hasSignIn(): boolean {
    return this.signInFile() !== undefined;
  }

  accountEmail(): string | undefined {
    const signIn = this.signInFile();
    return signIn && this.emailOf(signIn);
  }

  async read(method: AntigravityAuthMethod, version: AntigravityVersion | undefined): Promise<DriverUsageLimits> {
    if (!usesGoogleAccount(method)) return without('Antigravity shows limits only for a Google account, not for a key.');
    if (version && !isAntigravityAtLeast(version, FIRST_WITH_USAGE)) return updateNeeded();
    // Bun never fires a bare timeout again once a listener was taken off it, as each attempt does.
    const late = AbortSignal.any([AbortSignal.timeout(LIMIT_MS)]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const signIn = this.signInFile();
      if (!signIn) return without(ANTIGRAVITY_SIGN_IN_FIRST, { unauthenticated: true });
      let limits: DriverUsageLimits;
      try {
        limits = await this.ask(signIn, late);
      } catch (err) {
        console.warn(`[goodvibes] Could not read Antigravity's limits: ${err instanceof Error ? err.message : String(err)}`);
        return without(NOT_READ, { probeFailed: true });
      }
      // A sign-in that has changed meanwhile may be another account's.
      if (this.signInFile()?.hash === signIn.hash) return limits;
    }
    return without(NOT_READ, { probeFailed: true });
  }

  private async ask(signIn: SignInFile, late: AbortSignal): Promise<DriverUsageLimits> {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-agy-usage-')));
    let program: AcpSubprocessLike | undefined;
    const end = (): void => program?.kill('SIGKILL');
    late.addEventListener('abort', end, { once: true });
    try {
      late.throwIfAborted();
      const data = join(home, '.gemini', 'antigravity-cli');
      mkdirSync(data, { recursive: true, mode: 0o700 });
      writeFileSync(join(data, signIn.name), signIn.content, { mode: 0o600 });
      if (signIn.mark) writeFileSync(join(data, UNIFIED_MARK), signIn.mark, { mode: 0o600 });
      program = this.start(['--log-file', join(home, LOG), 'usage', '--json'], { cwd: home, env: environmentForLimits(this.env, home) });
      program.stdin.end?.();
      const [exitCode, answer, errors] = await Promise.all([
        program.exited,
        readStart(program.stdout, KEPT_ANSWER),
        readStart(program.stderr, KEPT_ERRORS),
      ]);
      if (late.aborted) throw new Error(`it did not finish within ${LIMIT_MS / 1_000} seconds`);
      if (exitCode === 0) {
        const email = this.emailInLog(home) ?? this.emailOf(signIn);
        if (email) this.known = { hash: signIn.hash, email };
        return { ...antigravityLimits(answer), ...(email ? { accountEmail: email } : {}) };
      }
      if (/please sign in/i.test(errors)) return without(ANTIGRAVITY_SIGN_IN_FIRST, { unauthenticated: true });
      if (errors.includes('unexpected argument "usage"')) return updateNeeded();
      throw new Error(`it ${endedWith(exitCode)}. ${firstChars(errors.trim().split('\n').at(-1) ?? '', 300)}`);
    } finally {
      late.removeEventListener('abort', end);
      removeTreeSync(home);
    }
  }

  private emailInLog(home: string): string | undefined {
    let folder: HeldFolder | undefined;
    try {
      folder = openFolder(home);
      const log = readFileIn(folder, LOG)?.toString('utf8') ?? '';
      return [...log.matchAll(/server_oauth\.go.*applyAuthResult: email=([^,\s]+), authMethod=/g)].at(-1)?.[1];
    } catch {
      return undefined;
    } finally {
      folder?.close();
    }
  }
}
