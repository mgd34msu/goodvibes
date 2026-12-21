import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { buildUstarTar } from '@goodvibes/tools-core';
import { runCli } from './cli.ts';
import { handlePluginSubcommand } from './plugin-command.ts';

const dirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function execPluginCli(argv: string[], cwd: string, dataDir: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli({
    argv,
    cwd,
    stdout: (s) => { stdout += s; },
    stderr: (s) => { stderr += s; },
    standaloneDaemonOptions: { dataDir, dbPath: ':memory:', writeDiscoveryFile: false },
  });
  return { code, stdout, stderr };
}

describe('CLI `goodvibes plugin` & `goodvibes plugin bundles`', () => {
  test('init, validate, sign, verify, trust, and bundles browse/install/list/uninstall lifecycle', async () => {
    const work = makeTmp('gv-cli-plug-');
    const dataDir = makeTmp('gv-cli-home-');

    // 1. plugin init & validate
    const initRes = await execPluginCli(['plugin', 'init', '--id', 'my-ext', '--kind', 'plugin', '--out', 'my-ext', '--json'], work, dataDir);
    expect(initRes.code).toBe(0);
    const valBundle = await execPluginCli(['plugin', 'validate', '--manifest', 'my-ext/goodvibes-bundle.json', '--json'], work, dataDir);
    expect(valBundle.code).toBe(0);
    const valPlug = await execPluginCli(['plugin', 'validate', '--manifest', 'my-ext/manifest.json', '--json'], work, dataDir);
    expect(valPlug.code).toBe(0);

    // 2. sign & verify
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(work, 'priv.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writeFileSync(join(work, 'pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }).toString());

    const signRes = await execPluginCli(['plugin', 'sign', '--dir', 'my-ext', '--key', 'priv.pem', '--json'], work, dataDir);
    expect(signRes.code).toBe(0);
    const verifyRes = await execPluginCli(['plugin', 'verify', '--dir', 'my-ext', '--pubkey', 'pub.pem', '--require-code-digests', '--json'], work, dataDir);
    expect(verifyRes.code).toBe(0);

    // 3. trust set & list
    const trustRes = await execPluginCli(['plugin', 'trust', 'my-ext', 'limited', '--dir', 'my-ext', '--json'], work, dataDir);
    expect(trustRes.code).toBe(0);
    const trustList = await execPluginCli(['plugin', 'trust', 'list', '--json'], work, dataDir);
    expect(trustList.code).toBe(0);
    expect(trustList.stdout).toContain('my-ext');

    // 4. bundles browse + install (preview without --yes, refuse bad pin, commit with --yes) + list + uninstall
    const tarBytes = buildUstarTar([
      {
        path: 'goodvibes-bundle.json',
        content: JSON.stringify({
          schemaVersion: 1,
          id: 'cli-bundle',
          name: 'CLI Bundle',
          version: '1.0.0',
          description: 'Bundle installed via CLI',
          kind: 'plugin',
          author: 'tester',
          capabilities: { runtime: ['register.panel'], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
      },
    ]);
    const sha = createHash('sha256').update(tarBytes).digest('hex');
    const tarFile = join(work, 'cli-bundle.tar');
    writeFileSync(tarFile, tarBytes);

    const indexFile = join(work, 'index.json');
    writeFileSync(
      indexFile,
      JSON.stringify({
        version: 1,
        bundles: [
          {
            id: 'cli-bundle',
            name: 'CLI Bundle',
            version: '1.0.0',
            kind: 'plugin',
            description: '\x1b[31mClean description\x1b[0m',
            source: { kind: 'file', location: tarFile, sha256: sha },
            capabilities: { runtime: ['register.panel'], toolCount: 0, hookCount: 0, configDomainCount: 0, channelCount: 0, highRisk: false },
          },
        ],
      }),
    );

    const browseRes = await execPluginCli(['plugin', 'bundles', 'browse', indexFile], work, dataDir);
    expect(browseRes.code).toBe(0);
    expect(browseRes.stdout).toContain('cli-bundle@1.0.0');
    expect(browseRes.stdout).not.toContain('\x1b[');

    // Missing/wrong --sha256 refused with exit 2
    const badPin = await execPluginCli(['plugin', 'bundles', 'install', tarFile, '--sha256', '0'.repeat(64), '--yes'], work, dataDir);
    expect(badPin.code).toBe(2);

    // Preview without --yes does not install
    const preview = await execPluginCli(['plugin', 'bundles', 'install', tarFile, '--sha256', sha, '--json'], work, dataDir);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout).preview).toBe(true);
    const listBefore = await execPluginCli(['plugin', 'bundles', 'list', '--json'], work, dataDir);
    expect(JSON.parse(listBefore.stdout).bundles.length).toBe(0);

    // Commit with --yes installs cleanly
    const install = await execPluginCli(['plugin', 'bundles', 'install', tarFile, '--sha256', sha, '--yes', '--json'], work, dataDir);
    expect(install.code).toBe(0);
    const listAfter = await execPluginCli(['plugin', 'bundles', 'list', '--json'], work, dataDir);
    expect(JSON.parse(listAfter.stdout).bundles.length).toBe(1);

    // Uninstall removes it
    const rmRes = await execPluginCli(['plugin', 'bundles', 'uninstall', 'cli-bundle', '--json'], work, dataDir);
    expect(rmRes.code).toBe(0);
    const listFinal = await execPluginCli(['plugin', 'bundles', 'list', '--json'], work, dataDir);
    expect(JSON.parse(listFinal.stdout).bundles.length).toBe(0);
  });

  test('F--2: plugin trust rejects manifest name mismatch across all tiers and requires matching manifest.json for signed-manifest trust', async () => {
    const work = makeTmp('gv-cli-trust-bind-');
    const dataDir = makeTmp('gv-cli-trust-bind-home-');

    // Initialize & sign plugin "alpha"
    const initAlpha = await execPluginCli(['plugin', 'init', '--id', 'alpha', '--kind', 'plugin', '--out', 'alpha', '--json'], work, dataDir);
    expect(initAlpha.code).toBe(0);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(work, 'priv.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writeFileSync(join(work, 'pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const signAlpha = await execPluginCli(['plugin', 'sign', '--dir', 'alpha', '--key', 'priv.pem', '--json'], work, dataDir);
    expect(signAlpha.code).toBe(0);

    // 1. Signed trust for "beta" pointing at signed "alpha" -> exit 1 + manifest_name_mismatch + ZERO trust record
    const mismatchSigned = await execPluginCli(
      ['plugin', 'trust', 'beta', 'trusted', '--dir', 'alpha', '--pubkey', 'pub.pem', '--json'],
      work,
      dataDir,
    );
    expect(mismatchSigned.code).toBe(1);
    expect(JSON.parse(mismatchSigned.stdout)).toMatchObject({ ok: false, code: 'manifest_name_mismatch' });

    // 2. Limited tier for "beta" pointing at "alpha" -> exit 1 + manifest_name_mismatch
    const mismatchLimited = await execPluginCli(
      ['plugin', 'trust', 'beta', 'limited', '--dir', 'alpha', '--json'],
      work,
      dataDir,
    );
    expect(mismatchLimited.code).toBe(1);
    expect(JSON.parse(mismatchLimited.stdout)).toMatchObject({ ok: false, code: 'manifest_name_mismatch' });

    // 3. Trusted --yes for "beta" pointing at "alpha" -> exit 1 + manifest_name_mismatch
    const mismatchYes = await execPluginCli(
      ['plugin', 'trust', 'beta', 'trusted', '--dir', 'alpha', '--yes', '--json'],
      work,
      dataDir,
    );
    expect(mismatchYes.code).toBe(1);
    expect(JSON.parse(mismatchYes.stdout)).toMatchObject({ ok: false, code: 'manifest_name_mismatch' });

    // 4. Missing manifest.json with --pubkey -> exit 1 + manifest_name_mismatch
    const emptyDir = join(work, 'no-manifest');
    mkdirSync(emptyDir, { recursive: true });
    const missingManifestSigned = await execPluginCli(
      ['plugin', 'trust', 'beta', 'trusted', '--dir', 'no-manifest', '--pubkey', 'pub.pem', '--json'],
      work,
      dataDir,
    );
    expect(missingManifestSigned.code).toBe(1);
    expect(JSON.parse(missingManifestSigned.stdout)).toMatchObject({ ok: false, code: 'manifest_name_mismatch' });

    // 5. Bundle-only directory (no manifest.json, goodvibes-bundle.json id="skill-alpha") for "beta" -> exit 1 + manifest_name_mismatch
    const initSkill = await execPluginCli(['plugin', 'init', '--id', 'skill-alpha', '--kind', 'skill', '--out', 'skill-alpha', '--json'], work, dataDir);
    expect(initSkill.code).toBe(0);
    const mismatchBundle = await execPluginCli(
      ['plugin', 'trust', 'beta', 'limited', '--dir', 'skill-alpha', '--json'],
      work,
      dataDir,
    );
    expect(mismatchBundle.code).toBe(1);
    expect(JSON.parse(mismatchBundle.stdout)).toMatchObject({ ok: false, code: 'manifest_name_mismatch' });

    // Confirm ZERO trust records were written across all rejected attempts
    const listBefore = await execPluginCli(['plugin', 'trust', 'list', '--json'], work, dataDir);
    expect(listBefore.code).toBe(0);
    expect(JSON.parse(listBefore.stdout).records).toEqual([]);

    // 6. Matching id "alpha" with valid signed manifest succeeds cleanly
    const matchedSigned = await execPluginCli(
      ['plugin', 'trust', 'alpha', 'trusted', '--dir', 'alpha', '--pubkey', 'pub.pem', '--json'],
      work,
      dataDir,
    );
    expect(matchedSigned.code).toBe(0);
    expect(JSON.parse(matchedSigned.stdout).record).toMatchObject({
      pluginName: 'alpha',
      tier: 'trusted',
      grantedBy: 'signed-manifest',
    });
  });

  test('F--1: boolean flags reject --flag=false and never confirm/commit or enable JSON/digests', async () => {
    const work = makeTmp('gv-cli-bool-');
    const dataDir = makeTmp('gv-cli-bool-home-');

    const tarBytes = buildUstarTar([
      {
        path: 'goodvibes-bundle.json',
        content: JSON.stringify({
          schemaVersion: 1,
          id: 'bool-bundle',
          name: 'Bool Bundle',
          version: '1.0.0',
          description: 'Bundle for boolean flag test',
          kind: 'plugin',
          author: 'tester',
          capabilities: { runtime: ['register.panel'], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
      },
    ]);
    const sha = createHash('sha256').update(tarBytes).digest('hex');
    const tarFile = join(work, 'bool-bundle.tar');
    writeFileSync(tarFile, tarBytes);

    // 1. `--yes=false` and `-y=false` on `bundles install` exit 2 and NEVER install
    const yesFalseInstall = await execPluginCli(
      ['plugin', 'bundles', 'install', tarFile, '--sha256', sha, '--yes=false', '--json'],
      work,
      dataDir,
    );
    expect(yesFalseInstall.code).toBe(2);
    expect(JSON.parse(yesFalseInstall.stdout)).toMatchObject({ ok: false, code: 'usage_error' });

    const shortYesFalseInstall = await execPluginCli(
      ['plugin', 'bundles', 'install', tarFile, '--sha256', sha, '-y=false', '--json'],
      work,
      dataDir,
    );
    expect(shortYesFalseInstall.code).toBe(2);
    expect(JSON.parse(shortYesFalseInstall.stdout)).toMatchObject({ ok: false, code: 'usage_error' });

    const installedAfter = await execPluginCli(['plugin', 'bundles', 'list', '--json'], work, dataDir);
    expect(JSON.parse(installedAfter.stdout).bundles).toEqual([]);

    // 2. `--yes=false` and `--confirm-unsigned=false` on `plugin trust <id> trusted` exit 2 and NEVER commit
    const trustYesFalse = await execPluginCli(
      ['plugin', 'trust', 'bool-plug', 'trusted', '--yes=false', '--json'],
      work,
      dataDir,
    );
    expect(trustYesFalse.code).toBe(2);
    expect(JSON.parse(trustYesFalse.stdout)).toMatchObject({ ok: false, code: 'usage_error' });

    const trustConfirmFalse = await execPluginCli(
      ['plugin', 'trust', 'bool-plug', 'trusted', '--confirm-unsigned=false', '--json'],
      work,
      dataDir,
    );
    expect(trustConfirmFalse.code).toBe(2);
    expect(JSON.parse(trustConfirmFalse.stdout)).toMatchObject({ ok: false, code: 'usage_error' });

    const trustListAfter = await execPluginCli(['plugin', 'trust', 'list', '--json'], work, dataDir);
    expect(JSON.parse(trustListAfter.stdout).records).toEqual([]);

    // 3. `--require-code-digests=false` on `plugin verify` exits 2 (never evaluates to true)
    const initPlug = await execPluginCli(['plugin', 'init', '--id', 'bool-plug', '--kind', 'plugin', '--out', 'bool-plug', '--json'], work, dataDir);
    expect(initPlug.code).toBe(0);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(work, 'priv.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writeFileSync(join(work, 'pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }).toString());
    expect((await execPluginCli(['plugin', 'sign', '--dir', 'bool-plug', '--key', 'priv.pem', '--json'], work, dataDir)).code).toBe(0);

    const verifyFalse = await execPluginCli(
      ['plugin', 'verify', '--dir', 'bool-plug', '--pubkey', 'pub.pem', '--require-code-digests=false', '--json'],
      work,
      dataDir,
    );
    expect(verifyFalse.code).toBe(2);
    expect(JSON.parse(verifyFalse.stdout)).toMatchObject({ ok: false, code: 'usage_error' });

    // 4. `--json=false` rejected via BOTH `runCli` and direct `handlePluginSubcommand` (never turns JSON on)
    const jsonFalseCli = await execPluginCli(['plugin', 'bundles', 'list', '--json=false'], work, dataDir);
    expect(jsonFalseCli.code).toBe(2);
    expect(jsonFalseCli.stdout.trim()).toBe('');
    expect(jsonFalseCli.stderr).toContain('--json');

    let directOut = '';
    let directErr = '';
    const jsonFalseDirect = await handlePluginSubcommand({
      subArgs: ['bundles', 'list', '--json=false'],
      cwd: work,
      dataDir,
      output: 'text',
      out: (s) => { directOut += s; },
      errOut: (s) => { directErr += s; },
    });
    expect(jsonFalseDirect).toBe(2);
    expect(directOut.trim()).toBe('');
    expect(directErr).toContain('--json');

    // 5. Forbidden flags still reject `=false` / `=value` forms via `hasAnyFlagForm`
    const allowLocalFalse = await execPluginCli(
      ['plugin', 'bundles', 'install', tarFile, '--sha256', sha, '--allow-localhost=false', '--json'],
      work,
      dataDir,
    );
    expect(allowLocalFalse.code).toBe(2);
    expect(JSON.parse(allowLocalFalse.stdout)).toMatchObject({ ok: false, code: 'security_refusal' });

    const trustTierForm = await execPluginCli(
      ['plugin', 'bundles', 'install', tarFile, '--sha256', sha, '--trust-tier=untrusted', '--json'],
      work,
      dataDir,
    );
    expect(trustTierForm.code).toBe(2);
    expect(JSON.parse(trustTierForm.stdout)).toMatchObject({ ok: false, code: 'security_refusal' });
  });

  test('plugin bundles browse resolves public DNS and uses IP-pinned request (no TOCTOU / no redirects)', async () => {
    const work = makeTmp('gv-cli-browse-pin-');
    const dataDir = makeTmp('gv-cli-browse-pin-home-');

    const catalogPayload = JSON.stringify({
      version: 1,
      bundles: [
        {
          id: 'pinned-bundle',
          name: 'Pinned Bundle',
          version: '1.2.3',
          kind: 'plugin',
          description: 'Fetched over pinned socket',
          source: { kind: 'url', location: 'https://catalog.example.test/pinned.tar', sha256: 'a'.repeat(64) },
          capabilities: { runtime: ['register.panel'], toolCount: 0, hookCount: 0, configDomainCount: 0, channelCount: 0, highRisk: false },
        },
      ],
    });

    // 1. Public DNS IP is passed directly into `pinnedRequestImpl`
    const pinnedCalls: Array<{ url: string; addresses: readonly string[]; method: string | undefined }> = [];
    let out1 = '';
    let err1 = '';
    const okCode = await handlePluginSubcommand({
      subArgs: ['bundles', 'browse', 'https://catalog.example.test/index.json', '--json'],
      cwd: work,
      dataDir,
      output: 'json',
      out: (s) => { out1 += s; },
      errOut: (s) => { err1 += s; },
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      pinnedRequestImpl: async (url, addresses, init) => {
        pinnedCalls.push({ url: url.toString(), addresses, method: init?.method });
        return new Response(catalogPayload, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    expect(okCode).toBe(0);
    expect(err1).toBe('');
    expect(pinnedCalls).toEqual([
      { url: 'https://catalog.example.test/index.json', addresses: ['93.184.216.34'], method: 'GET' },
    ]);
    expect(JSON.parse(out1).index.bundles[0].id).toBe('pinned-bundle');

    // 2. DNS rebinding to loopback/IMDS fails closed BEFORE any request is sent
    let rebindCalls = 0;
    let out2 = '';
    const rebindCode = await handlePluginSubcommand({
      subArgs: ['bundles', 'browse', 'https://rebind.example.test/index.json', '--json'],
      cwd: work,
      dataDir,
      output: 'json',
      out: (s) => { out2 += s; },
      errOut: () => {},
      dnsLookupFn: async () => [{ address: '169.254.169.254' }],
      pinnedRequestImpl: async () => {
        rebindCalls += 1;
        return new Response(catalogPayload, { status: 200 });
      },
    });
    expect(rebindCode).toBe(1);
    expect(rebindCalls).toBe(0);
    expect(JSON.parse(out2).error).toContain('restricted IP');

    // 3. Redirects (3xx) from pinned response are refused
    let out3 = '';
    const redirCode = await handlePluginSubcommand({
      subArgs: ['bundles', 'browse', 'https://catalog.example.test/redirect.json', '--json'],
      cwd: work,
      dataDir,
      output: 'json',
      out: (s) => { out3 += s; },
      errOut: () => {},
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      pinnedRequestImpl: async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
    });
    expect(redirCode).toBe(1);
    expect(JSON.parse(out3).error).toContain('redirects are not allowed');

    // 4. Custom `fetchImpl` injection continues to work cleanly for unit tests
    let out4 = '';
    const customFetchCode = await handlePluginSubcommand({
      subArgs: ['bundles', 'browse', 'https://catalog.example.test/custom.json', '--json'],
      cwd: work,
      dataDir,
      output: 'json',
      out: (s) => { out4 += s; },
      errOut: () => {},
      fetchImpl: (async () => new Response(catalogPayload, { status: 200 })) as unknown as typeof fetch,
    });
    expect(customFetchCode).toBe(0);
    expect(JSON.parse(out4).index.bundles[0].id).toBe('pinned-bundle');
  });

  test('bundle uninstall revokes matching trust-store record so re-install starts untrusted', async () => {
    const work = makeTmp('gv-cli-uninstall-trust-');
    const dataDir = makeTmp('gv-cli-uninstall-trust-home-');

    const tarBytes = buildUstarTar([
      {
        path: 'goodvibes-bundle.json',
        content: JSON.stringify({
          schemaVersion: 1,
          id: 'revoke-me',
          name: 'Revoke Me',
          version: '1.0.0',
          description: 'Bundle for uninstall trust revocation test',
          kind: 'skill',
          author: 'tester',
          capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
      },
      {
        path: 'SKILL.md',
        content: '# Revoke Me\n',
      },
    ]);
    const sha = createHash('sha256').update(tarBytes).digest('hex');
    const tarFile = join(work, 'revoke-me.tar');
    writeFileSync(tarFile, tarBytes);

    const installed = await execPluginCli(
      ['plugin', 'bundles', 'install', tarFile, '--sha256', sha, '--yes', '--json'],
      work,
      dataDir,
    );
    expect(installed.code).toBe(0);

    const bundleDir = join(dataDir, 'ecosystem', 'bundles', 'skill-revoke-me');
    const trusted = await execPluginCli(
      ['plugin', 'trust', 'revoke-me', 'limited', '--dir', bundleDir, '--json'],
      work,
      dataDir,
    );
    expect(trusted.code).toBe(0);

    const listBefore = await execPluginCli(['plugin', 'trust', 'list', '--json'], work, dataDir);
    expect(JSON.parse(listBefore.stdout).records).toHaveLength(1);

    const uninstalled = await execPluginCli(
      ['plugin', 'bundles', 'uninstall', 'revoke-me', '--json'],
      work,
      dataDir,
    );
    expect(uninstalled.code).toBe(0);

    const listAfter = await execPluginCli(['plugin', 'trust', 'list', '--json'], work, dataDir);
    expect(JSON.parse(listAfter.stdout).records).toEqual([]);
  });

  test('bundle install and trust evaluate managed policy plugins.allowed with kind-qualified ${kind}:${id}', async () => {
    const work = makeTmp('gv-cli-policy-kind-');
    const dataDir = makeTmp('gv-cli-policy-kind-home-');

    const tarBytes = buildUstarTar([
      {
        path: 'goodvibes-bundle.json',
        content: JSON.stringify({
          schemaVersion: 1,
          id: 'qualified-skill',
          name: 'Qualified Skill',
          version: '1.0.0',
          description: 'Skill bundle tested against kind-qualified enterprise allowlist',
          kind: 'skill',
          author: 'tester',
          capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
      },
      {
        path: 'SKILL.md',
        content: '# Qualified Skill\n',
      },
    ]);
    const sha = createHash('sha256').update(tarBytes).digest('hex');
    const tarFile = join(work, 'qualified-skill.tar');
    writeFileSync(tarFile, tarBytes);

    // 1. Allowlist with wrong kind ("plugin:qualified-skill") MUST reject installing the "skill" bundle
    let wrongKindOut = '';
    const wrongKindCode = await handlePluginSubcommand({
      subArgs: ['bundles', 'install', tarFile, '--sha256', sha, '--yes', '--json'],
      cwd: work,
      dataDir,
      output: 'json',
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Acme Corp',
        lockedSettings: { 'plugins.allowed': ['plugin:qualified-skill'] },
      },
      out: (s) => { wrongKindOut += s; },
      errOut: () => {},
    });
    expect(wrongKindCode).toBe(1);
    expect(JSON.parse(wrongKindOut).code).toBe('managed_policy_refusal');

    // 2. Allowlist with exact qualified "${kind}:${id}" ("skill:qualified-skill") MUST permit install and trust
    let okInstallOut = '';
    const okInstallCode = await handlePluginSubcommand({
      subArgs: ['bundles', 'install', tarFile, '--sha256', sha, '--yes', '--json'],
      cwd: work,
      dataDir,
      output: 'json',
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Acme Corp',
        lockedSettings: { 'plugins.allowed': ['skill:qualified-skill'] },
      },
      out: (s) => { okInstallOut += s; },
      errOut: () => {},
    });
    expect(okInstallCode).toBe(0);
    expect(JSON.parse(okInstallOut).installed).toBe(true);

    const bundleDir = join(dataDir, 'ecosystem', 'bundles', 'skill-qualified-skill');
    let okTrustOut = '';
    const okTrustCode = await handlePluginSubcommand({
      subArgs: ['trust', 'qualified-skill', 'limited', '--dir', bundleDir, '--json'],
      cwd: work,
      dataDir,
      output: 'json',
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Acme Corp',
        lockedSettings: { 'plugins.allowed': ['skill:qualified-skill'] },
      },
      out: (s) => { okTrustOut += s; },
      errOut: () => {},
    });
    expect(okTrustCode).toBe(0);
    expect(JSON.parse(okTrustOut).ok).toBe(true);
  });
});
