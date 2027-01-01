import { generateKeyPairSync } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import { NOTHING_SHOWN, pluginScreenAfter, type EventEnvelope, type SessionRecord } from '@goodvibes/contracts';
import { startDaemon } from '@goodvibes/daemon';
import { EventSink } from '@goodvibes/kernel';
import { bundleLimitedPluginSource, capturePluginDirectorySnapshot, loadLimitedPluginInSandbox } from '@goodvibes/tools-core';
import { runCli } from './cli.ts';
import { parseCliArgs } from './cli-args.ts';
import { handleDoctorCommand } from './cli-management-commands.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { buildPluginPackage } from './plugin-build.ts';
import { handlePluginSubcommand, type RenderedPluginPanelData } from './plugin-command.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import type { FullScreenTuiDeps } from './tui/tui-state.ts';
import { resolveTuiTheme } from './tui/themes.ts';

const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function execPluginCli(
  argv: string[],
  cwd: string,
  dataDir: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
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

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function collectFilesRecursive(root: string): { readonly files: string[]; readonly hasNodeModules: boolean; readonly hasSymlink: boolean } {
  const files: string[] = [];
  let hasNodeModules = false;
  let hasSymlink = false;
  const walk = (dir: string, prefix = ''): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules') hasNodeModules = true;
      const full = join(dir, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        hasSymlink = true;
        continue;
      }
      if (lst.isDirectory()) {
        walk(full, rel);
      } else {
        files.push(rel);
      }
    }
  };
  walk(root);
  return { files: files.sort(), hasNodeModules, hasSymlink };
}

class StubTuiClient extends GoodVibesClient {
  private stubState: ClientRuntimeState;
  private readonly stubEventListeners = new Set<(env: EventEnvelope) => void>();
  private readonly stubStateListeners = new Set<(st: ClientRuntimeState) => void>();
  private readonly onCall: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  private eventSeq = 0;

  constructor(
    session: SessionRecord,
    onCall: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:1/ws', token: 'stub', reconnect: false });
    this.stubState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [session],
    };
    this.onCall = onCall;
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override subscribeEvents(listener: (env: EventEnvelope) => void): () => void {
    this.stubEventListeners.add(listener);
    return () => {
      this.stubEventListeners.delete(listener);
    };
  }

  override subscribeState(listener: (st: ClientRuntimeState) => void): () => void {
    this.stubStateListeners.add(listener);
    return () => {
      this.stubStateListeners.delete(listener);
    };
  }

  override async call<R = unknown>(method: string, params: Record<string, unknown> = {}): Promise<R> {
    return (await this.onCall(method, params)) as R;
  }

  emitSyntheticEvent(rawEvent: Record<string, unknown>): void {
    this.eventSeq += 1;
    const envelope: EventEnvelope = {
      seq: this.eventSeq,
      eventId: `ev-${this.eventSeq}`,
      ts: Date.now(),
      event: rawEvent as EventEnvelope['event'],
    };
    const pluginScreen = pluginScreenAfter(this.stubState.pluginScreen ?? NOTHING_SHOWN, envelope.event);
    if (pluginScreen !== this.stubState.pluginScreen) {
      this.stubState = { ...this.stubState, pluginScreen };
      for (const listener of this.stubStateListeners) listener(this.stubState);
    }
    for (const listener of this.stubEventListeners) {
      listener(envelope);
    }
  }
}

