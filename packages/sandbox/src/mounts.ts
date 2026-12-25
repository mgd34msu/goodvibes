import { existsSync } from 'node:fs';
import { runBackendSyncProbe } from './backends.ts';

/** One thing a command sees in its sandbox. */
export interface Mount {
  /**
   * `bind-try`: may be gone again before the sandbox starts. `link`: a link that covers a real file. Where the kernel (before
   * 5.2) or bubblewrap can't do that, the file itself is there, read-only.
   */
  readonly kind: 'bind' | 'bind-try' | 'ro-bind' | 'tmpfs' | 'symlink' | 'link';
  /** The real path, or where a link leads. Empty for `tmpfs`. For `link`, the path of the link. */
  readonly source: string;
  /** Where the command sees it. */
  readonly path: string;
  /** Whether it is a folder, where that is known already. */
  readonly folder?: boolean | undefined;
}

const KINDS: readonly string[] = ['bind', 'bind-try', 'ro-bind', 'tmpfs', 'symlink'];
const isKind = (kind: string): kind is Mount['kind'] => KINDS.includes(kind);

/** Bubblewrap's arguments for a mount. */
export const mountArgs = ({ kind, source, path }: Mount): readonly string[] => {
  if (kind === 'tmpfs') return ['--tmpfs', path];
  return kind === 'link' ? ['--ro-bind', path, path] : [`--${kind}`, source, path];
};

/** The mounts that bubblewrap's arguments stand for. */
export function mountsOf(args: readonly string[]): Mount[] {
  const mounts: Mount[] = [];
  for (let i = 0; i < args.length;) {
    const kind = (args[i] ?? '').replace(/^--/, '');
    if (!isKind(kind)) throw new Error(`Not a mount: ${args[i]}`);
    const hasSource = kind !== 'tmpfs';
    mounts.push({ kind, source: hasSource ? args[i + 1] ?? '' : '', path: args[i + (hasSource ? 2 : 1)] ?? '' });
    i += hasSource ? 3 : 2;
  }
  return mounts;
}

/**
 * Bubblewrap reads the list of all mounts again after each one it makes, which takes a third of a second for a home folder
 * with 300 entries. So it only makes the first few, and a helper inside the sandbox makes the others with one call each:
 *
 * - Bubblewrap shows the helper the whole computer in `HOST_FOLDER`, twice: as it is, and read-only.
 * - The helper goes into a mount namespace of its own, makes the mounts and covers `HOST_FOLDER`. Nothing can take that
 *   cover away again, and no other process of the sandbox has ever seen what is under it.
 * - It gives up all its rights, for good, and starts the command. It stays as process 1, as bubblewrap's own would.
 * - It leaves the process group of bubblewrap, which the command could end otherwise with `kill 0`. By then it no longer
 *   outlives bubblewrap: `--die-with-parent` holds from the moment it starts.
 *
 * It is written in Perl, which starts in 2 ms, and in JavaScript for computers without it.
 */
const HOST_FOLDER = '/run/goodvibes-host';
/** Made by the helper: stays empty and read-only. */
const EMPTY_FOLDER = `${HOST_FOLDER}/empty`;
const BUN_AT = '/run/goodvibes-bun';

const PERL_HELPER = String.raw`
my ($list, $host, $cwd, $mount, $unshare, $prctl, $capset) = splice @ARGV, 0, 7;
setpgrp 0, 0;
my ($none, $tmpfs, $mode) = ('none', 'tmpfs', 'mode=0755');
sub failed { print STDERR "goodvibes: the sandbox could not be set up: $_[0]: $!\n"; exit 126 }
open my $in, '<', $list or failed($list);
my @mounts = do { local $/ = "\0"; my @all = <$in>; chomp @all; @all };
close $in;
syscall($unshare, 0x20000) == 0 or failed('unshare');
sub place {
  my ($path, $folder) = @_;
  my $at = '';
  my @parts = split m{/}, substr($path, 1);
  pop @parts;
  for (@parts) { $at .= "/$_"; mkdir $at, 0755 unless -d $at }
  if ($folder) { mkdir $path, 0755 } else { open my $new, '>>', $path }
}
sub attach {
  my ($kind, $source, $path) = @_;
  return syscall($mount, $tmpfs, $path, $tmpfs, 6, $mode) if $kind eq 'tmpfs';
  return syscall($mount, $source, $path, 0, 20480, 0);
}
my $empty = "$host/empty";
mkdir $empty, 0755;
syscall($mount, $tmpfs, $empty, $tmpfs, 7, $mode) == 0 or failed($empty);
while (@mounts) {
  my ($kind, $source, $path) = splice @mounts, 0, 3;
  if ($kind eq 'symlink') {
    next if symlink($source, $path) or -l $path;
    place($path, 1);
    rmdir $path;
    symlink($source, $path) or failed($path);
    next;
  }
  if ($kind eq 'closed') {
    syscall($mount, $none, $path, 0, 4135, 0) == 0 or syscall($mount, $none, $path, 0, 4143, 0) == 0 or failed($path);
    next;
  }
  if ($kind eq 'link') {
    my ($itself, $made) = ('', syscall(428, -100, $source, 0x80101));
    next if $made >= 0 && syscall(429, $made, $itself, -100, $path, 4) == 0;
    $source = "$host/fixed$path";
  }
  next if attach($kind, $source, $path) == 0;
  if ($kind ne 'tmpfs' && !-e $source) {
    $kind eq 'bind-try' or failed($source);
    rmdir $path or unlink $path;
    next;
  }
  place($path, $kind eq 'tmpfs' || -d $source);
  attach($kind, $source, $path) == 0 or failed($path);
}
syscall($mount, $tmpfs, $host, $tmpfs, 7, $mode) == 0 or failed($host);
chdir $cwd or failed($cwd);
for (0 .. 63) { last if syscall($prctl, 24, $_, 0, 0, 0) != 0 }
syscall($prctl, 47, 4, 0, 0, 0);
my ($who, $rights) = (pack('L2', 0x20080522, 0), pack('L6', 0, 0, 0, 0, 0, 0));
syscall($capset, $who, $rights) == 0 or failed('capset');
$ENV{PWD} = $cwd;
delete $ENV{PERL_BADLANG};
my $command = fork;
defined $command or failed('fork');
if (!$command) {
  exec { $ARGV[0] } @ARGV or print STDERR "goodvibes: $ARGV[0]: $!\n";
  exit 127;
}
while ((my $ended = wait) != -1) {
  exit($? & 127 ? 128 + ($? & 127) : $? >> 8) if $ended == $command;
}
exit 1;
`;

