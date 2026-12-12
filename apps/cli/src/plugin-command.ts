import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  assertSafePublicHttpUrlResolved,
  assertSafeServiceBaseUrlResolved,
  readBoundedTextStream,
} from '@goodvibes/sandbox';
import {
  type BundleKind,
  type BundleManifestV1,
  BundlePinRefusal,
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
  sanitizeDisplayText,
  signPluginManifest,
  uninstallBundle,
  unpackBundleArchive,
  validateBundleManifest,
  validatePluginManifest,
  validatePluginSignature,
} from '@goodvibes/tools-core';

const MARKETPLACE_FETCH_TIMEOUT_MS = 30_000;

function readFlag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === name) return args[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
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
 * Runs directly against `~/.goodvibes/next/` (never requires a running daemon and never touches v3 `~/.goodvibes/`).
 */
export async function handlePluginSubcommand(input: {
  readonly subArgs: readonly string[];
  readonly cwd: string;
  readonly dataDir: string;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number> {
  const { subArgs, cwd, dataDir, output, out, errOut } = input;
  const ecosystemDir = join(dataDir, 'ecosystem');
  const trustStore = new PluginTrustStore(join(dataDir, 'plugin-trust.json'));
  const emit = (val: unknown, textFallback: string): void => {
    if (output === 'json' || output === 'stream-json') {
      out(`${JSON.stringify(val, null, 2)}\n`);
    } else {
      out(textFallback);
    }
  };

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
        '  goodvibes plugin validate --manifest <path> | --index <path>',
        '  goodvibes plugin sign --dir <dir> --key <ed25519.pem>',
        '  goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]',
        '  goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>]',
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
          : `${installed.map((b) => `${b.id}@${b.version} (${b.kind}) sha256=${b.sha256.slice(0, 12)} tier=${b.trustTier}${b.quarantined ? ' [QUARANTINED]' : ''}`).join('\n')}\n`;
      emit({ ok: true, bundles: installed }, lines);
      return 0;
    }

    if (sub === 'uninstall' || sub === 'remove') {
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const id = pos[0]?.trim();
      if (!id) {
        errOut('Usage: goodvibes plugin bundles uninstall <id>\n');
        return 2;
      }
      const removed = uninstallBundle(ecosystemDir, id);
      if (!removed) {
        errOut(`Bundle "${id}" is not installed.\n`);
        return 1;
      }
      emit({ ok: true, removed: id }, `Uninstalled bundle "${id}".\n`);
      return 0;
    }

    if (sub === 'browse') {
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const target = pos[0]?.trim();
      if (!target) {
        errOut('Usage: goodvibes plugin bundles browse <index-url-or-file>\n');
        return 2;
      }
      const allowLocalhost = hasFlag(subRest, '--allow-localhost');
      let rawText: string;
      try {
        if (/^https?:\/\//i.test(target)) {
          const safeUrl = allowLocalhost
            ? await assertSafeServiceBaseUrlResolved(target, 'marketplace index URL', { allowQuery: true })
            : (await assertSafePublicHttpUrlResolved(target)).toString();
          const resp = await fetch(safeUrl, {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS),
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const bounded = await readBoundedTextStream(resp, MAX_MARKETPLACE_INDEX_BYTES);
          if (bounded.truncated) throw new Error(`Marketplace index exceeded ${MAX_MARKETPLACE_INDEX_BYTES} byte limit`);
          rawText = bounded.text;
        } else {
          const abs = resolve(cwd, target);
          const st = statSync(abs);
          if (st.size > MAX_MARKETPLACE_INDEX_BYTES) {
            throw new Error(`Marketplace index exceeded ${MAX_MARKETPLACE_INDEX_BYTES} byte limit`);
          }
          rawText = readFileSync(abs, 'utf8');
        }
        const index = parseMarketplaceIndex(JSON.parse(rawText));
        const lines =
          index.bundles.length === 0
            ? 'Marketplace index contains 0 bundles.\n'
            : `${index.bundles
                .map(
                  (b) =>
                    `${sanitizeDisplayText(b.id)}@${sanitizeDisplayText(b.version)} (${b.kind})${b.capabilities.highRisk ? ' [HIGH-RISK]' : ''} sha256=${b.source.sha256.slice(0, 12)} — ${sanitizeDisplayText(b.description)}`,
                )
                .join('\n')}\n`;
        emit({ ok: true, index }, lines);
        return 0;
      } catch (err) {
        errOut(`Failed to browse marketplace index: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }

    if (sub === 'install') {
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const refLoc = pos[0]?.trim();
      const sha256 = readFlag(subRest, '--sha256')?.trim() ?? '';
      const gitRef = readFlag(subRest, '--ref')?.trim();
      const confirmYes = hasFlag(subRest, '--yes') || hasFlag(subRest, '-y');
      const allowLocalhost = hasFlag(subRest, '--allow-localhost');
      const rawTier = (readFlag(subRest, '--trust-tier') ?? 'untrusted').toLowerCase();
      if (!refLoc) {
        errOut('Usage: goodvibes plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]\n');
        return 2;
      }
      if (rawTier !== 'untrusted' && rawTier !== 'limited' && rawTier !== 'trusted') {
        errOut(`Invalid --trust-tier "${rawTier}" (expected untrusted|limited|trusted).\n`);
        return 2;
      }
      const trustTier = rawTier as PluginTrustTier;
      const source: PinnedBundleSource = gitRef
        ? { kind: 'git', location: refLoc, sha256, ref: gitRef }
        : /^https?:\/\//i.test(refLoc)
          ? { kind: 'url', location: refLoc, sha256 }
          : { kind: 'file', location: resolve(cwd, refLoc), sha256 };

      try {
        const verified = await fetchAndVerifyBundle(source, { allowLocalhostUrl: allowLocalhost, cwd });
        const unpacked = unpackBundleArchive(verified.bytes);
        const plan = planBundleActivation(unpacked.manifest, { trustTier });

        if (!confirmYes) {
          const previewText = [
            `Bundle preview: ${sanitizeDisplayText(plan.manifest.id)}@${sanitizeDisplayText(plan.manifest.version)} (${plan.manifest.kind})`,
            `  SHA-256 verified: ${verified.sha256}`,
            `  Trust tier: ${plan.trustTier}`,
            `  Active runtime caps: ${plan.activeCapabilities.runtime.join(', ') || '(none)'}`,
            plan.quarantine.required
              ? `  QUARANTINE REQUIRED: withheld [${plan.quarantine.revokedCapabilities.join(', ')}] — ${plan.quarantine.reason}`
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
        const text = `Installed bundle "${receipt.id}@${receipt.version}" to ${receipt.installDir}${receipt.quarantined ? ' [QUARANTINED]' : ''}.\n`;
        emit({ ok: true, installed: true, receipt }, text);
        return 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errOut(`${err instanceof BundlePinRefusal ? 'Pin refusal' : 'Install failed'}: ${msg}\n`);
        return err instanceof BundlePinRefusal ? 2 : 1;
      }
    }

    errOut(`Unknown plugin bundles subcommand "${sub}" (expected browse|install|list|uninstall)\n`);
    return 2;
  }

  if (action === 'init') {
    const id = readFlag(rest, '--id')?.trim() ?? '';
    const kindRaw = (readFlag(rest, '--kind') ?? 'plugin').trim();
    const outDir = resolve(cwd, readFlag(rest, '--out') ?? id);
    if (!PLUGIN_NAME_RE.test(id)) {
      errOut('Usage: goodvibes plugin init --id <id> [--kind plugin|skill|hook-pack|policy-pack] [--out <dir>]\n');
      return 2;
    }
    if (!['plugin', 'skill', 'hook-pack', 'policy-pack'].includes(kindRaw)) {
      errOut(`Invalid --kind "${kindRaw}"\n`);
      return 2;
    }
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
    emit({ ok: true, id, kind: kindRaw, dir: outDir }, `Initialized ${kindRaw} "${id}" in ${outDir}\n`);
    return 0;
  }

  if (action === 'validate') {
    const manifestPath = readFlag(rest, '--manifest');
    const indexPath = readFlag(rest, '--index');
    if (!manifestPath && !indexPath) {
      errOut('Usage: goodvibes plugin validate --manifest <path> | --index <path>\n');
      return 2;
    }
    try {
      if (indexPath) {
        const raw = JSON.parse(readFileSync(resolve(cwd, indexPath), 'utf8'));
        const parsed = parseMarketplaceIndex(raw);
        emit({ ok: true, kind: 'index', bundleCount: parsed.bundles.length }, `Valid marketplace index (${parsed.bundles.length} bundles).\n`);
        return 0;
      }
      const abs = resolve(cwd, manifestPath!);
      const raw = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
      if (raw && typeof raw === 'object' && 'schemaVersion' in raw) {
        const res = validateBundleManifest(raw);
        if (!res.ok) {
          errOut(`Invalid bundle manifest:\n${res.errors.map((e) => `  - ${e}`).join('\n')}\n`);
          return 1;
        }
        emit({ ok: true, kind: 'bundle-manifest', manifest: res.manifest }, `Valid bundle manifest "${res.manifest.id}@${res.manifest.version}".\n`);
        return 0;
      }
      const res = validatePluginManifest(raw);
      if (!res.ok) {
        errOut(`Invalid plugin manifest:\n${res.errors.map((e) => `  - ${e}`).join('\n')}\n`);
        return 1;
      }
      emit({ ok: true, kind: 'plugin-manifest', manifest: res.manifest }, `Valid plugin manifest "${res.manifest.name}@${res.manifest.version}".\n`);
      return 0;
    } catch (err) {
      errOut(`Validation failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (action === 'sign') {
    const dir = readFlag(rest, '--dir');
    const keyPath = readFlag(rest, '--key');
    if (!dir || !keyPath) {
      errOut('Usage: goodvibes plugin sign --dir <dir> --key <ed25519.pem>\n');
      return 2;
    }
    try {
      const privateKeyPem = readFileSync(resolve(cwd, keyPath), 'utf8');
      const res = signPluginManifest(resolve(cwd, dir), privateKeyPem);
      emit(
        { ok: true, name: res.manifest.name, aggregateDigest: res.aggregateDigest, codeDigestCount: Object.keys(res.manifest.codeDigests ?? {}).length },
        `Signed plugin "${res.manifest.name}" (${Object.keys(res.manifest.codeDigests ?? {}).length} files hashed, digest=${res.aggregateDigest.slice(0, 19)}).\n`,
      );
      return 0;
    } catch (err) {
      errOut(`Signing failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (action === 'verify') {
    const dir = readFlag(rest, '--dir');
    const pubKeyPath = readFlag(rest, '--pubkey');
    const requireCodeDigests = hasFlag(rest, '--require-code-digests');
    if (!dir || !pubKeyPath) {
      errOut('Usage: goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]\n');
      return 2;
    }
    try {
      const pubPem = readFileSync(resolve(cwd, pubKeyPath), 'utf8');
      const res = validatePluginSignature(resolve(cwd, dir), pubPem, { requireCodeDigests });
      if (!res.valid) {
        emit({ ok: false, verification: res }, `Verification failed: ${res.reason}\n`);
        return 1;
      }
      emit({ ok: true, verification: res }, `Verified Ed25519 signature (codeVerified=${res.codeVerified}).\n`);
      return 0;
    } catch (err) {
      errOut(`Verification error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (action === 'trust') {
    const pos = positionalArgs(rest, VALUE_FLAGS);
    if (pos[0] === 'list' || pos.length === 0) {
      const records = trustStore.list();
      const lines =
        records.length === 0
          ? 'No plugin trust records stored.\n'
          : `${records.map((r) => `${r.pluginName}: ${r.tier} (${r.grantedBy}${r.boundDir ? `, dir=${r.boundDir}` : ''})`).join('\n')}\n`;
      emit({ ok: true, records }, lines);
      return 0;
    }
    if (pos[0] === 'revoke' && pos[1]) {
      const removed = trustStore.revoke(pos[1]);
      if (!removed) {
        errOut(`No trust record for "${pos[1]}".\n`);
        return 1;
      }
      emit({ ok: true, revoked: pos[1] }, `Revoked trust for "${pos[1]}".\n`);
      return 0;
    }
    const id = pos[0]?.trim() ?? '';
    const tier = pos[1]?.trim().toLowerCase() ?? '';
    if (!id || (tier !== 'untrusted' && tier !== 'limited' && tier !== 'trusted')) {
      errOut('Usage: goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>]\n');
      return 2;
    }
    const dirFlag = readFlag(rest, '--dir');
    const pluginDir = dirFlag ? resolve(cwd, dirFlag) : undefined;
    if (pluginDir && !existsSync(pluginDir)) {
      errOut(`Plugin directory does not exist: ${pluginDir}\n`);
      return 1;
    }
    const record = trustStore.setTrust(id, tier as PluginTrustTier, { pluginDir, grantedBy: 'operator' });
    emit({ ok: true, record }, `Set trust for "${id}" to "${tier}"${record.contentDigest ? ` (bound ${record.contentDigest.slice(0, 19)})` : ''}.\n`);
    return 0;
  }

  errOut(`Unknown plugin subcommand "${action}". Run "goodvibes plugin help" for usage.\n`);
  return 2;
}