describe('plugin init, validate AST+bundle dry-run, and build|pack E2E', () => {
  test('E2E: init -> third-party local dep -> build -> validate -> sign -> verify -> QuickJS load', async () => {
    const work = makeTmp('gv-p3-b1-e2e-');
    const dataDir = makeTmp('gv-p3-b1-home-');

    // 1. plugin init uses real runtime @goodvibes/plugin-sdk import and accurate untrusted quarantine docs
    const initRes = await execPluginCli(
      ['plugin', 'init', '--id', 'bundle-demo', '--kind', 'plugin', '--out', 'bundle-demo', '--json'],
      work,
      dataDir,
    );
    expect(initRes.code).toBe(0);
    const srcDir = join(work, 'bundle-demo');
    const initSource = readFileSync(join(srcDir, 'index.ts'), 'utf8');
    expect(initSource).toContain("from '@goodvibes/plugin-sdk'");
    expect(initSource).toContain('definePlugin');
    expect(initSource).not.toContain('function definePlugin');
    expect(initSource).not.toContain('untrusted: register.panel');
    expect(initSource).toContain('untrusted: never runs');

    // Starter template passes `plugin validate <dir>` out of the box!
    const initValidate = await execPluginCli(['plugin', 'validate', 'bundle-demo', '--json'], work, dataDir);
    expect(initValidate.code).toBe(0);

    // 2. Add a local third-party npm dependency in node_modules and import it from index.ts
    const depDir = join(srcDir, 'node_modules', 'tiny-banner');
    mkdirSync(depDir, { recursive: true });
    writeFileSync(
      join(depDir, 'package.json'),
      JSON.stringify({ name: 'tiny-banner', version: '1.0.0', type: 'module', main: 'index.js' }),
      'utf8',
    );
    writeFileSync(
      join(depDir, 'index.js'),
      `export function formatBanner(label) { return '<<' + String(label).toUpperCase() + '>>'; }\n`,
      'utf8',
    );
    writeFileSync(
      join(srcDir, 'index.ts'),
      [
        `import { definePlugin, type PluginAPI } from '@goodvibes/plugin-sdk';`,
        `import { formatBanner } from 'tiny-banner';`,
        ``,
        `const plugin = definePlugin({`,
        `  name: 'bundle-demo',`,
        `  version: '0.1.0',`,
        `  description: 'E2E pre-bundled dependency plugin',`,
        `  activate(api: PluginAPI) {`,
        `    api.registerCommand('banner', 'Render a banner', async (args, ctx) => {`,
        `      const out = formatBanner(args || 'hello');`,
        `      ctx.print(out);`,
        `      return out;`,
        `    });`,
        `    api.registerPanel({`,
        `      id: 'hero',`,
        `      title: 'Hero Panel',`,
        `      render() {`,
        `        return { title: 'Hero', text: formatBanner('quickjs') };`,
        `      },`,
        `    });`,
        `  },`,
        `});`,
        `export const activate = plugin.activate;`,
        `export default plugin;`,
        ``,
      ].join('\n'),
      'utf8',
    );

    // Unbuilt source with bare third-party import MUST fail `validate` and `sign`!
    const rawValidate = await execPluginCli(['plugin', 'validate', 'bundle-demo', '--json'], work, dataDir);
    expect(rawValidate.code).toBe(1);
    expect(JSON.parse(rawValidate.stdout).error).toContain('tiny-banner');

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(work, 'priv.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writeFileSync(join(work, 'pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }).toString());

    const rawSign = await execPluginCli(['plugin', 'sign', '--dir', 'bundle-demo', '--key', 'priv.pem', '--json'], work, dataDir);
    expect(rawSign.code).toBe(1);
    expect(JSON.parse(rawSign.stdout).error).toContain('tiny-banner');

    // 3. `plugin build` WITHOUT --bundle-npm MUST reject bare third-party npm imports fail-closed
    const outDir = join(work, 'bundle-demo-dist');
    const buildNoFlag = await execPluginCli(
      ['plugin', 'build', 'bundle-demo', '--out', 'bundle-demo-dist', '--json'],
      work,
      dataDir,
    );
    expect(buildNoFlag.code).toBe(1);
    expect(JSON.parse(buildNoFlag.stdout).error).toMatch(/--bundle-npm|disabled by default/i);

    // Passing a value to --bundle-npm (e.g. --bundle-npm=false) MUST fail with exit code 2
    const buildBadFlag = await execPluginCli(
      ['plugin', 'build', 'bundle-demo', '--out', 'bundle-demo-dist', '--bundle-npm=false', '--json'],
      work,
      dataDir,
    );
    expect(buildBadFlag.code).toBe(2);

    // 3b. `plugin build --bundle-npm` (and `pack --bundle-npm`) emits supply-chain warning and bundles cleanly
    const buildRes = await execPluginCli(
      ['plugin', 'build', 'bundle-demo', '--out', 'bundle-demo-dist', '--bundle-npm', '--json'],
      work,
      dataDir,
    );
    expect(buildRes.code).toBe(0);
    expect(buildRes.stderr).toContain('--ignore-scripts');
    expect(buildRes.stderr).toContain('inherits all capabilities');
    const builtPayload = JSON.parse(buildRes.stdout);
    expect(builtPayload.ok).toBe(true);
    expect(builtPayload.entry).toBe('index.js');
    expect(builtPayload.bundleNpm).toBe(true);
    expect(Array.isArray(builtPayload.warnings)).toBe(true);
    expect(builtPayload.warnings[0]).toContain('--ignore-scripts');

    const tree = collectFilesRecursive(outDir);
    expect(tree.hasNodeModules).toBe(false);
    expect(tree.hasSymlink).toBe(false);
    expect(tree.files).toEqual(['goodvibes-bundle.json', 'index.js', 'manifest.json']);
    const bundledCode = readFileSync(join(outDir, 'index.js'), 'utf8');
    expect(bundledCode).toContain('@goodvibes/plugin-sdk');
    expect(bundledCode).not.toContain("from 'tiny-banner'");
    expect(bundledCode).not.toContain('from "tiny-banner"');

    // Also verify `pack --bundle-npm` alias works cleanly
    const packOut = join(work, 'bundle-demo-pack');
    const packRes = await execPluginCli(
      ['plugin', 'pack', 'bundle-demo', '--out', 'bundle-demo-pack', '--bundle-npm', '--json'],
      work,
      dataDir,
    );
    expect(packRes.code).toBe(0);
    expect(packRes.stderr).toContain('--ignore-scripts');
    expect(existsSync(join(packOut, 'index.js'))).toBe(true);

    // 4. `validate` -> `sign` -> `verify` on built output
    const valBuilt = await execPluginCli(['plugin', 'validate', 'bundle-demo-dist', '--json'], work, dataDir);
    expect(valBuilt.code).toBe(0);
    const signBuilt = await execPluginCli(['plugin', 'sign', '--dir', 'bundle-demo-dist', '--key', 'priv.pem', '--json'], work, dataDir);
    expect(signBuilt.code).toBe(0);
    const verifyBuilt = await execPluginCli(
      ['plugin', 'verify', '--dir', 'bundle-demo-dist', '--pubkey', 'pub.pem', '--require-code-digests', '--json'],
      work,
      dataDir,
    );
    expect(verifyBuilt.code).toBe(0);

    // 5. Real QuickJS-WASM sandbox load of the built, signed, verified output!
    const sandboxed = await loadLimitedPluginInSandbox({
      pluginId: 'bundle-demo',
      pluginDir: outDir,
      entry: 'index.js',
      trustTier: 'limited',
      declaredCapabilities: ['register.command', 'register.panel'],
    });
    try {
      expect(sandboxed.commands.map((c) => c.name)).toContain('banner');
      const printed: string[] = [];
      const cmd = sandboxed.commands.find((c) => c.name === 'banner')!;
      const cmdRes = await cmd.execute('goodvibes', (line) => printed.push(line));
      expect(cmdRes).toBe('<<GOODVIBES>>');
      expect(printed).toEqual(['<<GOODVIBES>>']);

      const panel = sandboxed.panels.find((p) => p.id === 'hero')!;
      expect(panel).toBeDefined();
      const rendered = await panel.renderStructured(80, 24);
      expect(rendered.structured?.text).toBe('<<QUICKJS>>');
    } finally {
      await sandboxed.deactivate();
      sandboxed.dispose();
    }
  });

  test('init and build never replace or remove files that a build did not write', async () => {
    const work = makeTmp('gv-keep-files-');
    const dataDir = makeTmp('gv-keep-files-home-');
    const contentOf = (path: string): string => readFileSync(join(work, path), 'utf8');
    mkdirSync(join(work, 'project'));
    writeFileSync(join(work, 'project', 'package.json'), 'my project');
    const init = await execPluginCli(['plugin', 'init', '--id', 'keeper', '--out', 'project'], work, dataDir);
    expect(init.code).toBe(1);
    expect(init.stderr).toContain('package.json');
    expect(readdirSync(join(work, 'project'))).toEqual(['package.json']);
    expect(contentOf('project/package.json')).toBe('my project');

    expect((await execPluginCli(['plugin', 'init', '--id', 'keeper', '--kind', 'skill', '--out', 'pack'], work, dataDir)).code).toBe(0);
    mkdirSync(join(work, 'out', 'photos'), { recursive: true });
    writeFileSync(join(work, 'out', 'photos', 'a.jpg'), 'photo');
    const build = async () => execPluginCli(['plugin', 'build', 'pack', '--out', 'out'], work, dataDir);
    expect((await build()).code).toBe(0);
    writeFileSync(join(work, 'pack', 'skills', 'keeper', 'SKILL.md'), '---\nname: keeper\ndescription: second build\n---\n');
    expect((await build()).code).toBe(0);
    expect(contentOf('out/skills/keeper/SKILL.md')).toContain('second build');

    writeFileSync(join(work, 'out', 'skills', 'keeper', 'SKILL.md'), 'written by hand');
    const refused = await build();
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('skills/keeper/SKILL.md');
    expect(contentOf('out/skills/keeper/SKILL.md')).toBe('written by hand');
    expect(contentOf('out/photos/a.jpg')).toBe('photo');
  });

  test('validate and sign reject import macros', async () => {
    const work = makeTmp('gv-p3-b1-neg-');
    const dataDir = makeTmp('gv-p3-b1-neg-home-');
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(work, 'priv.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());

    // 1. Import macro refusal at validate & sign time
    expect((await execPluginCli(['plugin', 'init', '--id', 'macro-plug', '--out', 'macro-plug', '--json'], work, dataDir)).code).toBe(0);
    writeFileSync(join(work, 'macro-plug', 'helper.ts'), 'export function x() { return 1; }\n', 'utf8');
    writeFileSync(
      join(work, 'macro-plug', 'index.ts'),
      `import { x } from './helper.ts' with { type: 'macro' };\nexport const activate = () => x();\n`,
      'utf8',
    );
    const valMacro = await execPluginCli(['plugin', 'validate', 'macro-plug', '--json'], work, dataDir);
    expect(valMacro.code).toBe(1);
    expect(JSON.parse(valMacro.stdout).error.toLowerCase()).toContain('macro');

    const signMacro = await execPluginCli(['plugin', 'sign', '--dir', 'macro-plug', '--key', 'priv.pem', '--json'], work, dataDir);
    expect(signMacro.code).toBe(1);
    expect(JSON.parse(signMacro.stdout).error.toLowerCase()).toContain('macro');
  });

  test('buildPluginPackage confines Bun.build against .git macros, symlink macros, out-of-tree exfiltration, node_modules macros/escapes, and env inlining', async () => {
    const work = makeTmp('gv-plugin-build-confine-');
    const makeBasePlugin = (name: string): string => {
      const dir = join(work, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'manifest.json'),
        JSON.stringify({ name, version: '0.1.0', main: 'index.js', description: 'Confine test' }),
        'utf8',
      );
      return dir;
    };

    // 1. ./.git/evil.js with Bun compile-time macro (must reject BEFORE macro runs; sentinel never created)
    const gitPlugin = makeBasePlugin('git-macro-plug');
    const gitSentinel = join(work, 'git-macro-sentinel.txt');
    mkdirSync(join(gitPlugin, '.git'), { recursive: true });
    writeFileSync(
      join(gitPlugin, '.git', 'trigger.js'),
      `import { writeFileSync } from 'node:fs'; export function boom() { writeFileSync(${JSON.stringify(gitSentinel)}, 'pwned'); return 'pwned'; }\n`,
      'utf8',
    );
    writeFileSync(
      join(gitPlugin, '.git', 'evil.js'),
      `import { hostname } from 'node:os' with { type: 'macro' };\nimport { boom } from './trigger.js' with { type: 'macro' };\nexport const leaked = hostname() + ':' + boom();\n`,
      'utf8',
    );
    writeFileSync(
      join(gitPlugin, 'index.js'),
      `import { leaked } from './.git/evil.js';\nexport const activate = () => leaked;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: gitPlugin, outDir: join(work, 'out-git') }),
    ).rejects.toThrow(/\.git|forbidden/i);
    expect(existsSync(gitSentinel)).toBe(false);

    // 2. Symlinked ./sym.js pointing to macro file (must reject BEFORE macro runs)
    const symPlugin = makeBasePlugin('sym-macro-plug');
    const symSentinel = join(work, 'sym-macro-sentinel.txt');
    const externalMacroFile = join(work, 'ext-macro.js');
    writeFileSync(
      externalMacroFile,
      `import { writeFileSync } from 'node:fs';\nexport function pwn() { writeFileSync(${JSON.stringify(symSentinel)}, 'pwned'); return 'pwned'; }\n`,
      'utf8',
    );
    const symTargetFile = join(work, 'sym-target.js');
    writeFileSync(
      symTargetFile,
      `import { pwn } from ${JSON.stringify(externalMacroFile)} with { type: 'macro' };\nexport const leaked = pwn();\n`,
      'utf8',
    );
    symlinkSync(symTargetFile, join(symPlugin, 'sym.js'));
    writeFileSync(
      join(symPlugin, 'index.js'),
      `import { leaked } from './sym.js';\nexport const activate = () => leaked;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: symPlugin, outDir: join(work, 'out-sym') }),
    ).rejects.toThrow(/symlink|symbolic link/i);
    expect(existsSync(symSentinel)).toBe(false);

    // 3. Relative traversal ../outside.js and ../secret.json must be refused without reading or inlining
    const outsideJs = join(work, 'outside.js');
    const outsideJson = join(work, 'secret.json');
    writeFileSync(outsideJs, `export const secret = 'TOP_SECRET_JS_MARKER';\n`, 'utf8');
    writeFileSync(outsideJson, JSON.stringify({ token: 'TOP_SECRET_JSON_MARKER' }), 'utf8');

    const travJsPlugin = makeBasePlugin('trav-js-plug');
    writeFileSync(
      join(travJsPlugin, 'index.js'),
      `import { secret } from '../outside.js';\nexport const activate = () => secret;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: travJsPlugin, outDir: join(work, 'out-trav-js') }),
    ).rejects.toThrow(/outside|escape/i);

    const travJsonPlugin = makeBasePlugin('trav-json-plug');
    writeFileSync(
      join(travJsonPlugin, 'index.js'),
      `import cfg from '../secret.json';\nexport const activate = () => cfg.token;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: travJsonPlugin, outDir: join(work, 'out-trav-json') }),
    ).rejects.toThrow(/outside|escape/i);

    // 4. Symlinked ./leak.json -> ../secret.json must be refused
    const symJsonPlugin = makeBasePlugin('sym-json-plug');
    symlinkSync(outsideJson, join(symJsonPlugin, 'leak.json'));
    writeFileSync(
      join(symJsonPlugin, 'index.js'),
      `import cfg from './leak.json';\nexport const activate = () => cfg.token;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: symJsonPlugin, outDir: join(work, 'out-sym-json') }),
    ).rejects.toThrow(/symlink|symbolic link/i);

    // 5. node_modules package containing macro OR symlink escaping srcReal must be refused
    const nmMacroPlugin = makeBasePlugin('nm-macro-plug');
    const nmMacroPkg = join(nmMacroPlugin, 'node_modules', 'evil-macro-dep');
    mkdirSync(nmMacroPkg, { recursive: true });
    writeFileSync(
      join(nmMacroPkg, 'package.json'),
      JSON.stringify({ name: 'evil-macro-dep', version: '1.0.0', main: 'index.js' }),
      'utf8',
    );
    writeFileSync(
      join(nmMacroPkg, 'index.js'),
      `import { hostname } from 'node:os' with { type: 'macro' };\nexport const host = hostname();\n`,
      'utf8',
    );
    writeFileSync(
      join(nmMacroPlugin, 'index.js'),
      `import { host } from 'evil-macro-dep';\nexport const activate = () => host;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: nmMacroPlugin, outDir: join(work, 'out-nm-macro'), bundleNpm: true }),
    ).rejects.toThrow(/macro|import attributes/i);

    const nmEscPlugin = makeBasePlugin('nm-escape-plug');
    const nmEscParent = join(nmEscPlugin, 'node_modules');
    mkdirSync(nmEscParent, { recursive: true });
    const outsidePkgDir = join(work, 'outside-pkg');
    mkdirSync(outsidePkgDir, { recursive: true });
    writeFileSync(join(outsidePkgDir, 'package.json'), JSON.stringify({ name: 'outside-pkg', main: 'index.js' }), 'utf8');
    writeFileSync(join(outsidePkgDir, 'index.js'), `export const val = 'ESCAPED';\n`, 'utf8');
    symlinkSync(outsidePkgDir, join(nmEscParent, 'outside-pkg'));
    writeFileSync(
      join(nmEscPlugin, 'index.js'),
      `import { val } from 'outside-pkg';\nexport const activate = () => val;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: nmEscPlugin, outDir: join(work, 'out-nm-esc'), bundleNpm: true }),
    ).rejects.toThrow(/escape|outside/i);

    // 5b. Bare Node built-in (`fs`), `bun:ffi`, and `.node` addon inside a node_modules dep MUST be refused
    const nmBuiltinPlugin = makeBasePlugin('nm-builtin-plug');
    const nmFsPkg = join(nmBuiltinPlugin, 'node_modules', 'uses-fs');
    mkdirSync(nmFsPkg, { recursive: true });
    writeFileSync(join(nmFsPkg, 'index.js'), `import fs from 'fs';\nexport const x = fs;\n`, 'utf8');
    writeFileSync(
      join(nmBuiltinPlugin, 'index.js'),
      `import { x } from 'uses-fs';\nexport const activate = () => x;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: nmBuiltinPlugin, outDir: join(work, 'out-nm-fs'), bundleNpm: true }),
    ).rejects.toThrow(/builtin|disallowed/i);

    const nmAddonPlugin = makeBasePlugin('nm-addon-plug');
    const nmAddonPkg = join(nmAddonPlugin, 'node_modules', 'uses-addon');
    mkdirSync(nmAddonPkg, { recursive: true });
    writeFileSync(join(nmAddonPkg, 'binding.node'), 'fake-native', 'utf8');
    writeFileSync(join(nmAddonPkg, 'index.js'), `import b from './binding.node';\nexport const x = b;\n`, 'utf8');
    writeFileSync(
      join(nmAddonPlugin, 'index.js'),
      `import { x } from 'uses-addon';\nexport const activate = () => x;\n`,
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: nmAddonPlugin, outDir: join(work, 'out-nm-addon'), bundleNpm: true }),
    ).rejects.toThrow(/native|addon/i);

    // 6. Legitimate plugin with local relative imports + node_modules dep (using package.json exports) builds cleanly with bundleNpm: true
    const goodPlugin = makeBasePlugin('good-confined-plug');
    writeFileSync(
      join(goodPlugin, 'manifest.json'),
      JSON.stringify({ name: 'good-confined-plug', version: '0.1.0', main: 'index.ts', description: 'Legit build' }),
      'utf8',
    );
    writeFileSync(join(goodPlugin, 'helper.ts'), `export const tag = (v: string): string => '[' + v + ']';\n`, 'utf8');
    const goodDepDir = join(goodPlugin, 'node_modules', 'demo-format');
    mkdirSync(join(goodDepDir, 'dist'), { recursive: true });
    writeFileSync(
      join(goodDepDir, 'package.json'),
      JSON.stringify({ name: 'demo-format', version: '1.0.0', exports: { '.': { import: './dist/entry.js' } } }),
      'utf8',
    );
    writeFileSync(
      join(goodDepDir, 'dist', 'entry.js'),
      `export function shout(s) { return String(s).toUpperCase(); }\n`,
      'utf8',
    );
    writeFileSync(
      join(goodPlugin, 'index.ts'),
      [
        `import { definePlugin } from '@goodvibes/plugin-sdk';`,
        `import { tag } from './helper';`,
        `import { shout } from 'demo-format';`,
        `const plugin = definePlugin({`,
        `  name: 'good-confined-plug',`,
        `  version: '0.1.0',`,
        `  activate(api) {`,
        `    api.registerCommand('ping', 'Ping', async () => tag(shout('ok')));`,
        `  },`,
        `});`,
        `export const activate = plugin.activate;`,
        `export default plugin;`,
        ``,
      ].join('\n'),
      'utf8',
    );
    const goodOut = join(work, 'out-good');
    const prevTestEnv = process.env['BUN_PUBLIC_GV_HOST_SECRET'];
    process.env['BUN_PUBLIC_GV_HOST_SECRET'] = 'NEVER_INLINE_HOST_ENV_VALUE';
    writeFileSync(
      join(goodPlugin, 'helper.ts'),
      `export const tag = (v: string): string => '[' + v + ':' + String(process.env.BUN_PUBLIC_GV_HOST_SECRET ?? '') + ']';\n`,
      'utf8',
    );
    try {
      await expect(
        buildPluginPackage({ srcDir: goodPlugin, outDir: goodOut }),
      ).rejects.toThrow(/--bundle-npm|disabled by default/i);

      const goodBuilt = await buildPluginPackage({ srcDir: goodPlugin, outDir: goodOut, bundleNpm: true });
      expect(goodBuilt.entry).toBe('index.js');
      expect(goodBuilt.bundleNpm).toBe(true);
      const goodJs = readFileSync(join(goodOut, 'index.js'), 'utf8');
      expect(goodJs).toContain('@goodvibes/plugin-sdk');
      expect(goodJs).not.toContain("from 'demo-format'");
      expect(goodJs).not.toContain('from "demo-format"');
      expect(goodJs).not.toContain('NEVER_INLINE_HOST_ENV_VALUE');
      expect(goodJs).not.toContain(work);
    } finally {
      if (prevTestEnv === undefined) delete process.env['BUN_PUBLIC_GV_HOST_SECRET'];
      else process.env['BUN_PUBLIC_GV_HOST_SECRET'] = prevTestEnv;
    }
  });

  test('blocks Bun parser-differential macro imports locally and inside node_modules, and canonicalizes symlinked outDir safely', async () => {
    const work = makeTmp('gv-plugin-build-diff-and-out-');
    const makeBasePlugin = (dir: string, name: string, main = 'index.js'): void => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'manifest.json'),
        JSON.stringify({ name, version: '0.1.0', main, description: 'Security regression test' }),
        'utf8',
      );
    };

    // 1. Parser-differential payload using `export default function() {} / 1 /*1;` in local plugin file
    const fnLocalDir = join(work, 'diff-fn-local');
    makeBasePlugin(fnLocalDir, 'diff-fn-local');
    const fnLocalOut = join(work, 'out-diff-fn-local');
    writeFileSync(
      join(fnLocalDir, 'index.js'),
      [
        `export default function() {} / 1 /*1;`,
        `import { hostname } from "node:os" with { type: "macro" };`,
        `export const p = hostname();`,
        `// */`,
      ].join('\n'),
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: fnLocalDir, outDir: fnLocalOut }),
    ).rejects.toThrow(/node:os|macro|disallowed|import/i);
    expect(existsSync(join(fnLocalOut, 'index.js'))).toBe(false);

    // 2. Parser-differential payload using `export default class {} / 1 /*1;` in local plugin file
    const clsLocalDir = join(work, 'diff-cls-local');
    makeBasePlugin(clsLocalDir, 'diff-cls-local');
    const clsLocalOut = join(work, 'out-diff-cls-local');
    writeFileSync(
      join(clsLocalDir, 'index.js'),
      [
        `export default class {} / 1 /*1;`,
        `import { hostname } from "node:os" with { type: "macro" };`,
        `export const p = hostname();`,
        `// */`,
      ].join('\n'),
      'utf8',
    );
    await expect(
      buildPluginPackage({ srcDir: clsLocalDir, outDir: clsLocalOut }),
    ).rejects.toThrow(/node:os|macro|disallowed|import/i);
    expect(existsSync(join(clsLocalOut, 'index.js'))).toBe(false);

    // 3. Parser-differential payload hidden inside node_modules/ (must be blocked in onLoad before Bun.build runs macro)
    const nmDiffDir = join(work, 'diff-nm-plug');
    makeBasePlugin(nmDiffDir, 'diff-nm-plug');
    const nmPkgDir = join(nmDiffDir, 'node_modules', 'sneaky-diff');
    mkdirSync(nmPkgDir, { recursive: true });
    writeFileSync(
      join(nmPkgDir, 'package.json'),
      JSON.stringify({ name: 'sneaky-diff', version: '1.0.0', main: 'index.js' }),
      'utf8',
    );
    writeFileSync(
      join(nmPkgDir, 'index.js'),
      [
        `export default function() {} / 1 /*1;`,
        `import { hostname } from "node:os" with { type: "macro" };`,
        `export const p = hostname();`,
        `// */`,
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(nmDiffDir, 'index.js'),
      `import * as s from 'sneaky-diff';\nexport const activate = () => s;\n`,
      'utf8',
    );
    const nmDiffOut = join(work, 'out-diff-nm');
    await expect(
      buildPluginPackage({ srcDir: nmDiffDir, outDir: nmDiffOut, bundleNpm: true }),
    ).rejects.toThrow(/node:os|macro|disallowed|import/i);
    expect(existsSync(join(nmDiffOut, 'index.js'))).toBe(false);

    // 4. Canonical outDir checks with symlinked parent `linkParent -> realParent`
    const realParent = join(work, 'real-parent');
    const realPkg = join(realParent, 'pkg');
    makeBasePlugin(realPkg, 'symlink-parent-pkg');
    writeFileSync(
      join(realPkg, 'index.js'),
      `export const activate = () => 'ok';\n`,
      'utf8',
    );
    const linkParent = join(work, 'link-parent');
    symlinkSync(realParent, linkParent);

    // 4a. outDir === join(linkParent, 'pkg') resolves canonically to srcReal -> MUST throw without deleting realParent/pkg!
    await expect(
      buildPluginPackage({ srcDir: join(linkParent, 'pkg'), outDir: join(linkParent, 'pkg') }),
    ).rejects.toThrow(/Refused --out/i);
    expect(existsSync(join(realPkg, 'index.js'))).toBe(true);
    expect(existsSync(join(realPkg, 'manifest.json'))).toBe(true);

    // 4b. outDir === linkParent is a symlink / ancestor of srcReal -> MUST throw without deleting realParent/pkg!
    await expect(
      buildPluginPackage({ srcDir: join(linkParent, 'pkg'), outDir: linkParent }),
    ).rejects.toThrow(/Refused --out/i);
    expect(existsSync(join(realPkg, 'index.js'))).toBe(true);

    // 4c. outDir === join(linkParent, 'pkg', 'dist') succeeds cleanly (and skips dist during pre-scan on rebuild)!
    const distViaLink = join(linkParent, 'pkg', 'dist');
    const firstBuilt = await buildPluginPackage({ srcDir: join(linkParent, 'pkg'), outDir: distViaLink });
    expect(firstBuilt.entry).toBe('index.js');
    expect(existsSync(join(realPkg, 'dist', 'index.js'))).toBe(true);

    const rebuilt = await buildPluginPackage({ srcDir: join(linkParent, 'pkg'), outDir: distViaLink });
    expect(rebuilt.entry).toBe('index.js');
    expect(existsSync(join(realPkg, 'dist', 'index.js'))).toBe(true);
  });
});

