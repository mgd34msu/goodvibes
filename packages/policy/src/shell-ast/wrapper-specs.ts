/**
 * Canonical wrapper option-flag tables (`WRAPPER_SPECS`) and Clap optional-value
 * matching helpers extracted from `walk-wrappers.ts`.
 */

import type { ShellWord } from './tokenizer.ts';
import type { WrapperSpec } from './walk-types.ts';

const flags = (...names: string[]): ReadonlySet<string> => new Set(names);

export const SETARCH_ARCH_RE =
  /^(?:linux32|linux64|uname26|i[3-6]86|i[3-6]86-linux|x86_64|x86_64-linux|amd64|aarch64|arm64|arm(?:v[4-8][bl]?|h|l)?|ppc(?:32|64|64le)?|powerpc(?:32|64|64le)?|s390x?|sparc(?:32(?:bash)?|64)?|mips(?:32|64)?|riscv(?:32|64)|loongarch(?:32|64)|alpha|ia64|parisc(?:32|64)?|hppa(?:32|64)?|m68k|sh[34][a-z]*|xtensa)$/i;

const SETARCH_BOOL_LONG_FLAGS = flags(
  '--verbose', '--addr-no-randomize', '--fdpic-funcptrs', '--mmap-page-zero',
  '--addr-compat-layout', '--read-implies-exec', '--addr-limit-32bit', '--32bit',
  '--short-inode', '--whole-seconds', '--sticky-timeouts', '--addr-limit-3gb', '--3gb', '--4gb',
  '--uname-2.6', '--list', '--help', '--version',
);
const SETARCH_BOOL_SHORT_FLAGS = flags('-B', '-F', '-I', '-L', '-R', '-S', '-T', '-X', '-Z', '-3', '-v', '-h', '-V');

const SETARCH_ALIAS_SPEC: WrapperSpec = {
  valueFlags: flags('-p', '--pid'),
  optionalLongFlags: flags('--show'),
  boolLongFlags: SETARCH_BOOL_LONG_FLAGS,
  boolShortFlags: SETARCH_BOOL_SHORT_FLAGS,
};

const GDB_WRAPPER_SPEC: WrapperSpec = {
  commandFlags: flags('-ex', '--ex', '-eval-command', '--eval-command', '-iex', '--iex', '-init-eval-command', '--init-eval-command'),
  valueFlags: flags(
    '-x', '-command', '--command', '-ix', '-init-command', '--init-command',
    '-d', '--directory', '-e', '--exec', '-s', '--symbols', '-se', '-c', '--core',
    '-p', '--pid', '-b', '--baud', '-l', '--timeout', '-t', '--tty', '-i', '--interpreter',
    '-data-directory', '--data-directory',
  ),
  boolLongFlags: flags(
    '-batch', '--batch', '-batch-silent', '--batch-silent', '-args', '--args',
    '-q', '-quiet', '--quiet', '-silent', '--silent', '-n', '-nh', '-nx', '--nh', '--nx',
    '-nw', '--nw', '-tui', '--tui', '-w', '-f', '-fullname', '--fullname',
    '-readnow', '--readnow', '-readnever', '--readnever', '-statistics', '--statistics',
    '-return-child-result', '--return-child-result', '-write', '--write',
    '-help', '--help', '-h', '-version', '--version', '-v', '-configuration', '--configuration',
  ),
  chdirFlags: flags('-cd', '--cd'),
  runsRest: false,
};

