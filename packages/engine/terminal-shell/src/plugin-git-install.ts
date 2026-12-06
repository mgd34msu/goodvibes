import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  pluginContentDigest,
  getUserPluginDirectory,
  validateManifestV2,
  type PluginManifest,
} from '@goodvibes/engine/platform/platform/plugins';
import { stripAllAnsi } from './ansi-sanitize.js';

export interface GitPluginInstallOptions {
  readonly spec: string;
  readonly binary: string;
  readonly confirmed: boolean;
  /** Optional git ref (`--ref <ref>`), applied when `spec` has no `@ref` and refused on conflict. */
  readonly ref?: string | undefined;
  readonly homeDirectory?: string | undefined;
  readonly json?: boolean | undefined;
  /** Custom hint describing how to raise the plugin's trust tier after install. */
  readonly trustHint?: ((name: string) => string) | undefined;
}

export interface GitPluginInstallResult {
  readonly output: string;
  readonly exitCode: number;
}

const SAFE_GIT_URL = /^(https:\/\/[^\s"'`$;|&<>\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+|ssh:\/\/[^\s"'`$;|&<>\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+|git@[a-zA-Z0-9._-]+:[^\s"'`$;|&<>\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+)$/;
const SAFE_GIT_REF = /^[a-zA-Z0-9][a-zA-Z0-9._/@-]{0,127}$/;
const COMMIT_SHA_REF = /^[0-9a-fA-F]{7,40}$/;
const GIT_SAFE_CONFIG = [
  '-c',
  'core.symlinks=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'submodule.recurse=false',
] as const;

// Strip all ANSI/VT500 escape sequences (CSI, OSC, DCS/PM/APC/SOS, 2-byte/nF ESC, C1),
// C0/C1 control characters, and Unicode bidirectional override/isolate controls.
const UNTRUSTED_CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function sanitizeUntrustedText(raw: string): string {
  return stripAllAnsi(raw).replace(UNTRUSTED_CTRL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

export function parseGitPluginSpec(spec: string): { readonly url: string; readonly ref?: string | undefined } | null {
  const trimmed = spec.trim();
  if (!trimmed.startsWith('git:')) return null;
  const body = trimmed.slice('git:'.length).trim();
  if (!body) return null;
  // Split optional @ref only inside the repository path (never on URL userinfo or SCP user@host).
  const lastAt = body.lastIndexOf('@');
  const schemeEnd = body.indexOf('://');
  const pathStart = schemeEnd !== -1
    ? body.indexOf('/', schemeEnd + 3)
    : body.indexOf(':');
  let url = body;
  let ref: string | undefined;
  if (pathStart !== -1 && lastAt > pathStart && lastAt < body.length - 1) {
    url = body.slice(0, lastAt);
    ref = body.slice(lastAt + 1);
  }
  if (!SAFE_GIT_URL.test(url)) return null;
  if (ref !== undefined && (!SAFE_GIT_REF.test(ref) || ref.startsWith('-') || ref.includes('..'))) return null;
  return { url, ...(ref ? { ref } : {}) };
}

export interface PluginUpdateChangelog {
  readonly previousVersion?: string | undefined;
  readonly nextVersion: string;
  readonly commits: readonly string[];
  readonly changelogExcerpt?: string | undefined;
}

export function formatPluginUpdateChangelog(name: string, changelog: PluginUpdateChangelog): string[] {
  const safeName = sanitizeUntrustedText(name);
  const safePrev = changelog.previousVersion ? sanitizeUntrustedText(changelog.previousVersion) : undefined;
  const safeNext = sanitizeUntrustedText(changelog.nextVersion);
  const lines: string[] = [];
  if (safePrev && safePrev !== safeNext) {
    lines.push(`  Upgrade:      v${safePrev} -> v${safeNext}`);
  } else if (safePrev) {
    lines.push(`  Reinstall:    v${safeNext}`);
  }
  if (changelog.commits.length > 0) {
    lines.push('  Recent changes:');
    for (const commit of changelog.commits.slice(0, 8)) {
      const clean = sanitizeUntrustedText(commit);
      if (clean) lines.push(`    - ${clean}`);
    }
  } else if (changelog.changelogExcerpt) {
    const cleanExcerpt = sanitizeUntrustedText(changelog.changelogExcerpt);
    if (cleanExcerpt) lines.push(`  Changelog:    ${cleanExcerpt}`);
  }
  if (lines.length > 0) {
    lines.unshift(`Plugin changelog (${safeName}):`);
  }
  return lines;
}

function readGitCommits(repoDir: string): string[] {
  try {
    const logProc = Bun.spawnSync(['git', ...GIT_SAFE_CONFIG, '-C', repoDir, 'log', '-n', '10', '--pretty=format:%h %s'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (logProc.exitCode !== 0) return [];
    return new TextDecoder()
      .decode(logProc.stdout)
      .split(/\r?\n/)
      .map((line) => sanitizeUntrustedText(line))
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/** Detect committed symlink entries (git mode 120000) before stripping `.git`. */
function findCommittedGitSymlink(repoDir: string): string | null {
  try {
    const proc = Bun.spawnSync(['git', ...GIT_SAFE_CONFIG, '-C', repoDir, 'ls-tree', '-r', 'HEAD'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (proc.exitCode !== 0) return null;
    const text = new TextDecoder().decode(proc.stdout);
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('120000 ')) {
        const tabIdx = line.indexOf('\t');
        return tabIdx >= 0 ? line.slice(tabIdx + 1) : line;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Recursively check a directory tree with `lstatSync` and return the first symlink found, if any. */
function findFirstSymlink(rootDir: string): string | null {
  if (lstatSync(rootDir).isSymbolicLink()) return '.';
  const walk = (dir: string, relPrefix: string): string | null => {
    for (const entryName of readdirSync(dir)) {
      const full = join(dir, entryName);
      const rel = relPrefix ? `${relPrefix}/${entryName}` : entryName;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return rel;
      if (st.isDirectory()) {
        const nested = walk(full, rel);
        if (nested !== null) return nested;
      }
    }
    return null;
  };
  return walk(rootDir, '');
}

function cloneGitPluginRepo(url: string, ref: string | undefined, cloneDir: string): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const argv = ['git', ...GIT_SAFE_CONFIG, 'clone', '--depth', '10'];
  if (ref) argv.push('--branch', ref);
  argv.push('--', url, cloneDir);
  const proc = Bun.spawnSync(argv, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: gitEnv,
  });
  if (proc.exitCode === 0) return { ok: true };

  // `git clone --branch` only resolves branches and tags, not commit SHAs.
  // When a 7..40 hex SHA ref fails `--branch`, fetch that commit directly.
  if (ref && COMMIT_SHA_REF.test(ref)) {
    rmSync(cloneDir, { recursive: true, force: true });
    mkdirSync(cloneDir, { recursive: true });
    const steps: readonly (readonly string[])[] = [
      ['git', ...GIT_SAFE_CONFIG, '-C', cloneDir, 'init', '-q'],
      ['git', ...GIT_SAFE_CONFIG, '-C', cloneDir, 'remote', 'add', 'origin', '--', url],
      ['git', ...GIT_SAFE_CONFIG, '-C', cloneDir, 'fetch', '--depth', '10', 'origin', '--', ref],
      ['git', ...GIT_SAFE_CONFIG, '-C', cloneDir, 'checkout', '--detach', 'FETCH_HEAD'],
    ];
    for (const step of steps) {
      const res = Bun.spawnSync([...step], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: gitEnv,
      });
      if (res.exitCode !== 0) {
        const stderr = sanitizeUntrustedText(new TextDecoder().decode(res.stderr));
        return { ok: false, error: stderr || `git exited ${res.exitCode}` };
      }
    }
    return { ok: true };
  }

  const stderr = sanitizeUntrustedText(new TextDecoder().decode(proc.stderr));
  return { ok: false, error: stderr || `git exited ${proc.exitCode}` };
}

function readChangelogExcerpt(repoDir: string): string | undefined {
  for (const candidate of ['CHANGELOG.md', 'CHANGES.md', 'changelog.md']) {
    const full = join(repoDir, candidate);
    if (!existsSync(full)) continue;
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const lines = readFileSync(full, 'utf-8')
        .split(/\r?\n/)
        .map((line) => sanitizeUntrustedText(line))
        .filter((line) => line.length > 0 && !line.startsWith('#'))
        .slice(0, 5);
      if (lines.length > 0) return lines.join(' | ').slice(0, 320);
    } catch {
      // Ignore unreadable changelog file
    }
  }
  return undefined;
}

/**
 * Install a GoodVibes plugin directly from `git:<url>[@ref]`.
 *
 * Clones into an isolated temp directory, validates the plugin manifest,
 * computes its SHA-256 content digest, previews declared capabilities, and
 * requires explicit confirmation (`--yes`) before writing to `~/.goodvibes/plugins/<name>`.
 */
export function installPluginFromGitSpec(options: GitPluginInstallOptions): GitPluginInstallResult {
  const fail = (code: string, error: string, exitCode: number): GitPluginInstallResult => ({
    output: options.json ? JSON.stringify({ ok: false, code, error }, null, 2) : error,
    exitCode,
  });

  const parsed = parseGitPluginSpec(options.spec);
  if (!parsed) {
    return fail(
      'invalid_spec',
      `Invalid git plugin specification "${sanitizeUntrustedText(options.spec)}". Expected git:https://<host>/<repo>[@<ref>] or git:git@<host>:<repo>[@<ref>].`,
      2,
    );
  }

  let effectiveRef = parsed.ref;
  if (options.ref !== undefined) {
    const explicitRef = options.ref.trim();
    if (!explicitRef || !SAFE_GIT_REF.test(explicitRef) || explicitRef.startsWith('-') || explicitRef.includes('..')) {
      return fail(
        'invalid_ref',
        `Invalid git ref "${sanitizeUntrustedText(options.ref)}". Expected a branch, tag, or commit SHA.`,
        2,
      );
    }
    if (parsed.ref !== undefined && parsed.ref !== explicitRef) {
      return fail(
        'conflicting_ref',
        `Conflicting git refs: "${sanitizeUntrustedText(options.spec)}" specifies "@${parsed.ref}" while --ref specifies "${explicitRef}".`,
        2,
      );
    }
    effectiveRef = explicitRef;
  }

  const stagingRoot = mkdtempSync(join(tmpdir(), 'goodvibes-plugin-git-'));
  const cloneDir = join(stagingRoot, 'repo');
  try {
    const cloned = cloneGitPluginRepo(parsed.url, effectiveRef, cloneDir);
    if (!cloned.ok) {
      return fail(
        'clone_failed',
        `Failed to clone ${parsed.url}${effectiveRef ? `@${effectiveRef}` : ''}: ${cloned.error}`,
        1,
      );
    }

    // Refuse any committed symlink before reading any file from the cloned repository.
    const committedSymlink = findCommittedGitSymlink(cloneDir);
    if (committedSymlink !== null) {
      return fail(
        'symlink_refused',
        `Repository ${parsed.url} contains a symbolic link (${sanitizeUntrustedText(committedSymlink)}); refusing to install for security.`,
        1,
      );
    }

    // Capture commit history before stripping .git metadata (reads git objects only, never working-tree files).
    const recentCommits = readGitCommits(cloneDir);

    // Remove .git metadata before symlink audit, file reads, hashing, and installing.
    rmSync(join(cloneDir, '.git'), { recursive: true, force: true });

    // Recursively refuse any symlink anywhere inside cloneDir before reading manifest.json, CHANGELOG.md, or hashing.
    const foundSymlink = findFirstSymlink(cloneDir);
    if (foundSymlink !== null) {
      return fail(
        'symlink_refused',
        `Repository ${parsed.url} contains a symbolic link (${sanitizeUntrustedText(foundSymlink)}); refusing to install for security.`,
        1,
      );
    }

    const changelogExcerpt = readChangelogExcerpt(cloneDir);

    const manifestPath = join(cloneDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      return fail(
        'manifest_missing',
        `Repository ${parsed.url} does not contain a root manifest.json; refusing to install.`,
        1,
      );
    }

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown;
    } catch (err) {
      return fail(
        'manifest_invalid_json',
        `Plugin manifest.json is not valid JSON: ${sanitizeUntrustedText(err instanceof Error ? err.message : String(err))}`,
        1,
      );
    }

    const validationProblem = validateManifestV2(rawManifest as Record<string, unknown>);
    if (validationProblem !== null) {
      return fail(
        'manifest_invalid',
        `Plugin manifest validation failed: ${sanitizeUntrustedText(validationProblem)}`,
        1,
      );
    }

    const manifest = rawManifest as PluginManifest;
    // Pass the exact parsed manifest object so preview SHA-256 matches loader.ts byte-for-byte.
    const digest = pluginContentDigest({
      manifest,
      pluginDir: cloneDir,
    });
    if (!digest) {
      return fail(
        'digest_failed',
        `Unable to compute SHA-256 content digest for plugin "${sanitizeUntrustedText(manifest.name)}".`,
        1,
      );
    }

    const capabilities = (manifest.capabilities ?? []).map((cap) => sanitizeUntrustedText(cap));
    const targetBase = resolve(getUserPluginDirectory({
      cwd: process.cwd(),
      homeDir: options.homeDirectory ?? homedir(),
    }));
    const targetDir = resolve(targetBase, manifest.name);
    const basePrefix = targetBase.endsWith(sep) ? targetBase : `${targetBase}${sep}`;
    if (targetDir === targetBase || !targetDir.startsWith(basePrefix)) {
      return fail(
        'invalid_target_path',
        `Plugin name "${sanitizeUntrustedText(manifest.name)}" resolves outside the plugin directory; refusing to install.`,
        1,
      );
    }

    let previousVersion: string | undefined;
    const existingManifestPath = join(targetDir, 'manifest.json');
    if (existsSync(existingManifestPath)) {
      try {
        const existing = JSON.parse(readFileSync(existingManifestPath, 'utf-8')) as { readonly version?: unknown };
        if (typeof existing.version === 'string' && existing.version.trim().length > 0) {
          previousVersion = sanitizeUntrustedText(existing.version);
        }
      } catch {
        // Ignore unreadable prior manifest
      }
    }
    const safeName = sanitizeUntrustedText(manifest.name);
    const safeVersion = sanitizeUntrustedText(manifest.version);
    const safeDescription = typeof manifest.description === 'string' ? sanitizeUntrustedText(manifest.description) : undefined;
    const changelog: PluginUpdateChangelog = {
      ...(previousVersion ? { previousVersion } : {}),
      nextVersion: safeVersion,
      commits: recentCommits,
      ...(changelogExcerpt ? { changelogExcerpt } : {}),
    };
    const changelogLines = formatPluginUpdateChangelog(safeName, changelog);

    const previewPayload = {
      ok: options.confirmed,
      status: options.confirmed ? (previousVersion ? 'updated' : 'installed') : 'confirmation_required',
      name: safeName,
      version: safeVersion,
      ...(previousVersion ? { previousVersion } : {}),
      description: safeDescription,
      source: parsed.url,
      ...(effectiveRef ? { ref: effectiveRef } : {}),
      sha256: digest,
      capabilities,
      targetDir,
      changelog,
    };

    if (!options.confirmed) {
      const refFlag = parsed.ref === undefined && effectiveRef ? ` --ref ${effectiveRef}` : '';
      const text = [
        `Plugin preview: ${safeName} v${safeVersion}${previousVersion ? ` (updating from v${previousVersion})` : ''}`,
        `  Source:       ${parsed.url}${effectiveRef ? `@${effectiveRef}` : ''}`,
        `  SHA-256:      ${digest}`,
        `  Capabilities: ${capabilities.length > 0 ? capabilities.join(', ') : 'none (untrusted safe subset only)'}`,
        `  Install path: ${targetDir}`,
        ...changelogLines,
        '',
        `Not installed yet. Review the SHA-256 digest and capabilities above, then confirm with:`,
        `  ${options.binary} plugin install ${options.spec}${refFlag} --yes`,
      ].join('\n');
      return {
        output: options.json ? JSON.stringify(previewPayload, null, 2) : text,
        exitCode: 2,
      };
    }

    mkdirSync(targetBase, { recursive: true });
    // Stage into a sibling temp directory in targetBase so a failed copy never destroys an existing install.
    const installStageDir = mkdtempSync(join(targetBase, `.${safeName}.stage-`));
    let backupDir: string | undefined;
    try {
      cpSync(cloneDir, installStageDir, { recursive: true });
      if (existsSync(targetDir)) {
        backupDir = join(targetBase, `.${safeName}.prev-${process.pid}-${Date.now()}`);
        renameSync(targetDir, backupDir);
      }
      renameSync(installStageDir, targetDir);
      if (backupDir && existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (installErr) {
      // Roll back previous installation if swap failed after moving it aside.
      if (backupDir && existsSync(backupDir) && !existsSync(targetDir)) {
        try { renameSync(backupDir, targetDir); } catch { /* best-effort rollback */ }
      }
      if (existsSync(installStageDir)) {
        rmSync(installStageDir, { recursive: true, force: true });
      }
      throw installErr;
    }

    const trustHint = options.trustHint
      ? options.trustHint(safeName)
      : `raise tier via '${options.binary} plugin trust ${safeName} limited' if needed`;
    const doneText = [
      previousVersion
        ? `Updated plugin ${safeName} v${previousVersion} -> v${safeVersion} in ${targetDir}.`
        : `Installed plugin ${safeName} v${safeVersion} to ${targetDir}.`,
      `  SHA-256: ${digest}`,
      ...changelogLines,
      `  Trust tier: untrusted (${trustHint}).`,
    ].join('\n');
    return {
      output: options.json ? JSON.stringify(previewPayload, null, 2) : doneText,
      exitCode: 0,
    };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}
