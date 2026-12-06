import {
  getPublishRegistryOverride,
  publicPackageDirs,
  getRootVersion,
  packageNameForDir,
  run,
} from './release-shared.ts';

interface VerifyPublishedOptions {
  readonly version: string;
  readonly registry: string;
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
}

export interface PublishedState {
  readonly packageName: string;
  /** Version the registry reports for `packageName@<version being cut>`, or null when absent. */
  readonly publishedVersion: string | null;
  /**
   * `gitHead` the registry holds for that published version, or null when the
   * package is not published at this version or the registry carries no
   * gitHead for it. Only meaningful when `publishedVersion` matches.
   */
  readonly gitHead: string | null;
}

export type PrepublishDecisionKind = 'empty' | 'complete' | 'resume' | 'refuse';

export interface PrepublishDecision {
  readonly kind: PrepublishDecisionKind;
  readonly message: string;
  /** Non-fatal findings the caller must print (an absent gitHead is one). */
  readonly warnings: readonly string[];
}

type CommandError = Error & {
  readonly stderr?: Buffer | string;
  readonly stdout?: Buffer | string;
};

function sleep(ms: number) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function parsePositiveIntegerEnv(name: string, fallback: string): number {
  const raw = process.env[name] || fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer, got: ${raw}`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${raw}`);
  }
  return value;
}

function readVerifyPublishedOptions(): VerifyPublishedOptions {
  const versionArg = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
  const options = {
    version: versionArg || getRootVersion(),
    registry: getPublishRegistryOverride() || 'https://registry.npmjs.org',
    maxAttempts: parsePositiveIntegerEnv('GOODVIBES_VERIFY_ATTEMPTS', '48'),
    retryDelayMs: parsePositiveIntegerEnv('GOODVIBES_VERIFY_DELAY_MS', '5000'),
  };
  return options;
}

function commandErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error);
  const commandError = error as CommandError;
  return [
    commandError.message,
    commandError.stderr?.toString(),
    commandError.stdout?.toString(),
  ].filter(Boolean).join('\n');
}

/**
 * npm's error code for a failed `npm view --json`.
 *
 * With --json, npm writes the failure to stdout as `{ "error": { "code", ... } }`,
 * whether the package is unknown or only the version is ("No match found for
 * version" and "is not in this registry" both arrive as code E404). The code
 * field is a fixed format, so the decision reads it and never the wording.
 */
export function npmViewErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const stdout = (error as CommandError).stdout?.toString().trim();
  if (!stdout) return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    const code = (parsed as { readonly error?: { readonly code?: unknown } } | null)?.error?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

/** The npm error codes that mean the package or the version is absent from the registry. */
const MISSING_CODES: ReadonlySet<string> = new Set(['E404', 'ETARGET']);

export function isMissingPublishedVersionError(error: unknown): boolean {
  const code = npmViewErrorCode(error);
  return code !== null && MISSING_CODES.has(code);
}

/**
 * The value of an `npm view <spec> <field> --json` answer: a JSON string, or
 * nothing when the registry holds no such field (gitHead is often absent).
 */
export function parseNpmViewString(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed === 'string') return parsed || null;
  // A spec that matches several versions answers with an array; the pinned
  // version queried here matches one, so take its single value.
  if (Array.isArray(parsed) && typeof parsed[parsed.length - 1] === 'string') return parsed[parsed.length - 1] as string;
  return null;
}

function readPublishedVersion(packageName: string, options: VerifyPublishedOptions): string | null {
  try {
    const publishedVersion = run(
      'npm',
      ['view', `${packageName}@${options.version}`, 'version', '--json', '--registry', options.registry],
      process.cwd(),
      {
        auth: true,
        registry: options.registry,
        packageName,
        stdio: 'pipe',
      },
    );

    return parseNpmViewString(publishedVersion);
  } catch (error) {
    if (isMissingPublishedVersionError(error)) {
      return null;
    }
    throw new Error(
      `Failed to read ${packageName}@${options.version} from ${options.registry}; refusing to treat the registry as empty.\n`
      + commandErrorText(error),
    );
  }
}

