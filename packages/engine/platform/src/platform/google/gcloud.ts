/**
 * gcloud.ts, the gcloud driver for the OAuth (Path B) setup flow.
 *
 * Every subprocess call goes through the injected `GoogleCommandPort` (see
 * `types.ts`) so this module is fully testable without a real gcloud install,
 * a real Google account, or a real Cloud project. The one real
 * implementation, `createProcessCommandPort()`, lives in this module's `node`
 * entry and is the only place that touches `Bun.spawn`.
 *
 * Every exported function returns a typed discriminated result and never
 * throws for an expected failure (gcloud missing, malformed JSON, an empty
 * project list, and so on). The functions that create or enable things are
 * idempotent: re-running the flow after a partial success does not create a
 * second Cloud project or re-enable an already-enabled service.
 */

export interface GcloudDetected {
  readonly ok: true;
  readonly path: string;
  readonly version: string;
}
export interface GcloudNotFound {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type GcloudDetection = GcloudDetected | GcloudNotFound;

/** Subset of the command port surface this module depends on. */
import type { GoogleCommandPort, GoogleCommandResult } from './types.js';

/**
 * Where the no-root tarball install pulls the Google Cloud CLI from.
 * Exported so the node adapter and the runbook name the same URL.
 */
export const GCLOUD_DEFAULT_DOWNLOAD_URL =
  'https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-linux-x86_64.tar.gz';

/**
 * The archive name Google publishes for a platform, or null where there is no
 * no-root tarball (Windows, other architectures).
 */
export function gcloudArchiveName(os: string, arch: string): string | null {
  const osName = os === 'linux' ? 'linux' : os === 'darwin' ? 'darwin' : null;
  const archName = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'arm' : null;
  if (osName === null || archName === null) return null;
  return `google-cloud-cli-${osName}-${archName}.tar.gz`;
}

/** Default per-command wall clock for the gcloud driver. */
export const GCLOUD_DEFAULT_TIMEOUT_MS = 60_000;

/** Is `gcloud` reachable on PATH, or at the `$HOME/google-cloud-sdk/bin/gcloud` fallback? */
export async function detectGcloud(
  port: GoogleCommandPort,
  homeDirectory: string,
): Promise<GcloudDetection> {
  const onPath = await tryVersion(port, 'gcloud');
  if (onPath) return onPath;
  const fallbackPath = `${homeDirectory}/google-cloud-sdk/bin/gcloud`;
  const atFallback = await tryVersion(port, fallbackPath);
  if (atFallback) return atFallback;
  return {
    ok: false,
    problem: 'gcloud is not on PATH and is not installed at the home-directory fallback location.',
    fix: 'Install the Google Cloud CLI (this flow can do it into your home directory with no root access) or add it to PATH if already installed elsewhere.',
  };
}

async function tryVersion(port: GoogleCommandPort, executable: string): Promise<GcloudDetected | null> {
  const result = await port.run(executable, ['--version']);
  if (result.spawnError || result.timedOut || result.code !== 0) return null;
  const versionLine = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return { ok: true, path: executable, version: versionLine ?? 'unknown version' };
}

export interface InstallOptions {
  readonly homeDirectory: string;
  /** The machine to pick the archive for. Defaults to this process's platform and architecture. */
  readonly platform?: { readonly os: string; readonly arch: string };
  /**
   * Said while the install runs: "Installing Google Cloud SDK, 511 MB, into
   * ~/google-cloud-sdk: downloading", the download at each quarter, then
   * unpacking and its installer.
   */
  readonly onProgress?: (message: string) => void;
}

const GCLOUD_MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const GCLOUD_MAX_REDIRECTS = 5;

/** The archive's size in bytes from a HEAD of its address (the last Content-Length of the redirects), or undefined. */
async function archiveSizeBytes(port: GoogleCommandPort, url: string): Promise<number | undefined> {
  const head = await port.run('curl', [
    '-fsSIL',
    '--proto', '=https',
    '--proto-redir', '=https',
    '--max-redirs', String(GCLOUD_MAX_REDIRECTS),
    url,
  ]);
  if (head.spawnError || head.timedOut || head.code !== 0) return undefined;
  const lengths = [...head.stdout.matchAll(/^content-length:\s*(\d+)/gim)].map((match) => Number(match[1]));
  const bytes = lengths[lengths.length - 1];
  return bytes !== undefined && bytes > 0 ? bytes : undefined;
}

/** Validate `tar -tzf` entries before extraction: reject traversal, absolute/drive paths, NULs, or entries outside `google-cloud-sdk/`. */
function validateGcloudArchiveListing(stdout: string): string | null {
  const entries = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  if (entries.length === 0) {
    return 'The Google Cloud CLI archive is empty.';
  }
  for (const entry of entries) {
    if (entry.includes('\0')) {
      return 'The Google Cloud CLI archive contains an unsafe NUL byte in a member path.';
    }
    const normalized = entry.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
      return `The Google Cloud CLI archive contains an absolute or drive-prefixed path: ${entry}`;
    }
    if (normalized.split('/').includes('..')) {
      return `The Google Cloud CLI archive contains a path traversal entry: ${entry}`;
    }
    let stripped = normalized;
    while (stripped.startsWith('./')) stripped = stripped.slice(2);
    if (stripped !== 'google-cloud-sdk' && !stripped.startsWith('google-cloud-sdk/')) {
      return `The Google Cloud CLI archive contains an entry outside google-cloud-sdk/: ${entry}`;
    }
  }
  return null;
}

