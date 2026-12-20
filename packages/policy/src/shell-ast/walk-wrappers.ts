import { isEnvAssignmentToken, stripRedirectFdPrefix, tokenizeShell, type ShellWord } from './tokenizer.ts';
import {
  cloneChildProcessState,
  cloneWalkState,
  hasInputRedirect,
  MAX_PARALLEL_COMBINATIONS,
  mergeFilesystemWrites,
  type ParallelOptionMatch,
  type WalkContext,
  type WalkProgramCallContext,
  type WalkState,
  type WrapperSpec,
} from './walk-types.ts';

const flags = (...names: string[]): ReadonlySet<string> => new Set(names);

const SETARCH_ARCH_RE =
  /^(?:linux32|linux64|uname26|i[3-6]86|i[3-6]86-linux|x86_64|x86_64-linux|amd64|aarch64|arm64|arm(?:v[4-8][bl]?|h|l)?|ppc(?:32|64|64le)?|powerpc(?:32|64|64le)?|s390x?|sparc(?:32(?:bash)?|64)?|mips(?:32|64)?|riscv(?:32|64)|loongarch(?:32|64)|alpha|ia64|parisc(?:32|64)?|hppa(?:32|64)?|m68k|sh[34][a-z]*|xtensa)$/i;

const SETARCH_BOOL_LONG_FLAGS = flags(
  '--verbose', '--addr-no-randomize', '--fdpic-funcptrs', '--mmap-page-zero',
  '--addr-compat-layout', '--read-implies-exec', '--addr-limit-32bit', '--32bit',
  '--short-inode', '--whole-seconds', '--sticky-timeouts', '--addr-limit-3gb', '--3gb', '--4gb',
  '--uname-2.6', '--list', '--help', '--version',
);
const SETARCH_BOOL_SHORT_FLAGS = flags('-B', '-F', '-I', '-L', '-R', '-S', '-T', '-X', '-Z', '-3', '-v', '-h', '-V');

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
  linux64: {
    valueFlags: flags('-p', '--pid'),
    optionalLongFlags: flags('--show'),
    boolLongFlags: SETARCH_BOOL_LONG_FLAGS,
    boolShortFlags: SETARCH_BOOL_SHORT_FLAGS,
  },
  linux32: {
    valueFlags: flags('-p', '--pid'),
    optionalLongFlags: flags('--show'),
    boolLongFlags: SETARCH_BOOL_LONG_FLAGS,
    boolShortFlags: SETARCH_BOOL_SHORT_FLAGS,
  },
  uname26: {
    valueFlags: flags('-p', '--pid'),
    optionalLongFlags: flags('--show'),
    boolLongFlags: SETARCH_BOOL_LONG_FLAGS,
    boolShortFlags: SETARCH_BOOL_SHORT_FLAGS,
  },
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
  gdb: {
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
  },
  'gdb-multiarch': {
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
  },
  'rust-gdb': {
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
  },
  cgdb: {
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
  },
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

const BWRAP_MOUNT_FLAGS = flags(
  '--bind', '--bind-try', '--dev-bind', '--dev-bind-try', '--ro-bind', '--ro-bind-try',
  '--bind-fd', '--ro-bind-fd', '--file', '--bind-data', '--ro-bind-data', '--symlink',
  '--overlay', '--overlay-src', '--tmp-overlay', '--ro-overlay', '--tmpfs', '--dir', '--remount-ro',
);
const FIREJAIL_MOUNT_FLAGS = flags(
  '--chroot', '--bind', '--private', '--private-home', '--overlay', '--overlay-tmpfs',
  '--overlay-named', '--join', '--join-filesystem',
);
const PROOT_MOUNT_FLAGS = flags('-r', '--rootfs', '-R', '-S', '-b', '--bind', '-m', '--mount');
const GDB_PROGS = flags('gdb', 'gdb-multiarch', 'rust-gdb', 'cgdb');
const GDB_SCRIPT_FLAGS = flags('-x', '-command', '--command', '-ix', '-init-command', '--init-command');
const LLDB_SCRIPT_FLAGS = flags('-s', '--source', '-S', '--source-before-file', '-K', '--source-on-crash');
const DEFAULT_SHELL_STDIN_WRAPPERS = flags(
  'unshare', 'setarch', 'linux64', 'linux32', 'uname26', 'nsenter', 'chroot', 'firejail', 'proot', 'pkexec',
);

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

const SYSTEMD_OPAQUE_TARGET_FLAGS = flags('--root-directory', '-H', '--host', '-M', '--machine', '-C', '--capsule');

export const SHELL_INTERPRETERS = new Set([
  'sh', 'bash', 'bash5', 'zsh', 'zsh5', 'dash', 'ksh', 'ksh93', 'pdksh', 'oksh',
  'ash', 'mksh', 'yash', 'fish', 'csh', 'tcsh', 'nu', 'nushell', 'elvish', 'xonsh', 'ion',
]);
export const SHELL_VALUE_FLAGS = flags('-o', '+o', '-O', '+O', '--rcfile', '--init-file');
export const BUN_VALUE_FLAGS = flags(
  '--cwd', '--env-file', '--config', '-F', '--filter', '--shell', '--port',
  '--conditions', '--define', '-d', '--loader', '-l', '--tsconfig-override',
  '--title', '--import-map', '--lock', '--ext', '--cert', '--location', '--seed',
  '--log-level', '--main-fields', '--extension-order', '--jsx-factory',
  '--jsx-fragment', '--jsx-import-source', '--jsx-runtime', '--console-depth',
  '--drop', '--feature', '--install', '--unhandled-rejections',
  '--dns-result-order', '--max-http-header-size', '--cpu-prof-interval',
  '--cpu-prof-name', '--cpu-prof-dir', '--heap-prof-name', '--heap-prof-dir',
  '--cron-title', '--cron-period', '--v8-flags', '--node-modules-dir',
  '--ca-file', '--tls-cipher-list', '--user-agent', '--registry', '--backend',
  '--network-concurrency', '--ca', '--cafile',
);
export const BUNX_BOOL_FLAGS = flags(
  '--bun', '-b', '--yes', '-y', '--no-install', '--silent',
  '--prefer-offline', '--prefer-latest', '-h', '--help', '-v', '-V', '--version',
);
export const BUNX_SHORT_BOOL_CHARS = new Set(['b', 'y', 'h', 'v', 'V']);
export const NPX_BOOL_FLAGS = flags(
  '-y', '--yes', '-q', '--quiet', '--no-install', '--no',
  '--prefer-online', '--prefer-offline', '--offline', '--ignore-existing',
  '-h', '--help', '-v', '-V', '--version',
);
export const NPX_SHORT_BOOL_CHARS = new Set(['y', 'q', 'h', 'v', 'V']);
export const NPX_VALUE_FLAGS = flags(
  '--cache', '--userconfig', '--prefix', '--workspace', '-w', '--shell', '--node-arg', '-n',
  '--color', '--scope', '--tag', '--registry', '--proxy', '--https-proxy', '--fetch-retries',
  '--store-dir', '--loglevel',
);
export const BUSYBOX_QUERY_FLAGS = flags('--help', '-h', '--version', '-v', '-V', '--list', '--list-full', '--list-modules');

const PARALLEL_SHORT_VALUE_FLAGS = ['-a', '-C', '-d', '-E', '-I', '-j', '-J', '-P', '-s', '-S'] as const;
const PARALLEL_BOOLEAN_SHORT_CHARS = new Set(['0', 'k', 'q', 'r', 't', 'u', 'v']);
const PARALLEL_VALUE_FLAGS = flags(
  ...PARALLEL_SHORT_VALUE_FLAGS,
  '--jobs', '--max-chars', '--max-procs',
  '--delay', '--timeout', '--retries', '--workdir', '--wd', '--results', '--result', '--res',
  '--joblog', '--delimiter', '--env', '--halt', '--halt-on-error',
  '--nice', '--load', '--memfree', '--memsuspend', '--block', '--blocksize', '--block-size',
  '--recstart', '--recend', '--header', '--tmpdir', '--tempdir', '--id', '--semaphorename',
);
const PARALLEL_BOOLEAN_LONG_FLAGS = flags(
  '--quote', '--no-run-if-empty', '--null', '--keep-order', '--line-buffer', '--linebuffer',
  '--ungroup', '--group', '--dry-run', '--dryrun', '--verbose', '--quiet', '--silent',
  '--will-cite', '--no-notice',
);
const PARALLEL_OPAQUE_LONG_FLAGS = flags(
  '--arg-file', '--argfile', '--rpl', '--parens', '--arg-sep', '--arg-file-sep', '--colsep',
  '--filter', '--ssh', '--sshlogin', '--slf', '--sshloginfile', '--profile',
  '--limit', '--compress-program', '--decompress-program',
  '--sqlmaster', '--sqlworker', '--sqlandworker', '--dburl',
  '--pipepart', '--shebang', '--shebang-wrap',
  // Optional-value, Perl-transform, and multi-arg batching flags fail closed:
  '--replace', '--eof', '--max-lines', '--tagstring',
  '--multiple', '--max-args', '--max-replace-args',
);

