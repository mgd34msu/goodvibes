/**
 * What a program writes about one of its processes, under Landlock: who that is in a sandbox of its own, as browsers make one
 * for the pages they show, and how soon it is ended when there is no memory left. Each process gets a new folder in `/proc`
 * when it starts, so no right can be given for that before. The helper opens these files for the command, and only those of
 * the command's own processes.
 *
 * The kernel takes it only from the sandbox that the process is in or from the one right above. A browser makes one in
 * another, and the helper is above both. Then a process of the helper goes to the one in between, opens the file there and
 * ends. The two have the same open files. Nothing in there gets at that process: Landlock doesn't let the command look into
 * one that isn't its own.
 */
export const SAID_OF_PROCESS = String.raw`^/proc/(\d+)/(?:uid_map|gid_map|setgroups|oom_score_adj)$`;

/** The sandbox above another one, and who can go there and nowhere else. */
const [GET_PARENT, NEW_USER] = ['0xb702', '0x10000000'];
/** Like `fork`, but with the same open files. The one that starts it waits, and gets no signal when it ends. */
const [CLONE, ANY_CHILD] = ['0x4400', '0x40000000'];

export const PERL_PROCESS_FILES = String.raw`
# The sandbox above the one of a process, unless this process is in that.
sub above_sandbox_of {
  my ($who) = @_;
  open my $its, '<', "/proc/$who/ns/user" or return;
  my $above = syscall($n{ioctl}, fileno $its, ${GET_PARENT}, 0);
  return if $above < 0;
  push @opened, $above;
  return (readlink("/proc/self/fd/$above") // '') eq (readlink('/proc/self/ns/user') // '') ? undef : $above;
}
sub open_in_sandbox {
  my ($sandbox, $path, $flags) = @_;
  my $nothing = '/dev/null';
  my $open = syscall($n{openat}, -100, $nothing, 0x80000, 0);
  return -1 if $open < 0;
  my $other = syscall($n{clone}, ${CLONE}, 0, 0, 0, 0);
  if ($other == 0) {
    my $there = syscall($n{setns}, $sandbox, ${NEW_USER}) == 0 ? syscall($n{openat}, -100, $path, $flags, 0) : -1;
    my $error = $there < 0 || syscall($n{dup3}, $there, $open, 0x80000) < 0 ? $! + 0 : 0;
    syscall($n{close}, $there) if $there >= 0;
    syscall($n{exit_group}, $error);
  }
  my $status = pack 'L', 0;
  my $error = $other < 0 ? $! + 0 : syscall($n{wait4}, $other, $status, ${ANY_CHILD}, 0) < 0 ? 5 : unpack('L', $status) >> 8 || (unpack('L', $status) ? 5 : 0);
  return $open if !$error;
  syscall($n{close}, $open);
  $! = $error;
  return -1;
}
`;

/** The same for the helper in JavaScript, sub by sub. Bun can't go on in a second process, so what that does is written in C. */
export const BUN_PROCESS_FILES = String.raw`
const aboveSandboxOf = (who) => {
  const its = call("open", "/proc/" + who + "/ns/user", 0x80000);
  if (its < 0) return;
  const above = call("ioctl", its, ${GET_PARENT}, 0);
  call("close", its);
  if (above < 0) return;
  opened.push(above);
  return readlink("/proc/self/fd/" + above) === readlink("/proc/self/ns/user") ? undefined : above;
};
let inOtherProcess;
const inC = () => {
  const text = Buffer.from([
    "extern long syscall(long number, ...); extern int *__errno_location(void);",
    "long open_in_sandbox(long sandbox, long path, long flags, long open) {",
    "  int status = 0;",
    "  long there, error, other = syscall(" + n.clone + ", ${CLONE}L, 0L, 0L, 0L, 0L);",
    "  if (other < 0) return *__errno_location();",
    "  if (other == 0) {",
    "    there = syscall(" + n.setns + ", sandbox, ${NEW_USER}L) == 0 ? syscall(" + n.openat + ", -100L, path, flags, 0L) : -1;",
    "    error = there < 0 || syscall(" + n.dup3 + ", there, open, 0x80000L) < 0 ? *__errno_location() : 0;",
    "    if (there >= 0) syscall(" + n.close + ", there);",
    "    for (;;) syscall(" + n.exit_group + ", error);",
    "  }",
    "  if (syscall(" + n.wait4 + ", other, &status, ${ANY_CHILD}L, 0L) < 0) return 5;",
    "  return status >> 8 ? status >> 8 : status ? 5 : 0;",
    "}",
    "",
  ].join("\n"));
  const file = call("memfd_create", "c", 1);
  if (file < 0) return null;
  try {
    if (call("write", file, text, text.length) !== text.length) return null;
    return ffi.cc({ source: "/proc/self/fd/" + file, symbols: { open_in_sandbox: numbered(4) } }).symbols.open_in_sandbox;
  } catch {
    // Not on every computer.
    return null;
  } finally {
    call("close", file);
  }
};
const openInSandbox = (sandbox, path, flags) => {
  inOtherProcess ??= inC() ?? (() => 1);
  const open = call("open", "/dev/null", 0x80000);
  if (open < 0) return -1;
  const at = Buffer.from(path + "\0", "latin1");
  const result = inOtherProcess(sandbox, ptr(at), flags, open);
  if (!result) return open;
  call("close", open);
  error = result;
  return -1;
};
`;