/** Says the download at each quarter it passes, from the bytes received against the archive's size. */
function downloadProgress(say: (message: string) => void, lead: string, knownSize: number | undefined): (received: number, total: number | undefined) => void {
  let said = 0;
  return (received, total) => {
    const size = total ?? knownSize;
    if (size === undefined || size <= 0) return;
    const quarter = Math.floor(Math.min(100, (received / size) * 100) / 25) * 25;
    if (quarter <= said) return;
    said = quarter;
    say(`${lead}: ${quarter}% downloaded`);
  };
}
export interface InstallAlreadyInstalled {
  readonly ok: true;
  readonly outcome: 'already-installed';
  readonly path: string;
}
export interface InstallInstalled {
  readonly ok: true;
  readonly outcome: 'installed';
  readonly path: string;
}
export interface InstallFailed {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type InstallResult = InstallAlreadyInstalled | InstallInstalled | InstallFailed;

/**
 * No-root tarball install into the home directory. Idempotent: if the binary
 * already exists at the fallback path, this returns `already-installed`
 * without downloading anything again.
 */
export async function installGcloud(port: GoogleCommandPort, options: InstallOptions): Promise<InstallResult> {
  const { homeDirectory } = options;
  const binaryPath = `${homeDirectory}/google-cloud-sdk/bin/gcloud`;

  const already = await tryVersion(port, binaryPath);
  if (already) {
    return { ok: true, outcome: 'already-installed', path: binaryPath };
  }

  const platform = options.platform ?? { os: process.platform, arch: process.arch };
  const archive = gcloudArchiveName(platform.os, platform.arch);
  if (archive === null) {
    return {
      ok: false,
      problem: `There is no no-root Google Cloud CLI archive for ${platform.os} on ${platform.arch}, so it was not downloaded.`,
      fix: 'Install the Google Cloud CLI with your system package manager, or from https://cloud.google.com/sdk/docs/install, then re-run this step.',
    };
  }
  // A fixed https address: the archive's install script is executed, and TLS
  // to Google's own host is the integrity check on it.
  const downloadUrl = `https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/${archive}`;
  const tarballPath = `${homeDirectory}/${archive}`;
  const stagingDir = `${homeDirectory}/.google-cloud-sdk-staging-${crypto.randomUUID()}`;
  const say = options.onProgress;
  // What is being installed, how big, and where, said before the download starts and at each step.
  const sizeBytes = say ? await archiveSizeBytes(port, downloadUrl) : undefined;
  const lead = `Installing Google Cloud SDK${sizeBytes !== undefined ? `, ${Math.round(sizeBytes / 1_000_000)} MB` : ''}`;
  try {
    say?.(`${lead}, into ~/google-cloud-sdk: downloading`);
    // Always prefer the port's own hardened downloader when available; fall back to
    // curl locked strictly to HTTPS redirects and bounded archive size.
    let downloadProblem: string | null;
    if (port.download) {
      const onProgress = say ? downloadProgress(say, lead, sizeBytes) : () => {};
      const streamed = await port.download(downloadUrl, tarballPath, onProgress);
      downloadProblem = streamed.ok ? null : streamed.problem;
    } else {
      downloadProblem = commandProblem(
        await port.run(
          'curl',
          [
            '-fsSL',
            '--proto', '=https',
            '--proto-redir', '=https',
            '--max-redirs', String(GCLOUD_MAX_REDIRECTS),
            '--max-filesize', String(GCLOUD_MAX_ARCHIVE_BYTES),
            '-o', tarballPath,
            downloadUrl,
          ],
          { timeoutMs: 300_000 },
        ),
        'Downloading the Google Cloud CLI archive',
      );
    }
    if (downloadProblem) {
      return {
        ok: false,
        problem: downloadProblem,
        fix: 'Check network access to dl.google.com, or download the archive manually and extract it into your home directory.',
      };
    }

    say?.(`${lead}: unpacking`);
    const listed = await port.run('tar', ['-tzf', tarballPath], { timeoutMs: 60_000 });
    const listProblem = commandProblem(listed, 'Listing the Google Cloud CLI archive');
    if (listProblem) {
      return {
        ok: false,
        problem: listProblem,
        fix: 'Make sure the downloaded archive is a valid gzip tarball and that the home directory is writable.',
      };
    }
    const listingValidationProblem = validateGcloudArchiveListing(listed.stdout);
    if (listingValidationProblem) {
      return {
        ok: false,
        problem: listingValidationProblem,
        fix: 'Re-download the official Google Cloud CLI archive from https://cloud.google.com/sdk/docs/install.',
      };
    }

    const mkdirStage = await port.run('mkdir', ['-p', stagingDir], { timeoutMs: 30_000 });
    const mkdirProblem = commandProblem(mkdirStage, 'Creating staging directory for the Google Cloud CLI archive');
    if (mkdirProblem) {
      return {
        ok: false,
        problem: mkdirProblem,
        fix: 'Make sure the home directory is writable.',
      };
    }

    const extract = await port.run('tar', ['--no-same-owner', '-xzf', tarballPath, '-C', stagingDir], { timeoutMs: 300_000 });
    const extractProblem = commandProblem(extract, 'Extracting the Google Cloud CLI archive');
    if (extractProblem) {
      return {
        ok: false,
        problem: extractProblem,
        fix: 'Make sure the downloaded archive is a valid gzip tarball and that the home directory is writable.',
      };
    }

    const targetDir = `${homeDirectory}/google-cloud-sdk`;
    await port.run('rm', ['-rf', targetDir], { timeoutMs: 60_000 });
    const move = await port.run('mv', [`${stagingDir}/google-cloud-sdk`, targetDir], { timeoutMs: 60_000 });
    const moveProblem = commandProblem(move, 'Moving the extracted Google Cloud CLI into place');
    if (moveProblem) {
      return {
        ok: false,
        problem: moveProblem,
        fix: 'Make sure the home directory is writable and does not hold a locked google-cloud-sdk directory.',
      };
    }
  } finally {
    // The archive is over 100 MB and is of no use once extracted; also clean up any staging directory.
    await port.run('rm', ['-rf', tarballPath, stagingDir]).catch(() => undefined);
  }

  const installScript = `${homeDirectory}/google-cloud-sdk/install.sh`;
  say?.(`${lead}: running its installer`);
  const install = await port.run(installScript, ['--quiet'], { timeoutMs: 300_000 });
  const installProblem = commandProblem(install, 'Running the Google Cloud CLI installer');
  if (installProblem) {
    return {
      ok: false,
      problem: installProblem,
      fix: 'Re-run the installer directly to see its full output: install.sh --quiet',
    };
  }

  const installed = await tryVersion(port, binaryPath);
  if (!installed) {
    return {
      ok: false,
      problem: 'The installer ran without error, but no working gcloud binary was found afterward.',
      fix: `Check ${binaryPath} exists and is executable.`,
    };
  }
  return { ok: true, outcome: 'installed', path: binaryPath };
}

function commandProblem(result: GoogleCommandResult, action: string): string | null {
  if (result.spawnError) return `${action} failed to start: ${result.spawnError}`;
  if (result.timedOut) return `${action} timed out.`;
  if (result.code !== 0) {
    const tail = result.stderr.trim().split('\n').slice(-5).join('\n');
    return `${action} exited with code ${result.code}.${tail ? ` ${tail}` : ''}`;
  }
  return null;
}

/** Parse `--format=json` output defensively: tolerate stderr noise mixed onto stdout. */
function parseGcloudJson(stdout: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // gcloud occasionally interleaves a warning line before or after the JSON body.
    // Take the widest slice between the first '[' or '{' and the last matching close.
    const firstArray = trimmed.indexOf('[');
    const firstObject = trimmed.indexOf('{');
    const candidates = [firstArray, firstObject].filter((i) => i >= 0);
    if (candidates.length === 0) return { ok: false };
    const start = Math.min(...candidates);
    const closeChar = trimmed[start] === '[' ? ']' : '}';
    const end = trimmed.lastIndexOf(closeChar);
    if (end < start) return { ok: false };
    const slice = trimmed.slice(start, end + 1);
    try {
      return { ok: true, value: JSON.parse(slice) };
    } catch {
      return { ok: false };
    }
  }
}