export const WRAPPER_SPECS: Readonly<Record<string, WrapperSpec>> = {
  sudo: {
    valueFlags: flags('-a', '--auth-type', '-u', '--user', '-g', '--group', '-C', '--close-from', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot'),
    boolLongFlags: flags(
      '--askpass', '--background', '--bell', '--edit', '--help', '--invalid-timestamp', '--kill', '--list',
      '--login', '--non-interactive', '--remove-timestamp', '--reset-timestamp', '--set-home', '--shell',
      '--stdin', '--validate', '--version',
    ),
    boolShortFlags: flags('-A', '-b', '-B', '-e', '-E', '-H', '-i', '-k', '-K', '-l', '-n', '-N', '-P', '-s', '-S', '-v', '-V'),
    optionalLongFlags: flags('--preserve-env'),
    chdirFlags: flags('-D', '--chdir'),
  },
  doas: {
    valueFlags: flags('-u', '-C', '-a'),
    boolShortFlags: flags('-L', '-n', '-s'),
  },
  env: {
    valueFlags: flags('-u', '--unset', '-a', '--argv0', '-P'),
    boolLongFlags: flags('--ignore-environment', '--null', '--debug', '--list-signal-handling', '--help', '--version'),
    boolShortFlags: flags('-i', '-0', '-v', '-h', '-V'),
    optionalLongFlags: flags('--default-signal', '--ignore-signal', '--block-signal'),
    commandFlags: flags('-S', '--split-string'),
    chdirFlags: flags('-C', '--chdir'),
  },
  nohup: {
    boolLongFlags: flags('--help', '--version'),
    boolShortFlags: flags(),
  },
  nice: {
    valueFlags: flags('-n', '--adjustment'),
    boolLongFlags: flags('--help', '--version'),
    boolShortFlags: flags(),
  },
  time: {
    valueFlags: flags('-f', '--format', '-o', '--output'),
    boolLongFlags: flags('--portability', '--verbose', '--append', '--quiet', '--help', '--version'),
    boolShortFlags: flags('-p', '-v', '-a', '-q', '-h', '-V'),
    sameShell: true,
  },
  command: {
    boolShortFlags: flags('-p', '-v', '-V'),
    sameShell: true,
    bypassFunctions: true,
  },
  builtin: {
    boolShortFlags: flags(),
    sameShell: true,
    bypassFunctions: true,
  },
  exec: {
    valueFlags: flags('-a'),
    boolShortFlags: flags('-c', '-l'),
  },
  setsid: {
    boolLongFlags: flags('--ctty', '--fork', '--wait', '--help', '--version'),
    boolShortFlags: flags('-c', '-f', '-w', '-h', '-V'),
  },
  chronic: {
    boolShortFlags: flags('-v', '-e'),
  },
  unbuffer: {
    boolShortFlags: flags('-p'),
  },
  caffeinate: {
    valueFlags: flags('-w', '-t'),
    boolShortFlags: flags('-d', '-i', '-m', '-s', '-u'),
  },
  timeout: {
    valueFlags: flags('-k', '--kill-after', '-s', '--signal'),
    boolLongFlags: flags('--preserve-status', '--foreground', '--verbose', '--help', '--version'),
    boolShortFlags: flags('-v', '-h', '-V'),
    positionals: 1,
  },
  flock: {
    valueFlags: flags('-w', '--wait', '--timeout', '-E', '--conflict-exit-code', '--start', '--length'),
    boolLongFlags: flags('--shared', '--exclusive', '--unlock', '--nonblock', '--nb', '--no-fork', '--close', '--verbose', '--help', '--version'),
    boolShortFlags: flags('-s', '-x', '-e', '-u', '-n', '-F', '-o', '-v', '-h', '-V'),
    commandFlags: flags('-c', '--command'),
    positionals: 1,
  },
  watch: {
    valueFlags: flags('-n', '--interval', '-q', '--equexit', '-s', '--shotsdir'),
    boolLongFlags: flags('--beep', '--color', '--errexit', '--chgexit', '--exec', '--precise', '--no-title', '--no-wrap', '--no-rerun', '--help', '--version'),
    boolShortFlags: flags('-b', '-c', '-e', '-g', '-p', '-t', '-w', '-x', '-r', '-h', '-v'),
    optionalLongFlags: flags('--differences'),
    attachedOptionalFlags: flags('-d'),
  },
  'systemd-run': {
    valueFlags: flags(
      '-p', '--property', '-u', '--unit', '-E', '--setenv', '--uid', '--gid', '--slice', '--description',
      '-H', '--host', '-M', '--machine', '-C', '--capsule', '--expand-environment', '--service-type',
      '--nice', '--root-directory', '--output', '--json', '--job-mode', '--background',
      '--path-property', '--socket-property', '--timer-property',
      '--on-active', '--on-boot', '--on-startup', '--on-unit-active', '--on-unit-inactive', '--on-calendar',
    ),
    boolLongFlags: flags(
      '--user', '--system', '--scope', '--service', '--remain-after-exit', '--send-sighup', '--quiet',
      '--no-block', '--wait', '--pipe', '--pty', '--shell', '--collect', '--same-dir', '--slice-inherit',
      '--no-ask-password', '--help', '--version',
    ),
    boolShortFlags: flags('-G', '-t', '-P', '-S', '-d', '-q', '-r', '-h', '-V'),
    chdirFlags: flags('--working-directory'),
  },
  script: {
    valueFlags: flags('-T', '--log-timing', '-I', '--log-in', '-O', '--log-out', '-B', '--log-io', '-E', '--echo', '-m', '--logging-format', '-o', '--output-limit'),
    boolLongFlags: flags('--append', '--return', '--flush', '--force', '--quiet', '--help', '--version'),
    boolShortFlags: flags('-a', '-e', '-f', '-q', '-h', '-V'),
    optionalLongFlags: flags('--timing'),
    attachedOptionalFlags: flags('-t'),
    commandFlags: flags('-c', '--command'),
    runsRest: false,
  },
  xargs: {
    valueFlags: flags('-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-J', '-L', '-n', '--max-args', '-P', '--max-procs', '-R', '-s', '-S', '--max-chars', '--process-slot-var'),
    boolLongFlags: flags('--null', '--no-run-if-empty', '--interactive', '--verbose', '--exit', '--open-tty', '--show-limits', '--help', '--version'),
    boolShortFlags: flags('-0', '-o', '-p', '-r', '-t', '-x', '-h', '-V'),
    optionalLongFlags: flags('--replace', '--eof', '--max-lines'),
    attachedOptionalFlags: flags('-i', '-e', '-l'),
  },
  taskset: {
    boolLongFlags: flags('--pid', '--cpu-list', '--all-tasks', '--help', '--version'),
    boolShortFlags: flags('-p', '-c', '-a', '-h', '-V'),
    positionals: 1,
    positionalPattern: /^(?:0x)?[0-9a-fA-F]+$/,
  },
  chrt: {
    valueFlags: flags('-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline'),
    boolLongFlags: flags('--batch', '--deadline', '--fifo', '--idle', '--other', '--rr', '--reset-on-fork', '--all-tasks', '--pid', '--verbose', '--max', '--help', '--version'),
    boolShortFlags: flags('-b', '-d', '-f', '-i', '-o', '-r', '-R', '-a', '-p', '-v', '-m', '-h', '-V'),
    positionals: 1,
    positionalPattern: /^\d+$/,
  },
  ionice: {
    valueFlags: flags('-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'),
    boolLongFlags: flags('--ignore', '--help', '--version'),
    boolShortFlags: flags('-t', '-h', '-V'),
  },
  stdbuf: {
    valueFlags: flags('-i', '--input', '-o', '--output', '-e', '--error'),
    boolLongFlags: flags('--help', '--version'),
    boolShortFlags: flags('-h', '-V'),
  },
  strace: {
    valueFlags: flags(
      '-e', '-o', '-p', '-s', '-u', '-P', '-E', '--env',
      '-a', '-b', '-I', '-O', '-S', '-U', '-X',
      '--argv0', '--columns', '--detach-on', '--interruptible', '--overhead', '--output', '--pid',
      '--sort-by', '--string-limit', '--summary-columns', '--trace', '--trace-path', '--user',
      '--signal', '--status', '--decode-pids', '--syscall-limit',
      '--const-print-style', '--summary-sort-by', '--summary-syscall-overhead', '--trace-fds',
      '--read', '--write', '--fault', '--inject', '--raw', '--abbrev', '--silence', '--quiet', '--verbose', '--kvm',
    ),
    boolLongFlags: flags(
      '--follow-forks', '--output-separately', '--instruction-pointer', '--syscall-number',
      '--relative-timestamps', '--syscall-times', '--summary-only', '--summary', '--no-abbrev',
      '--successful-only', '--failed-only', '--seccomp-bpf', '--debug', '--help', '--version',
    ),
    boolShortFlags: flags('-c', '-C', '-d', '-D', '-f', '-h', '-i', '-k', '-n', '-q', '-r', '-t', '-T', '-v', '-V', '-w', '-x', '-y', '-z', '-Z'),
    optionalLongFlags: flags(
      '--timestamps', '--decode-fds', '--absolute-timestamps', '--always-show-pid',
      '--daemonize', '--stack-traces', '--strings-in-hex', '--quiet', '--verbose',
    ),
  },
  ltrace: {
    valueFlags: flags(
      '-e', '-o', '-p', '-s', '-u', '-l',
      '-a', '-A', '-D', '--debug', '-F', '-n', '--indent', '-w', '--where', '-x',
      '--config', '--align', '--library', '--output',
    ),
    boolLongFlags: flags('--demangle', '--follow', '--count', '--syscalls', '--no-signals', '--help', '--version'),
    boolShortFlags: flags('-b', '-c', '-C', '-f', '-g', '-h', '-i', '-L', '-r', '-S', '-t', '-T', '-V'),
  },
  su: {
    valueFlags: flags('-s', '--shell', '-g', '--group', '-G', '--supp-group', '-w', '--whitelist-environment'),
    boolLongFlags: flags('--login', '--fast', '--preserve-environment', '--pty', '--help', '--version'),
    boolShortFlags: flags('-l', '-m', '-p', '-f', '-P', '-h', '-V'),
    commandFlags: flags('-c', '--command', '--session-command'),
    runsRest: false,
  },
  runuser: {
    valueFlags: flags('-u', '--user', '-g', '--group', '-G', '--supp-group', '-s', '--shell', '-w', '--whitelist-environment'),
    boolLongFlags: flags('--login', '--fast', '--preserve-environment', '--pty', '--help', '--version'),
    boolShortFlags: flags('-l', '-m', '-p', '-f', '-P', '-h', '-V'),
    commandFlags: flags('-c', '--command', '--session-command'),
    runsRest: false,
  },
  setpriv: {
    valueFlags: flags(
      '--reuid', '--regid', '--groups', '--bounding-set', '--inh-caps', '--ambient-caps',
      '--securebits', '--pdeathsig', '--selinux-label', '--apparmor-profile',
      '--landlock-access', '--landlock-rule', '--ptracer',
    ),
    boolLongFlags: flags(
      '--dump', '--clear-groups', '--init-groups', '--keep-groups', '--list-caps',
      '--no-new-privs', '--reset-env', '--help', '--version',
    ),
    boolShortFlags: flags('-d', '-h', '-V'),
  },
  prlimit: {
    valueFlags: flags('-p', '--pid', '-o', '--output'),
    boolLongFlags: flags('--raw', '--noheadings', '--verbose', '--help', '--version'),
    boolShortFlags: flags('-h', '-V'),
    optionalLongFlags: flags(
      '--core', '--data', '--nice', '--fsize', '--sigpending', '--memlock', '--rss',
      '--nofile', '--msgqueue', '--rtprio', '--stack', '--cpu', '--nproc', '--as', '--locks', '--rttime',
    ),
    attachedOptionalFlags: flags('-c', '-d', '-e', '-f', '-i', '-l', '-m', '-n', '-q', '-r', '-s', '-t', '-u', '-v', '-x', '-y'),
  },
  setarch: {
    valueFlags: flags('-p', '--pid'),
    optionalLongFlags: flags('--show'),
    boolLongFlags: SETARCH_BOOL_LONG_FLAGS,
    boolShortFlags: SETARCH_BOOL_SHORT_FLAGS,
    positionals: 1,
    positionalPattern: SETARCH_ARCH_RE,
  },
  linux64: SETARCH_ALIAS_SPEC,
  linux32: SETARCH_ALIAS_SPEC,
  uname26: SETARCH_ALIAS_SPEC,
  unshare: {
    valueFlags: flags(
      '-S', '--setuid', '-G', '--setgid', '-R', '--root', '-l', '--load-interp', '--propagation',
      '--setgroups', '--map-user', '--map-group', '--map-users', '--map-groups', '--owner',
      '--monotonic', '--boottime',
    ),
    optionalLongFlags: flags(
      '--mount', '--uts', '--ipc', '--net', '--pid', '--user', '--cgroup', '--time',
      '--kill-child', '--mount-proc', '--mount-binfmt',
    ),
    attachedOptionalFlags: flags('-m', '-u', '-i', '-n', '-p', '-U', '-C', '-T'),
    boolLongFlags: flags(
      '--fork', '--map-root-user', '--map-current-user', '--map-auto', '--map-subids',
      '--forward-signals', '--keep-caps', '--help', '--version',
    ),
    boolShortFlags: flags('-f', '-r', '-c', '-h', '-V'),
    chdirFlags: flags('-w', '--wd'),
  },
  nsenter: {
    valueFlags: flags('-t', '--target', '-N', '--net-socket', '-W', '--wdns'),
    optionalLongFlags: flags(
      '--mount', '--uts', '--ipc', '--net', '--pid', '--user', '--cgroup', '--time',
      '--root', '--wd', '--setuid', '--setgid',
    ),
    boolLongFlags: flags(
      '--all', '--user-parent', '--preserve-credentials', '--no-fork', '--follow-context',
      '--keep-caps', '--env', '--join-cgroup', '--help', '--version',
    ),
    boolShortFlags: flags('-a', '-e', '-F', '-c', '-Z', '-h', '-V'),
    attachedOptionalFlags: flags('-m', '-u', '-i', '-n', '-p', '-C', '-U', '-T', '-r', '-w', '-S', '-G'),
  },
  chroot: {
    valueFlags: flags('--userspec', '--groups'),
    boolLongFlags: flags('--skip-chdir', '--help', '--version'),
    boolShortFlags: flags('-h', '-V'),
    positionals: 1,
  },
  sg: {
    commandFlags: flags('-c'),
    boolShortFlags: flags(),
    positionals: 1,
    runsRest: false,
  },
  pkexec: {
    valueFlags: flags('--user'),
    boolLongFlags: flags('--disable-internal-agent', '--keep-cwd', '--help', '--version'),
    boolShortFlags: flags(),
  },
  bwrap: {
    valueFlags: flags(
      '--args', '--userns', '--userns2', '--pidns', '--uid', '--gid', '--hostname',
      '--unsetenv', '--lock-file', '--sync-fd', '--proc', '--dev', '--tmpfs', '--mqueue',
      '--dir', '--remount-ro', '--size', '--perms', '--seccomp', '--add-seccomp-fd',
      '--exec-label', '--file-label', '--block-fd', '--userns-block-fd', '--info-fd',
      '--json-status-fd', '--cap-add', '--cap-drop', '--argv0',
      '--overlay-src', '--tmp-overlay', '--ro-overlay',
    ),
    multiValueFlags: {
      '--bind': 2,
      '--bind-try': 2,
      '--dev-bind': 2,
      '--dev-bind-try': 2,
      '--ro-bind': 2,
      '--ro-bind-try': 2,
      '--bind-fd': 2,
      '--ro-bind-fd': 2,
      '--file': 2,
      '--bind-data': 2,
      '--ro-bind-data': 2,
      '--symlink': 2,
      '--setenv': 2,
      '--chmod': 2,
      '--overlay': 3,
    },
    boolLongFlags: flags(
      '--help', '--version', '--unshare-all', '--share-net', '--unshare-user', '--unshare-user-try',
      '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts', '--unshare-cgroup',
      '--unshare-cgroup-try', '--disable-userns', '--assert-userns-disabled', '--clearenv',
      '--new-session', '--die-with-parent', '--as-pid-1', '--level-prefix',
    ),
    boolShortFlags: flags(),
    chdirFlags: flags('--chdir'),
  },
  'sandbox-exec': {
    valueFlags: flags('-f', '-n', '-p', '-D'),
    boolShortFlags: flags(),
  },
  firejail: {
    boolLongFlags: flags(
      '--noprofile', '--quiet', '--debug', '--noroot', '--nonewprivs', '--nogroups',
      '--nodbus', '--nodvd', '--no3d', '--nosound', '--notv', '--nou2f', '--novideo',
      '--noinput', '--private', '--private-dev', '--private-tmp', '--private-cache',
      '--private-cwd', '--seccomp', '--caps', '--allusers', '--allow-debuggers', '--appimage',
      '--deterministic-exit-code', '--disable-mnt', '--ipc-namespace', '--machine-id',
      '--memory-deny-write-execute', '--netfilter', '--netlock', '--noautopulse', '--noblacklist',
      '--overlay', '--overlay-tmpfs', '--restrict-namespaces', '--tab', '--tracelog',
      '--writable-etc', '--writable-run-user', '--writable-var', '--writable-var-log',
      '--x11', '--help', '--version',
    ),
    boolShortFlags: flags('-c'),
    optionalLongFlags: flags(
      '--profile', '--chroot', '--private', '--private-home', '--private-cwd', '--private-bin',
      '--private-etc', '--private-lib', '--private-opt', '--private-srv', '--bind', '--whitelist',
      '--blacklist', '--noblacklist', '--read-only', '--read-write', '--tmpfs', '--env', '--rmenv',
      '--net', '--netfilter', '--netfilter6', '--dns', '--ip', '--ip6', '--mac', '--mtu',
      '--defaultgw', '--interface', '--name', '--hostname', '--hosts-file', '--shell',
      '--seccomp', '--seccomp.drop', '--seccomp.keep', '--seccomp-error-action',
      '--caps.drop', '--caps.keep', '--protocol', '--cpu', '--nice', '--rlimit-as', '--rlimit-cpu',
      '--rlimit-fsize', '--rlimit-nofile', '--rlimit-nproc', '--rlimit-sigpending', '--timeout',
      '--umask', '--output', '--output-stderr', '--trace', '--tracelog', '--join',
      '--join-filesystem', '--join-network', '--join-or-start', '--overlay-named', '--ignore',
      '--include', '--mkdir', '--mkfile', '--x11', '--dbus-user', '--dbus-system',
      '--dbus-user.talk', '--dbus-user.own', '--dbus-system.talk', '--dbus-system.own',
      '--keep-var-tmp', '--keep-dev-shm', '--keep-config-pulse', '--keep-fd', '--keep-shell-rc',
    ),
  },
  proot: {
    valueFlags: flags(
      '-r', '--rootfs', '-R', '-S', '-b', '--bind', '-m', '--mount',
      '-q', '--qemu', '-k', '--kernel-release', '-i', '--change-id', '-v', '--verbose', '-p', '--port',
    ),
    boolLongFlags: flags(
      '--root-id', '--link2symlink', '--kill-on-exit', '--mixed-mode', '--help', '--version',
    ),
    boolShortFlags: flags('-0', '-l', '-h', '-V'),
    chdirFlags: flags('-w', '--pwd', '--cwd'),
  },
  entr: {
    boolShortFlags: flags('-a', '-c', '-d', '-n', '-p', '-r', '-s', '-z'),
  },
  watchexec: {
    valueFlags: flags(
      '-w', '--watch', '-W', '--watch-file', '-e', '--exts', '-f', '--filter', '--filter-file',
      '-i', '--ignore', '--ignore-file', '--fs-events', '-d', '--debounce', '-s', '--signal',
      '--stop-signal', '--stop-timeout', '--map-signal', '-E', '--env', '--shell', '--wrap-process',
      '--emit-events-to', '-o', '--on-busy-update', '--delay-run', '--project-origin',
      '--socket', '--color',
    ),
    optionalLongFlags: flags('--clear', '--poll', '--log-file'),
    boolLongFlags: flags(
      '--restart', '--no-shell', '--postpone', '--quiet', '--verbose', '--no-vcs-ignore',
      '--no-project-ignore', '--no-global-ignore', '--no-default-ignore', '--no-discover-ignore',
      '--ignore-nothing', '--watch-non-recursive', '--stdin-quit', '--no-process-group',
      '--only-emit-events', '--print-events', '--timings', '--bell', '--manual', '--help', '--version',
    ),
    boolShortFlags: flags('-r', '-p', '-n', '-N', '-q', '-v', '-h', '-V', '-c', '-1'),
    chdirFlags: flags('--workdir'),
  },
  gdb: GDB_WRAPPER_SPEC,
  'gdb-multiarch': GDB_WRAPPER_SPEC,
  'rust-gdb': GDB_WRAPPER_SPEC,
  cgdb: GDB_WRAPPER_SPEC,
  lldb: {
    commandFlags: flags('-o', '--one-line', '-O', '--one-line-before-file', '-k', '--one-line-on-crash'),
    valueFlags: flags(
      '-s', '--source', '-S', '--source-before-file', '-K', '--source-on-crash',
      '-f', '--file', '-a', '--arch', '-c', '--core', '-n', '--attach-name',
      '-p', '--attach-pid', '-l', '--script-language', '-r', '--repl-language',
    ),
    boolLongFlags: flags(
      '--batch', '--no-lldbinit', '--local-lldbinit', '--no-use-colors', '--debug',
      '--version', '--help', '--wait-for', '--source-quietly', '--repl',
    ),
    runsRest: false,
  },
};

export const BWRAP_MOUNT_FLAGS = flags(
  '--bind', '--bind-try', '--dev-bind', '--dev-bind-try', '--ro-bind', '--ro-bind-try',
  '--bind-fd', '--ro-bind-fd', '--file', '--bind-data', '--ro-bind-data', '--symlink',
  '--overlay', '--overlay-src', '--tmp-overlay', '--ro-overlay', '--tmpfs', '--dir', '--remount-ro',
);
export const FIREJAIL_MOUNT_FLAGS = flags(
  '--chroot', '--bind', '--private', '--private-home', '--overlay', '--overlay-tmpfs',
  '--overlay-named', '--join', '--join-filesystem',
);
export const PROOT_MOUNT_FLAGS = flags('-r', '--rootfs', '-R', '-S', '-b', '--bind', '-m', '--mount');
export const GDB_PROGS = flags('gdb', 'gdb-multiarch', 'rust-gdb', 'cgdb');
export const GDB_SCRIPT_FLAGS = flags('-x', '-command', '--command', '-ix', '-init-command', '--init-command');
export const LLDB_SCRIPT_FLAGS = flags('-s', '--source', '-S', '--source-before-file', '-K', '--source-on-crash');
export const DEFAULT_SHELL_STDIN_WRAPPERS = flags(
  'unshare', 'setarch', 'linux64', 'linux32', 'uname26', 'nsenter', 'chroot', 'firejail', 'proot', 'pkexec',
);
export const SYSTEMD_OPAQUE_TARGET_FLAGS = flags('--root-directory', '-H', '--host', '-M', '--machine', '-C', '--capsule');

export const WATCHEXEC_CLEAR_VALUE_RE = /^(?:clear|reset)$/i;
export const WATCHEXEC_POLL_VALUE_RE = /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/i;

/**
 * Inspect `watchexec` Clap optional-value flags (`-c`, `--clear`, `--poll`, `--log-file`) that accept
 * `num_args = 0..=1` separate argument values in Rust `clap`.
 */
export function matchWatchexecOptionalFlag(
  workRest: readonly ShellWord[],
  i: number,
): { readonly handled: boolean; readonly advance: number; readonly ambiguous: boolean } {
  const w = workRest[i];
  if (!w || w.built) return { handled: false, advance: 0, ambiguous: false };
  const val = w.value;
  if (val !== '-c' && val !== '--clear' && val !== '--poll' && val !== '--log-file') {
    return { handled: false, advance: 0, ambiguous: false };
  }
  const nextWord = workRest[i + 1];
  const hasLaterDoubleDash = workRest.slice(i + 1).some((tok) => tok.value === '--');
  if (val === '-c' || val === '--clear') {
    if (nextWord && !nextWord.built && WATCHEXEC_CLEAR_VALUE_RE.test(nextWord.value) && i + 2 < workRest.length) {
      return { handled: true, advance: 2, ambiguous: false };
    }
    return {
      handled: true,
      advance: 1,
      ambiguous: Boolean(nextWord && !nextWord.value.startsWith('-') && hasLaterDoubleDash),
    };
  }
  if (val === '--poll') {
    if (nextWord && !nextWord.built && WATCHEXEC_POLL_VALUE_RE.test(nextWord.value) && i + 2 < workRest.length) {
      return { handled: true, advance: 2, ambiguous: false };
    }
    return {
      handled: true,
      advance: 1,
      ambiguous: Boolean(nextWord && !nextWord.value.startsWith('-') && hasLaterDoubleDash),
    };
  }
  // `--log-file [PATH]`: optional path — conservatively flag ambiguous whenever followed by a non-flag token and more tokens.
  return {
    handled: true,
    advance: 1,
    ambiguous: Boolean(nextWord && !nextWord.value.startsWith('-') && (i + 2 < workRest.length || hasLaterDoubleDash)),
  };
}

/**
 * Returns the canonical value-taking option flags (`valueFlags` + `chdirFlags`) for a known
 * command wrapper so downstream analyzers (`product-reach.ts`, etc.) share a single source of truth.
 */
export function getWrapperValueFlags(wrapper: string): ReadonlySet<string> {
  const spec = WRAPPER_SPECS[wrapper];
  if (!spec) return new Set();
  const out = new Set<string>();
  if (spec.valueFlags) {
    for (const f of spec.valueFlags) out.add(f);
  }
  if (spec.chdirFlags) {
    for (const f of spec.chdirFlags) out.add(f);
  }
  return out;
}

/**
 * Returns the canonical known-safe boolean long options for a known command wrapper.
 */
export function getWrapperBoolLongFlags(wrapper: string): ReadonlySet<string> {
  return WRAPPER_SPECS[wrapper]?.boolLongFlags ?? new Set();
}

/**
 * Returns the canonical known-safe optional-value long options (`--flag` or `--flag=val`) for a known command wrapper.
 */
export function getWrapperOptionalLongFlags(wrapper: string): ReadonlySet<string> {
  return WRAPPER_SPECS[wrapper]?.optionalLongFlags ?? new Set();
}

/**
 * Strip `lldb` `platform shell` / `shell` options (`-t`/`--timeout`, `-h`/`--host`, `--`)
 * to recover the underlying shell command payload for AST walking and never-run checks.
 */
export function stripLldbShellOptions(rawCmd: string): string {
  let restCmd = rawCmd.trim();
  while (restCmd.startsWith('-')) {
    if (restCmd === '--') return '';
    const ddMatch = /^--(?:\s+([\s\S]*))$/.exec(restCmd);
    if (ddMatch) return ddMatch[1]!.trim();
    const timeoutMatch = /^(?:--timeout(?:=\S+|\s+\S+)|-t\S+|-t\s+\S+)\s+([\s\S]*)$/.exec(restCmd);
    if (timeoutMatch) {
      restCmd = timeoutMatch[1]!.trim();
      continue;
    }
    const hostMatch = /^(?:-h|--host)\s+([\s\S]*)$/.exec(restCmd);
    if (hostMatch) {
      restCmd = hostMatch[1]!.trim();
      continue;
    }
    const optMatch = /^(?:-[A-Za-z0-9]\S*|--[A-Za-z-]+(?:=\S+)?)\s+([\s\S]*)$/.exec(restCmd);
    if (!optMatch) break;
    restCmd = optMatch[1]!.trim();
  }
  return restCmd;
}
