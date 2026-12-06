#!/usr/bin/env bun
/**
 * plugin-bundle.ts, capability-bundle & plugin Ed25519 signing CLI
 * (init / validate / sign / verify).
 *
 * Backed entirely by the exported library functions in
 * packages/engine/platform/src/platform/runtime/ecosystem/* and
 * packages/engine/platform/src/platform/runtime/plugins/*, so the CLI
 * is a thin argv front-end and every behavior it exposes is also callable
 * programmatically.
 *
 * Usage:
 *   bun packages/engine/scripts/plugin-bundle.ts init --id my-bundle [--kind plugin] [--out bundle.json]
 *   bun packages/engine/scripts/plugin-bundle.ts validate --manifest bundle.json
 *   bun packages/engine/scripts/plugin-bundle.ts validate --index marketplace.json
 *   bun packages/engine/scripts/plugin-bundle.ts sign --dir <plugin-dir> --key <ed25519-private.pem> [--manifest manifest.json]
 *   bun packages/engine/scripts/plugin-bundle.ts verify --dir <plugin-dir> --pubkey <ed25519-public.pem> [--manifest manifest.json] [--require-code-digests]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  scaffoldCapabilityBundleManifest,
  validateCapabilityBundleManifest,
  summarizeBundleCapabilities,
  type CapabilityBundleManifest,
} from '../platform/src/platform/runtime/ecosystem/bundle-manifest.ts';
import { parseMarketplaceIndex } from '../platform/src/platform/runtime/ecosystem/marketplace-index.ts';
import {
  signPluginManifest,
  validatePluginSignature,
  type SignablePluginManifest,
} from '../platform/src/platform/runtime/plugins/trust.ts';

function flag(args: string[], name: string): string | undefined {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function fail(message: string): never {
  console.error(`[plugin-bundle] ${message}`);
  process.exit(1);
}

function runInit(args: string[]): void {
  const id = flag(args, 'id');
  if (!id) fail('init requires --id <bundle-id>');
  const kind = (flag(args, 'kind') ?? 'plugin') as CapabilityBundleManifest['kind'];
  if (!['plugin', 'skill', 'hook-pack', 'policy-pack'].includes(kind)) {
    fail(`init: unknown --kind '${kind}'`);
  }
  const out = flag(args, 'out') ?? 'bundle.json';
  const manifest = scaffoldCapabilityBundleManifest(id as string, kind);
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  console.log(`[plugin-bundle] wrote ${kind} manifest scaffold: ${out}`);
}

function runValidate(args: string[]): void {
  const manifestPath = flag(args, 'manifest');
  const indexPath = flag(args, 'index');
  if (!manifestPath && !indexPath) fail('validate requires --manifest <path> or --index <path>');

  let failed = false;

  if (manifestPath) {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    const result = validateCapabilityBundleManifest(parsed);
    if (!result.ok) {
      failed = true;
      console.error(`[plugin-bundle] manifest INVALID (${manifestPath}):`);
      for (const err of result.errors) console.error(`  - ${err}`);
    } else {
      const s = summarizeBundleCapabilities(result.manifest);
      console.log(
        `[plugin-bundle] manifest OK: ${result.manifest.id}@${result.manifest.version} ` +
          `(${result.manifest.kind}), runtime[${s.runtime.join(', ') || 'none'}], ` +
          `tools:${s.toolCount} hooks:${s.hookCount} config:${s.configDomainCount} ` +
          `channels:${s.channelCount}${s.highRisk ? ', HIGH-RISK' : ''}`,
      );
    }
  }

  if (indexPath) {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf-8'));
    const result = parseMarketplaceIndex(parsed);
    if (!result.ok) {
      failed = true;
      console.error(`[plugin-bundle] marketplace index INVALID (${indexPath}):`);
      for (const err of result.errors) console.error(`  - ${err}`);
    } else {
      console.log(`[plugin-bundle] marketplace index OK: ${result.index.bundles.length} pinned bundle(s)`);
    }
  }

  if (failed) process.exit(1);
}

function runSign(args: string[]): void {
  const pluginDir = flag(args, 'dir');
  const keyPath = flag(args, 'key');
  if (!pluginDir || !keyPath) {
    fail('sign requires --dir <plugin-dir> and --key <ed25519-private.pem>');
  }
  const manifestPath = flag(args, 'manifest') ?? join(pluginDir, 'manifest.json');
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as SignablePluginManifest;
  const privateKeyPem = readFileSync(keyPath, 'utf-8');
  const signed = signPluginManifest(parsed, privateKeyPem, { pluginDir });
  writeFileSync(manifestPath, `${JSON.stringify(signed, null, 2)}\n`, 'utf-8');
  const digestCount = signed.codeDigests ? Object.keys(signed.codeDigests).length : 0;
  console.log(
    `[plugin-bundle] signed ${signed.name}@${signed.version} (${digestCount} code file(s), fingerprint=${signed.signature.slice(0, 16)})`,
  );
}

function runVerify(args: string[]): void {
  const pluginDir = flag(args, 'dir');
  const pubkeyPath = flag(args, 'pubkey');
  if (!pluginDir || !pubkeyPath) {
    fail('verify requires --dir <plugin-dir> and --pubkey <ed25519-public.pem>');
  }
  const manifestPath = flag(args, 'manifest') ?? join(pluginDir, 'manifest.json');
  const requireCodeDigests = args.includes('--require-code-digests');
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as SignablePluginManifest;
  const publicKeyPem = readFileSync(pubkeyPath, 'utf-8');
  const result = validatePluginSignature(parsed, publicKeyPem, {
    pluginDir,
    requireCodeDigests,
  });
  if (!result.valid) {
    fail(`signature INVALID (${manifestPath}): ${result.reason ?? 'unknown reason'}`);
  }
  console.log(
    `[plugin-bundle] signature OK: ${parsed.name}@${parsed.version} `
      + `(fingerprint=${result.fingerprint ?? ''}, codeVerified=${String(result.codeVerified ?? false)})`,
  );
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case 'init':
    runInit(rest);
    break;
  case 'validate':
    runValidate(rest);
    break;
  case 'sign':
    runSign(rest);
    break;
  case 'verify':
    runVerify(rest);
    break;
  default:
    fail(`unknown command '${command ?? ''}', use 'init', 'validate', 'sign', or 'verify'`);
}