export interface AuthAccount {
  readonly ok: true;
  readonly account: string;
}
export interface AuthNoActiveAccount {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type AuthCheckResult = AuthAccount | AuthNoActiveAccount;

interface GcloudAuthEntry {
  readonly account?: unknown;
  readonly status?: unknown;
}

/** `gcloud auth list --format=json`, parsed. Never logs the account it finds. */
export async function checkAuthenticated(port: GoogleCommandPort, gcloudPath: string): Promise<AuthCheckResult> {
  const result = await port.run(gcloudPath, ['auth', 'list', '--format=json']);
  const problem = commandProblem(result, 'Listing gcloud accounts');
  if (problem) {
    return { ok: false, problem, fix: 'Run gcloud auth login to sign gcloud in, then try again.' };
  }
  const parsed = parseGcloudJson(result.stdout);
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    return {
      ok: false,
      problem: 'Could not parse the output of gcloud auth list as JSON.',
      fix: 'Run gcloud auth list --format=json directly and check its output.',
    };
  }
  const entries = parsed.value as readonly GcloudAuthEntry[];
  const active = entries.find((entry) => entry.status === 'ACTIVE' && typeof entry.account === 'string');
  if (!active || typeof active.account !== 'string') {
    return {
      ok: false,
      problem: 'gcloud has no active account.',
      fix: 'Run gcloud auth login, choose the Google account to use, then try again.',
    };
  }
  return { ok: true, account: active.account };
}

