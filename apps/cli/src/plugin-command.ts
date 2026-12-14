import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  assertSafePublicHttpUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  type BundleKind,
  type BundleManifestV1,
  BundlePinRefusal,
  computePluginDirectorySnapshot,
  fetchAndVerifyBundle,
  installVerifiedBundle,
  listInstalledBundles,
  MAX_MARKETPLACE_INDEX_BYTES,
  parseMarketplaceIndex,
  type PinnedBundleSource,
  planBundleActivation,
  PLUGIN_NAME_RE,
  PluginTrustStore,
  type PluginTrustTier,
  signPluginManifest,
  uninstallBundle,
  unpackBundleArchive,
  validateBundleManifest,
  validatePluginManifest,
  validatePluginSignature,
} from '@goodvibes/tools-core';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

const MARKETPLACE_FETCH_TIMEOUT_MS = 30_000;
const MAX_KEY_FILE_BYTES = 64 * 1024;

function readFlag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === name) return args[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

/** Match any form of a flag (`--name` or `--name=...`); use ONLY for forbidden-flag rejection. */
function hasAnyFlagForm(args: readonly string[], name: string): boolean {
  return args.some((a) => a === name || a.startsWith(`${name}=`));
}

/**
 * Parse a strictly valueless boolean flag (matching `cli.ts` `assertNoValue()`):
 * accepts exact `--flag` / `-f`, and returns an error on any `--flag=value` (e.g. `--yes=false`)
 * so `--flag=false` can NEVER silently evaluate to `true`.
 */
function readBooleanFlag(
  args: readonly string[],
  names: readonly string[],
): { readonly value: boolean; readonly error?: string | undefined } {
  let present = false;
  for (const a of args) {
    for (const name of names) {
      if (a === name) {
        present = true;
      } else if (a.startsWith(`${name}=`)) {
        return { value: false, error: `Flag "${name}" does not accept a value` };
      }
    }
  }
  return { value: present };
}

function positionalArgs(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const flag = eq >= 0 ? a.slice(0, eq) : a;
      if (eq < 0 && valueFlags.has(flag)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** Read a local regular file using `O_NONBLOCK` + `fstat` so FIFOs/pipes/directories never hang the CLI. */
function readRegularFileBounded(absPath: string, maxBytes: number): string {
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(absPath, openFlags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Path "${sanitizeDisplayText(absPath)}" is not a regular file`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File exceeded ${maxBytes} byte limit`);
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File exceeded ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const VALUE_FLAGS = new Set([
  '--sha256',
  '--ref',
  '--id',
  '--kind',
  '--out',
  '--manifest',
  '--index',
  '--dir',
  '--key',
  '--pubkey',
  '--trust-tier',
]);

/**
 * Local CLI handler for `goodvibes plugin ...` and `goodvibes plugin bundles ...`.
 * Runs directly against `~/.goodvibes/v4/` (never requires a running daemon and never touches v3 `~/.goodvibes/v3/`).
 *
 * Security invariants (parity with `main@0793f5bee`):
 * - Bundles ALWAYS install at `untrusted` (`--trust-tier` on `install` is forbidden).
 * - Public marketplace/bundle URLs NEVER bypass SSRF guards (`--allow-localhost` is forbidden).
 * - Escalating to `trusted` via `plugin trust <id> trusted` requires either verified Ed25519 signature
 *   (`--pubkey` + `--dir`) or explicit `--yes`/`--confirm-unsigned` acknowledgement.
 * - All untrusted manifest/index/receipt/error fields pass through fixed-point `sanitizeDisplayText()`.
 */
export async function handlePluginSubcommand(input: {
  readonly subArgs: readonly string[];
  readonly cwd: string;
  readonly dataDir: string;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly pinnedRequestImpl?: typeof pinnedHttpRequestAnyAddress | undefined;
}): Promise<number> {
  const { subArgs, cwd, dataDir, output, out, errOut } = input;
  const jsonFlag = readBooleanFlag(subArgs, ['--json']);
  const isJson = output === 'json' || output === 'stream-json' || jsonFlag.value;
  const ecosystemDir = join(dataDir, 'ecosystem');
  const trustStore = new PluginTrustStore(join(dataDir, 'plugin-trust.json'));

  const emit = (val: unknown, textFallback: string): void => {
    if (isJson) {
      out(`${JSON.stringify(val, null, 2)}\n`);
    } else {
      out(textFallback);
    }
  };

  const emitError = (rawMessage: string, exitCode: number, code = 'error'): number => {
    const safeMsg = sanitizeDisplayText(rawMessage);
    if (isJson) {
      out(`${JSON.stringify({ ok: false, error: safeMsg, code }, null, 2)}\n`);
    } else {
      errOut(`${safeMsg}\n`);
    }
    return exitCode;
  };

  if (jsonFlag.error) {
    return emitError(jsonFlag.error, 2, 'usage_error');
  }

  const action = (subArgs[0] ?? 'help').toLowerCase();
  const rest = subArgs.slice(1);

  if (action === 'help' || action === '--help' || action === '-h') {
    out(
      [
        'goodvibes plugin <subcommand>:',
        '  goodvibes plugin bundles browse <index-url-or-file>',
        '  goodvibes plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]',
        '  goodvibes plugin bundles list',
        '  goodvibes plugin bundles uninstall|remove <id>',
        '  goodvibes plugin init --id <id> [--kind plugin|skill|hook-pack|policy-pack] [--out <dir>]',
        '  goodvibes plugin validate [<dir>] | --manifest <path> | --index <path>',
        '  goodvibes plugin sign --dir <dir> --key <ed25519.pem>',
        '  goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]',
        '  goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>] [--pubkey <ed25519.pub.pem>] [--yes]',
        '  goodvibes plugin trust list | revoke <id>',
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (action === 'bundles') {
    const sub = (rest[0] ?? 'list').toLowerCase();
    const subRest = rest.slice(1);

    if (sub === 'list') {
      const installed = listInstalledBundles(ecosystemDir);
      const lines =
        installed.length === 0
          ? 'No capability bundles installed.\n'
          : `${installed.map((b) => `${sanitizeDisplayText(b.id)}@${sanitizeDisplayText(b.version)} (${sanitizeDisplayText(b.kind)}) sha256=${sanitizeDisplayText(b.sha256.slice(0, 12))} tier=${b.trustTier}${b.quarantined ? ' [QUARANTINED]' : ''}`).join('\n')}\n`;
      emit({ ok: true, bundles: installed }, lines);
      return 0;
    }

    if (sub === 'uninstall' || sub === 'remove') {
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const id = pos[0]?.trim();
      if (!id) {
        return emitError('Usage: goodvibes plugin bundles uninstall <id>', 2, 'usage_error');
      }
      try {
        const removed = uninstallBundle(ecosystemDir, id);
        if (!removed) {
          return emitError(`Bundle "${sanitizeDisplayText(id)}" is not installed.`, 1, 'not_found');
        }
        emit({ ok: true, removed: id }, `Uninstalled bundle "${sanitizeDisplayText(id)}".\n`);
        return 0;
      } catch (err) {
        return emitError(`Failed to uninstall bundle: ${err instanceof Error ? err.message : String(err)}`, 1, 'uninstall_failed');
      }
    }

    if (sub === 'browse') {
      if (hasAnyFlagForm(subRest, '--allow-localhost')) {
        return emitError(
          'Flag "--allow-localhost" is forbidden: marketplace URLs must pass public SSRF validation.',
          2,
          'security_refusal',
        );
      }
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const target = pos[0]?.trim();
      if (!target) {
        return emitError('Usage: goodvibes plugin bundles browse <index-url-or-file>', 2, 'usage_error');
      }
      let rawText: string;
      try {
        if (/^https?:\/\//i.test(target)) {
          const fetchFn = input.fetchImpl ?? fetch;
          const usePinnedSocket = fetchFn === fetch || input.pinnedRequestImpl !== undefined;
          const pinnedReq = input.pinnedRequestImpl ?? pinnedHttpRequestAnyAddress;
          const signal = AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS);
          let resp: Response;
          if (usePinnedSocket) {
            const dest = await resolveSafePublicDestination(target, input.dnsLookupFn);
            resp = await pinnedReq(dest.url, dest.addresses, {
              method: 'GET',
              signal,
            });
          } else {
            const safeUrl = input.dnsLookupFn
              ? (await resolveSafePublicDestination(target, input.dnsLookupFn)).url
              : assertSafePublicHttpUrl(target);
            resp = await fetchFn(safeUrl.toString(), {
              method: 'GET',
              redirect: 'error',
              signal,
            });
          }
          if (resp.status >= 300 && resp.status < 400) {
            await resp.body?.cancel().catch(() => {});
            throw new Error(`HTTP redirects are not allowed for marketplace index (HTTP ${resp.status})`);
          }
          if (!resp.ok) {
            await resp.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${resp.status}`);
          }
          const bounded = await readBoundedTextStream(resp, MAX_MARKETPLACE_INDEX_BYTES);
          if (bounded.truncated) throw new Error(`Marketplace index exceeded ${MAX_MARKETPLACE_INDEX_BYTES} byte limit`);
          rawText = bounded.text;
        } else {
          const abs = resolve(cwd, target);
          rawText = readRegularFileBounded(abs, MAX_MARKETPLACE_INDEX_BYTES);
        }
        const index = parseMarketplaceIndex(JSON.parse(rawText));
        const lines =
          index.bundles.length === 0
            ? 'Marketplace index contains 0 bundles.\n'
            : `${index.bundles
                .map(
                  (b) =>
                    `${sanitizeDisplayText(b.id)}@${sanitizeDisplayText(b.version)} (${sanitizeDisplayText(b.kind)})${b.capabilities.highRisk ? ' [HIGH-RISK]' : ''} sha256=${sanitizeDisplayText(b.source.sha256.slice(0, 12))} — ${sanitizeDisplayText(b.description)}`,
                )
                .join('\n')}\n`;
        emit({ ok: true, index }, lines);
        return 0;
      } catch (err) {
        return emitError(`Failed to browse marketplace index: ${err instanceof Error ? err.message : String(err)}`, 1, 'browse_failed');
      }
    }

    if (sub === 'install') {
      if (hasAnyFlagForm(subRest, '--allow-localhost')) {
        return emitError(
          'Flag "--allow-localhost" is forbidden: bundle URLs must pass public SSRF validation.',
          2,
          'security_refusal',
        );
      }
      if (hasAnyFlagForm(subRest, '--trust-tier')) {
        return emitError(
          'Flag "--trust-tier" is forbidden on install: bundles always install at "untrusted". Use "goodvibes plugin trust <id> <tier>" separately.',
          2,
          'security_refusal',
        );
      }
      const yesFlag = readBooleanFlag(subRest, ['--yes', '-y']);
      if (yesFlag.error) {
        return emitError(yesFlag.error, 2, 'usage_error');
      }
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const refLoc = pos[0]?.trim();
      const sha256 = readFlag(subRest, '--sha256')?.trim() ?? '';
      const gitRef = readFlag(subRest, '--ref')?.trim();
      const confirmYes = yesFlag.value;
      if (!refLoc) {
        return emitError('Usage: goodvibes plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]', 2, 'usage_error');
      }
      // Fail-closed security invariant: newly installed bundles ALWAYS start at `untrusted`.
      const trustTier: PluginTrustTier = 'untrusted';
      const source: PinnedBundleSource = gitRef
        ? { kind: 'git', location: refLoc, sha256, ref: gitRef }
        : /^https?:\/\//i.test(refLoc)
          ? { kind: 'url', location: refLoc, sha256 }
          : { kind: 'file', location: resolve(cwd, refLoc), sha256 };

      try {
        const verified = await fetchAndVerifyBundle(source, { allowLocalhostUrl: false, cwd });
        const unpacked = unpackBundleArchive(verified.bytes);
        const plan = planBundleActivation(unpacked.manifest, { trustTier });

        if (!confirmYes) {
          const safeRuntime = plan.activeCapabilities.runtime.map((c) => sanitizeDisplayText(c)).join(', ') || '(none)';
          const safeRevoked = plan.quarantine.revokedCapabilities.map((c) => sanitizeDisplayText(c)).join(', ');
          const safeReason = sanitizeDisplayText(plan.quarantine.reason ?? '');
          const previewText = [
            `Bundle preview: ${sanitizeDisplayText(plan.manifest.id)}@${sanitizeDisplayText(plan.manifest.version)} (${sanitizeDisplayText(plan.manifest.kind)})`,
            `  SHA-256 verified: ${sanitizeDisplayText(verified.sha256)}`,
            `  Trust tier: ${plan.trustTier}`,
            `  Active runtime caps: ${safeRuntime}`,
            plan.quarantine.required
              ? `  QUARANTINE REQUIRED: withheld [${safeRevoked}] — ${safeReason}`
              : '  Quarantine: none',
            'Re-run with --yes to commit this verified install.',
            '',
          ].join('\n');
          emit({ ok: true, preview: true, sha256: verified.sha256, plan }, previewText);
          return 0;
        }

        const receipt = installVerifiedBundle({
          unpacked,
          source,
          sha256: verified.sha256,
          ecosystemDir,
          trustTier,
        });
        const text = `Installed bundle "${sanitizeDisplayText(receipt.id)}@${sanitizeDisplayText(receipt.version)}" to ${sanitizeDisplayText(receipt.installDir)}${receipt.quarantined ? ' [QUARANTINED]' : ''}.\n`;
        emit({ ok: true, installed: true, receipt }, text);
        return 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isPin = err instanceof BundlePinRefusal;
        return emitError(`${isPin ? 'Pin refusal' : 'Install failed'}: ${msg}`, isPin ? 2 : 1, isPin ? 'pin_refusal' : 'install_failed');
      }
    }

    return emitError(`Unknown plugin bundles subcommand "${sub}" (expected browse|install|list|uninstall)`, 2, 'usage_error');
  }

  if (action === 'init') {
    const id = readFlag(rest, '--id')?.trim() ?? '';
    const kindRaw = (readFlag(rest, '--kind') ?? 'plugin').trim();
    const outDir = resolve(cwd, readFlag(rest, '--out') ?? id);
    if (!PLUGIN_NAME_RE.test(id)) {
      return emitError('Usage: goodvibes plugin init --id <id> [--kind plugin|skill|hook-pack|policy-pack] [--out <dir>]', 2, 'usage_error');
    }
    if (!['plugin', 'skill', 'hook-pack', 'policy-pack'].includes(kindRaw)) {
      return emitError(`Invalid --kind "${kindRaw}"`, 2, 'usage_error');
    }
    try {
      mkdirSync(outDir, { recursive: true });
      const bundleManifest: BundleManifestV1 = {
        schemaVersion: 1,
        id,
        name: id,
        version: '0.1.0',
        description: `GoodVibes ${kindRaw} bundle ${id}`,
        kind: kindRaw as BundleKind,
        author: 'local',
        capabilities: {
          runtime: kindRaw === 'plugin' ? ['register.panel'] : [],
          tools: [],
          hooks: [],
          configDomains: [],
          channels: [],
        },
      };
      writeFileSync(join(outDir, 'goodvibes-bundle.json'), `${JSON.stringify(bundleManifest, null, 2)}\n`, 'utf8');
      if (kindRaw === 'plugin') {
        writeFileSync(
          join(outDir, 'manifest.json'),
          `${JSON.stringify({ name: id, version: '0.1.0', description: bundleManifest.description, main: 'index.js', capabilities: ['register.panel'] }, null, 2)}\n`,
          'utf8',
        );
        writeFileSync(
          join(outDir, 'index.js'),
          `exports.activate = function activate(api) {\n  api.log('info', '${id} activated');\n};\n`,
          'utf8',
        );
      }
      emit({ ok: true, id, kind: kindRaw, dir: outDir }, `Initialized ${kindRaw} "${sanitizeDisplayText(id)}" in ${sanitizeDisplayText(outDir)}\n`);
      return 0;
    } catch (err) {
      return emitError(`Failed to initialize ${kindRaw}: ${err instanceof Error ? err.message : String(err)}`, 1, 'init_failed');
    }
  }

  if (action === 'validate') {
    const manifestPath = readFlag(rest, '--manifest');
    const indexPath = readFlag(rest, '--index');
    const dirFlag = readFlag(rest, '--dir');
    const pos = positionalArgs(rest, VALUE_FLAGS);
    const targetDirOrPath = dirFlag ?? pos[0];
    if (!manifestPath && !indexPath && !targetDirOrPath) {
      return emitError('Usage: goodvibes plugin validate [<dir>] | --manifest <path> | --index <path>', 2, 'usage_error');
    }
    try {
      if (indexPath) {
        const raw = JSON.parse(readRegularFileBounded(resolve(cwd, indexPath), MAX_MARKETPLACE_INDEX_BYTES));
        const parsed = parseMarketplaceIndex(raw);
        emit({ ok: true, kind: 'index', bundleCount: parsed.bundles.length }, `Valid marketplace index (${parsed.bundles.length} bundles).\n`);
        return 0;
      }

      if (targetDirOrPath && !manifestPath) {
        const absTarget = resolve(cwd, targetDirOrPath);
        if (!existsSync(absTarget)) {
          return emitError(`Plugin path does not exist: ${absTarget}`, 1, 'not_found');
        }
        const st = statSync(absTarget);
        if (st.isDirectory()) {
          const bundleFile = join(absTarget, 'goodvibes-bundle.json');
          const pluginFile = join(absTarget, 'manifest.json');
          const checks: Record<string, unknown> = {};
          const errors: string[] = [];
          let foundAny = false;

          if (existsSync(bundleFile)) {
            foundAny = true;
            const rawBundle = JSON.parse(readRegularFileBounded(bundleFile, MAX_MARKETPLACE_INDEX_BYTES)) as Record<string, unknown>;
            const bRes = validateBundleManifest(rawBundle);
            if (!bRes.ok) {
              errors.push(...bRes.errors.map((e) => `goodvibes-bundle.json: ${e}`));
            } else {
              checks['bundleManifest'] = bRes.manifest;
            }
          }
          if (existsSync(pluginFile)) {
            foundAny = true;
            const rawPlugin = JSON.parse(readRegularFileBounded(pluginFile, MAX_MARKETPLACE_INDEX_BYTES)) as Record<string, unknown>;
            const pRes = validatePluginManifest(rawPlugin);
            if (!pRes.ok) {
              errors.push(...pRes.errors.map((e) => `manifest.json: ${e}`));
            } else {
              checks['pluginManifest'] = pRes.manifest;
              const mainEntry = pRes.manifest.main ?? 'index.js';
              const entryAbs = resolve(absTarget, mainEntry);
              if (!existsSync(entryAbs)) {
                errors.push(`manifest.json: entrypoint "${mainEntry}" does not exist`);
              } else {
                const snap = computePluginDirectorySnapshot(absTarget, mainEntry);
                checks['snapshot'] = {
                  fileCount: Object.keys(snap.files).length,
                  aggregateDigest: snap.aggregateDigest,
                };
              }
            }
          }
          if (!foundAny) {
            return emitError(`Directory "${absTarget}" contains neither manifest.json nor goodvibes-bundle.json`, 1, 'invalid_plugin');
          }
          if (errors.length > 0) {
            return emitError(`Invalid plugin directory:\n${errors.map((e) => `  - ${e}`).join('\n')}`, 1, 'invalid_plugin');
          }
          emit(
            { ok: true, kind: 'plugin-directory', dir: absTarget, ...checks },
            `Valid plugin directory "${sanitizeDisplayText(absTarget)}".\n`,
          );
          return 0;
        }
        // Positional file path falls through to manifest validation
        const raw = JSON.parse(readRegularFileBounded(absTarget, MAX_MARKETPLACE_INDEX_BYTES)) as Record<string, unknown>;
        if (raw && typeof raw === 'object' && 'schemaVersion' in raw) {
          const res = validateBundleManifest(raw);
          if (!res.ok) {
            return emitError(`Invalid bundle manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
          }
          emit({ ok: true, kind: 'bundle-manifest', manifest: res.manifest }, `Valid bundle manifest "${sanitizeDisplayText(res.manifest.id)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
          return 0;
        }
        const res = validatePluginManifest(raw);
        if (!res.ok) {
          return emitError(`Invalid plugin manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
        }
        emit({ ok: true, kind: 'plugin-manifest', manifest: res.manifest }, `Valid plugin manifest "${sanitizeDisplayText(res.manifest.name)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
        return 0;
      }

      const abs = resolve(cwd, manifestPath!);
      const raw = JSON.parse(readRegularFileBounded(abs, MAX_MARKETPLACE_INDEX_BYTES)) as Record<string, unknown>;
      if (raw && typeof raw === 'object' && 'schemaVersion' in raw) {
        const res = validateBundleManifest(raw);
        if (!res.ok) {
          return emitError(`Invalid bundle manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
        }
        emit({ ok: true, kind: 'bundle-manifest', manifest: res.manifest }, `Valid bundle manifest "${sanitizeDisplayText(res.manifest.id)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
        return 0;
      }
      const res = validatePluginManifest(raw);
      if (!res.ok) {
        return emitError(`Invalid plugin manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
      }
      emit({ ok: true, kind: 'plugin-manifest', manifest: res.manifest }, `Valid plugin manifest "${sanitizeDisplayText(res.manifest.name)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
      return 0;
    } catch (err) {
      return emitError(`Validation failed: ${err instanceof Error ? err.message : String(err)}`, 1, 'validation_failed');
    }
  }

  if (action === 'sign') {
    const dir = readFlag(rest, '--dir');
    const keyPath = readFlag(rest, '--key');
    if (!dir || !keyPath) {
      return emitError('Usage: goodvibes plugin sign --dir <dir> --key <ed25519.pem>', 2, 'usage_error');
    }
    try {
      const privateKeyPem = readRegularFileBounded(resolve(cwd, keyPath), MAX_KEY_FILE_BYTES);
      const res = signPluginManifest(resolve(cwd, dir), privateKeyPem);
      emit(
        { ok: true, name: res.manifest.name, aggregateDigest: res.aggregateDigest, codeDigestCount: Object.keys(res.manifest.codeDigests ?? {}).length },
        `Signed plugin "${sanitizeDisplayText(res.manifest.name)}" (${Object.keys(res.manifest.codeDigests ?? {}).length} files hashed, digest=${sanitizeDisplayText(res.aggregateDigest.slice(0, 19))}).\n`,
      );
      return 0;
    } catch (err) {
      return emitError(`Signing failed: ${err instanceof Error ? err.message : String(err)}`, 1, 'sign_failed');
    }
  }

  if (action === 'verify') {
    const dir = readFlag(rest, '--dir');
    const pubKeyPath = readFlag(rest, '--pubkey');
    const requireCodeDigestsFlag = readBooleanFlag(rest, ['--require-code-digests']);
    if (requireCodeDigestsFlag.error) {
      return emitError(requireCodeDigestsFlag.error, 2, 'usage_error');
    }
    const requireCodeDigests = requireCodeDigestsFlag.value;
    if (!dir || !pubKeyPath) {
      return emitError('Usage: goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]', 2, 'usage_error');
    }
    try {
      const pubPem = readRegularFileBounded(resolve(cwd, pubKeyPath), MAX_KEY_FILE_BYTES);
      const res = validatePluginSignature(resolve(cwd, dir), pubPem, { requireCodeDigests });
      if (!res.valid) {
        emit({ ok: false, verification: res }, `Verification failed: ${sanitizeDisplayText(res.reason ?? 'invalid signature')}\n`);
        return 1;
      }
      emit({ ok: true, verification: res }, `Verified Ed25519 signature (codeVerified=${res.codeVerified}).\n`);
      return 0;
    } catch (err) {
      return emitError(`Verification error: ${err instanceof Error ? err.message : String(err)}`, 1, 'verify_failed');
    }
  }

  if (action === 'trust') {
    const pos = positionalArgs(rest, VALUE_FLAGS);
    if (pos[0] === 'list' || pos.length === 0) {
      const records = trustStore.list();
      const lines =
        records.length === 0
          ? 'No plugin trust records stored.\n'
          : `${records.map((r) => `${sanitizeDisplayText(r.pluginName)}: ${r.tier} (${sanitizeDisplayText(r.grantedBy)}${r.boundDir ? `, dir=${sanitizeDisplayText(r.boundDir)}` : ''})`).join('\n')}\n`;
      emit({ ok: true, records }, lines);
      return 0;
    }
    if (pos[0] === 'revoke' && pos[1]) {
      try {
        const removed = trustStore.revoke(pos[1]);
        if (!removed) {
          return emitError(`No trust record for "${sanitizeDisplayText(pos[1])}".`, 1, 'not_found');
        }
        emit({ ok: true, revoked: pos[1] }, `Revoked trust for "${sanitizeDisplayText(pos[1])}".\n`);
        return 0;
      } catch (err) {
        return emitError(`Failed to revoke trust: ${err instanceof Error ? err.message : String(err)}`, 1, 'trust_revoke_failed');
      }
    }
    const id = pos[0]?.trim() ?? '';
    const tier = pos[1]?.trim().toLowerCase() ?? '';
    if (!id || (tier !== 'untrusted' && tier !== 'limited' && tier !== 'trusted')) {
      return emitError('Usage: goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>] [--pubkey <ed25519.pub.pem>] [--yes]', 2, 'usage_error');
    }
    const dirFlag = readFlag(rest, '--dir');
    const pubKeyFlag = readFlag(rest, '--pubkey');
    const confirmFlag = readBooleanFlag(rest, ['--yes', '-y', '--confirm-unsigned']);
    if (confirmFlag.error) {
      return emitError(confirmFlag.error, 2, 'usage_error');
    }
    const confirmYes = confirmFlag.value;
    const pluginDir = dirFlag ? resolve(cwd, dirFlag) : undefined;
    if (pluginDir && !existsSync(pluginDir)) {
      return emitError(`Plugin directory does not exist: ${pluginDir}`, 1, 'not_found');
    }

    let mainFile: string | undefined;
    let manifestName: string | undefined;
    let bundleManifestId: string | undefined;
    if (pluginDir) {
      const manifestPath = join(pluginDir, 'manifest.json');
      if (existsSync(manifestPath)) {
        try {
          const parsedManifest = validatePluginManifest(
            JSON.parse(readRegularFileBounded(manifestPath, MAX_MARKETPLACE_INDEX_BYTES)),
          );
          if (parsedManifest.ok) {
            manifestName = parsedManifest.manifest.name;
            if (parsedManifest.manifest.main) {
              mainFile = parsedManifest.manifest.main;
            }
          }
        } catch {
          // Leave manifestName/mainFile undefined; checked below before granting signed-manifest trust
        }
      }
      if (manifestName === undefined) {
        const bundleManifestPath = join(pluginDir, 'goodvibes-bundle.json');
        if (existsSync(bundleManifestPath)) {
          try {
            const parsedBundle = validateBundleManifest(
              JSON.parse(readRegularFileBounded(bundleManifestPath, MAX_MARKETPLACE_INDEX_BYTES)),
            );
            if (parsedBundle.ok) {
              bundleManifestId = parsedBundle.manifest.id;
            }
          } catch {
            // Leave bundleManifestId undefined
          }
        }
      }
    }

    if (manifestName !== undefined && manifestName !== id) {
      return emitError(
        `Refused setting trust for "${id}": manifest.json name "${manifestName}" does not match target plugin id "${id}".`,
        1,
        'manifest_name_mismatch',
      );
    }
    if (manifestName === undefined && bundleManifestId !== undefined && bundleManifestId !== id) {
      return emitError(
        `Refused setting trust for "${id}": goodvibes-bundle.json id "${bundleManifestId}" does not match target plugin id "${id}".`,
        1,
        'manifest_name_mismatch',
      );
    }

    let grantedBy: 'operator' | 'signed-manifest' = 'operator';
    let signatureFingerprint: string | undefined;
    let codeVerified: boolean | undefined;

    if (tier === 'trusted') {
      let signatureVerified = false;
      if (pubKeyFlag) {
        if (!pluginDir) {
          return emitError('Granting "trusted" with --pubkey also requires --dir <pluginDir>.', 2, 'usage_error');
        }
        if (manifestName !== id) {
          return emitError(
            `Refused granting "trusted" to "${id}": valid manifest.json with name "${id}" is required in "${pluginDir}" for signed-manifest trust.`,
            1,
            'manifest_name_mismatch',
          );
        }
        try {
          const pubPem = readRegularFileBounded(resolve(cwd, pubKeyFlag), MAX_KEY_FILE_BYTES);
          const sigRes = validatePluginSignature(pluginDir, pubPem, { requireCodeDigests: true });
          if (!sigRes.valid) {
            return emitError(
              `Refused granting "trusted" to "${id}": signature check failed (${sigRes.reason ?? 'invalid signature'}).`,
              1,
              'signature_invalid',
            );
          }
          signatureVerified = true;
          grantedBy = 'signed-manifest';
          signatureFingerprint = sigRes.signatureFingerprint;
          codeVerified = sigRes.codeVerified;
        } catch (err) {
          return emitError(
            `Refused granting "trusted" to "${id}": ${err instanceof Error ? err.message : String(err)}`,
            1,
            'signature_error',
          );
        }
      }
      if (!signatureVerified && !confirmYes) {
        return emitError(
          `Refused granting in-process "trusted" tier to "${id}" without signature verification (--dir <dir> --pubkey <ed25519.pub.pem>) or explicit --yes confirmation.`,
          2,
          'trust_confirmation_required',
        );
      }
    }

    try {
      const record = trustStore.setTrust(id, tier as PluginTrustTier, {
        pluginDir,
        ...(mainFile ? { mainFile } : {}),
        grantedBy,
        ...(signatureFingerprint ? { signatureFingerprint } : {}),
        ...(codeVerified !== undefined ? { codeVerified } : {}),
      });
      emit(
        { ok: true, record },
        `Set trust for "${sanitizeDisplayText(id)}" to "${tier}"${record.contentDigest ? ` (bound ${sanitizeDisplayText(record.contentDigest.slice(0, 19))})` : ''}.\n`,
      );
      return 0;
    } catch (err) {
      return emitError(`Failed to set trust: ${err instanceof Error ? err.message : String(err)}`, 1, 'trust_set_failed');
    }
  }

  return emitError(`Unknown plugin subcommand "${action}". Run "goodvibes plugin help" for usage.`, 2, 'usage_error');
}
