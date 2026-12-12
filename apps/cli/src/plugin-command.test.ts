import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { buildUstarTar } from '@goodvibes/tools-core';
import { runCli } from './cli.ts';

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
});