const BUN_HELPER = String.raw`
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmdirSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import { dirname } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
const [list, host, cwd, , , , capset, ...command] = process.argv.slice(1);
const failed = (what) => { process.stderr.write("goodvibes: the sandbox could not be set up: " + what + "\n"); process.exit(126); };
const { i32, i64, u64, cstring } = FFIType;
let c;
for (const name of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"]) {
  try {
    c = dlopen(name, {
      mount: { args: [cstring, cstring, FFIType.ptr, u64, FFIType.ptr], returns: i32 },
      unshare: { args: [i32], returns: i32 },
      setpgid: { args: [i32, i32], returns: i32 },
      prctl: { args: [i32, u64, u64, u64, u64], returns: i32 },
      syscall: { args: [i64, i64, i64, i64, i64, i64], returns: i64 },
    }).symbols;
    break;
  } catch {}
}
if (!c) failed("libc");
c.setpgid(0, 0);
const s = (text) => Buffer.from(text + "\0");
const all = readFileSync(list, "utf8").split("\0");
if (c.unshare(0x20000) !== 0) failed("unshare");
const isFolder = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };
const place = (path, folder) => {
  try {
    mkdirSync(folder ? path : dirname(path), { recursive: true, mode: 0o755 });
    if (!folder) closeSync(openSync(path, "a"));
  } catch {}
};
const link = (to, path) => { try { symlinkSync(to, path); return true; } catch (err) { return err.code === "EEXIST"; } };
const attach = (kind, source, path) => (kind === "tmpfs"
  ? c.mount(s("tmpfs"), s(path), s("tmpfs"), 6n, s("mode=0755"))
  : c.mount(s(source), s(path), null, 20480n, null)) === 0;
const attachLink = (source, path) => {
  const texts = [s(source), s(path), s("")];
  const [from, to, itself] = texts.map((text) => BigInt(ptr(text)));
  const made = c.syscall(428n, -100n, from, 0x80101n, 0n, 0n);
  return Number(made) >= 0 && Number(c.syscall(429n, made, itself, -100n, to, 4n)) === 0 && texts.length > 0;
};
place(host + "/empty", true);
if (c.mount(s("tmpfs"), s(host + "/empty"), s("tmpfs"), 7n, s("mode=0755")) !== 0) failed(host + "/empty");
for (let i = 0; i + 2 < all.length; i += 3) {
  let [kind, source, path] = all.slice(i, i + 3);
  if (kind === "link") {
    if (attachLink(source, path)) continue;
    source = host + "/fixed" + path;
  }
  if (kind === "symlink") {
    if (link(source, path)) continue;
    place(dirname(path), true);
    if (!link(source, path)) failed(path);
  } else if (kind === "closed") {
    if (c.mount(s("none"), s(path), null, 4135n, null) !== 0 && c.mount(s("none"), s(path), null, 4143n, null) !== 0) failed(path);
  } else if (!attach(kind, source, path)) {
    if (kind !== "tmpfs" && !existsSync(source)) {
      if (kind !== "bind-try") failed(source);
      try { rmdirSync(path); } catch { try { unlinkSync(path); } catch {} }
      continue;
    }
    place(path, kind === "tmpfs" || isFolder(source));
    if (!attach(kind, source, path)) failed(path);
  }
}
if (c.mount(s("tmpfs"), s(host), s("tmpfs"), 7n, s("mode=0755")) !== 0) failed(host);
process.chdir(cwd);
for (let cap = 0n; cap < 64n; cap += 1n) if (c.prctl(24, cap, 0n, 0n, 0n) !== 0) break;
c.prctl(47, 4n, 0n, 0n, 0n);
const [who, rights] = [new Uint32Array([0x20080522, 0]), new Uint32Array(6)];
if (Number(c.syscall(BigInt(capset), BigInt(ptr(who)), BigInt(ptr(rights)), 0n, 0n, 0n)) !== 0) failed("capset");
const { BUN_BE_BUN, ...env } = process.env;
try {
  const ended = Bun.spawnSync(command, { env: { ...env, PWD: cwd }, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(ended.signalCode ? 128 + (constants.signals[ended.signalCode] ?? 0) : ended.exitCode);
} catch (err) {
  process.stderr.write("goodvibes: " + command[0] + ": " + (err instanceof Error ? err.message : String(err)) + "\n");
  process.exit(127);
}
`;

