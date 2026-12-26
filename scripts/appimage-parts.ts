#!/usr/bin/env bun
/**
 * What the AppImage of the desktop app brings from Ubuntu. Runs on the Ubuntu that packs it.
 *
 *   bun scripts/appimage-parts.ts --collect <folder of an AppImage> --out <folder>
 *       Names in ubuntu-packages.txt the package of each file, with the address where exactly its source is. `doc` gets the
 *       copyright file of each package, and `common-licenses` the texts that these point to.
 *   bun scripts/appimage-parts.ts --check <folder of an AppImage>
 *       Refuses an AppImage that systems with an older C library couldn't start, or whose list doesn't name what is in it.
 */

import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

/** That of the Ubuntu which packs the AppImage. docs/web-desktop-and-remote.md names it. */
const NEWEST_GLIBC = '2.39';
const LIST = 'usr/lib/GoodVibes/licenses/ubuntu-packages.txt';
const DPKG = '/var/lib/dpkg/info';

/** What GoodVibes, Tauri and linuxdeploy put there, and what is written while the AppImage is packed. */
const NOT_FROM_UBUNTU = [
  /^[^/]+$/,
  /^apprun-hooks\//,
  /^usr\/bin\/goodvibes-(?:daemon|desktop)$/,
  /^usr\/lib\/GoodVibes\//,
  /^usr\/lib\/gstreamer-1\.0\/libgsttauriasset\.so$/,
  /^usr\/share\/(?:applications|common-licenses|doc|icons|pixmaps)\//,
  /\/(?:gschemas\.compiled|\w+\.cache)$/,
];

interface Source {
  readonly name: string;
  readonly version: string;
}

function run(...argv: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(argv);
  if (exitCode !== 0) throw new Error(`${argv.join(' ')}: ${stderr.toString().trim()}`);
  return stdout.toString();
}

function filesIn(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)))
    .sort();
}

/** Where a file is in both, although an AppImage has no folder for each kind of processor and some of Ubuntu's folders are links. */
const placeOf = (path: string): string => path.replace(/^\/?(?:usr\/)?/, '').replace('x86_64-linux-gnu/', '');

/** The packages of Ubuntu that the files of an AppImage are from. */
function packagesIn(appDir: string): string[] {
  const owners = new Map<string, { place: string; name: string }[]>();
  for (const list of readdirSync(DPKG).filter((name) => name.endsWith('.list'))) {
    const name = list.replace(/(?::\w+)?\.list$/, '');
    for (const path of readFileSync(join(DPKG, list), 'utf8').split('\n')) {
      const known = owners.get(basename(path));
      const owner = { place: placeOf(path), name };
      if (known) known.push(owner);
      else owners.set(basename(path), [owner]);
    }
  }
  const found = new Set<string>();
  for (const file of filesIn(appDir)) {
    if (NOT_FROM_UBUNTU.some((pattern) => pattern.test(file))) continue;
    const named = owners.get(basename(file)) ?? [];
    const there = named.filter(({ place }) => place === placeOf(file));
    const [owner, ...others] = new Set((there.length > 0 ? there : named).map(({ name }) => name));
    if (owner === undefined) throw new Error(`No package of Ubuntu has ${file}`);
    if (others.length > 0) throw new Error(`${file} can be from ${[owner, ...others].join(' or ')}`);
    found.add(owner);
  }
  return [...found].sort();
}

function listOf(packages: readonly string[]): string {
  const sourceOf = new Map<string, Source>();
  for (const line of run('dpkg-query', '-W', '-f', '${Package}\\t${source:Package}\\t${source:Version}\\n').trim().split('\n')) {
    const [name = '', source = '', version = ''] = line.split('\t');
    sourceOf.set(name, { name: source, version });
  }
  const parts = new Map<string, { source: Source; packages: string[] }>();
  for (const name of packages) {
    const source = sourceOf.get(name);
    if (!source) throw new Error(`dpkg doesn't know the package ${name}`);
    const key = `${source.name} ${source.version}`;
    const part = parts.get(key) ?? { source, packages: [] };
    part.packages.push(name);
    parts.set(key, part);
  }
  const system = /^PRETTY_NAME="(.+)"$/m.exec(readFileSync('/etc/os-release', 'utf8'))?.[1] ?? 'Ubuntu';
  const title = `What this AppImage brings from ${system}`;
  const rows = [...parts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, part]) => [
    key,
    `  https://launchpad.net/ubuntu/+source/${part.source.name}/${part.source.version}`,
    `  ${part.packages.join(', ')}`,
  ].join('\n'));
  return `${title}
${'='.repeat(title.length)}

Each part with the name and version of its source package, the address where exactly this source is, and the packages of
Ubuntu that the files in the AppImage are from. The files are those of Ubuntu; only the path on which they find each other
is set anew. The copyright and license of each package is in usr/share/doc in the AppImage, and the texts of the GNU and
other licenses that these name are in usr/share/common-licenses.

${rows.join('\n\n')}
`;
}

function collect(appDir: string, out: string): void {
  const packages = packagesIn(appDir);
  mkdirSync(out, { recursive: true });
  for (const name of packages) {
    mkdirSync(join(out, 'doc', name), { recursive: true });
    writeFileSync(join(out, 'doc', name, 'copyright'), readFileSync(`/usr/share/doc/${name}/copyright`));
  }
  cpSync('/usr/share/common-licenses', join(out, 'common-licenses'), { recursive: true, dereference: true });
  writeFileSync(join(out, 'ubuntu-packages.txt'), listOf(packages));
  console.log(`[appimage-parts] ${packages.length} packages of Ubuntu -> ${out}`);
}

const isNewer = (version: string, than: string): boolean => Bun.semver.order(`${version}.0`, `${than}.0`) > 0;

function check(appDir: string): void {
  const tooNew = filesIn(appDir).flatMap((file) => {
    const path = join(appDir, file);
    if (!readFileSync(path).subarray(0, 4).equals(Buffer.from('\x7fELF', 'latin1'))) return [];
    const needs = [...run('readelf', '--version-info', '--wide', path).matchAll(/Name: GLIBC_(\d+\.\d+)/g)].map(([, version = '']) => version);
    const newest = needs.reduce((most, version) => (isNewer(version, most) ? version : most), '0.0');
    return isNewer(newest, NEWEST_GLIBC) ? [`  ${file} needs glibc ${newest}`] : [];
  });
  if (tooNew.length > 0) {
    throw new Error(`The AppImage has to start with glibc ${NEWEST_GLIBC}, but it was packed on a newer system:\n${tooNew.join('\n')}`);
  }
  const packages = packagesIn(appDir);
  if (readFileSync(join(appDir, LIST), 'utf8') !== listOf(packages)) throw new Error(`${LIST} doesn't name what is in the AppImage`);
  const missing = packages.filter((name) => !filesIn(join(appDir, 'usr/share/doc')).includes(`${name}/copyright`));
  if (missing.length > 0) throw new Error(`The AppImage lacks the copyright files of ${missing.join(', ')}`);
  console.log(`[appimage-parts] starts with glibc ${NEWEST_GLIBC}, and names its ${packages.length} packages of Ubuntu`);
}

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  const value = at < 0 ? undefined : process.argv[at + 1];
  return value === undefined ? undefined : resolve(value);
}

const [collected, out, checked] = [argument('--collect'), argument('--out'), argument('--check')];
if (collected && out) collect(collected, out);
else if (checked) check(checked);
else throw new Error('Say what to do: --collect <folder of an AppImage> --out <folder>, or --check <folder of an AppImage>');