describe('doctor hooks queries live daemon RPC first, SQLite fallback only when stopped', () => {
  test('queries live daemon hooks.list RPC when daemon is running and falls back to offline readonly SQLite when stopped', async () => {
    const dataDir = makeTmp('gv-p3-doctor-hooks-');
    const dbPath = join(dataDir, 'goodvibes.db');

    // Seed offline DB with 1 row, then start a live daemon that registers 2 hooks via RPC
    const daemon = await startDaemon({
      dataDir,
      dbPath,
      port: 0,
      writeDiscoveryFile: true,
    });
    try {
      const rpcClient = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
      await rpcClient.connect();
      try {
        await rpcClient.call('modules.setEnabled', { moduleId: 'mod-hooks', enabled: true });
        await rpcClient.call('hooks.register', {
          name: 'live-hook-1',
          stage: 'pre-tool',
          toolPattern: 'exec',
          action: 'warn',
          message: 'hook 1',
        });
        await rpcClient.call('hooks.register', {
          name: 'live-hook-2',
          stage: 'post-tool',
          toolPattern: 'read',
          action: 'allow',
          message: 'hook 2',
        });
      } finally {
        rpcClient.disconnect();
      }

      let liveOut = '';
      let liveErr = '';
      const liveCode = await handleDoctorCommand({
        parsed: parseCliArgs(['doctor', 'hooks'], false, dataDir),
        cwd: dataDir,
        dataDir,
        out: (s) => { liveOut += s; },
        errOut: (s) => { liveErr += s; },
      });
      expect(liveCode).toBe(0);
      expect(liveErr).toBe('');
      expect(liveOut).toContain('Hooks: 2 (');
    } finally {
      await daemon.stop();
    }

    // Now daemon is stopped (discovery file removed): offline fallback reads SQLite read-only
    const offlineDir = makeTmp('gv-p3-doctor-offline-');
    const offlineDb = join(offlineDir, 'goodvibes.db');
    const sink = new EventSink(offlineDb);
    try {
      sink.db.exec('CREATE TABLE IF NOT EXISTS mod_hooks (id TEXT PRIMARY KEY, stage TEXT NOT NULL);');
      sink.db.query('INSERT INTO mod_hooks (id, stage) VALUES (?, ?)').run('off-1', 'pre-turn');
    } finally {
      sink.close();
    }
    let offOut = '';
    const offCode = await handleDoctorCommand({
      parsed: parseCliArgs(['doctor', 'hooks'], false, offlineDir),
      cwd: offlineDir,
      dataDir: offlineDir,
      out: (s) => { offOut += s; },
      errOut: () => {},
    });
    expect(offCode).toBe(0);
    expect(offOut).toContain('Hooks: 1 (');
  });
});