/**
 * The `gitHead` the registry holds for an already-published version.
 *
 * Absent is possible, not exceptional: the staged copy lives under the
 * repository's `.tmp`, which is inside the work tree, so npm may or may not
 * record gitHead for it; either reading is handled. A registry response with no
 * gitHead field prints nothing and exits 0, which is why an empty read is null
 * rather than an error.
 */
function readPublishedGitHead(packageName: string, options: VerifyPublishedOptions): string | null {
  try {
    const gitHead = run(
      'npm',
      ['view', `${packageName}@${options.version}`, 'gitHead', '--json', '--registry', options.registry],
      process.cwd(),
      {
        auth: true,
        registry: options.registry,
        packageName,
        stdio: 'pipe',
      },
    );
    return parseNpmViewString(gitHead);
  } catch (error) {
    if (isMissingPublishedVersionError(error)) return null;
    throw new Error(
      `Failed to read gitHead for ${packageName}@${options.version} from ${options.registry}.\n`
      + commandErrorText(error),
    );
  }
}

function getPublishedState(options: VerifyPublishedOptions): PublishedState[] {
  return publicPackageDirs.map((dir) => {
    const packageName = packageNameForDir(dir);
    const publishedVersion = readPublishedVersion(packageName, options);
    // Only a package that IS published at this version has a gitHead worth
    // asking about, so the extra registry round-trip is skipped entirely on the
    // common empty-registry path.
    const gitHead = publishedVersion === options.version
      ? readPublishedGitHead(packageName, options)
      : null;
    return { packageName, publishedVersion, gitHead };
  });
}

// ---------------------------------------------------------------------------
// Prepublish registry-state decision
// ---------------------------------------------------------------------------

/**
 * Decide whether the publish loop may run against the registry state it found.
 *
 * A partial state at EXACTLY the version being cut is the shape a mid-loop
 * publish failure leaves behind (say the judgment package up and the engine not), and it is exactly
 * what `packages/engine/scripts/publish-packages.ts` converges: its per-package `isPublished`
 * skip means a re-run finishes the remaining packages and touches none of the
 * ones already up. Refusing that state permanently wedged the release, the
 * only way forward was a hand-cut version bump.
 *
 * What separates a genuine resume from a dangerous partial is not the version
 * string. `npm view <name>@<version> version` pins the version in the query, so
 * it can only echo that version back or 404; a "different version" answer is
 * not a state that exists. The discriminator that can actually fire is the
 * COMMIT: `gitHead` on the published version versus the SHA this run is
 * releasing.
 *
 *   - every gitHead present and equal to `releaseSha`: the same release,
 *     resumed. Proceed.
 *   - any gitHead present and different: some other run, or a force-moved tag,
 *     published this version from another commit. Hard refuse, naming the
 *     package and both SHAs, because finishing the remaining packages would
 *     ship a version assembled from two different trees.
 *   - gitHead absent: the registry did not record the commit (npm records it
 *     only when it finds a git repo for the directory it packs), so this check
 *     cannot see which tree published the version. Warn loudly, naming the
 *     packages, and treat it as a resume:
 *     a check that cannot see the commit must not manufacture a refusal, which
 *     would restore exactly the wedge this function exists to remove.
 *   - `releaseSha` unknown (a local run with no SHA in the environment): same
 *     posture as an absent gitHead, warn and resume.
 *
 * Pure so the decision is testable without a registry; the caller supplies the
 * observed state and the SHA being released.
 */
