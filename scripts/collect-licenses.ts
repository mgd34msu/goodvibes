#!/usr/bin/env bun
/**
 * Writes a folder with a list of what is built into GoodVibes, where the source of each part is,
 * and the text of its license.
 *
 *   bun scripts/collect-licenses.ts --out apps/web/dist/licenses
 *       The programs and the web app, after `bun run build:web`. The release archives hold `web-dist`,
 *       so the installer and the updater put the folder on the computer with it.
 *   bun scripts/collect-licenses.ts --out apps/web/dist/licenses --desktop x86_64-unknown-linux-gnu
 *       Adds the Rust crates of the desktop program for that target to the same folder.
 *
 * What isn't an npm package or a crate is written by hand in `licenses/`.
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import licenseTexts from 'spdx-license-list/full.js';
import { BINARY_SPECS, COMPILED_WORKER_ENTRYPOINTS } from './build-release-binaries.ts';

const REPO = resolve(import.meta.dir, '..');
const RULE = '='.repeat(78);

/** License texts that the files in `licenses/` point to. */
const COMMON_TEXTS = [
  'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'GPL-2.0', 'GPL-3.0', 'ICU', 'IJG', 'ISC', 'LGPL-2.0', 'LGPL-2.1', 'LGPL-3.0', 'MIT',
  'MPL-2.0', 'Unicode-3.0', 'Zlib',
] as const;

export interface Part {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly source: string;
  readonly by: string;
  /** Where the part lies on this computer, with its license beside it. */
  readonly folder: string;
}

const LICENSE_FILE = /^(?:.*[-_.])?(?:licen[cs]es?|copying|notices?|copyright|unlicense|third[-_]?party.*)(?:[-_.].*)?$/i;

/** The license texts a part has beside its code. */
function textsOf(part: Part): string[] {
  const names = readdirSync(part.folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name) && !/\.(?:js|ts|rs|json|toml|html)$/i.test(entry.name));
  const texts = names.map((entry) => readFileSync(join(part.folder, entry.name), 'utf8').replaceAll('\r\n', '\n').trim());
  return texts.filter((text) => text !== '');
}

/** What stands for a part that has no text of its own: the standard text of the license it names. */
function standardText(part: Part): string {
  const ids = part.license.split(/\s+(?:OR|AND)\s+|\s*\/\s*|[()]/).map((id) => id.trim()).filter(Boolean);
  const texts = ids.flatMap((id) => licenseTexts[id]?.licenseText.trim() ?? []);
  return [`License: ${part.license}. By ${part.by || 'its contributors'}. The package has no text of its own; this is the standard one.`, ...texts].join('\n\n');
}

/** Every text once, under the names of all parts that have it. */
export function textFile(title: string, parts: readonly Part[]): string {
  const byText = new Map<string, { text: string; names: string[] }>();
  for (const part of parts) {
    const own = textsOf(part);
    for (const text of own.length > 0 ? own : [standardText(part)]) {
      const key = text.replace(/\s+/g, ' ');
      const known = byText.get(key) ?? { text, names: [] };
      known.names.push(`${part.name} ${part.version}`);
      byText.set(key, known);
    }
  }
  const sections = [...byText.values()].map(({ text, names }) => `${RULE}\n${names.join('\n')}\n${RULE}\n\n${text}\n`);
  return `${title}\n\n${sections.join('\n')}`;
}

/** One line for each part: its name and version, its license, and where its source is. */
export function table(parts: readonly Part[]): string {
  const names = parts.map((part) => `${part.name} ${part.version}`);
  const nameWidth = Math.max(...names.map((name) => name.length));
  const licenseWidth = Math.max(...parts.map((part) => part.license.length));
  return parts.map((part, i) => `  ${names[i]!.padEnd(nameWidth)}  ${part.license.padEnd(licenseWidth)}  ${part.source}`.trimEnd()).join('\n');
}

function byName(parts: Iterable<Part>): Part[] {
  return [...parts].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
}