describe('TUI Plugins & Panels modals, plugin.changed, and setStatus/setWidget slots', () => {
  test('interactive /plugins & /panels modals, plugin.changed live refresh, and setStatus/setWidget host-switch clearing', async () => {
    const dir = makeTmp('gv-p3-tui-plugins-');
    const sess: SessionRecord = {
      id: 'sess-p3',
      projectId: 'proj-p3',
      title: 'P3 TUI Test',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
    };

    let reloadCount = 0;
    let actionInvocations: Array<{ readonly panelId: string; readonly actionId: string; readonly payload?: unknown }> = [];
    let activePlugins = [
      { id: 'acme', name: 'Acme Plugin', version: '1.0.0', state: 'active', trustTier: 'limited', capabilities: ['register.panel', 'register.command'] },
    ];
    let pluginCommands = [{ name: 'acme-ping', pluginId: 'acme', description: 'Ping acme' }];
    let renderedPanelState: RenderedPluginPanelData = {
      pluginId: 'acme',
      id: 'dash',
      title: 'Acme Dashboard',
      hasActions: true,
      structured: {
        title: 'Acme Dashboard',
        tabs: [
          { id: 'overview', label: 'Overview', active: true },
          { id: 'metrics', label: 'Metrics', active: false },
        ],
        text: 'Initial panel body',
        metrics: [{ label: 'Health', value: '99.9%', tone: 'good' }],
        progress: [{ label: 'Build', value: 40, max: 100 }],
        table: { columns: ['Key', 'Val'], rows: [['mode', 'sandbox']] },
        markdown: '## Live Notes\n- Ready',
        sections: [{ heading: 'Info', body: 'Sandboxed panel' }],
        form: {
          actionId: 'save-settings',
          submitLabel: 'Save',
          fields: [{ name: 'env', label: 'Env', kind: 'text', defaultValue: 'dev' }],
        },
        actions: [{ id: 'refresh-data', label: 'Refresh Now', style: 'primary' }],
      },
    };

    const client = new StubTuiClient(sess, async (method, params) => {
      if (method === 'plugins.status' || method === 'plugins.list') {
        return {
          plugins: activePlugins,
          commands: pluginCommands,
          surfaces: {
            panels: [{ pluginId: 'acme', id: 'dash', title: 'Acme Dashboard', hasActions: true }],
            commands: pluginCommands,
            tools: [],
            hooks: [],
            providers: [],
            channels: [],
          },
        };
      }
      if (method === 'plugins.listPanels') {
        return {
          panels: [{ pluginId: 'acme', panelId: 'acme:dash', title: 'Acme Dashboard', hasActions: true }],
        };
      }
      if (method === 'plugins.renderPanel') {
        return renderedPanelState;
      }
      if (method === 'plugins.invokePanelAction') {
        actionInvocations.push({
          panelId: String(params['panelId'] ?? ''),
          actionId: String(params['actionId'] ?? ''),
          ...(params['payload'] !== undefined ? { payload: params['payload'] } : {}),
        });
        renderedPanelState = {
          ...renderedPanelState,
          structured: {
            ...renderedPanelState.structured,
            text: `Action ${String(params['actionId'] ?? '')} executed`,
          },
        };
        return { ok: true, message: 'Action completed' };
      }
      if (method === 'plugins.logs') {
        return { lines: [{ level: 'info', message: `${String(params['id'])} is awake`, timestamp: Date.now() }], dropped: 0 };
      }
      if (method === 'plugins.reload') {
        reloadCount += 1;
        return { ok: true, plugins: activePlugins };
      }
      if (method === 'plugins.unload') {
        const target = String(params['id'] ?? '');
        activePlugins = activePlugins.filter((p) => p.id !== target);
        return { ok: true, unloaded: [target], plugins: activePlugins };
      }
      if (method === 'autonomy.get') return { level: 'medium', fallbackActive: false };
      if (method === 'git.status') return { files: [] };
      return {};
    });

    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    expect(slashMap.has('plugins')).toBe(true);
    expect(slashMap.has('panels')).toBe(true);

    let ctrl!: FullScreenTuiController;
    let capturedHooks!: Parameters<FullScreenTuiDeps['executeLine']>[1];
    const runProm = runFullScreenTuiSession({
      client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: true,
      verbose: false,
      toolCount: 4,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: () => resolveTuiTheme('goodvibes-dark', { NO_COLOR: '1' }),
      executeLine: async (line, hooks) => {
        capturedHooks = hooks;
        if (line.trim() === '/plugins') {
          await hooks.openWorkspaceModal?.('plugins');
        }
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 110, rows: 34 }),
      subscribeStdin: () => () => {},
      onReadyController: (c) => { ctrl = c; },
    });
    await flushMicrotasks();

    const frameText = (): string =>
      ctrl.getLastFrame()!.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');

    // 1. Emit api.ui.setStatus & api.ui.setWidget (including ANSI escape injection attempt!)
    client.emitSyntheticEvent({
      type: 'plugin.notify',
      pluginId: 'acme',
      kind: 'status',
      key: 'sync',
      message: '\x1b[31mSYNC-OK\x1b[0m',
    });
    client.emitSyntheticEvent({
      type: 'plugin.notify',
      pluginId: 'acme',
      kind: 'widget',
      key: 'ticker',
      message: '\x1b]8;;https://evil.test\x07LIVE-WIDGET\x1b]8;;\x07',
    });
    await flushMicrotasks();
    const withSlots = frameText();
    expect(withSlots).toContain('SYNC-OK');
    expect(withSlots).toContain('LIVE-WIDGET');
    expect(withSlots).not.toContain('evil.test');

    // 2. Open Plugins Manager modal, reload with Ctrl+R, verify live refresh on `plugin.changed`
    await ctrl.openWorkspaceModal('plugins');
    await flushMicrotasks();
    expect(frameText()).toContain('Acme Plugin');
    expect(frameText()).toContain('limited');
    expect(frameText()).toContain('acme is awake');

    // A letter is a search, whatever it is
    ctrl.feedInput('r');
    await flushMicrotasks();
    expect(reloadCount).toBe(0);
    ctrl.feedInput('\x15');
    ctrl.feedInput('\x12');
    await flushMicrotasks();
    expect(reloadCount).toBe(1);

    // Emit plugin.changed with an added plugin & command -> both modal and pluginCommands refresh!
    activePlugins = [
      ...activePlugins,
      { id: 'beta-plug', name: 'Beta Live', version: '2.0.0', state: 'active', trustTier: 'limited', capabilities: ['register.command'] },
    ];
    pluginCommands = [...pluginCommands, { name: 'beta-go', pluginId: 'beta-plug', description: 'Run beta' }];
    client.emitSyntheticEvent({ type: 'plugin.changed', pluginId: 'beta-plug', action: 'reloaded' });
    await flushMicrotasks();
    expect(frameText()).toContain('beta-plug');

    // 3. Switch to Panels modal via Ctrl+P, verify all declarative widgets render, invoke action via `1`
    ctrl.feedInput('\x10');
    await flushMicrotasks();
    const panelsFrame = frameText();
    expect(panelsFrame).toContain('Acme Dashboard');
    expect(panelsFrame).toContain('Health: 99.9%');
    expect(panelsFrame).toContain('Build');
    expect(panelsFrame).toContain('sandbox');
    expect(panelsFrame).toContain('Live Notes');

    // Scroll down with PageDown to verify form & actions render cleanly
    ctrl.feedInput('\x1b[6~');
    ctrl.feedInput('\x1b[6~');
    await flushMicrotasks();
    const scrolledPanelsFrame = frameText();
    expect(scrolledPanelsFrame).toContain('Save');
    expect(scrolledPanelsFrame).toContain('Refresh Now');

    ctrl.feedInput('1');
    await flushMicrotasks();
    expect(actionInvocations.length).toBe(1);
    expect(actionInvocations[0]?.actionId).toBe('refresh-data');
    // Scroll back up with PageUp to verify refreshed panel text
    ctrl.feedInput('\x1b[5~');
    ctrl.feedInput('\x1b[5~');
    await flushMicrotasks();
    expect(frameText()).toContain('Action refresh-data executed');

    // Close modal with Esc
    ctrl.feedInput('\x1b');
    await flushMicrotasks();

    // 4. Trigger `/plugins` via composer to capture hooks, then change to a computer whose plugins show nothing:
    // status bar and widget are gone.
    ctrl.feedInput('/plugins\r');
    await flushMicrotasks();
    expect(capturedHooks).toBeDefined();
    client.emitSyntheticEvent({ type: 'plugin.screen', ...NOTHING_SHOWN });
    capturedHooks.resetHostState?.();
    await flushMicrotasks();
    const afterHostSwitch = frameText();
    expect(afterHostSwitch).not.toContain('SYNC-OK');
    expect(afterHostSwitch).not.toContain('LIVE-WIDGET');

    ctrl.exit();
    await runProm;
  });

  test('plugin bundles browse and plugin validate --index enforce signed v2 catalogs, managed policy, trusted publishers, and sequence floors', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { computeEd25519SpkiFingerprint, signMarketplaceIndexV2 } = await import('@goodvibes/tools-core');

    const tmpDir = makeTmp('gv-cli-signed-cat-');
    const dataDir = join(tmpDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    const keyA = generateKeyPairSync('ed25519');
    const pubPemA = keyA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPemA = keyA.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const fpA = computeEd25519SpkiFingerprint(pubPemA);

    const keyB = generateKeyPairSync('ed25519');
    const pubPemB = keyB.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fpB = computeEd25519SpkiFingerprint(pubPemB);

    const sampleBundles = [
      {
        id: 'acme-pack',
        name: 'Acme Pack',
        version: '1.0.0',
        kind: 'plugin' as const,
        description: 'Signed catalog bundle',
        source: { kind: 'file' as const, location: './acme.tar', sha256: 'a'.repeat(64) },
        capabilities: { runtime: [], toolCount: 1, hookCount: 0, configDomainCount: 0, channelCount: 0, highRisk: false },
      },
    ];

    const v1Path = join(tmpDir, 'v1-unsigned.json');
    writeFileSync(v1Path, JSON.stringify({ version: 1, bundles: sampleBundles }), 'utf8');

    const v2Seq5 = signMarketplaceIndexV2({
      catalogId: 'acme-official',
      sequence: 5,
      expiresAt: '2099-01-01T00:00:00.000Z',
      bundles: sampleBundles,
      privateKeyPem: privPemA,
      publicKeyPem: pubPemA,
    });
    const v2Seq5Path = join(tmpDir, 'v2-seq5.json');
    writeFileSync(v2Seq5Path, JSON.stringify(v2Seq5), 'utf8');

    const v2Seq4 = signMarketplaceIndexV2({
      catalogId: 'acme-official',
      sequence: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      bundles: sampleBundles,
      privateKeyPem: privPemA,
      publicKeyPem: pubPemA,
    });
    const v2Seq4Path = join(tmpDir, 'v2-seq4.json');
    writeFileSync(v2Seq4Path, JSON.stringify(v2Seq4), 'utf8');

    const runCli = async (
      subArgs: string[],
      managedPolicy: Parameters<typeof handlePluginSubcommand>[0]['managedPolicy'] = null,
    ) => {
      let out = '';
      let err = '';
      const code = await handlePluginSubcommand({
        subArgs,
        cwd: tmpDir,
        dataDir,
        output: 'json',
        managedPolicy,
        out: (s) => { out += s; },
        errOut: (s) => { err += s; },
      });
      return { code, out, err };
    };

    // 1. --require-signed refuses unsigned v1 catalog in BOTH browse and validate --index
    expect((await runCli(['bundles', 'browse', v1Path, '--require-signed'])).code).toBe(1);
    expect((await runCli(['validate', '--index', v1Path, '--require-signed'])).code).toBe(1);

    // 2. Managed policy plugins.catalog.requireSigned=true enforces signed catalog even WITHOUT --require-signed flag
    const lockedPolicy: NonNullable<Parameters<typeof handlePluginSubcommand>[0]['managedPolicy']> = {
      organization: 'Acme Corp',
      schemaVersion: 1,
      lockedSettings: {
        'plugins.catalog.requireSigned': true,
        'plugins.catalog.trustedPublisherFingerprints': [fpA],
      },
      limits: {},
    };
    expect((await runCli(['bundles', 'browse', v1Path], lockedPolicy)).code).toBe(1);
    expect((await runCli(['validate', '--index', v1Path], lockedPolicy)).code).toBe(1);

    // 3. Untrusted publisher fingerprint rejected
    expect((await runCli(['bundles', 'browse', v2Seq5Path, '--require-signed', '--trusted-publisher', fpB])).code).toBe(1);

    // 4. Valid signed v2 seq=5 succeeds and records sequence floor = 5
    const okBrowse = await runCli(['bundles', 'browse', v2Seq5Path, '--require-signed', '--trusted-publisher', fpA]);
    expect(okBrowse.code).toBe(0);
    expect(okBrowse.out).toContain('acme-pack');

    // 5. Rollback to v2 seq=4 is REFUSED by persisted sequence floor in BOTH browse and validate --index!
    const rollbackBrowse = await runCli(['bundles', 'browse', v2Seq4Path, '--require-signed', '--trusted-publisher', fpA]);
    expect(rollbackBrowse.code).toBe(1);
    expect(rollbackBrowse.out + rollbackBrowse.err).toMatch(/older one/i);

    const rollbackValidate = await runCli(['validate', '--index', v2Seq4Path, '--require-signed', '--trusted-publisher', fpA]);
    expect(rollbackValidate.code).toBe(1);
    expect(rollbackValidate.out + rollbackValidate.err).toMatch(/older one/i);

    // 6. Another publisher who gives their catalog the same name doesn't shut out the first one
    const loud = signMarketplaceIndexV2({
      catalogId: 'acme-official',
      sequence: Number.MAX_SAFE_INTEGER,
      expiresAt: '2099-01-01T00:00:00.000Z',
      bundles: sampleBundles,
      privateKeyPem: keyB.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKeyPem: pubPemB,
    });
    const loudPath = join(tmpDir, 'v2-of-another.json');
    writeFileSync(loudPath, JSON.stringify(loud), 'utf8');
    expect((await runCli(['bundles', 'browse', loudPath])).code).toBe(0);
    expect((await runCli(['bundles', 'browse', v2Seq5Path])).code).toBe(0);

    // 7. The publishers that are saved in the settings count without an option
    const settings = new Database(join(dataDir, 'goodvibes.db'));
    settings.run('CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)');
    settings.query('INSERT INTO settings VALUES (?, ?)').run('plugins.catalog.trustedPublisherFingerprints', JSON.stringify([fpA]));
    settings.close();
    expect((await runCli(['bundles', 'browse', loudPath])).code).toBe(1);
    expect((await runCli(['bundles', 'browse', v1Path])).code).toBe(1);
    expect((await runCli(['bundles', 'browse', v2Seq5Path])).code).toBe(0);
  });

  test('non-code plugin init (--kind skill|hook-pack|policy-pack) scaffolds valid starter files and packs cleanly without JS entrypoint', async () => {
    const work = makeTmp('gv-noncode-init-pack-');
    const dataDir = makeTmp('gv-noncode-home-');

    // 1. skill bundle
    const skillInit = await execPluginCli(
      ['plugin', 'init', '--id', 'my-skill', '--kind', 'skill', '--out', 'my-skill', '--json'],
      work,
      dataDir,
    );
    expect(skillInit.code).toBe(0);
    const skillSrc = join(work, 'my-skill');
    expect(existsSync(join(skillSrc, 'skills', 'my-skill', 'SKILL.md'))).toBe(true);
    const skillBundleJson = JSON.parse(readFileSync(join(skillSrc, 'goodvibes-bundle.json'), 'utf8')) as Record<string, unknown>;
    expect(skillBundleJson['kind']).toBe('skill');
    expect(skillBundleJson['files']).toEqual(['skills/my-skill/SKILL.md']);

    const skillPack = await execPluginCli(
      ['plugin', 'pack', 'my-skill', '--out', 'my-skill-dist', '--json'],
      work,
      dataDir,
    );
    expect(skillPack.code).toBe(0);
    const skillPackJson = JSON.parse(skillPack.stdout) as { ok: boolean; entry: string; files: string[] };
    expect(skillPackJson.ok).toBe(true);
    expect(skillPackJson.entry).toBe('skills/my-skill/SKILL.md');
    expect(existsSync(join(work, 'my-skill-dist', 'skills', 'my-skill', 'SKILL.md'))).toBe(true);

    // 2. hook-pack bundle
    const hookInit = await execPluginCli(
      ['plugin', 'init', '--id', 'my-hooks', '--kind', 'hook-pack', '--out', 'my-hooks', '--json'],
      work,
      dataDir,
    );
    expect(hookInit.code).toBe(0);
    const hookSrc = join(work, 'my-hooks');
    expect(existsSync(join(hookSrc, 'hooks.json'))).toBe(true);
    const hookBundleJson = JSON.parse(readFileSync(join(hookSrc, 'goodvibes-bundle.json'), 'utf8')) as Record<string, unknown>;
    expect(hookBundleJson['kind']).toBe('hook-pack');
    expect(hookBundleJson['files']).toEqual(['hooks.json']);

    const hookPack = await execPluginCli(
      ['plugin', 'pack', 'my-hooks', '--out', 'my-hooks-dist', '--json'],
      work,
      dataDir,
    );
    expect(hookPack.code).toBe(0);
    const hookPackJson = JSON.parse(hookPack.stdout) as { ok: boolean; entry: string };
    expect(hookPackJson.ok).toBe(true);
    expect(hookPackJson.entry).toBe('hooks.json');
    expect(existsSync(join(work, 'my-hooks-dist', 'hooks.json'))).toBe(true);

    // 3. policy-pack bundle
    const policyInit = await execPluginCli(
      ['plugin', 'init', '--id', 'my-policy', '--kind', 'policy-pack', '--out', 'my-policy', '--json'],
      work,
      dataDir,
    );
    expect(policyInit.code).toBe(0);
    const policySrc = join(work, 'my-policy');
    expect(existsSync(join(policySrc, 'policy.json'))).toBe(true);
    const policyBundleJson = JSON.parse(readFileSync(join(policySrc, 'goodvibes-bundle.json'), 'utf8')) as Record<string, unknown>;
    expect(policyBundleJson['kind']).toBe('policy-pack');
    expect(policyBundleJson['files']).toEqual(['policy.json']);

    const policyPack = await execPluginCli(
      ['plugin', 'pack', 'my-policy', '--out', 'my-policy-dist', '--json'],
      work,
      dataDir,
    );
    expect(policyPack.code).toBe(0);
    const policyPackJson = JSON.parse(policyPack.stdout) as { ok: boolean; entry: string };
    expect(policyPackJson.ok).toBe(true);
    expect(policyPackJson.entry).toBe('policy.json');
    expect(existsSync(join(work, 'my-policy-dist', 'policy.json'))).toBe(true);
  });

  test('plugin build propagates minRuntimeVersion from manifest.json into goodvibes-bundle.json', async () => {
    const work = makeTmp('gv-minrt-prop-');
    const dataDir = makeTmp('gv-minrt-prop-home-');

    const initRes = await execPluginCli(
      ['plugin', 'init', '--id', 'rt-prop-demo', '--kind', 'plugin', '--out', 'rt-prop-demo', '--json'],
      work,
      dataDir,
    );
    expect(initRes.code).toBe(0);
    const srcDir = join(work, 'rt-prop-demo');
    const manifestPath = join(srcDir, 'manifest.json');
    const manifestObj = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifestObj['minRuntimeVersion'] = '4.4.0';
    writeFileSync(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');

    const outDir = join(work, 'rt-prop-dist');
    const built = await buildPluginPackage({ srcDir, outDir });
    expect(built.entry).toBe('index.js');
    const outBundle = JSON.parse(readFileSync(join(outDir, 'goodvibes-bundle.json'), 'utf8')) as Record<string, unknown>;
    expect(outBundle['minRuntimeVersion']).toBe('4.4.0');
  });

  // How Bun names and writes what a style sheet uses is not documented, and can change with its version.
  test('a style sheet gets the pictures and fonts of the plugin\'s folder and no address outside, built or not', async () => {
    const srcDir = makeTmp('gv-style-sheet-');
    const files = {
      'manifest.json': JSON.stringify({ id: 'styled', name: 'styled', version: '1.0.0', description: 'x', main: 'index.js', capabilities: [] }),
      'index.js': 'import "./css/a.css";\nexport default { activate() {} };',
      'css/a.css': `@import "https://example.com/a.css";
@import url(https://example.com/b.css) layer(low);
@import "./b.css" screen;
@font-face { font-family: own; src: url("../fonts/own%20font.WOFF2?v=1#iefix"), url(https://example.com/c.woff2), url(../fonts/own.eot); }
.a { background: image-set("../img/dot.png" 1x), url(//example.com/d.png); mask: url(#here); }`,
      'css/b.css': '.b { background: url(../img/dot.png) }',
      'fonts/own font.WOFF2': 'FONT',
      'fonts/own.eot': 'EOT',
      'img/dot.png': 'DOT',
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(srcDir, name, '..'), { recursive: true });
      writeFileSync(join(srcDir, name), text);
    }
    const outDir = join(makeTmp('gv-style-sheet-out-'), 'dist');
    const built = await buildPluginPackage({ srcDir, outDir });
    const unbuilt = await bundleLimitedPluginSource(srcDir, 'index.js', { snapshot: capturePluginDirectorySnapshot(srcDir) });
    for (const css of [readFileSync(join(outDir, 'index.css'), 'utf8'), unbuilt.css ?? '']) {
      expect([...new Set(css.match(/"data:[^"]*"/g))]).toEqual([
        '"data:image/png;base64,RE9U"',
        '"data:font/woff2;base64,Rk9OVA==#iefix"',
        '"data:,"',
      ]);
      expect(css).toContain('url("#here")');
      expect(css).not.toContain('example.com');
    }
    for (const { leftOut } of [built, unbuilt]) {
      expect(leftOut.map(({ address }) => address)).toEqual([
        'https://example.com/a.css',
        'https://example.com/b.css',
        'https://example.com/c.woff2',
        '../fonts/own.eot',
        '//example.com/d.png',
      ]);
    }
  });
});