export function classifyPrepublishRegistryState(
  states: readonly PublishedState[],
  version: string,
  registry: string,
  releaseSha: string | null,
): PrepublishDecision {
  const published = states.filter((state) => state.publishedVersion === version);
  if (published.length === 0) {
    return {
      kind: 'empty',
      message: `prepublish registry state OK for ${registry}: empty for ${version}`,
      warnings: [],
    };
  }

  if (releaseSha) {
    const mismatched = published.filter((state) => state.gitHead !== null && state.gitHead !== releaseSha);
    if (mismatched.length > 0) {
      return {
        kind: 'refuse',
        message:
          `${version} is already published in ${registry} from a DIFFERENT commit.\n`
          + mismatched
            .map((state) => `  ${state.packageName}@${version}: published from ${state.gitHead}, this run is releasing ${releaseSha}`)
            .join('\n')
          + `\nFinishing the remaining packages would ship ${version} assembled from two different trees.\n`
          + 'Another release run, or a force-moved tag, owns this version. Cut a new version instead.',
        warnings: [],
      };
    }
  }

  const warnings: string[] = [];
  const headless = published.filter((state) => state.gitHead === null);
  if (!releaseSha) {
    warnings.push(
      `No release SHA available (set GOODVIBES_RELEASE_SHA or GITHUB_SHA), so the already-published ${version} package(s) `
      + 'could not be confirmed to come from this commit. Proceeding on the version match alone.',
    );
  } else if (headless.length > 0) {
    warnings.push(
      `The registry carries no gitHead for ${headless.map((state) => `${state.packageName}@${version}`).join(', ')}, `
      + `so they could not be confirmed to come from ${releaseSha}. npm records gitHead only when it finds a git `
      + 'repository for the packed directory, so this check cannot see which commit published them. Proceeding on the version match.',
    );
  }

  if (published.length === states.length) {
    return {
      kind: 'complete',
      message: `prepublish registry state OK for ${registry}: complete for ${version}`,
      warnings,
    };
  }

  const remaining = states.filter((state) => state.publishedVersion !== version);
  return {
    kind: 'resume',
    message:
      `prepublish registry state is a RESUMABLE partial for ${version} in ${registry}.\n`
      + `Already published (the publish loop will skip these): ${published.map((state) => `${state.packageName}@${version}`).join(', ')}\n`
      + `Still to publish: ${remaining.map((state) => `${state.packageName}@${version}`).join(', ')}\n`
      + 'Nothing published at this version came from another commit, so this is a resumed run of the same release; proceeding.',
    warnings,
  };
}

/** The commit this run is releasing, for the gitHead comparison. */
function readReleaseSha(): string | null {
  const sha = process.env['GOODVIBES_RELEASE_SHA'] || process.env['GITHUB_SHA'];
  return sha ? sha.trim() : null;
}

function checkPrepublishRegistryState(options: VerifyPublishedOptions): void {
  const decision = classifyPrepublishRegistryState(
    getPublishedState(options),
    options.version,
    options.registry,
    readReleaseSha(),
  );
  for (const warning of decision.warnings) {
    console.warn(`[prepublish] WARNING: ${warning}`);
  }
  if (decision.kind === 'refuse') {
    throw new Error(decision.message);
  }
  console.log(decision.message);
}

async function verifyPublishedVersion(packageName: string, options: VerifyPublishedOptions) {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    try {
      const publishedVersion = readPublishedVersion(packageName, options);
      if (publishedVersion !== options.version) {
        throw new Error(`Expected ${packageName}@${options.version} in ${options.registry}, got ${publishedVersion || 'missing'}`);
      }
      console.log(`registry verification passed for ${packageName}@${options.version} in ${options.registry}`);
      return;
    } catch (error) {
      lastError = error;
      if (attempt === options.maxAttempts) {
        break;
      }
      console.warn(
        `registry verification not ready for ${packageName}@${options.version} in ${options.registry} `
        + `(attempt ${attempt}/${options.maxAttempts}); retrying in ${options.retryDelayMs}ms`,
      );
      await sleep(options.retryDelayMs);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to verify ${packageName}@${options.version} in ${options.registry}`);
}

export async function verifyPublishedPackages(options = readVerifyPublishedOptions()): Promise<void> {
  for (const dir of publicPackageDirs) {
    await verifyPublishedVersion(packageNameForDir(dir), options);
  }
}

if (import.meta.main) {
  const options = readVerifyPublishedOptions();
  // `--prepublish-empty-or-complete` is the pre-resume spelling, still accepted
  // so an older workflow revision keeps working.
  if (
    process.argv.includes('--prepublish-registry-state')
    || process.argv.includes('--prepublish-empty-or-complete')
  ) {
    checkPrepublishRegistryState(options);
  } else {
    await verifyPublishedPackages(options);
  }
}