/** The numbers of `mount`, `unshare`, `prctl` and `capset`. */
const CALLS: Readonly<Partial<Record<NodeJS.Architecture, readonly number[]>>> = {
  x64: [165, 272, 157, 126],
  arm64: [40, 97, 167, 91],
};

export type MountHelper = 'perl' | 'bun';

const RIGHTS = ['--cap-drop', 'ALL', '--cap-add', 'CAP_SYS_ADMIN', '--cap-add', 'CAP_SETPCAP'];
const PERL = '/usr/bin/perl';

const helperCommand = (helper: MountHelper, list: string, cwd: string, argv: readonly string[]): string[] => [
  ...(helper === 'perl' ? [PERL, '-e', PERL_HELPER, '--'] : [BUN_AT, '-e', BUN_HELPER, '--']),
  list, HOST_FOLDER, cwd, ...(CALLS[process.arch] ?? []).map(String), ...argv,
];

/** What the helper needs before it can start. */
const helperNeeds = (helper: MountHelper): readonly string[] => (
  helper === 'perl' ? ['--setenv', 'PERL_BADLANG', '0'] : ['--ro-bind', process.execPath, BUN_AT, '--setenv', 'BUN_BE_BUN', '1']
);

const found = new Map<string, MountHelper | null>();

/** Which helper works on this computer. Tried once, with nothing to mount. */
export function detectMountHelper(bwrap: string): MountHelper | null {
  const known = found.get(bwrap);
  if (known !== undefined) return known;
  const works = (helper: MountHelper): boolean => {
    if (!CALLS[process.arch] || !existsSync(helper === 'perl' ? PERL : process.execPath)) return false;
    try {
      return runBackendSyncProbe(
        [
          bwrap, '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/run', '--dir', HOST_FOLDER, ...helperNeeds(helper),
          '--unshare-pid', '--as-pid-1', '--die-with-parent', ...RIGHTS, '--',
          ...helperCommand(helper, '/dev/null', '/', ['true']),
        ],
        { stdout: 'ignore', stderr: 'ignore' },
      ).exitCode === 0;
    } catch {
      return false;
    }
  };
  const helper = works('perl') ? 'perl' : works('bun') ? 'bun' : null;
  found.set(bwrap, helper);
  return helper;
}

/** What to put in the helper's list. The `closed` mounts become read-only in the end. */
export function helperList(mounts: readonly Mount[], closed: readonly string[]): string {
  const toClose = new Set(closed);
  const aboveOthers = new Set<string>();
  for (const { path } of mounts) {
    for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
      const above = path.slice(0, cut);
      if (aboveOthers.has(above)) break;
      aboveOthers.add(above);
    }
  }
  const fields = mounts.flatMap(({ kind, source, path }) => {
    if (kind === 'symlink') return [kind, source, path];
    if (kind !== 'tmpfs') return [kind, `${HOST_FOLDER}/${kind === 'ro-bind' ? 'fixed' : 'real'}${source}`, path];
    // A `tmpfs` takes five times as long as a bind, so all folders that stay empty are the same one.
    return !aboveOthers.has(path) && toClose.delete(path) ? ['bind', EMPTY_FOLDER, path] : [kind, source, path];
  });
  return [...fields, ...[...toClose].flatMap((path) => ['closed', '', path])].map((field) => `${field}\0`).join('');
}

/** Bubblewrap's last arguments for a command whose other mounts the helper makes. `list` is the file with them. */
export const helperArgs = (helper: MountHelper, list: string, cwd: string, argv: readonly string[]): string[] => [
  '--bind', '/', `${HOST_FOLDER}/real`,
  '--ro-bind', '/', `${HOST_FOLDER}/fixed`,
  ...helperNeeds(helper),
  '--chdir', '/',
  '--as-pid-1',
  ...RIGHTS,
  '--',
  ...helperCommand(helper, `${HOST_FOLDER}/fixed${list}`, cwd, argv),
];