export interface GcloudProject {
  readonly projectId: string;
  readonly name?: string;
}
export interface ListProjectsOk {
  readonly ok: true;
  readonly projects: readonly GcloudProject[];
}
export interface ListProjectsFailed {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type ListProjectsResult = ListProjectsOk | ListProjectsFailed;

interface GcloudProjectEntry {
  readonly projectId?: unknown;
  readonly name?: unknown;
}

/** `gcloud projects list --format=json`, parsed. */
export async function listProjects(port: GoogleCommandPort, gcloudPath: string): Promise<ListProjectsResult> {
  const result = await port.run(gcloudPath, ['projects', 'list', '--format=json']);
  const problem = commandProblem(result, 'Listing Cloud projects');
  if (problem) {
    return { ok: false, problem, fix: 'Make sure gcloud is authenticated (gcloud auth list), then try again.' };
  }
  const parsed = parseGcloudJson(result.stdout);
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    return {
      ok: false,
      problem: 'Could not parse the output of gcloud projects list as JSON.',
      fix: 'Run gcloud projects list --format=json directly and check its output.',
    };
  }
  const entries = parsed.value as readonly GcloudProjectEntry[];
  const projects: GcloudProject[] = [];
  for (const entry of entries) {
    if (typeof entry.projectId !== 'string') continue;
    projects.push({
      projectId: entry.projectId,
      ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
    });
  }
  return { ok: true, projects };
}