export function matchParallelOption(
  opt: string,
  nextOpt: string | undefined,
  optBuilt = false,
  nextBuilt = false,
): ParallelOptionMatch | undefined {
  if (optBuilt) {
    return { kind: 'opaque', reason: `parallel uses dynamic option ${opt}` };
  }
  if (opt.startsWith('--')) {
    const eq = opt.indexOf('=');
    const flag = eq > 0 ? opt.slice(0, eq) : opt;
    if (PARALLEL_OPAQUE_LONG_FLAGS.has(flag)) {
      return { kind: 'opaque', reason: `parallel uses opaque option ${flag}` };
    }
    if (eq > 0) {
      if (PARALLEL_VALUE_FLAGS.has(flag)) {
        return { kind: 'value', step: 1 };
      }
      return { kind: 'opaque', reason: `parallel uses unrecognized long option ${flag}` };
    }
    if (PARALLEL_VALUE_FLAGS.has(flag)) {
      if (nextBuilt) return { kind: 'opaque', reason: `parallel ${flag} uses dynamic value` };
      return { kind: 'value', step: nextOpt !== undefined ? 2 : 1 };
    }
    if (PARALLEL_BOOLEAN_LONG_FLAGS.has(flag)) {
      return undefined;
    }
    return { kind: 'opaque', reason: `parallel uses unrecognized long option ${flag}` };
  }
  if (!opt.startsWith('-') || opt.length < 2) return undefined;
  if (opt === '-a' || opt.startsWith('-a')) return { kind: 'opaque', reason: 'parallel reads from arg-file (-a)' };
  if (opt === '-C' || opt.startsWith('-C')) return { kind: 'opaque', reason: 'parallel splits columns (-C)' };
  if (opt === '-J' || opt.startsWith('-J')) return { kind: 'opaque', reason: 'parallel loads profile (-J)' };
  if (opt === '-S' || opt.startsWith('-S')) return { kind: 'opaque', reason: 'parallel runs via sshlogin (-S)' };
  if (opt === '-I') {
    if (nextBuilt || nextOpt === '') return { kind: 'opaque', reason: 'parallel -I uses dynamic or empty replace token' };
    return { kind: 'replace', value: nextOpt ?? '{}', step: nextOpt !== undefined ? 2 : 1 };
  }
  if (opt.startsWith('-I') && opt.length > 2) {
    return { kind: 'replace', value: opt.slice(2), step: 1 };
  }
  // Clustered short options (e.g. `-0q`, `-qj 1`, `-kj 1`, `-qj+0`, `-kI{}`)
  if (opt.startsWith('-') && !opt.startsWith('--') && opt.length > 2 && /[0A-Za-z]/.test(opt[1]!)) {
    for (let cIdx = 1; cIdx < opt.length; cIdx += 1) {
      const ch = opt[cIdx]!;
      const rem = opt.slice(cIdx + 1);
      if (ch === 'a' || ch === 'C' || ch === 'J' || ch === 'S') {
        return { kind: 'opaque', reason: `parallel uses clustered opaque option ${opt}` };
      }
      if (ch === 'I') {
        if (rem.length === 0 && (nextBuilt || nextOpt === '')) {
          return { kind: 'opaque', reason: `parallel ${opt} uses dynamic or empty replace value` };
        }
        return rem.length > 0
          ? { kind: 'replace', value: rem, step: 1 }
          : { kind: 'replace', value: nextOpt ?? '{}', step: nextOpt !== undefined ? 2 : 1 };
      }
      if (ch === 'd' || ch === 'E' || ch === 'j' || ch === 'P' || ch === 's') {
        if (rem.length === 0 && nextBuilt) {
          return { kind: 'opaque', reason: `parallel ${opt} uses dynamic option value` };
        }
        return { kind: 'value', step: rem.length > 0 ? 1 : (nextOpt !== undefined ? 2 : 1) };
      }
      if (!PARALLEL_BOOLEAN_SHORT_CHARS.has(ch)) {
        return { kind: 'opaque', reason: `parallel uses unrecognized or optional-value short option -${ch} in ${opt}` };
      }
    }
    return undefined;
  }
  if (PARALLEL_VALUE_FLAGS.has(opt)) {
    if (nextBuilt) return { kind: 'opaque', reason: `parallel ${opt} uses dynamic value` };
    return { kind: 'value', step: nextOpt !== undefined ? 2 : 1 };
  }
  if (opt.length === 2 && PARALLEL_BOOLEAN_SHORT_CHARS.has(opt[1]!)) return undefined;
  return { kind: 'opaque', reason: `parallel uses unrecognized or optional-value short option ${opt}` };
}

export function expandParallelInputGroups<W>(
  tokens: readonly W[],
  separatorOf: (token: W) => ':::' | ':::+' | undefined,
  maxCombinations = MAX_PARALLEL_COMBINATIONS,
): { readonly groups: readonly (readonly W[])[]; readonly combinations: readonly (readonly W[])[] } | undefined {
  const rawGroups: Array<{ readonly linked: boolean; readonly items: W[] }> = [];
  for (const token of tokens) {
    const sep = separatorOf(token);
    if (sep !== undefined) {
      rawGroups.push({ linked: sep === ':::+', items: [] });
      continue;
    }
    const current = rawGroups[rawGroups.length - 1];
    if (current !== undefined) current.items.push(token);
  }
  if (rawGroups.length === 0 || rawGroups.some((g) => g.items.length === 0)) return undefined;

  let combos: W[][] = [[]];
  for (let gi = 0; gi < rawGroups.length; gi += 1) {
    const g = rawGroups[gi]!;
    if (g.linked && gi > 0) {
      const prevLen = rawGroups[gi - 1]!.items.length;
      if (g.items.length !== prevLen) return undefined;
      combos = combos.map((row, idx) => [...row, g.items[idx % g.items.length]!]);
    } else {
      const next: W[][] = [];
      for (const row of combos) {
        for (const item of g.items) {
          if (next.length >= maxCombinations) return undefined;
          next.push([...row, item]);
        }
      }
      combos = next;
    }
  }
  return {
    groups: rawGroups.map((g) => g.items),
    combinations: combos,
  };
}

export const splitSystemdEnvValues = (raw: string): string[] => {
  const out: string[] = [];
  let buf = '';
  let hasToken = false;
  let quote: '' | "'" | '"' = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
        buf += raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = '';
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      buf += raw[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(buf);
        buf = '';
        hasToken = false;
      }
      continue;
    }
    buf += ch;
    hasToken = true;
  }
  if (hasToken) out.push(buf);
  return out;
};

export const SYSTEMD_DANGEROUS_PROPERTIES: ReadonlySet<string> = new Set([
  'environmentfile',
  'rootdirectory',
  'rootimage',
  'execstart',
  'execstartpre',
  'execstartpost',
  'execcondition',
  'execstop',
  'execstoppost',
  'execreload',
  'execsearchpath',
  'loadcredential',
  'loadcredentialencrypted',
  'importcredential',
  'mountimages',
  'extensionimages',
  'extensiondirectories',
  'temporaryfilesystem',
  'execpaths',
]);
export const SYSTEMD_PATH_PROPERTIES: ReadonlySet<string> = new Set([
  'bindpaths',
  'bindreadonlypaths',
  'readwritepaths',
  'readonlypaths',
]);

export const normalizeSystemdWorkingDirWord = (word: ShellWord): ShellWord => {
  const strippedVal = word.value.startsWith('-') ? word.value.slice(1) : word.value;
  const strippedRaw = word.raw.startsWith('-') ? word.raw.slice(1) : word.raw;
  // systemd itself expands leading `~` in `WorkingDirectory=` / `--working-directory` even inside shell quotes.
  if (strippedVal.startsWith('~')) {
    return {
      raw: strippedVal,
      value: strippedVal,
      built: word.built,
      substitutions: word.substitutions,
    };
  }
  return {
    raw: strippedRaw,
    value: strippedVal,
    built: word.built,
    substitutions: word.substitutions,
  };
};

export const splitGnuEnvString = (
  raw: string,
): { readonly words: ShellWord[]; readonly dynamic: boolean; readonly unclosed: boolean } => {
  const out: ShellWord[] = [];
  let buf = '';
  let hasToken = false;
  let tokenBuilt = false;
  let dynamic = false;
  let quote: '' | "'" | '"' = '';
  let stoppedByBackslashC = false;
  const flush = (): void => {
    if (hasToken) {
      out.push({ raw: buf, value: buf, built: tokenBuilt, substitutions: [] });
      buf = '';
      hasToken = false;
      tokenBuilt = false;
    }
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === "'" || raw[i + 1] === '\\')) {
        buf += raw[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === "'") {
        quote = '';
        continue;
      }
      buf += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === 'c') {
          stoppedByBackslashC = true;
          break;
        }
        if (next === '_' || next === 's') buf += ' ';
        else if (next === 't') buf += '\t';
        else if (next === 'n') buf += '\n';
        else if (next === 'r') buf += '\r';
        else if (next === 'f') buf += '\f';
        else if (next === 'v') buf += '\v';
        else buf += next;
        i += 1;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '{') {
        dynamic = true;
        tokenBuilt = true;
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      flush();
      continue;
    }
    if (ch === '#' && !hasToken) {
      break;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === 'c') {
        stoppedByBackslashC = true;
        break;
      }
      if (next === '_' || next === 's') {
        flush();
        i += 1;
        continue;
      }
      hasToken = true;
      if (next === 't') buf += '\t';
      else if (next === 'n') buf += '\n';
      else if (next === 'r') buf += '\r';
      else if (next === 'f') buf += '\f';
      else if (next === 'v') buf += '\v';
      else buf += next;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      hasToken = true;
      quote = ch;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '{') {
      dynamic = true;
      tokenBuilt = true;
    }
    hasToken = true;
    buf += ch;
  }
  flush();
  return { words: out, dynamic, unclosed: !stoppedByBackslashC && quote !== '' };
};