interface PackageJson {
  readonly name: string;
  readonly version: string;
  readonly license?: string | { readonly type?: string };
  readonly repository?: string | { readonly url?: string };
  readonly homepage?: string;
  readonly author?: string | { readonly name?: string };
}

function webAddress(repository: string): string {
  const plain = repository.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/^(?:ssh:\/\/)?git@([^:/]+)[:/]/, 'https://$1/').replace(/\.git$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(plain) ? `https://github.com/${plain}` : plain.replace(/^github:/, 'https://github.com/');
}

function npmPart(folder: string): Part {
  const about = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as PackageJson;
  const repository = typeof about.repository === 'string' ? about.repository : about.repository?.url;
  return {
    name: about.name,
    version: about.version,
    license: (typeof about.license === 'string' ? about.license : about.license?.type) ?? 'see its text',
    source: repository ? webAddress(repository) : about.homepage ?? `https://www.npmjs.com/package/${about.name}`,
    by: (typeof about.author === 'string' ? about.author : about.author?.name) ?? '',
    folder,
  };
}

/** The folder of the npm package a built-in file comes from. */
function packageFolder(path: string): string | undefined {
  return /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1];
}

/** The npm packages in the compiled programs. */
async function packagesOfPrograms(): Promise<Set<string>> {
  const built = await Bun.build({
    entrypoints: [...BINARY_SPECS.map((spec) => spec.entry), ...COMPILED_WORKER_ENTRYPOINTS].map((entry) => join(REPO, entry)),
    root: REPO,
    target: 'bun',
    metafile: true,
  });
  const folders = Object.keys(built.metafile?.inputs ?? {}).flatMap((path) => packageFolder(resolve(REPO, path)) ?? []);
  if (folders.length === 0) throw new Error('Bun did not say which npm packages are in the programs.');
  return new Set(folders);
}

/** The npm packages in the built web app: those its source maps name, and those it takes only styles and fonts from. */
function packagesOfWebApp(assets: string): Set<string> {
  const folders = new Set<string>();
  for (const name of readdirSync(assets).filter((file) => file.endsWith('.map'))) {
    const map = JSON.parse(readFileSync(join(assets, name), 'utf8')) as { readonly sources: readonly string[] };
    for (const source of map.sources) {
      const folder = packageFolder(resolve(assets, source));
      if (folder && existsSync(join(folder, 'package.json'))) folders.add(folder);
    }
  }
  if (folders.size === 0) throw new Error(`The source maps in ${assets} name no npm packages. Build the web app first: bun run build:web`);
  const web = JSON.parse(readFileSync(join(REPO, 'apps/web/package.json'), 'utf8')) as { readonly dependencies: Readonly<Record<string, string>> };
  for (const name of Object.keys(web.dependencies).filter((dependency) => !dependency.startsWith('@goodvibes/'))) {
    folders.add(dirname(Bun.resolveSync(`${name}/package.json`, join(REPO, 'apps/web'))));
  }
  return folders;
}

async function writeProgramsAndWebApp(out: string): Promise<void> {
  mkdirSync(out, { recursive: true });
  const parts = new Map<string, Part>();
  for (const folder of [...await packagesOfPrograms(), ...packagesOfWebApp(join(dirname(out), 'assets'))]) {
    const part = npmPart(folder);
    // The build of one package for each kind of computer; `ast-grep.txt` is about all of them.
    if (!part.name.startsWith('@ast-grep/napi-')) parts.set(`${part.name} ${part.version}`, part);
  }
  const packages = byName(parts.values());

  for (const name of readdirSync(join(REPO, 'licenses'))) copyFileSync(join(REPO, 'licenses', name), join(out, name));
  copyFileSync(join(REPO, 'LICENSE'), join(out, 'GoodVibes.txt'));
  copyFileSync(join(REPO, 'modules/mod-voice/src/capture/NOTICE.txt'), join(out, 'SpeexDSP.txt'));
  for (const id of COMMON_TEXTS) {
    const text = licenseTexts[id]?.licenseText;
    if (text === undefined) throw new Error(`No text for the license ${id}.`);
    writeFileSync(join(out, `${id}.txt`), `${text.trim()}\n`);
  }
  writeFileSync(join(out, 'npm-packages.txt'), textFile('Licenses of the npm packages in GoodVibes', packages));
  appendFileSync(join(out, 'LIST.txt'), `\n\nnpm packages in the programs and the web app\n--------------------------------------------\n\nTheir license texts are in npm-packages.txt.\n\n${table(packages)}\n`);
  console.log(`[collect-licenses] ${packages.length} npm packages -> ${out}`);
}