export interface SelectOrCreateOptions {
  readonly preferredPrefix: string;
}
export interface ProjectReused {
  readonly ok: true;
  readonly outcome: 'reused';
  readonly projectId: string;
}
export interface ProjectCreated {
  readonly ok: true;
  readonly outcome: 'created';
  readonly projectId: string;
}
export interface ProjectSelectFailed {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type SelectOrCreateResult = ProjectReused | ProjectCreated | ProjectSelectFailed;

/**
 * Idempotent project selection: reuse an existing project this flow created
 * (`<preferredPrefix>-<suffix>`), or create one with a random suffix. Re-running
 * this after a project already exists never creates a second one.
 */
export async function selectOrCreateProject(
  port: GoogleCommandPort,
  gcloudPath: string,
  options: SelectOrCreateOptions,
): Promise<SelectOrCreateResult> {
  const existing = await listProjects(port, gcloudPath);
  if (!existing.ok) return existing;
  const match = existing.projects.find((project) => isProjectFromThisFlow(project.projectId, options.preferredPrefix));
  if (match) {
    return { ok: true, outcome: 'reused', projectId: match.projectId };
  }

  const suffix = randomSuffix();
  const projectId = `${options.preferredPrefix}-${suffix}`;
  const result = await port.run(gcloudPath, [
    'projects',
    'create',
    projectId,
    '--name=goodvibes agent',
    '--format=json',
  ]);
  const problem = commandProblem(result, 'Creating a Cloud project');
  if (problem) {
    return {
      ok: false,
      problem,
      fix: 'Check that Cloud Resource Manager quota/billing is not blocking project creation, then try again.',
    };
  }
  return { ok: true, outcome: 'created', projectId };
}

/**
 * Whether a project id has the shape this flow creates, `<prefix>-<suffix>`
 * with a lowercase base-36 suffix (randomSuffix). A project that merely
 * starts with the same letters (`<prefix>ic`, `<prefix>-prod-1`) is someone
 * else's and is not reused.
 */
function isProjectFromThisFlow(projectId: string, prefix: string): boolean {
  if (!projectId.startsWith(`${prefix}-`)) return false;
  return /^[a-z0-9]+$/.test(projectId.slice(prefix.length + 1));
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 8);
}

export interface EnabledServicesOk {
  readonly ok: true;
  readonly services: readonly string[];
}
export interface EnabledServicesFailed {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type EnabledServicesResult = EnabledServicesOk | EnabledServicesFailed;

interface GcloudServiceEntry {
  readonly config?: { readonly name?: unknown };
  readonly name?: unknown;
}

/** `gcloud services list --enabled --format=json`, parsed. */
export async function enabledServices(
  port: GoogleCommandPort,
  gcloudPath: string,
  projectId: string,
): Promise<EnabledServicesResult> {
  const result = await port.run(gcloudPath, [
    'services',
    'list',
    '--enabled',
    `--project=${projectId}`,
    '--format=json',
  ]);
  const problem = commandProblem(result, 'Listing enabled services');
  if (problem) {
    return { ok: false, problem, fix: 'Check the project id is correct and gcloud has access to it.' };
  }
  const parsed = parseGcloudJson(result.stdout);
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    return {
      ok: false,
      problem: 'Could not parse the output of gcloud services list as JSON.',
      fix: 'Run gcloud services list --enabled --format=json directly and check its output.',
    };
  }
  const entries = parsed.value as readonly GcloudServiceEntry[];
  const services: string[] = [];
  for (const entry of entries) {
    const name = entry.config?.name ?? entry.name;
    if (typeof name === 'string') services.push(name);
  }
  return { ok: true, services };
}

export interface EnableServicesOk {
  readonly ok: true;
  readonly enabled: readonly string[];
  readonly alreadyEnabled: readonly string[];
}
export interface EnableServicesFailed {
  readonly ok: false;
  readonly problem: string;
  readonly fix: string;
}
export type EnableServicesResult = EnableServicesOk | EnableServicesFailed;

/**
 * Idempotent service enablement: diffs against `enabledServices` first and
 * only enables what is missing, reporting which services were already on.
 */
export async function enableServices(
  port: GoogleCommandPort,
  gcloudPath: string,
  projectId: string,
  services: readonly string[],
): Promise<EnableServicesResult> {
  const current = await enabledServices(port, gcloudPath, projectId);
  if (!current.ok) return current;
  const currentSet = new Set(current.services);
  const missing = services.filter((service) => !currentSet.has(service));
  const alreadyEnabled = services.filter((service) => currentSet.has(service));

  if (missing.length === 0) {
    return { ok: true, enabled: [], alreadyEnabled };
  }

  const result = await port.run(
    gcloudPath,
    ['services', 'enable', ...missing, `--project=${projectId}`, '--format=json'],
    { timeoutMs: 120_000 },
  );
  const problem = commandProblem(result, 'Enabling services');
  if (problem) {
    return {
      ok: false,
      problem,
      fix: 'Check that the project has billing enabled and the account has the serviceusage.services.enable permission.',
    };
  }
  return { ok: true, enabled: missing, alreadyEnabled };
}