export function createWrapperHelpers(ctx: WalkContext) {
  const { allAssignments, noteUnread, walkText, walkProgramWords, applyEnvAssignments, applyDirectoryChange } = ctx;

  const recordWrapperEnvWord = (envWord: ShellWord, targetState: WalkState): void => {
    if (envWord.value.includes('=')) {
      allAssignments.push(envWord.value);
    }
    applyEnvAssignments([envWord], targetState, 0, true);
  };

  const inspectSystemdProperty = (propWord: ShellWord, targetState: WalkState): void => {
    const eqIdx = propWord.value.indexOf('=');
    const propName = eqIdx >= 0 ? propWord.value.slice(0, eqIdx) : '';
    const propKey = propName.toLowerCase();
    const propVal = eqIdx >= 0 ? propWord.value.slice(eqIdx + 1) : '';
    if (propKey === 'environment') {
      for (const token of splitSystemdEnvValues(propVal)) {
        if (token.includes('=')) {
          allAssignments.push(token);
        }
        applyEnvAssignments(
          [{ raw: token, value: token, built: propWord.built, substitutions: propWord.substitutions }],
          targetState,
          0,
          true,
        );
      }
      if (propWord.built) {
        targetState.cwdOpaque = true;
        targetState.mutations += 1;
      }
      return;
    }
    if (SYSTEMD_DANGEROUS_PROPERTIES.has(propKey)) {
      noteUnread(`systemd-run uses restricted unit property "${propName}"`);
      targetState.cwdOpaque = true;
      targetState.mutations += 1;
      return;
    }
    if (SYSTEMD_PATH_PROPERTIES.has(propKey)) {
      if (propWord.built) {
        noteUnread(`systemd-run uses dynamic path property "${propWord.value}"`);
        targetState.cwdOpaque = true;
        targetState.mutations += 1;
      }
      return;
    }
    if (propWord.built) {
      targetState.cwdOpaque = true;
      targetState.mutations += 1;
      return;
    }
    if (propKey !== 'workingdirectory') return;
    const rawIdx = propWord.raw.indexOf('=');
    const dirWord = normalizeSystemdWorkingDirWord({
      raw: rawIdx >= 0 ? propWord.raw.slice(rawIdx + 1) : propVal,
      value: propVal,
      built: propWord.built,
      substitutions: propWord.substitutions,
    });
    applyDirectoryChange(targetState, dirWord, false);
  };

  const runWrapperCommandFlag = (
    prog: string,
    flagName: string,
    cmdWord: ShellWord,
    targetState: WalkState,
    depth: number,
    pipedStdin = false,
  ): void => {
    if (cmdWord.built) {
      noteUnread(`${prog} ${flagName} executes dynamic command "${cmdWord.value}"`);
    }
    // Debugger inline command flags (`gdb -ex`, `lldb -o`): unwrap `shell`/`!`/`pipe`/`platform shell`
    // (including all valid GDB/LLDB prefix abbreviations) into `walkText` and fail closed / emit inline
    // script code for `python`/`guile`/`script`/`source`/`eval`.
    if (GDB_PROGS.has(prog) || prog === 'lldb') {
      const isGdb = GDB_PROGS.has(prog);
      const matchesAbbrev = (tok: string, full: string, minLen: number): boolean => {
        const lower = tok.toLowerCase();
        return lower.length >= minLen && lower.length <= full.length && full.startsWith(lower);
      };
      const splitFirstWord = (text: string): readonly [string, string] => {
        const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text);
        return m ? [m[1]!, (m[2] ?? '').trim()] : [text, ''];
      };
      const stripLldbShellOptions = (rawCmd: string): string => {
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
          const optMatch = /^(?:-[A-Za-z]\S*|--[A-Za-z-]+(?:=\S+)?)\s+([\s\S]*)$/.exec(restCmd);
          if (!optMatch) break;
          restCmd = optMatch[1]!.trim();
        }
        return restCmd;
      };
      const inspectDebuggerLine = (rawLine: string, nestDepth: number): void => {
        if (nestDepth > 4) {
          noteUnread(`${prog} ${flagName} command nesting exceeded limit`);
          return;
        }
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) return;
        const bangMatch = /^!\s*([\s\S]+)$/.exec(line);
        if (bangMatch?.[1]) {
          walkText(bangMatch[1], targetState, depth + 1, pipedStdin);
          return;
        }
        const [cmdTok, cmdRest] = splitFirstWord(line);
        if (isGdb) {
          if (matchesAbbrev(cmdTok, 'shell', 2)) {
            if (cmdRest) walkText(cmdRest, targetState, depth + 1, pipedStdin);
            else noteUnread(`${prog} ${flagName} invokes interactive shell`);
            return;
          }
          if (cmdTok === '|' || matchesAbbrev(cmdTok, 'pipe', 3)) {
            const customDelim = /^-d\s+(\S+)\s+([\s\S]+)$/.exec(cmdRest);
            if (customDelim) {
              const delim = customDelim[1]!;
              const body = customDelim[2]!;
              const idx = body.indexOf(delim);
              if (idx >= 0) {
                const shellCmd = body.slice(idx + delim.length).trim();
                if (shellCmd) {
                  walkText(shellCmd, targetState, depth + 1, pipedStdin);
                  return;
                }
              }
              noteUnread(`${prog} ${flagName} executes piped shell command "${line.slice(0, 64)}"`);
              return;
            }
            const pipeMatch = /^[^|]+\|\s*([\s\S]+)$/.exec(cmdTok === '|' ? line.slice(1) : cmdRest);
            if (pipeMatch?.[1]) {
              walkText(pipeMatch[1], targetState, depth + 1, pipedStdin);
            } else {
              noteUnread(`${prog} ${flagName} executes piped shell command "${line.slice(0, 64)}"`);
            }
            return;
          }
          if (matchesAbbrev(cmdTok, 'make', 3)) {
            walkText(cmdRest ? `make ${cmdRest}` : 'make', targetState, depth + 1, pipedStdin);
            return;
          }
          if (matchesAbbrev(cmdTok, 'with', 2)) {
            const sep = /\s--\s+([\s\S]+)$/.exec(cmdRest);
            if (sep?.[1]) {
              inspectDebuggerLine(sep[1], nestDepth + 1);
            } else {
              noteUnread(`${prog} ${flagName} executes wrapped command "${line.slice(0, 64)}"`);
            }
            return;
          }
          const isPython =
            matchesAbbrev(cmdTok, 'python', 2)
            || cmdTok.toLowerCase() === 'pi'
            || matchesAbbrev(cmdTok, 'python-interactive', 7);
          const isGuile =
            matchesAbbrev(cmdTok, 'guile', 2)
            || cmdTok.toLowerCase() === 'gr'
            || matchesAbbrev(cmdTok, 'guile-repl', 6);
          if (isPython || isGuile) {
            if (cmdRest) {
              ctx.visitor?.onCode?.({ language: isGuile ? 'guile' : 'python', code: cmdRest });
            }
            noteUnread(`${prog} ${flagName} executes inline scripting command "${line.slice(0, 64)}"`);
            return;
          }
          if (matchesAbbrev(cmdTok, 'source', 2) || matchesAbbrev(cmdTok, 'eval', 2)) {
            noteUnread(`${prog} ${flagName} evaluates/sources external command "${line.slice(0, 64)}"`);
            return;
          }
          if (cmdTok.toLowerCase() === 'cd') {
            targetState.cwdOpaque = true;
            return;
          }
          if (
            matchesAbbrev(cmdTok, 'run', 1)
            || matchesAbbrev(cmdTok, 'start', 4)
            || matchesAbbrev(cmdTok, 'starti', 6)
          ) {
            noteUnread(`${prog} ${flagName} launches target program via "${line.slice(0, 64)}"`);
            if (cmdRest && /[$`<>]/.test(cmdRest)) {
              // GDB defaults to `startup-with-shell on`: shell substitutions/redirections in `run` args execute in `/bin/sh`.
              walkText(`: ${cmdRest}`, targetState, depth + 1, pipedStdin);
            }
            return;
          }
          const isBenignGdbQuery =
            matchesAbbrev(cmdTok, 'quit', 1)
            || matchesAbbrev(cmdTok, 'backtrace', 2)
            || cmdTok.toLowerCase() === 'bt'
            || matchesAbbrev(cmdTok, 'where', 2)
            || matchesAbbrev(cmdTok, 'frame', 1)
            || matchesAbbrev(cmdTok, 'up', 2)
            || matchesAbbrev(cmdTok, 'down', 2)
            || matchesAbbrev(cmdTok, 'info', 1)
            || matchesAbbrev(cmdTok, 'show', 2)
            || matchesAbbrev(cmdTok, 'help', 1)
            || matchesAbbrev(cmdTok, 'list', 1)
            || matchesAbbrev(cmdTok, 'disassemble', 4)
            || (matchesAbbrev(cmdTok, 'set', 3) && /^(?:pagination|confirm|width|height|print)\b/i.test(cmdRest));
          if (!isBenignGdbQuery) {
            noteUnread(`${prog} ${flagName} executes unverified debugger command "${line.slice(0, 64)}"`);
          }
          return;
        } else {
          if (matchesAbbrev(cmdTok, 'shell', 2)) {
            const shellCmd = stripLldbShellOptions(cmdRest);
            if (shellCmd) walkText(shellCmd, targetState, depth + 1, pipedStdin);
            else noteUnread(`lldb ${flagName} invokes shell command "${line.slice(0, 64)}"`);
            return;
          }
          if (matchesAbbrev(cmdTok, 'platform', 2)) {
            const [subTok, subRest] = splitFirstWord(cmdRest);
            if (matchesAbbrev(subTok, 'shell', 2)) {
              const shellCmd = stripLldbShellOptions(subRest);
              if (shellCmd) walkText(shellCmd, targetState, depth + 1, pipedStdin);
              else noteUnread(`lldb ${flagName} invokes platform shell "${line.slice(0, 64)}"`);
              return;
            }
          }
          if (matchesAbbrev(cmdTok, 'script', 2)) {
            if (cmdRest) {
              ctx.visitor?.onCode?.({ language: 'python', code: cmdRest });
            }
            noteUnread(`lldb ${flagName} executes inline scripting command "${line.slice(0, 64)}"`);
            return;
          }
          if (matchesAbbrev(cmdTok, 'command', 2)) {
            const [subTok, subRest] = splitFirstWord(cmdRest);
            if (matchesAbbrev(subTok, 'script', 2)) {
              if (subRest) {
                ctx.visitor?.onCode?.({ language: 'python', code: subRest });
              }
              noteUnread(`lldb ${flagName} executes inline scripting command "${line.slice(0, 64)}"`);
              return;
            }
            if (
              matchesAbbrev(subTok, 'source', 2)
              || matchesAbbrev(subTok, 'alias', 1)
              || matchesAbbrev(subTok, 'regex', 1)
            ) {
              noteUnread(`lldb ${flagName} sources/defines external command "${line.slice(0, 64)}"`);
              return;
            }
          }
          if (matchesAbbrev(cmdTok, 'run', 1)) {
            noteUnread(`lldb ${flagName} launches target program via "${line.slice(0, 64)}"`);
            return;
          }
          if (matchesAbbrev(cmdTok, 'process', 2)) {
            const [subTok] = splitFirstWord(cmdRest);
            if (matchesAbbrev(subTok, 'launch', 1) || matchesAbbrev(subTok, 'attach', 1)) {
              noteUnread(`lldb ${flagName} launches/attaches process via "${line.slice(0, 64)}"`);
              return;
            }
          }
          const isBenignLldbQuery =
            matchesAbbrev(cmdTok, 'quit', 1)
            || cmdTok.toLowerCase() === 'bt'
            || matchesAbbrev(cmdTok, 'help', 1)
            || matchesAbbrev(cmdTok, 'version', 3)
            || matchesAbbrev(cmdTok, 'frame', 2)
            || matchesAbbrev(cmdTok, 'disassemble', 3);
          if (!isBenignLldbQuery) {
            noteUnread(`lldb ${flagName} executes unverified debugger command "${line.slice(0, 64)}"`);
          }
        }
      };
      const lines = cmdWord.value.split(/\r?\n/);
      for (const rawLine of lines) {
        inspectDebuggerLine(rawLine, 0);
      }
      return;
    }
    // `env -S` / `--split-string` splits `env` options & VAR=val assignments, NOT a bare shell command.
    if (prog === 'env' && (flagName === '-S' || flagName === '--split-string')) {
      const split = splitGnuEnvString(cmdWord.value);
      if (split.unclosed) {
        noteUnread('env -S split-string has an unclosed quote');
      }
      if (split.dynamic) {
        noteUnread('env -S split-string contains dynamic variable expansion');
      }
      if (split.words.length === 0) {
        noteUnread('env -S command has empty split-string');
        return;
      }
      walkProgramWords(
        [{ raw: 'env', value: 'env', built: false, substitutions: [] }, ...split.words],
        [],
        targetState,
        depth + 1,
        pipedStdin ? { pipedStdin: true } : undefined,
      );
      return;
    }
    walkText(cmdWord.value, targetState, depth + 1, pipedStdin);
  };

  return {
    inspectSystemdProperty,
    recordWrapperEnvWord,
    runWrapperCommandFlag,
  };
}

export function handleWrapperSpec(
  ctx: WalkContext,
  call: WalkProgramCallContext,
  spec: WrapperSpec,
): void {
  const {
    noteUnread,
    noteTooDeep,
    walkText,
    walkProgramWords,
    inspectScriptFile,
    applyEnvAssignments,
    applyDirectoryChange,
    inspectSystemdProperty,
    recordWrapperEnvWord,
    runWrapperCommandFlag,
  } = ctx;
  const { redirects, state, depth, optionsWalk, rawProgram, prog, rest } = call;

  // `command`, `builtin`, and bare keyword `time` run inside the current shell; external `/usr/bin/time` or other wrappers run in a child process.
  const runInSameShell = spec.sameShell === true && !rawProgram.includes('/');
  const childState = runInSameShell ? state : cloneChildProcessState(state);
  if (prog === 'chroot') {
    childState.cwdOpaque = true;
    childState.mutations += 1;
  }
  let pkexecKeepCwd = false;
  const sgExtraPositionals: ShellWord[] = [];
  if (!runInSameShell && optionsWalk?.prefixAssignments?.length) {
    applyEnvAssignments(optionsWalk.prefixAssignments, childState, depth, true);
  }
  const isChrootOrRootFlag = (flag: string): boolean =>
    (prog === 'sudo' && (flag === '-R' || flag === '--chroot'))
    || (prog === 'unshare' && (flag === '-R' || flag === '--root'))
    || (prog === 'nsenter' && (flag === '-r' || flag === '--root' || flag === '-W' || flag === '--wdns' || flag === '-m' || flag === '--mount' || flag === '-a' || flag === '--all'));
  try {
  // Mutable working copy of `rest` so `env -S` / `--split-string` can splice its split tokens
  // directly into the same `env` argument stream (preserving `-C`/`-u`/`VAR=val` for trailing operands!).
  const workRest: ShellWord[] = [...rest];
  let envSplitCount = 0;
  const spliceEnvSplit = (flagName: string, cmdWord: ShellWord, insertAt: number): void => {
    if (cmdWord.built) {
      noteUnread(`env ${flagName} executes dynamic command "${cmdWord.value}"`);
    }
    envSplitCount += 1;
    if (envSplitCount > 8) {
      noteTooDeep('env -S recursion exceeded limit');
      return;
    }
    const split = splitGnuEnvString(cmdWord.value);
    if (split.unclosed) {
      noteUnread('env -S split-string has an unclosed quote');
    }
    if (split.dynamic) {
      noteUnread('env -S split-string contains dynamic variable expansion');
    }
    if (split.words.length === 0) {
      noteUnread('env -S command has empty split-string');
    } else {
      workRest.splice(insertAt, 0, ...split.words);
    }
    if (cmdWord.value.includes("$'") || /[;&|<>`]|\$\(/.test(cmdWord.value)) {
      const splitClone = cloneWalkState(childState);
      walkText(cmdWord.value, splitClone, depth + 1);
      mergeFilesystemWrites(childState, splitClone);
    }
  };
  let i = 0;
  let consumedPos = 0;
  let activePositionalPattern = spec.positionalPattern;
  let watchExecMode = false;
  let wrapperShellMode = false;
  let systemdOpaqueTarget = false;
  let systemdPreservesOrSetsCwd = false;
  let wrapperQueryOnly = false;
  let runuserDirectUser = false;
  let suShellWord: ShellWord | undefined;
  const suCommandWords: Array<{ readonly flag: string; readonly word: ShellWord }> = [];
  let ranCommandFlag = false;
  let sawDoubleDash = false;
  let sawPositionalBeforeDash = false;
  let sawUnrecognizedBareLongOpt = false;
  let debuggerBatchMode = false;
  let debuggerQueryOnly = false;
  let gdbArgsMode = false;
  const isGdbProg = GDB_PROGS.has(prog);
  const debuggerTargetWords: ShellWord[] = [];
  const debuggerRunArgLines: string[] = [];
  const collectDebuggerRunArgs = (rawText: string): void => {
    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (isGdbProg) {
        const m = /^(?:r(?:u(?:n)?)?|starti?)(?:\s+([\s\S]*))?$/i.exec(line);
        if (m) {
          debuggerRunArgLines.push((m[1] ?? '').trim());
        }
      } else if (prog === 'lldb') {
        const rm = /^r(?:u(?:n)?)?(?:\s+([\s\S]*))?$/i.exec(line);
        if (rm) {
          debuggerRunArgLines.push((rm[1] ?? '').trim());
          continue;
        }
        const lm = /^pr(?:o(?:c(?:e(?:s(?:s)?)?)?)?)?\s+l(?:a(?:u(?:n(?:c(?:h)?)?)?)?)?(?:\s+([\s\S]*))?$/i.exec(line);
        if (lm) {
          let launchRest = (lm[1] ?? '').trim();
          const ddIdx = launchRest.indexOf('--');
          if (ddIdx >= 0 && (ddIdx === 0 || /\s/.test(launchRest[ddIdx - 1]!))) {
            launchRest = launchRest.slice(ddIdx + 2).trim();
          }
          debuggerRunArgLines.push(launchRest);
        }
      }
    }
  };
  while (i < workRest.length) {
    const w = workRest[i]!;
    if (w.value === '--') {
      sawDoubleDash = true;
      i += 1;
      // GNU `env` and `sudo` still treat `NAME=VALUE` operands AFTER `--` as environment assignments!
      if (prog === 'env' || prog === 'sudo') {
        while (
          i < workRest.length
          && (isEnvAssignmentToken(workRest[i]!.value) || (prog === 'env' && workRest[i]!.value.includes('=')))
        ) {
          recordWrapperEnvWord(workRest[i]!, childState);
          i += 1;
        }
      } else if (prog === 'flock' && spec.positionals && consumedPos < spec.positionals && i < workRest.length) {
        if (workRest[i]!.built) {
          noteUnread(`${prog} uses dynamic positional/option "${workRest[i]!.value}"`);
        }
        consumedPos += 1;
        i += 1;
        // `flock -- /tmp/lock -c 'cmd'` or `flock -- /tmp/lock --command='cmd'`
        if (i < workRest.length && spec.commandFlags) {
          const afterLock = workRest[i]!;
          if (spec.commandFlags.has(afterLock.value)) {
            const cmdWord = workRest[i + 1];
            i += cmdWord ? 2 : 1;
            if (cmdWord) {
              ranCommandFlag = true;
              runWrapperCommandFlag(prog, afterLock.value, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
            }
            return;
          }
          const eq = afterLock.value.indexOf('=');
          if (eq > 0 && spec.commandFlags.has(afterLock.value.slice(0, eq))) {
            const flagName = afterLock.value.slice(0, eq);
            const rawEq = afterLock.raw.indexOf('=');
            ranCommandFlag = true;
            runWrapperCommandFlag(
              prog,
              flagName,
              {
                raw: rawEq >= 0 ? afterLock.raw.slice(rawEq + 1) : afterLock.value.slice(eq + 1),
                value: afterLock.value.slice(eq + 1),
                built: afterLock.built,
                substitutions: afterLock.substitutions,
              },
              childState,
              depth,
              optionsWalk?.pipedStdin === true || hasInputRedirect(redirects),
            );
            return;
          }
        }
      } else if (spec.positionals && consumedPos < spec.positionals) {
        while (consumedPos < spec.positionals && i < workRest.length) {
          const afterDash = workRest[i]!;
          if (activePositionalPattern && (afterDash.built || !activePositionalPattern.test(afterDash.value))) {
            break;
          }
          if (afterDash.built) {
            noteUnread(`${prog} uses dynamic positional/option "${afterDash.value}"`);
          }
          consumedPos += 1;
          i += 1;
        }
      }
      break;
    }
    if (prog === 'nice' && !w.built && /^-[+-]?\d+$/.test(w.value)) {
      i += 1;
      continue;
    }
    if (prog === 'firejail' && !w.built && w.value === '-c') {
      sawDoubleDash = true;
      i += 1;
      break;
    }
    if (isGdbProg && !w.built) {
      if (w.value === '-args' || w.value === '--args') {
        gdbArgsMode = true;
        i += 1;
        break;
      }
      if (w.value === '-batch' || w.value === '--batch' || w.value === '-batch-silent' || w.value === '--batch-silent') {
        debuggerBatchMode = true;
        i += 1;
        continue;
      }
      if (w.value === '-version' || w.value === '--version' || w.value === '-v' || w.value === '-help' || w.value === '--help' || w.value === '-h') {
        debuggerQueryOnly = true;
        i += 1;
        continue;
      }
      if (spec.boolLongFlags?.has(w.value)) {
        i += 1;
        continue;
      }
      // GDB accepts single-dash `-flag=val` (e.g. `-ex=shell ...`, `-x=file.gdb`, `-cd=/tmp`).
      if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.includes('=')) {
        const eq = w.value.indexOf('=');
        const flagName = w.value.slice(0, eq);
        const rawEq = w.raw.indexOf('=');
        const valWord: ShellWord = {
          raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
          value: w.value.slice(eq + 1),
          built: w.built,
          substitutions: w.substitutions,
        };
        if (spec.commandFlags?.has(flagName)) {
          ranCommandFlag = true;
          collectDebuggerRunArgs(valWord.value);
          runWrapperCommandFlag(prog, flagName, valWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
          i += 1;
          continue;
        }
        if (spec.chdirFlags?.has(flagName)) {
          applyDirectoryChange(childState, valWord, true);
          i += 1;
          continue;
        }
        if (GDB_SCRIPT_FLAGS.has(flagName)) {
          ranCommandFlag = true;
          noteUnread(`${prog} ${flagName} executes commands from external script file "${valWord.value}"`);
          i += 1;
          continue;
        }
        if (flagName === '-e' || flagName === '--exec' || flagName === '-se') {
          debuggerTargetWords.push(valWord);
          i += 1;
          continue;
        }
        if (spec.valueFlags?.has(flagName)) {
          i += 1;
          continue;
        }
      }
    }
    if (prog === 'lldb' && !w.built) {
      if (w.value === '-b' || w.value === '--batch') {
        debuggerBatchMode = true;
        i += 1;
        continue;
      }
      if (w.value === '-v' || w.value === '--version' || w.value === '-h' || w.value === '--help') {
        debuggerQueryOnly = true;
        i += 1;
        continue;
      }
    }
    if (spec.multiValueFlags && Object.prototype.hasOwnProperty.call(spec.multiValueFlags, w.value)) {
      const argCount = spec.multiValueFlags[w.value]!;
      if (prog === 'bwrap') {
        if (BWRAP_MOUNT_FLAGS.has(w.value)) {
          childState.cwdOpaque = true;
          childState.mutations += 1;
        }
        if (w.value === '--setenv') {
          const varWord = workRest[i + 1];
          const valWord = workRest[i + 2];
          if (varWord && valWord) {
            recordWrapperEnvWord(
              {
                raw: `${varWord.raw}=${valWord.raw}`,
                value: `${varWord.value}=${valWord.value}`,
                built: varWord.built || valWord.built,
                substitutions: [...varWord.substitutions, ...valWord.substitutions],
              },
              childState,
            );
          } else {
            childState.homeMutated = true;
            childState.pathMutated = true;
            childState.mutations += 1;
          }
        }
      }
      i += 1 + Math.min(argCount, Math.max(0, workRest.length - (i + 1)));
      continue;
    }
    if (prog === 'command' && /^-[pvV]+$/.test(w.value)) {
      // `command -v` / `command -V` prints lookup path only and does NOT execute the operand.
      if (w.value.includes('v') || w.value.includes('V')) return;
      i += 1;
      continue;
    }
    if (prog === 'watch' && (w.value === '-x' || w.value === '--exec')) {
      watchExecMode = true;
      i += 1;
      continue;
    }
    if (prog === 'nsenter' && (w.value === '-r' || w.value === '-w' || w.value === '-m' || w.value === '-a')) {
      childState.cwdOpaque = true;
      childState.mutations += 1;
      i += 1;
      continue;
    }
    if (prog === 'nsenter' && (w.value === '-e' || w.value === '--env')) {
      childState.homeMutated = true;
      childState.pathMutated = true;
      childState.mutations += 1;
      i += 1;
      continue;
    }
    if (prog === 'systemd-run' && !w.built && (w.value === '-d' || w.value === '--same-dir' || w.value === '--scope')) {
      systemdPreservesOrSetsCwd = true;
      i += 1;
      continue;
    }
    if ((prog === 'su' || prog === 'runuser') && !w.built && (w.value === '-' || w.value === '-l' || w.value === '--login')) {
      childState.cwdOpaque = true;
      childState.mutations += 1;
      i += 1;
      continue;
    }
    if (
      !w.built
      && (
        w.value === '--help'
        || w.value === '--version'
        || ((prog === 'setarch' || prog === 'linux64' || prog === 'linux32' || prog === 'uname26') && (w.value === '--list' || w.value === '--show' || w.value.startsWith('--show=')))
      )
    ) {
      wrapperQueryOnly = true;
    }
    if (prog === 'taskset' && !w.built && (w.value === '-c' || w.value === '--cpu-list')) {
      activePositionalPattern = /^[0-9,:-]+$/;
      i += 1;
      continue;
    }
    if (
      !w.built
      && (
        (prog === 'sudo' && (w.value === '-s' || w.value === '--shell' || w.value === '-i' || w.value === '--login'))
        || (prog === 'doas' && w.value === '-s')
        || (prog === 'systemd-run' && (w.value === '-S' || w.value === '--shell'))
      )
    ) {
      wrapperShellMode = true;
      if (prog === 'sudo' && (w.value === '-i' || w.value === '--login')) {
        childState.cwdOpaque = true;
        childState.mutations += 1;
      }
      if (prog === 'systemd-run') {
        systemdPreservesOrSetsCwd = true;
      }
      i += 1;
      continue;
    }
    if (
      (prog === 'env' || prog === 'sudo')
      && (isEnvAssignmentToken(w.value) || (prog === 'env' && !w.value.startsWith('-') && w.value.includes('=')))
    ) {
      recordWrapperEnvWord(w, childState);
      i += 1;
      continue;
    }
    if (spec.chdirFlags?.has(w.value)) {
      if (prog === 'systemd-run') systemdPreservesOrSetsCwd = true;
      const dirWord = workRest[i + 1];
      if (dirWord) {
        applyDirectoryChange(
          childState,
          prog === 'systemd-run' ? normalizeSystemdWorkingDirWord(dirWord) : dirWord,
        );
      } else {
        childState.cwdOpaque = true;
      }
      i += dirWord ? 2 : 1;
      continue;
    }
    if (spec.commandFlags?.has(w.value)) {
      const cmdWord = workRest[i + 1];
      i += cmdWord ? 2 : 1;
      if (cmdWord) {
        ranCommandFlag = true;
        if (isGdbProg || prog === 'lldb') {
          collectDebuggerRunArgs(cmdWord.value);
        }
        if (prog === 'env' && (w.value === '-S' || w.value === '--split-string')) {
          spliceEnvSplit(w.value, cmdWord, i);
        } else if (prog === 'su' || prog === 'runuser') {
          suCommandWords.push({ flag: w.value, word: cmdWord });
        } else {
          runWrapperCommandFlag(prog, w.value, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
        }
      } else if (prog === 'env' && (w.value === '-S' || w.value === '--split-string')) {
        noteUnread(`env ${w.value} missing split-string argument`);
      }
      continue;
    }
    if (prog === 'env' && (w.value === '-' || w.value === '-i' || w.value === '--ignore-environment')) {
      childState.homeMutated = true;
      childState.pathMutated = true;
      childState.mutations += 1;
      i += 1;
      continue;
    }
    if (prog === 'exec' && w.value === '-c') {
      childState.homeMutated = true;
      childState.pathMutated = true;
      childState.mutations += 1;
      i += 1;
      continue;
    }
    if (prog === 'strace' && (w.value === '--quiet' || w.value === '--verbose')) {
      // `strace --quiet[=set]` and `--verbose[=set]` take optional qualifiers (e.g. `attach`, `all`, `none`, `read`)
      // when given as a separate token in older/compat forms, or no arg when followed directly by a command (`strace --quiet curl ...`).
      const nextWord = workRest[i + 1];
      const STRACE_QUIET_QUAL_RE = /^(?:none|all|attach|exit|path-resolution|personality|thread-execve)(?:,(?:none|all|attach|exit|path-resolution|personality|thread-execve))*$/;
      const STRACE_VERBOSE_QUAL_RE = /^(?:none|all|read|write|open|openat|close|stat|fstat|lstat|execve|clone|fork|vfork|socket|connect|send|recv|%[a-z]+|![a-z%]+)(?:,[a-z0-9_%!+-]+)*$/;
      const consumesNext =
        nextWord !== undefined
        && !nextWord.built
        && i + 2 < workRest.length
        && (w.value === '--quiet' ? STRACE_QUIET_QUAL_RE.test(nextWord.value) : STRACE_VERBOSE_QUAL_RE.test(nextWord.value));
      i += consumesNext ? 2 : 1;
      continue;
    }
    if (spec.valueFlags?.has(w.value)) {
      const valWord = workRest[i + 1];
      if (prog === 'env' && (w.value === '-u' || w.value === '--unset')) {
        if (!valWord || valWord.built) {
          childState.homeMutated = true;
          childState.pathMutated = true;
          childState.mutations += 1;
        } else if (valWord.value === 'HOME') {
          childState.homeMutated = true;
          childState.mutations += 1;
        } else if (valWord.value === 'PATH') {
          childState.pathMutated = true;
          childState.mutations += 1;
        }
      }
      if (prog === 'bwrap') {
        if (w.value === '--args') {
          noteUnread(`bwrap reads opaque arguments from --args fd "${valWord?.value ?? ''}"`);
          childState.cwdOpaque = true;
          childState.mutations += 1;
        } else if (BWRAP_MOUNT_FLAGS.has(w.value)) {
          childState.cwdOpaque = true;
          childState.mutations += 1;
        } else if (w.value === '--unsetenv') {
          if (!valWord || valWord.built) {
            childState.homeMutated = true;
            childState.pathMutated = true;
            childState.mutations += 1;
          } else if (valWord.value === 'HOME') {
            childState.homeMutated = true;
            childState.mutations += 1;
          } else if (valWord.value === 'PATH') {
            childState.pathMutated = true;
            childState.mutations += 1;
          }
        }
      }
      if (prog === 'proot') {
        if (PROOT_MOUNT_FLAGS.has(w.value)) {
          childState.cwdOpaque = true;
          childState.mutations += 1;
        } else if (w.value === '-q' || w.value === '--qemu') {
          if (valWord) {
            if (valWord.built) {
              noteUnread(`proot ${w.value} executes dynamic emulator "${valWord.value}"`);
            }
            walkText(valWord.value, childState, depth + 1);
          } else {
            noteUnread(`proot ${w.value} missing emulator argument`);
          }
        }
      }
      if (prog === 'env' && w.value === '-P') {
        childState.pathMutated = true;
        childState.mutations += 1;
      }
      if (isGdbProg && valWord && (w.value === '-e' || w.value === '--exec' || w.value === '-se')) {
        debuggerTargetWords.push(valWord);
      }
      if (prog === 'lldb' && valWord && (w.value === '-f' || w.value === '--file')) {
        debuggerTargetWords.push(valWord);
      }
      if (isGdbProg && GDB_SCRIPT_FLAGS.has(w.value)) {
        ranCommandFlag = true;
        noteUnread(`${prog} ${w.value} executes commands from external script file "${valWord?.value ?? ''}"`);
      }
      if (prog === 'lldb' && LLDB_SCRIPT_FLAGS.has(w.value)) {
        ranCommandFlag = true;
        noteUnread(`lldb ${w.value} executes commands from external script file "${valWord?.value ?? ''}"`);
      }
      if (prog === 'runuser' && (w.value === '-u' || w.value === '--user')) {
        runuserDirectUser = true;
      }
      if ((prog === 'su' || prog === 'runuser') && (w.value === '-s' || w.value === '--shell')) {
        if (valWord) {
          suShellWord = valWord;
        } else {
          noteUnread(`${prog} ${w.value} missing shell argument`);
        }
      }
      if (isChrootOrRootFlag(w.value)) {
        childState.cwdOpaque = true;
        childState.mutations += 1;
      }
      if (prog === 'systemd-run' && SYSTEMD_OPAQUE_TARGET_FLAGS.has(w.value)) {
        noteUnread(`systemd-run uses restricted target option "${w.value}"`);
        childState.cwdOpaque = true;
        childState.mutations += 1;
        systemdOpaqueTarget = true;
      }
      if (prog === 'systemd-run' && valWord && (w.value === '-p' || w.value === '--property')) {
        if (/^WorkingDirectory=/i.test(valWord.value)) {
          systemdPreservesOrSetsCwd = true;
        }
        inspectSystemdProperty(valWord, childState);
      }
      if (
        valWord
        && (
          (prog === 'systemd-run' && (w.value === '-E' || w.value === '--setenv'))
          || (prog === 'strace' && (w.value === '-E' || w.value === '--env'))
        )
      ) {
        recordWrapperEnvWord(valWord, childState);
      }
      i += valWord ? 2 : 1;
      continue;
    }
    if (w.value.startsWith('-')) {
      if (w.built) {
        noteUnread(`${prog} uses dynamic option "${w.value}"`);
      }
      // Handle clustered or attached short options (e.g. `env -iC/tmp`, `sudo -nD/tmp`, `env -iS "..."`, `systemd-run -pWorkingDirectory=/tmp`)
      if (!w.value.startsWith('--') && w.value.length > 2) {
        let consumedNext = false;
        let pendingEnvSplit: { readonly flag: string; readonly word: ShellWord } | undefined;
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const shortFlag = `-${w.value[cIdx]!}`;
          const remVal = w.value.slice(cIdx + 1);
          if ((prog === 'env' && shortFlag === '-i') || (prog === 'exec' && shortFlag === '-c')) {
            childState.homeMutated = true;
            childState.pathMutated = true;
            childState.mutations += 1;
            continue;
          }
          if (prog === 'taskset' && shortFlag === '-c') {
            activePositionalPattern = /^[0-9,:-]+$/;
          }
          if (
            (prog === 'sudo' && (shortFlag === '-s' || shortFlag === '-i'))
            || (prog === 'doas' && shortFlag === '-s')
            || (prog === 'systemd-run' && shortFlag === '-S')
          ) {
            wrapperShellMode = true;
            if (prog === 'sudo' && shortFlag === '-i') {
              childState.cwdOpaque = true;
              childState.mutations += 1;
            }
            if (prog === 'systemd-run') {
              systemdPreservesOrSetsCwd = true;
            }
          }
          if (prog === 'systemd-run' && shortFlag === '-d') {
            systemdPreservesOrSetsCwd = true;
          }
          if ((prog === 'su' || prog === 'runuser') && shortFlag === '-l') {
            childState.cwdOpaque = true;
            childState.mutations += 1;
          }
          if (prog === 'nsenter' && shortFlag === '-e') {
            childState.homeMutated = true;
            childState.pathMutated = true;
            childState.mutations += 1;
          }
          if (isChrootOrRootFlag(shortFlag)) {
            childState.cwdOpaque = true;
            childState.mutations += 1;
          }
          if (spec.attachedOptionalFlags?.has(shortFlag)) {
            // Remainder of this token is the optional attached argument (e.g. `xargs -iI`, `nsenter -m/proc/1/ns/mnt`, `nsenter -w/tmp`), NOT more flags!
            if (prog === 'nsenter' && shortFlag === '-m') {
              childState.cwdOpaque = true;
              childState.mutations += 1;
            }
            if (prog === 'nsenter' && shortFlag === '-w') {
              if (remVal.length > 0) {
                applyDirectoryChange(
                  childState,
                  { raw: w.raw.slice(cIdx + 1), value: remVal, built: w.built, substitutions: w.substitutions },
                  true,
                );
              } else {
                childState.cwdOpaque = true;
                childState.mutations += 1;
              }
            }
            break;
          }
          if (prog === 'watch' && shortFlag === '-x') {
            watchExecMode = true;
          }
          if (spec.chdirFlags?.has(shortFlag)) {
            if (remVal.length > 0) {
              applyDirectoryChange(
                childState,
                {
                  raw: w.raw.slice(cIdx + 1),
                  value: remVal,
                  built: w.built,
                  substitutions: w.substitutions,
                },
                true,
              );
            } else {
              const dirWord = workRest[i + 1];
              if (dirWord) {
                applyDirectoryChange(childState, dirWord);
                consumedNext = true;
              } else {
                childState.cwdOpaque = true;
              }
            }
            break;
          }
          if (spec.commandFlags?.has(shortFlag)) {
            const cmdWord: ShellWord | undefined =
              remVal.length > 0
                ? {
                    raw: w.raw.slice(cIdx + 1),
                    value: remVal,
                    built: w.built,
                    substitutions: w.substitutions,
                  }
                : workRest[i + 1];
            if (remVal.length === 0 && cmdWord) consumedNext = true;
            if (cmdWord) {
              ranCommandFlag = true;
              if (isGdbProg || prog === 'lldb') {
                collectDebuggerRunArgs(cmdWord.value);
              }
              if (prog === 'env' && shortFlag === '-S') {
                pendingEnvSplit = { flag: shortFlag, word: cmdWord };
              } else if (prog === 'su' || prog === 'runuser') {
                suCommandWords.push({ flag: shortFlag, word: cmdWord });
              } else {
                runWrapperCommandFlag(prog, shortFlag, cmdWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
              }
            } else if (prog === 'env' && shortFlag === '-S') {
              noteUnread('env -S missing split-string argument');
            }
            break;
          }
          if (spec.valueFlags?.has(shortFlag)) {
            if (prog === 'env' && shortFlag === '-P') {
              childState.pathMutated = true;
              childState.mutations += 1;
            }
            if (prog === 'runuser' && shortFlag === '-u') {
              runuserDirectUser = true;
            }
            if ((prog === 'su' || prog === 'runuser') && shortFlag === '-s') {
              if (remVal.length > 0) {
                suShellWord = {
                  raw: w.raw.slice(cIdx + 1),
                  value: remVal,
                  built: w.built,
                  substitutions: w.substitutions,
                };
              } else {
                const shellVal = workRest[i + 1];
                if (shellVal) {
                  suShellWord = shellVal;
                  consumedNext = true;
                } else {
                  noteUnread(`${prog} -s missing shell argument`);
                }
              }
              break;
            }
            if ((isGdbProg && shortFlag === '-e') || (prog === 'lldb' && shortFlag === '-f')) {
              const targetWord: ShellWord | undefined = remVal.length > 0
                ? { raw: w.raw.slice(cIdx + 1), value: remVal, built: w.built, substitutions: w.substitutions }
                : workRest[i + 1];
              if (targetWord) debuggerTargetWords.push(targetWord);
            }
            if (prog === 'proot' && PROOT_MOUNT_FLAGS.has(shortFlag)) {
              childState.cwdOpaque = true;
              childState.mutations += 1;
            }
            if (prog === 'proot' && shortFlag === '-q') {
              if (remVal.length > 0) {
                if (w.built) {
                  noteUnread(`proot -q executes dynamic emulator "${remVal}"`);
                }
                walkText(remVal, childState, depth + 1);
              } else {
                const emuWord = workRest[i + 1];
                if (emuWord) {
                  if (emuWord.built) {
                    noteUnread(`proot -q executes dynamic emulator "${emuWord.value}"`);
                  }
                  walkText(emuWord.value, childState, depth + 1);
                } else {
                  noteUnread('proot -q missing emulator argument');
                }
              }
            }
            if (prog === 'lldb' && LLDB_SCRIPT_FLAGS.has(shortFlag)) {
              ranCommandFlag = true;
              const target = remVal.length > 0 ? remVal : (workRest[i + 1]?.value ?? '');
              noteUnread(`lldb ${shortFlag} executes commands from external script file "${target}"`);
            }
            if (isGdbProg && GDB_SCRIPT_FLAGS.has(shortFlag)) {
              ranCommandFlag = true;
              const target = remVal.length > 0 ? remVal : (workRest[i + 1]?.value ?? '');
              noteUnread(`${prog} ${shortFlag} executes commands from external script file "${target}"`);
            }
            if (prog === 'systemd-run' && SYSTEMD_OPAQUE_TARGET_FLAGS.has(shortFlag)) {
              noteUnread(`systemd-run uses restricted target option "${shortFlag}"`);
              childState.cwdOpaque = true;
              childState.mutations += 1;
              systemdOpaqueTarget = true;
            }
            if (remVal.length > 0) {
              const attachedWord: ShellWord = {
                raw: w.raw.slice(cIdx + 1),
                value: remVal,
                built: w.built,
                substitutions: w.substitutions,
              };
              if (prog === 'systemd-run' && shortFlag === '-p') {
                if (/^WorkingDirectory=/i.test(attachedWord.value)) systemdPreservesOrSetsCwd = true;
                inspectSystemdProperty(attachedWord, childState);
              } else if ((prog === 'systemd-run' || prog === 'strace') && shortFlag === '-E') {
                recordWrapperEnvWord(attachedWord, childState);
              } else if (prog === 'env' && shortFlag === '-u') {
                if (attachedWord.built) {
                  childState.homeMutated = true;
                  childState.pathMutated = true;
                  childState.mutations += 1;
                } else if (attachedWord.value === 'HOME') {
                  childState.homeMutated = true;
                  childState.mutations += 1;
                } else if (attachedWord.value === 'PATH') {
                  childState.pathMutated = true;
                  childState.mutations += 1;
                }
              }
            } else {
              const valWord = workRest[i + 1];
              if (valWord) {
                if (prog === 'systemd-run' && shortFlag === '-p') {
                  if (/^WorkingDirectory=/i.test(valWord.value)) systemdPreservesOrSetsCwd = true;
                  inspectSystemdProperty(valWord, childState);
                } else if ((prog === 'systemd-run' || prog === 'strace') && shortFlag === '-E') {
                  recordWrapperEnvWord(valWord, childState);
                } else if (prog === 'env' && shortFlag === '-u') {
                  if (valWord.built) {
                    childState.homeMutated = true;
                    childState.pathMutated = true;
                    childState.mutations += 1;
                  } else if (valWord.value === 'HOME') {
                    childState.homeMutated = true;
                    childState.mutations += 1;
                  } else if (valWord.value === 'PATH') {
                    childState.pathMutated = true;
                    childState.mutations += 1;
                  }
                }
                consumedNext = true;
              } else if (prog === 'env' && shortFlag === '-u') {
                childState.homeMutated = true;
                childState.pathMutated = true;
                childState.mutations += 1;
              }
            }
            break;
          }
          if (spec.boolShortFlags && !spec.boolShortFlags.has(shortFlag)) {
            noteUnread(`${prog} uses unrecognized short option "${shortFlag}" in "${w.value}"`);
            childState.cwdOpaque = true;
            childState.mutations += 1;
            break;
          }
        }
        i += consumedNext ? 2 : 1;
        if (pendingEnvSplit) {
          spliceEnvSplit(pendingEnvSplit.flag, pendingEnvSplit.word, i);
        }
        continue;
      }
      // Handle `--flag=val` and bare `--flag` strictly via explicit allowlists (fail closed on GNU getopt_long abbreviations!)
      if (w.value.startsWith('--')) {
        const eq = w.value.indexOf('=');
        if (eq > 0) {
          const flagName = w.value.slice(0, eq);
          const rawEq = w.raw.indexOf('=');
          const valWord: ShellWord = {
            raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
            value: w.value.slice(eq + 1),
            built: w.built,
            substitutions: w.substitutions,
          };
          if (prog === 'runuser' && flagName === '--user') {
            runuserDirectUser = true;
            i += 1;
            continue;
          }
          if ((prog === 'su' || prog === 'runuser') && flagName === '--shell') {
            suShellWord = valWord;
            i += 1;
            continue;
          }
          if (spec.chdirFlags?.has(flagName)) {
            if (prog === 'systemd-run') {
              systemdPreservesOrSetsCwd = true;
              applyDirectoryChange(childState, normalizeSystemdWorkingDirWord(valWord), false);
            } else {
              applyDirectoryChange(childState, valWord, true);
            }
            i += 1;
            continue;
          }
          if (prog === 'nsenter' && flagName === '--wd') {
            applyDirectoryChange(childState, valWord, true);
            i += 1;
            continue;
          }
          if (prog === 'systemd-run' && SYSTEMD_OPAQUE_TARGET_FLAGS.has(flagName)) {
            noteUnread(`systemd-run uses restricted target option "${flagName}"`);
            childState.cwdOpaque = true;
            childState.mutations += 1;
            systemdOpaqueTarget = true;
            i += 1;
            continue;
          }
          if (prog === 'systemd-run' && flagName === '--property') {
            if (/^WorkingDirectory=/i.test(valWord.value)) systemdPreservesOrSetsCwd = true;
            inspectSystemdProperty(valWord, childState);
            i += 1;
            continue;
          }
          if ((prog === 'systemd-run' && flagName === '--setenv') || (prog === 'strace' && flagName === '--env')) {
            recordWrapperEnvWord(valWord, childState);
            i += 1;
            continue;
          }
          if (spec.commandFlags?.has(flagName)) {
            i += 1;
            ranCommandFlag = true;
            if (isGdbProg || prog === 'lldb') {
              collectDebuggerRunArgs(valWord.value);
            }
            if (prog === 'env' && flagName === '--split-string') {
              spliceEnvSplit(flagName, valWord, i);
            } else if (prog === 'su' || prog === 'runuser') {
              suCommandWords.push({ flag: flagName, word: valWord });
            } else {
              runWrapperCommandFlag(prog, flagName, valWord, childState, depth, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
            }
            continue;
          }
          if (spec.valueFlags?.has(flagName) || spec.optionalLongFlags?.has(flagName)) {
            if (isGdbProg && flagName === '--exec') {
              debuggerTargetWords.push(valWord);
            }
            if (prog === 'lldb' && flagName === '--file') {
              debuggerTargetWords.push(valWord);
            }
            if (isChrootOrRootFlag(flagName)) {
              childState.cwdOpaque = true;
              childState.mutations += 1;
            }
            if (prog === 'bwrap') {
              if (flagName === '--args') {
                noteUnread(`bwrap reads opaque arguments from --args fd "${valWord.value}"`);
                childState.cwdOpaque = true;
                childState.mutations += 1;
              } else if (BWRAP_MOUNT_FLAGS.has(flagName)) {
                childState.cwdOpaque = true;
                childState.mutations += 1;
              } else if (flagName === '--unsetenv') {
                if (valWord.built || valWord.value === 'HOME') {
                  childState.homeMutated = true;
                  childState.mutations += 1;
                }
                if (valWord.built || valWord.value === 'PATH') {
                  childState.pathMutated = true;
                  childState.mutations += 1;
                }
              }
            }
            if (prog === 'env' && flagName === '--unset') {
              if (valWord.built) {
                childState.homeMutated = true;
                childState.pathMutated = true;
                childState.mutations += 1;
              } else if (valWord.value === 'HOME') {
                childState.homeMutated = true;
                childState.mutations += 1;
              } else if (valWord.value === 'PATH') {
                childState.pathMutated = true;
                childState.mutations += 1;
              }
            }
            if (prog === 'firejail') {
              if (flagName === '--profile' || flagName === '--include') {
                noteUnread(`firejail ${flagName} loads unverified profile/include file "${valWord.value}"`);
                childState.cwdOpaque = true;
                childState.mutations += 1;
              } else if (flagName === '--shell' && (valWord.built || valWord.value !== 'none')) {
                noteUnread(`firejail --shell overrides execution shell with "${valWord.value}"`);
                childState.cwdOpaque = true;
                childState.mutations += 1;
              } else if (flagName === '--env') {
                recordWrapperEnvWord(valWord, childState);
              } else if (flagName === '--rmenv') {
                if (valWord.built || valWord.value === 'HOME') {
                  childState.homeMutated = true;
                  childState.mutations += 1;
                }
                if (valWord.built || valWord.value === 'PATH') {
                  childState.pathMutated = true;
                  childState.mutations += 1;
                }
              } else if (flagName === '--private-cwd') {
                applyDirectoryChange(childState, valWord, true);
              } else if (FIREJAIL_MOUNT_FLAGS.has(flagName)) {
                childState.cwdOpaque = true;
                childState.mutations += 1;
              }
            }
            if (prog === 'proot') {
              if (PROOT_MOUNT_FLAGS.has(flagName)) {
                childState.cwdOpaque = true;
                childState.mutations += 1;
              } else if (flagName === '--qemu') {
                if (valWord.built) {
                  noteUnread(`proot --qemu executes dynamic emulator "${valWord.value}"`);
                }
                walkText(valWord.value, childState, depth + 1);
              }
            }
            if (isGdbProg && GDB_SCRIPT_FLAGS.has(flagName)) {
              ranCommandFlag = true;
              noteUnread(`${prog} ${flagName} executes commands from external script file "${valWord.value}"`);
            }
            if (prog === 'lldb' && LLDB_SCRIPT_FLAGS.has(flagName)) {
              ranCommandFlag = true;
              noteUnread(`lldb ${flagName} executes commands from external script file "${valWord.value}"`);
            }
            i += 1;
            continue;
          }
          noteUnread(`${prog} uses unrecognized or abbreviated long option "${w.value}"`);
          childState.cwdOpaque = true;
          childState.mutations += 1;
          i += 1;
          continue;
        }
        if (spec.boolLongFlags?.has(w.value) || spec.optionalLongFlags?.has(w.value)) {
          if (prog === 'pkexec' && w.value === '--keep-cwd') {
            pkexecKeepCwd = true;
          }
          if (prog === 'setpriv' && w.value === '--reset-env') {
            childState.homeMutated = true;
            childState.pathMutated = true;
            childState.mutations += 1;
          }
          if (prog === 'nsenter' && (w.value === '--wd' || w.value === '--mount' || w.value === '--all')) {
            childState.cwdOpaque = true;
            childState.mutations += 1;
          }
          if (prog === 'bwrap' && w.value === '--clearenv') {
            childState.homeMutated = true;
            childState.pathMutated = true;
            childState.mutations += 1;
          }
          if (prog === 'firejail') {
            if (w.value === '--profile' || w.value === '--include') {
              noteUnread(`firejail ${w.value} loads unverified profile/include directives`);
              childState.cwdOpaque = true;
              childState.mutations += 1;
            } else if (FIREJAIL_MOUNT_FLAGS.has(w.value)) {
              childState.cwdOpaque = true;
              childState.mutations += 1;
            }
          }
          if (isChrootOrRootFlag(w.value)) {
            childState.cwdOpaque = true;
            childState.mutations += 1;
          }
          i += 1;
          continue;
        }
        noteUnread(`${prog} uses unrecognized or abbreviated long option "${w.value}"`);
        childState.cwdOpaque = true;
        childState.mutations += 1;
        sawUnrecognizedBareLongOpt = true;
        i += 1;
        continue;
      }
      // Single-char short option (`-x`): enforce `boolShortFlags` / `attachedOptionalFlags` allowlist (fail closed on unknown short flags).
      if (
        w.value.length === 2
        && spec.boolShortFlags
        && !spec.boolShortFlags.has(w.value)
        && !spec.attachedOptionalFlags?.has(w.value)
      ) {
        noteUnread(`${prog} uses unrecognized short option "${w.value}"`);
        childState.cwdOpaque = true;
        childState.mutations += 1;
      }
      i += 1;
      continue;
    }
    if (spec.positionals && consumedPos < spec.positionals) {
      if (activePositionalPattern && (w.built || !activePositionalPattern.test(w.value))) {
        break;
      }
      if (w.built) {
        noteUnread(`${prog} uses dynamic positional/option "${w.value}"`);
      }
      consumedPos += 1;
      i += 1;
      continue;
    }
    if (activePositionalPattern && consumedPos === 0 && activePositionalPattern.test(w.value)) {
      consumedPos += 1;
      i += 1;
      continue;
    }
    // `runuser -u <user> <cmd...>` executes `<cmd...>` directly instead of taking a positional user!
    if (prog === 'runuser' && runuserDirectUser) {
      break;
    }
    // GNU `getopt_long` permutes flags after positionals for `runsRest: false` wrappers (e.g. `script -q /dev/null -c '...'`):
    // keep scanning for `commandFlags` instead of stopping at `/dev/null`!
    if (spec.runsRest === false) {
      sawPositionalBeforeDash = true;
      if (prog === 'sg') {
        sgExtraPositionals.push(w);
      } else if (isGdbProg || prog === 'lldb') {
        debuggerTargetWords.push(w);
      }
      if (w.built) {
        noteUnread(`${prog} uses dynamic argument/option "${w.value}"`);
      }
      i += 1;
      continue;
    }
    break;
  }
  if (
    systemdOpaqueTarget
    || (prog === 'systemd-run' && !systemdPreservesOrSetsCwd)
    || (prog === 'pkexec' && !pkexecKeepCwd)
  ) {
    childState.cwdOpaque = true;
  }
  const inspectWrapperStdinShell = (wrapperName: string, unreadMessage?: string): void => {
    for (const redir of redirects) {
      const op = stripRedirectFdPrefix(redir.operator);
      if (op === '<' || op === '<>') {
        inspectScriptFile(redir.target, childState, depth, false, false, true);
      } else if (op === '<<<') {
        if (redir.target.built) {
          noteUnread(`${wrapperName} shell session reads commands from dynamic here-string (<<<)`);
        }
        if (redir.target.value.trim()) {
          walkText(redir.target.value, childState, depth + 1);
        }
      } else if (op.startsWith('<<') || op === '<&') {
        noteUnread(`${wrapperName} shell session reads commands from here-document/fd redirect (${redir.operator})`);
      }
    }
    noteUnread(unreadMessage ?? `${wrapperName} shell session reads commands from standard input`);
  };
  if (prog === 'exec' && i >= workRest.length && hasInputRedirect(redirects)) {
    // Bare `exec < file` / `exec <<< "..."` persistently redirects stdin for the rest of the current shell!
    state.stdinRedirected = true;
    state.mutations += 1;
    return;
  }
  if ((prog === 'sudo' || prog === 'doas' || prog === 'systemd-run') && wrapperShellMode) {
    const tail = workRest.slice(i);
    if (tail.length === 0) {
      inspectWrapperStdinShell(prog);
      return;
    }
    if (tail.some((w) => w.built)) {
      noteUnread(`${prog} shell session executes dynamic command`);
    }
    const shellPiped = optionsWalk?.pipedStdin === true || hasInputRedirect(redirects);
    if (tail.length === 1) {
      walkText(tail[0]!.value, childState, depth + 1, shellPiped);
    } else {
      const shellClone = cloneWalkState(childState);
      walkText(
        tail.map((w) => w.value).join(' '),
        shellClone,
        depth + 1,
        shellPiped,
      );
      mergeFilesystemWrites(childState, shellClone);
      walkProgramWords(
        tail,
        redirects,
        childState,
        depth + 1,
        { externalExec: true, ...(shellPiped ? { pipedStdin: true } : {}) },
      );
    }
    return;
  }
  if (prog === 'sg' && !ranCommandFlag) {
    const sgCommands = [...sgExtraPositionals, ...workRest.slice(i)];
    if (sgCommands.length > 0) {
      for (const cmdWord of sgCommands) {
        if (cmdWord.built) {
          noteUnread(`sg executes dynamic command "${cmdWord.value}"`);
        }
        walkText(cmdWord.value, childState, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
      }
    } else {
      inspectWrapperStdinShell('sg');
    }
    return;
  }
  if (prog === 'su' || prog === 'runuser') {
    const suPiped = optionsWalk?.pipedStdin === true || hasInputRedirect(redirects);
    if (suCommandWords.length > 0) {
      for (const entry of suCommandWords) {
        if (suShellWord) {
          const suExecState = cloneWalkState(childState);
          walkProgramWords(
            [suShellWord, { raw: '-c', value: '-c', built: false, substitutions: [] }, entry.word],
            redirects,
            suExecState,
            depth + 1,
            { externalExec: true, ...(suPiped ? { pipedStdin: true } : {}) },
          );
          mergeFilesystemWrites(childState, suExecState);
        } else {
          runWrapperCommandFlag(prog, entry.flag, entry.word, childState, depth, suPiped);
        }
      }
      // If `runuser -u <user>` also carries trailing command words (e.g. `runuser -u bob -c '...' -- rm -rf /`),
      // conservatively fall through so `effectiveRunsRest` inspects the trailing command as well.
      if (!(prog === 'runuser' && runuserDirectUser && i < workRest.length)) {
        return;
      }
    }
    if (prog === 'su' || !runuserDirectUser) {
      // `su root -- -c '...'` / `su -- root -c '...'` passes post-`--` arguments to the user's shell (or `-s <shell>`).
      if (sawDoubleDash && i < workRest.length) {
        let shellArgs = workRest.slice(i);
        if (!sawPositionalBeforeDash && shellArgs.length > 0 && shellArgs[0]!.value === '-') {
          shellArgs = shellArgs.slice(1);
        }
        if (!sawPositionalBeforeDash && shellArgs.length > 0 && !shellArgs[0]!.value.startsWith('-')) {
          shellArgs = shellArgs.slice(1);
        }
        if (shellArgs.length > 0) {
          const effectiveShell = suShellWord ?? { raw: 'sh', value: 'sh', built: false, substitutions: [] };
          walkProgramWords(
            [effectiveShell, ...shellArgs],
            redirects,
            childState,
            depth + 1,
            { externalExec: true, ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}) },
          );
          return;
        }
      }
      if (suShellWord) {
        const suExecState = cloneWalkState(childState);
        walkProgramWords(
          [suShellWord],
          redirects,
          suExecState,
          depth + 1,
          { externalExec: true, ...(suPiped ? { pipedStdin: true } : {}) },
        );
        mergeFilesystemWrites(childState, suExecState);
      }
      inspectWrapperStdinShell(prog);
      return;
    }
    // `runuser -u <user>` with no `-c` and no trailing command words: inspect `-s <shell>` (if any) and stdin.
    if (i >= workRest.length && suCommandWords.length === 0) {
      if (suShellWord) {
        const suExecState = cloneWalkState(childState);
        walkProgramWords(
          [suShellWord],
          redirects,
          suExecState,
          depth + 1,
          { externalExec: true, ...(suPiped ? { pipedStdin: true } : {}) },
        );
        mergeFilesystemWrites(childState, suExecState);
      }
      inspectWrapperStdinShell(prog);
      return;
    }
    // `runuser -u <user> -s <shell> [--] <args...>`: conservatively walk `[suShellWord, ...tail]` too before falling through.
    if (suShellWord && i < workRest.length) {
      const suExecState = cloneWalkState(childState);
      walkProgramWords(
        [suShellWord, ...workRest.slice(i)],
        redirects,
        suExecState,
        depth + 1,
        { externalExec: true, ...(suPiped ? { pipedStdin: true } : {}) },
      );
      mergeFilesystemWrites(childState, suExecState);
    }
  }
  if (prog === 'script' && !ranCommandFlag && sawDoubleDash && i < workRest.length) {
    walkProgramWords(
      workRest.slice(i),
      redirects,
      childState,
      depth + 1,
      { externalExec: true, ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}) },
    );
    return;
  }
  if (prog === 'script' && !ranCommandFlag) {
    inspectWrapperStdinShell('script', 'script session without -c reads commands from standard input');
    return;
  }
  if (isGdbProg || prog === 'lldb') {
    if ((gdbArgsMode || (prog === 'lldb' && sawDoubleDash)) && i < workRest.length) {
      walkProgramWords(
        workRest.slice(i),
        redirects,
        childState,
        depth + 1,
        { externalExec: true, ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}) },
      );
    } else if (debuggerTargetWords.length > 0) {
      const targetBin = debuggerTargetWords[0]!;
      if (debuggerRunArgLines.length > 0) {
        for (const argLine of debuggerRunArgLines) {
          const parsedArgs: ShellWord[] = [];
          if (argLine.length > 0) {
            const tokRes = tokenizeShell(argLine, 256);
            for (const t of tokRes.tokens) {
              if (t.kind === 'word') parsedArgs.push(t.word);
            }
          }
          walkProgramWords(
            [targetBin, ...parsedArgs],
            redirects,
            cloneChildProcessState(childState),
            depth + 1,
            { externalExec: true, ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}) },
          );
        }
      } else {
        walkProgramWords(
          [targetBin],
          redirects,
          childState,
          depth + 1,
          { externalExec: true, ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}) },
        );
      }
    }
    if (!debuggerQueryOnly && (!debuggerBatchMode || optionsWalk?.pipedStdin === true || hasInputRedirect(redirects))) {
      inspectWrapperStdinShell(prog, `${prog} session reads commands from standard input`);
    }
    return;
  }
  const effectiveRunsRest = spec.runsRest !== false || (prog === 'runuser' && runuserDirectUser);
  if (effectiveRunsRest && i < workRest.length) {
    // `watch` executes its command string via `sh -c` unless `-x`/`--exec` is passed
    if (prog === 'watch' && !watchExecMode) {
      const restSlice = workRest.slice(i);
      if (restSlice.some((w) => w.built)) {
        noteUnread('watch executes dynamic command string');
      }
      walkText(restSlice.map((w) => w.value).join(' '), childState, depth + 1);
    } else {
      let forwardedWords: ShellWord[] = workRest.slice(i);
      let xargsForcedPiped = false;
      if (prog === 'xargs') {
        xargsForcedPiped = true;
        // Detect `-I <tok>`, `-I<tok>`, clustered `-0I{}`, `-0I {}`, `-i`, `-i<tok>`, `-0i`, `--replace`, `--replace=<tok>`
        let replaceToken: string | null = null;
        let dynamicReplace = false;
        for (let xi = 0; xi < i; xi += 1) {
          const xw = workRest[xi]!;
          if (xw.value === '--') break;
          if (xw.built) {
            dynamicReplace = true;
            noteUnread('xargs uses dynamic option');
          }
          if (xw.value === '--replace') {
            replaceToken = '{}';
            continue;
          }
          if (xw.value.startsWith('--replace=')) {
            replaceToken = xw.value.slice('--replace='.length) || '{}';
            continue;
          }
          if (xw.value === '--max-lines' || xw.value.startsWith('--max-lines=')) {
            // GNU xargs: `-L`/`-l`/`--max-lines` overrides an earlier `-I`/`-i`/`--replace` and appends stdin directly.
            replaceToken = null;
            continue;
          }
          if (xw.value.startsWith('--')) {
            const eq = xw.value.indexOf('=');
            if (eq > 0) {
              const flagName = xw.value.slice(0, eq);
              if (!spec.valueFlags?.has(flagName) && !spec.optionalLongFlags?.has(flagName)) {
                dynamicReplace = true;
                noteUnread(`xargs uses unrecognized or abbreviated long option "${xw.value}"`);
              }
            } else if (spec.valueFlags?.has(xw.value)) {
              if (xi + 1 < i) xi += 1;
            } else if (!spec.boolLongFlags?.has(xw.value) && !spec.optionalLongFlags?.has(xw.value)) {
              dynamicReplace = true;
              noteUnread(`xargs uses unrecognized or abbreviated long option "${xw.value}"`);
            }
            continue;
          }
          if (xw.value.startsWith('-') && xw.value.length > 1) {
            for (let ci = 1; ci < xw.value.length; ci += 1) {
              const sf = `-${xw.value[ci]!}`;
              const rem = xw.value.slice(ci + 1);
              if (sf === '-I' || sf === '-J') {
                if (rem.length > 0) {
                  replaceToken = rem;
                } else if (xi + 1 < i) {
                  const tokWord = workRest[xi + 1]!;
                  if (tokWord.built) {
                    dynamicReplace = true;
                    noteUnread(`xargs ${sf} uses dynamic replace token`);
                  }
                  replaceToken = tokWord.value;
                  xi += 1;
                }
                break;
              }
              if (sf === '-i') {
                replaceToken = rem.length > 0 ? rem : '{}';
                break;
              }
              if (sf === '-L') {
                replaceToken = null;
                if (rem.length === 0 && xi + 1 < i) xi += 1;
                break;
              }
              if (sf === '-l') {
                replaceToken = null;
                break;
              }
              if (spec.attachedOptionalFlags?.has(sf)) {
                break;
              }
              if (spec.valueFlags?.has(sf)) {
                if (rem.length === 0 && xi + 1 < i) xi += 1;
                break;
              }
            }
          }
        }
        if (dynamicReplace) {
          forwardedWords = [
            ...forwardedWords.map((fw) => ({ ...fw, built: true })),
            { raw: '<xargs-stdin>', value: '', built: true, substitutions: [] },
          ];
        } else if (replaceToken) {
          let replacedAny = false;
          forwardedWords = forwardedWords.map((fw) => {
            if (fw.value.includes(replaceToken!)) {
              replacedAny = true;
              return { ...fw, built: true };
            }
            return fw;
          });
          if (replacedAny) {
            forwardedWords = [
              ...forwardedWords,
              { raw: '<xargs-stdin>', value: '', built: true, substitutions: [] },
            ];
          }
        } else {
          // Standard `xargs cmd [args...]` appends dynamic stdin tokens as arguments to `cmd`
          forwardedWords = [
            ...forwardedWords,
            { raw: '<xargs-stdin>', value: '', built: true, substitutions: [] },
          ];
        }
      }
      const nextOpts: {
        readonly bypassFunctions?: boolean | undefined;
        readonly prefixAssignments?: readonly ShellWord[] | undefined;
        readonly pipedStdin?: boolean | undefined;
        readonly externalExec?: boolean | undefined;
      } = {
        ...(spec.bypassFunctions ? { bypassFunctions: true } : {}),
        ...(runInSameShell && optionsWalk?.prefixAssignments ? { prefixAssignments: optionsWalk.prefixAssignments } : {}),
        ...(optionsWalk?.pipedStdin || xargsForcedPiped ? { pipedStdin: true } : {}),
        ...(!runInSameShell ? { externalExec: true } : {}),
      };
      walkProgramWords(
        forwardedWords,
        redirects,
        childState,
        depth + 1,
        Object.keys(nextOpts).length > 0 ? nextOpts : undefined,
      );
      // If an unrecognized bare `--long` option preceded the command, it may have taken a separate value
      // argument (`nice --adj 5 sh -c ...`, `env --un HOME sh -c ...`): also walk the next candidate
      // command tail on an opaque clone so the real trailing command is still inspected for hard-deny rails.
      if (sawUnrecognizedBareLongOpt && forwardedWords.length >= 2) {
        let altStart = 1;
        while (altStart < forwardedWords.length && forwardedWords[altStart]!.value.startsWith('-')) {
          altStart += 1;
        }
        if (altStart < forwardedWords.length) {
          const altState = cloneWalkState(childState);
          altState.cwdOpaque = true;
          walkProgramWords(
            forwardedWords.slice(altStart),
            redirects,
            altState,
            depth + 1,
            Object.keys(nextOpts).length > 0 ? nextOpts : undefined,
          );
          mergeFilesystemWrites(childState, altState);
        }
      }
    }
  } else if (effectiveRunsRest && i >= workRest.length && DEFAULT_SHELL_STDIN_WRAPPERS.has(prog) && !wrapperQueryOnly) {
    inspectWrapperStdinShell(prog);
  }
  } finally {
    if (!runInSameShell) {
      mergeFilesystemWrites(state, childState);
    }
  }
  return;
}
