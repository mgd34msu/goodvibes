import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pluginContentDigest, getUserPluginDirectory, validateManifestV2 } from '@goodvibes/engine/platform/platform/plugins';

export interface GitPluginInstallOptions {
  readonly spec: string;
  readonly binary: string;
  readonly confirmed: boolean;
  readonly homeDirectory?: string | undefined;
  readonly json?: boolean | undefined;
}

export interface GitPluginInstallResult {
  readonly output: string;
  readonly exitCode: number;
}

const SAFE_GIT_URL = /^(https:\/\/[^\s"'`$;|&<>]+|ssh:\/\/[^\s"'`$;|&<>]+|git@[a-zA-Z0-9._-]+:[^\s"'`$;|&<>]+)$/;
const SAFE_GIT_REF = /^[a-zA-Z0-9._/@-]{1,128}$/;

export function parseGitPluginSpec(spec: string): { readonly url: string; readonly ref?: string | undefined } | null {
  const trimmed = spec.trim();
  if (!trimmed.startsWith('git:')) return null;
  const body = trimmed.slice('git:'.length).trim();
  if (!body) return null;
  // Split optional @ref only after the host/path separator (avoid splitting git@host:...)
  const lastAt = body.lastIndexOf('@');
  const firstSlash = body.indexOf('/');
  const firstColon = body.indexOf(':');
  const pathStart = Math.max(firstSlash, firstColon);
  let url = body;
  let ref: string | undefined;
  if (lastAt > pathStart && lastAt < body.length - 1) {
    url = body.slice(0, lastAt);
    ref = body.slice(lastAt + 1);
  }
  if (!SAFE_GIT_URL.test(url)) return null;
  if (ref !== undefined && !SAFE_GIT_REF.test(ref)) return null;
  return { url, ...(ref ? { ref } : {}) };
}

/**
 * Install a GoodVibes plugin directly from `git:<url>[@ref]`.
 *
 * Clones into an isolated temp directory, validates the plugin manifest,
 * computes its SHA-256 content digest, previews declared capabilities, and
 * requires explicit confirmation (`--yes`) before writing to `~/.goodvibes/plugins/<name>`.
 */
export function installPluginFromGitSpec(options: GitPluginInstallOptions): GitPluginInstallResult {
  const parsed = parseGitPluginSpec(options.spec);
  if (!parsed) {
    return {
      output: `Invalid git plugin specification "${options.spec}". Expected git:https://<host>/<repo>[@<ref>] or git:git@<host>:<repo>[@<ref>].`,
      exitCode: 2,
    };
  }

  const stagingRoot = mkdtempSync(join(tmpdir(), 'goodvibes-plugin-git-'));
  const cloneDir = join(stagingRoot, 'repo');
  try {
    const argv = ['git', 'clone', '--depth', '1'];
    if (parsed.ref) argv.push('--branch', parsed.ref);
    argv.push('--', parsed.url, cloneDir);
    const proc = Bun.spawnSync(argv, {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (proc.exitCode !== 0) {
      const stderr = new TextDecoder().decode(proc.stderr).trim();
      return {
        output: `Failed to clone ${parsed.url}${parsed.ref ? `@${parsed.ref}` : ''}: ${stderr || `git exited ${proc.exitCode}`}`,
        exitCode: 1,
      };
    }

    // Remove .git metadata before hashing and installing so the digest reflects shipped plugin files only.
    rmSync(join(cloneDir, '.git'), { recursive: true, force: true });

    const manifestPath = join(cloneDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      return {
        output: `Repository ${parsed.url} does not contain a root manifest.json; refusing to install.`,
        exitCode: 1,
      };
    }

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown;
    } catch (err) {
      return {
        output: `Plugin manifest.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        exitCode: 1,
      };
    }

    const validationProblem = validateManifestV2(rawManifest as Record<string, unknown>);
    if (validationProblem !== null) {
      return {
        output: `Plugin manifest validation failed: ${validationProblem}`,
        exitCode: 1,
      };
    }

    const manifest = rawManifest as {
      readonly name: string;
      readonly version: string;
      readonly description?: string | undefined;
      readonly main?: string | undefined;
      readonly entry?: string | undefined;
      readonly capabilities?: readonly string[] | undefined;
    };
    const digest = pluginContentDigest({
      manifest: {
        name: manifest.name,
        version: manifest.version,
        description: manifest.description ?? '',
        main: manifest.entry ?? manifest.main ?? 'index.ts',
      },
      pluginDir: cloneDir,
    });
    if (!digest) {
      return {
        output: `Unable to compute SHA-256 content digest for plugin "${manifest.name}".`,
        exitCode: 1,
      };
    }

    const capabilities = manifest.capabilities ?? [];
    const targetBase = getUserPluginDirectory({
      cwd: process.cwd(),
      homeDir: options.homeDirectory ?? homedir(),
    });
    const targetDir = resolve(targetBase, manifest.name);

    const previewPayload = {
      ok: options.confirmed,
      status: options.confirmed ? 'installed' : 'confirmation_required',
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      source: parsed.url,
      ...(parsed.ref ? { ref: parsed.ref } : {}),
      sha256: digest,
      capabilities,
      targetDir,
    };

    if (!options.confirmed) {
      const text = [
        `Plugin preview: ${manifest.name} v${manifest.version}`,
        `  Source:       ${parsed.url}${parsed.ref ? `@${parsed.ref}` : ''}`,
        `  SHA-256:      ${digest}`,
        `  Capabilities: ${capabilities.length > 0 ? capabilities.join(', ') : 'none (untrusted safe subset only)'}`,
        `  Install path: ${targetDir}`,
        '',
        `Not installed yet. Review the SHA-256 digest and capabilities above, then confirm with:`,
        `  ${options.binary} plugin install ${options.spec} --yes`,
      ].join('\n');
      return {
        output: options.json ? JSON.stringify(previewPayload, null, 2) : text,
        exitCode: 2,
      };
    }

    mkdirSync(targetBase, { recursive: true });
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    cpSync(cloneDir, targetDir, { recursive: true });

    const doneText = [
      `Installed plugin ${manifest.name} v${manifest.version} to ${targetDir}.`,
      `  SHA-256: ${digest}`,
      `  Trust tier: untrusted (raise tier via '${options.binary} plugin trust ${manifest.name} limited' if needed).`,
    ].join('\n');
    return {
      output: options.json ? JSON.stringify(previewPayload, null, 2) : doneText,
      exitCode: 0,
    };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}