interface CargoMetadata {
  readonly packages: readonly {
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly license: string | null;
    readonly repository: string | null;
    readonly authors: readonly string[];
    readonly manifest_path: string;
    readonly source: string | null;
    readonly targets: readonly { readonly kind: readonly string[] }[];
  }[];
  readonly resolve: {
    readonly root: string | null;
    readonly nodes: readonly { readonly id: string; readonly deps: readonly { readonly pkg: string; readonly dep_kinds: readonly { readonly kind: string | null }[] }[] }[];
  };
}

/** The crates that end up in a Rust program: not those that only build it, nor those that only write code for it. */
export function cratesOf(manifest: string, target: string): Part[] {
  const read = Bun.spawnSync(['cargo', 'metadata', '--format-version', '1', '--locked', '--filter-platform', target, '--manifest-path', manifest], { cwd: REPO, stderr: 'inherit' });
  if (read.exitCode !== 0) throw new Error(`cargo could not say what ${manifest} is built from.`);
  const metadata = JSON.parse(read.stdout.toString()) as CargoMetadata;
  const packages = new Map(metadata.packages.map((entry) => [entry.id, entry]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const parts = new Map<string, Part>();
  const open = [metadata.resolve.root ?? ''];
  const seen = new Set(open);
  for (let id = open.pop(); id !== undefined; id = open.pop()) {
    const crate = packages.get(id);
    if (!crate || crate.targets.some((built) => built.kind.includes('proc-macro'))) continue;
    if (crate.source !== null) {
      parts.set(id, {
        name: crate.name,
        version: crate.version,
        license: (crate.license ?? 'see its text').replaceAll('/', ' OR '),
        source: crate.repository ? webAddress(crate.repository) : `https://crates.io/crates/${crate.name}`,
        by: crate.authors.map((author) => author.replace(/\s*<[^>]*>/, '')).join(', '),
        folder: dirname(crate.manifest_path),
      });
    }
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (seen.has(dep.pkg) || !dep.dep_kinds.some((use) => use.kind === null)) continue;
      seen.add(dep.pkg);
      open.push(dep.pkg);
    }
  }
  return byName(parts.values());
}

function addDesktop(out: string, target: string): void {
  if (!existsSync(join(out, 'LIST.txt'))) throw new Error(`${out} has no LIST.txt. Collect the licenses of the programs and the web app first.`);
  const crates = cratesOf(join(REPO, 'apps/desktop/src-tauri/Cargo.toml'), target);
  writeFileSync(join(out, 'desktop-crates.txt'), textFile('Licenses of the Rust crates in the GoodVibes desktop program', crates));
  appendFileSync(join(out, 'LIST.txt'), `\n\nRust crates in the desktop program\n----------------------------------\n\nTheir license texts are in desktop-crates.txt. The Rust standard library is in it too\n(https://github.com/rust-lang/rust, MIT or Apache-2.0).\n\n${table(crates)}\n`);
  console.log(`[collect-licenses] ${crates.length} Rust crates -> ${out}`);
}

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
}

if (import.meta.main) {
  const out = argument('--out');
  if (!out) throw new Error('Say where the licenses go: --out apps/web/dist/licenses');
  const target = argument('--desktop');
  if (target) addDesktop(resolve(REPO, out), target);
  else await writeProgramsAndWebApp(resolve(REPO, out));
  console.log(`[collect-licenses] ${readdirSync(resolve(REPO, out)).map((name) => basename(name)).join(', ')}`);
}
