// Proves: Uninstalling the released programs removes the programs only; the owner's memory and every directory beside the programs stay.
// Red when: Uninstall removes ~/.goodvibes data or any directory in the install directory (browser driver, WebUI versions, owner-made directories), or leaves the programs or a claim behind.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
let root: string, install: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'installer-preserved-uninstall-')); install = join(root, 'install'); mkdirSync(install);
  for (const name of ['goodvibes', 'goodvibes-daemon', 'goodvibes-agent']) writeFileSync(join(install, name), 'Original product program');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function run(serviceHook = ':', setup = '', rcHook = ':') {
  return spawnSync('sh', ['-c', `set -eu
    . "$FIXTURE_INSTALLER"
    os_tag=linux; arch_tag=x64; VEC_OS=linux; VEC_SUFFIX=so; PLATFORM_SUFFIX=linux-x64
    uninstall_services_and_processes() { ${serviceHook}; }
    uninstall_shell_rc_path_line() { ${rcHook}; }
    ${setup}
    run_uninstall
  `], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, HOME: root, GOODVIBES_INSTALL_SH_LIB: '1', GOODVIBES_INSTALL_DIR: install,
    FIXTURE_INSTALLER: resolve(import.meta.dir, 'install.sh'), FIXTURE_ROOT: root,
  } });
}

test('program removal retains custom browser, WebUI, rollback and failed publication trees and user memory', () => {
  for (const directory of ['playwright-core', 'playwright-core.previous', 'playwright-core.incoming', 'webui/3.1.2', 'webui/custom', '.goodvibes-directory-install.owner']) {
    mkdirSync(join(install, directory), { recursive: true }); writeFileSync(join(install, directory, 'owner.txt'), 'Keep these original custom bytes');
  }
  // Incoming program files are transaction evidence; this is a directory
  // support tree, which is preserved rather than interpreted as program work.
  mkdirSync(join(root, '.goodvibes')); writeFileSync(join(root, '.goodvibes', 'owner-memory'), 'Retained user memory');
  const result = run(); expect(result.status, result.stderr).toBe(0);
  for (const name of ['goodvibes', 'goodvibes-daemon', 'goodvibes-agent']) expect(existsSync(join(install, name))).toBe(false);
  for (const directory of ['playwright-core', 'playwright-core.previous', 'playwright-core.incoming', 'webui/3.1.2', 'webui/custom', '.goodvibes-directory-install.owner']) {
    expect(readFileSync(join(install, directory, 'owner.txt'), 'utf8')).toBe('Keep these original custom bytes');
  }
  expect(readFileSync(join(root, '.goodvibes', 'owner-memory'), 'utf8')).toBe('Retained user memory');
  expect(readdirSync(install).some(name => name.endsWith('.update-transaction'))).toBe(false);
});

test('uninstall.sh rejects path/query/fragment injection in GOODVIBES_VERSION and only accepts exact vX.Y.Z tags', () => {
  const standalone = join(root, 'standalone-uninstall.sh');
  const fakeBin = join(root, 'fake-bin');
  const curlLog = join(root, 'curl-urls.log');
  mkdirSync(fakeBin, { recursive: true });
  copyFileSync(resolve(import.meta.dir, 'uninstall.sh'), standalone);
  writeFileSync(join(fakeBin, 'curl'), `#!/bin/sh
set -eu
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    https://*) url=$1; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "$CURL_LOG"
printf '#!/bin/sh\\nexit 0\\n' > "$out"
`);
  chmodSync(join(fakeBin, 'curl'), 0o755);

  const envBase = {
    ...process.env,
    HOME: root,
    PATH: `${fakeBin}:${process.env['PATH'] ?? '/usr/bin:/bin'}`,
    CURL_LOG: curlLog,
  };

  const rejected = [
    'v3.2.0/../../attacker/repo',
    'v3.2.0?foo=bar',
    'v3.2.0#frag',
    'v3.2.0..1',
    'v3.2.0.1',
    'v3.2.',
    'v.2.0',
    'v3..0',
    '3.2.0',
    'v3.2.0-rc1',
    'v3.2.0\nevil',
  ];
  for (const version of rejected) {
    const res = spawnSync('sh', [standalone], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...envBase, GOODVIBES_VERSION: version },
    });
    expect(res.status, `version=${JSON.stringify(version)}`).toBe(1);
    expect(res.stderr).toContain('GOODVIBES_VERSION must look like v3.2.0');
  }
  expect(existsSync(curlLog)).toBe(false);

  // Control: exact vX.Y.Z tag is accepted and fetches the pinned release installer URL.
  const ok = spawnSync('sh', [standalone], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...envBase, GOODVIBES_VERSION: 'v3.2.0' },
  });
  expect(ok.status, ok.stderr).toBe(0);
  expect(readFileSync(curlLog, 'utf8').trim()).toBe('https://raw.githubusercontent.com/mgd34msu/goodvibes/v3.2.0/scripts/install.sh');
});
