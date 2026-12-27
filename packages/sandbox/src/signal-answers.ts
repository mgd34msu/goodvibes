/**
 * What the helpers for Landlock answer when a command sends a signal, or does something else that can end another program:
 * have the kernel send one for a socket, or set another process a limit. A command may do that to what it has started
 * itself, and to what other commands of its session have started, such as a server that an earlier one has left running.
 *
 * What a process belongs to is told by the number it carries (see "lock-limit.ts"), and where it has none by the variable or
 * the open file in its place. What the command has started is also known by the processes above it: when one of those ends, the
 * helper takes its place.
 *
 * Since Linux 6.12, Landlock lets no signal through to anything but what the command itself has started. The kernel is told to
 * go on then, and what is for another command of the session is sent from here. Before that, only this keeps the signals from
 * everything else. So nothing goes on that could be something else by the time the kernel looks, such as what a descriptor
 * stands for. A process number can't: the kernel has it already.
 *
 * Perl reads this part only when it is asked, as it would hold up the start of every command. It has `$session`, `$scope`,
 * `$first` (the process above this one), `$asker` and `socket_of`.
 */
const PERL_SIGNALS = String.raw`
my $of_session = defined $session ? 1 << 28 | hex $session : 0;
my $own_number = number_of($$);
# Whether GoodVibes could give this command a number. One it has from somewhere else says nothing.
my $has_number = $of_session && ($own_number >> 32) == $of_session;
my (%name_of, %told_foreign);
for (keys %n) { $name_of{/\Aold_/ ? "old $n{$_}" : $n{$_}} = s/\Aold_//r if /\A(?:old_)?(?:t?g?kill|rt_(?:tg)?sigqueueinfo|pidfd_send_signal|fcntl(?:64)?|ioctl|prlimit64)\z/ }

sub answer_signal {
  my ($number, $is_older, @given) = @_;
  my $call = $name_of{$is_older ? "old $number" : $number} // return 1;
  my $to = signed($given[0]);
  if ($call eq 'kill') {
    return to_process($to, $given[1]) if $to > 0;
    return $to == -1 ? to_all($given[1]) : to_group(-$to || getpgrp $asker, $given[1]);
  }
  return to_process($to, $given[1], $is_older ? 0 : $given[2]) if $call eq 'rt_sigqueueinfo';
  # Programs do this to themselves all the time.
  if ($call eq 'tkill') { return if -e "/proc/$asker/task/$to"; return to_process($to, $given[1], 0, 1) }
  if ($call eq 'tgkill' || $call eq 'rt_tgsigqueueinfo') { return if -e "/proc/$to/task/$asker"; return to_process($to, $given[2], 0, 1) }
  return by_descriptor($to, @given[1 .. 3], $is_older) if $call eq 'pidfd_send_signal';
  if ($call eq 'prlimit64') {
    return if is_mine($to) || is_inside() || !is_helper($to) && is_of_session($to);
    return kill(0, $to) || $! != 3 ? 1 : 3;
  }
  # Who gets a signal when something comes in.
  my $how = $given[1] & 0xffffffff;
  if ($how == 8) { my $who = signed($given[2]); return !$who || may_get($who) || is_inside() ? () : 1 }
  # Here it is said in the memory of the program, which can be another by the time the kernel looks. Where it has process
  # numbers of its own, these can't be anybody else's.
  return if is_inside();
  my $about = memory($given[2], $how == 15 ? 8 : 4) // return 14;
  my ($kind, $who) = $how == 15 ? unpack 'l2', $about : (1, unpack 'l', $about);
  return 1 if $who && !may_get($kind == 2 ? -$who : $who);
  my $socket = socket_of($given[0] & 0xffffffff);
  return 9 if $socket < 0;
  return syscall($n{$how == 15 ? 'fcntl' : 'ioctl'}, $socket, $how, $about) == 0 ? 0 : $! + 0;
}
sub signed { return unpack 'l', pack 'L', $_[0] & 0xffffffff }

# The limit for file locks, which nothing heeds: the number of whatever has started the process.
sub number_of {
  my $limits = "\0" x 16;
  return syscall($n{prlimit64}, $_[0] + 0, 10, 0, $limits) == 0 ? unpack 'Q', $limits : 0;
}
sub is_helper { return $_[0] == $$ || $_[0] == $first }
sub is_mine {
  my ($who) = @_;
  return 0 if is_helper($who);
  return 1 if $has_number && number_of($who) == $own_number;
  while ($who > 1) {
    open my $in, '<', "/proc/$who/stat" or return 0;
    ($who) = (<$in> // '') =~ /.*\) \S (\d+)/s or return 0;
    return 1 if $who == $$;
  }
  return 0;
}
sub is_of_session {
  my ($who) = @_;
  return 0 unless $of_session;
  return 1 if number_of($who) >> 32 == $of_session;
  return 0 if $has_number;
  return 1 if (readlink("/proc/$who/fd/3") // '') =~ m{/goodvibes-program-$session-};
  local $/;
  open my $in, '<', "/proc/$who/environ" or return 0;
  return (<$in> // '') =~ /(?:\A|\0)GOODVIBES_COMMAND_ID=$session-/;
}
# Whether the one that asks is in a sandbox of its own with other process numbers. All of those are below it.
sub is_inside {
  open my $in, '<', "/proc/$asker/status" or return 0;
  while (<$in>) { return 1 if /^NSpid:\s*\d+\s+\d/ }
  return 0;
}
# Whether the kernel may send signals to this process or, with a minus, to this group.
sub may_get {
  my ($who) = @_;
  return is_mine($who) || !is_helper($who) && is_of_session($who) if $who > 0;
  my @its = in_group(-$who);
  return @its && !grep { !is_mine($_) && !is_of_session($_) } @its;
}
sub processes { opendir my $all, '/proc' or return; return grep { /\A\d+\z/ } readdir $all }
sub in_group { my ($group) = @_; return grep { getpgrp($_) == $group } processes() }

sub to_process {
  my ($who, $signal, $info, $is_thread) = @_;
  return if is_mine($who) || is_inside();
  $signal = signed($signal);
  return kill(0, $who) ? 0 : $! + 0 unless $signal;
  # They aren't there for the command, whose text is among their arguments: pkill finds them by that.
  return 3 if is_helper($who);
  my $open = open_process($who);
  my $is_left = is_of_session($who);
  return send_to($open, $signal, $info) if $open >= 0 && $is_left && !$is_thread;
  return $! + 0 unless kill 0, $who;
  tell_foreign($who) unless $is_left;
  return 1;
}
sub send_to {
  my ($open, $signal, $info, $flags) = @_;
  my $about = $info ? memory($info, 128) // 0 : 0;
  return syscall($n{pidfd_send_signal}, $open, $signal, $about, $flags || 0) == 0 ? 0 : $! + 0;
}
sub to_group {
  my ($group, $signal) = @_;
  # Nobody can come into a group from another session of processes, so all in it have the same origin.
  return if is_mine($group) || $group == $first && getpgrp($first) == $first || is_inside();
  $signal = signed($signal);
  my @its = in_group($group) or return 3;
  my @mine = grep { is_mine($_) } @its;
  if (@mine) {
    # Only a program that Git has started in its own group can have others in there.
    return if $scope || @mine == @its;
    kill $signal, @mine;
    return 0;
  }
  my ($one) = grep { !is_helper($_) } @its or return 3;
  return syscall($n{kill}, -$group, $signal) == 0 ? 0 : $! + 0 if !$signal || is_of_session($one);
  return $! + 0 unless kill 0, $one;
  tell_foreign($_) for @its;
  return 1;
}
# Everything it can reach, but not itself.
sub to_all {
  my ($signal) = @_;
  return if $scope || is_inside();
  my @mine = grep { !-e "/proc/$_/task/$asker" && is_mine($_) } processes() or return 3;
  kill signed($signal), @mine;
  return 0;
}
sub by_descriptor {
  my ($number, $signal, $info, $flags, $is_older) = @_;
  my $who = process_in($number) // return $scope ? () : 9;
  return 3 if $who <= 0;
  $signal = signed($signal);
  $flags &= 0xffffffff;
  # Its whole group.
  if ($flags & 4) {
    my $group = getpgrp $who;
    my ($error) = to_group($group, $signal);
    return $error if defined $error || $scope;
    return syscall($n{kill}, -$group, $signal) == 0 ? 0 : $! + 0;
  }
  my $is_mine = is_mine($who);
  return if $scope && $is_mine;
  if (!$is_mine) {
    return kill(0, $who) ? 0 : $! + 0 unless $signal;
    return 3 if is_helper($who);
  }
  my $open = open_process($who);
  # It stands for the same process still, so that one hasn't ended.
  return 3 if $open < 0 || (process_in($number) // 0) != $who;
  return send_to($open, $signal, $is_older ? 0 : $info, $flags) if $is_mine || is_of_session($who);
  return $! + 0 unless kill 0, $who;
  tell_foreign($who);
  return 1;
}
# Which process a descriptor of the program stands for.
sub process_in {
  my ($number) = @_;
  if (open my $in, '<', "/proc/$asker/fdinfo/$number") { while (<$in>) { return $1 if /^Pid:\s*(-?\d+)/ } }
  return (readlink("/proc/$asker/fd/$number") // '') =~ m{\A/proc/(\d+)\z} ? $1 : undef;
}
# The kernel doesn't say more than "Operation not permitted", so GoodVibes says it with what the command has said.
sub tell_foreign {
  my ($who) = @_;
  return if !defined $taken || $told_foreign{$who}++ || keys %told_foreign > 20;
  my ($name) = (readlink("/proc/$who/exe") // '') =~ m{([^/]+?)(?: \(deleted\))?\z};
  if (!defined $name && open my $in, '<', "/proc/$who/comm") { $name = <$in> // '' }
  $name =~ tr/\\\n//d;
  open my $out, '>>', $taken or return;
  print $out "//$who $name\n";
}
`;

export const PERL_SIGNALS_WHEN_NEEDED = String.raw`
my $has_signals;
sub about_signal { read_signals(); return answer_signal(@_) }
sub is_its_process { read_signals(); return is_mine(@_) }
sub read_signals {
  return if $has_signals++;
  # What it uses has to be named here.
  my @in_use = (\%n, \$asker, \$first, \$scope, \$session, \$taken, \@opened);
  eval <<'END_OF_SIGNALS' . '; 1' or print STDERR $@;
${PERL_SIGNALS}
END_OF_SIGNALS
}
`;

/** The same for the helper in JavaScript, sub by sub. */
export const BUN_SIGNALS = String.raw`
const ofSession = session === undefined ? 0n : BigInt(1 << 28 | parseInt(session, 16));
const first = call("getppid");
// The limit for file locks, which nothing heeds: the number of whatever has started the process.
const numberOf = (who) => { const limits = new BigUint64Array(2); return does("prlimit64", who, 10, 0, limits) ? limits[0] : 0n; };
const ownNumber = numberOf(process.pid);
// Whether GoodVibes could give this command a number. One it has from somewhere else says nothing.
const hasNumber = ofSession !== 0n && ownNumber >> 32n === ofSession;
let nameOf;
const nameSignals = () => {
  nameOf = new Map();
  for (const [name, number] of Object.entries(n)) {
    const [, old, which] = /^(old_)?(t?g?kill|rt_(?:tg)?sigqueueinfo|pidfd_send_signal|fcntl(?:64)?|ioctl|prlimit64)$/.exec(name) ?? [];
    if (which) nameOf.set((old ?? "") + number, which);
  }
};

const answerSignal = (number, isOlder, given) => {
  if (!nameOf) nameSignals();
  const [to, second, third] = given.map(signed);
  switch (nameOf.get((isOlder ? "old_" : "") + number)) {
    case "kill":
      if (to > 0) return toProcess(to, second);
      return to === -1 ? toAll(second) : toGroup(-to || call("getpgid", asker), second);
    case "rt_sigqueueinfo": return toProcess(to, second, isOlder ? 0n : given[2]);
    // Programs do this to themselves all the time.
    case "tkill": return hasPath("/proc/" + asker + "/task/" + to) ? undefined : toProcess(to, second, 0n, true);
    case "tgkill":
    case "rt_tgsigqueueinfo": return hasPath("/proc/" + to + "/task/" + asker) ? undefined : toProcess(to, third, 0n, true);
    case "pidfd_send_signal": return byDescriptor(to, second, isOlder ? 0n : given[2], Number(given[3] & 0xffffffffn));
    case "prlimit64":
      if (isMine(to) || isInside() || !isHelper(to) && isOfSession(to)) return;
      return does("kill", to, 0) || error !== 3 ? 1 : 3;
    case "fcntl":
    case "fcntl64":
    case "ioctl": break;
    default: return 1;
  }
  // Who gets a signal when something comes in.
  if (second === 8) return !third || mayGet(third) || isInside() ? undefined : 1;
  // Here it is said in the memory of the program, which can be another by the time the kernel looks. Where it has process
  // numbers of its own, these can't be anybody else's.
  if (isInside()) return;
  const about = memory(given[2], second === 15 ? 8 : 4);
  if (!about) return 14;
  const who = second === 15 && about.readInt32LE(0) === 2 ? -about.readInt32LE(4) : about.readInt32LE(about.length - 4);
  if (who && !mayGet(who)) return 1;
  const socket = socketOf(to);
  if (socket < 0) return 9;
  return does(second === 15 ? "fcntl" : "ioctl", socket, second, about) ? 0 : error;
};
const signed = (value) => Number(BigInt.asIntN(32, value));
const hasPath = (path) => does("faccessat", -100, path, 0);

const isHelper = (who) => who === process.pid || who === first;
const isMine = (who) => {
  if (isHelper(who)) return false;
  if (hasNumber && numberOf(who) === ownNumber) return true;
  for (let at = who; at > 1;) {
    const text = readText("/proc/" + at + "/stat") ?? "";
    at = Number(/^ \S (\d+)/.exec(text.slice(text.lastIndexOf(")") + 1))?.[1] ?? 0);
    if (at === process.pid) return true;
  }
  return false;
};
const isOfSession = (who) => {
  if (ofSession === 0n) return false;
  if (numberOf(who) >> 32n === ofSession) return true;
  if (hasNumber) return false;
  return Boolean(readlink("/proc/" + who + "/fd/3")?.includes("/goodvibes-program-" + session + "-"))
    || ("\0" + (readText("/proc/" + who + "/environ") ?? "")).includes("\0GOODVIBES_COMMAND_ID=" + session + "-");
};
// Whether the one that asks is in a sandbox of its own with other process numbers. All of those are below it.
const isInside = () => /^NSpid:\s*\d+\s+\d/m.test(readText("/proc/" + asker + "/status") ?? "");
// Whether the kernel may send signals to this process or, with a minus, to this group.
const mayGet = (who) => {
  if (who > 0) return isMine(who) || !isHelper(who) && isOfSession(who);
  const its = inGroup(-who);
  return its.length > 0 && its.every((one) => isMine(one) || isOfSession(one));
};
const processes = () => namesIn("/proc").filter((name) => /^\d+$/.test(name)).map(Number);
const inGroup = (group) => processes().filter((one) => call("getpgid", one) === group);

const toProcess = (who, signal, info = 0n, isThread = false) => {
  if (isMine(who) || isInside()) return;
  if (!signal) return does("kill", who, 0) ? 0 : error;
  // They aren't there for the command, whose text is among their arguments: pkill finds them by that.
  if (isHelper(who)) return 3;
  const open = openProcess(who);
  const isLeft = isOfSession(who);
  if (open >= 0 && isLeft && !isThread) return sendTo(open, signal, info);
  if (!does("kill", who, 0)) return error;
  if (!isLeft) tellForeign(who);
  return 1;
};
const sendTo = (open, signal, info, flags = 0) => (does("pidfd_send_signal", open, signal, (info && memory(info, 128)) || 0, flags) ? 0 : error);
const toGroup = (group, signal) => {
  // Nobody can come into a group from another session of processes, so all in it have the same origin.
  if (isMine(group) || group === first && call("getpgid", first) === first || isInside()) return;
  const its = inGroup(group);
  const mine = its.filter(isMine);
  if (mine.length) {
    // Only a program that Git has started in its own group can have others in there.
    if (scope || mine.length === its.length) return;
    for (const one of mine) call("kill", one, signal);
    return 0;
  }
  const one = its.find((each) => !isHelper(each));
  if (one === undefined) return 3;
  if (!signal || isOfSession(one)) return does("kill", -group, signal) ? 0 : error;
  if (!does("kill", one, 0)) return error;
  for (const each of its) tellForeign(each);
  return 1;
};
// Everything it can reach, but not itself.
const toAll = (signal) => {
  if (scope || isInside()) return;
  const mine = processes().filter((one) => !hasPath("/proc/" + one + "/task/" + asker) && isMine(one));
  for (const one of mine) call("kill", one, signal);
  return mine.length ? 0 : 3;
};
const byDescriptor = (number, signal, info, flags) => {
  const who = processIn(number);
  if (who === undefined) return scope ? undefined : 9;
  if (who <= 0) return 3;
  // Its whole group.
  if (flags & 4) {
    const group = call("getpgid", who);
    const result = toGroup(group, signal);
    return result !== undefined || scope ? result : does("kill", -group, signal) ? 0 : error;
  }
  const isIts = isMine(who);
  if (scope && isIts) return;
  if (!isIts) {
    if (!signal) return does("kill", who, 0) ? 0 : error;
    if (isHelper(who)) return 3;
  }
  const open = openProcess(who);
  // It stands for the same process still, so that one hasn't ended.
  if (open < 0 || processIn(number) !== who) return 3;
  if (isIts || isOfSession(who)) return sendTo(open, signal, info, flags);
  if (!does("kill", who, 0)) return error;
  tellForeign(who);
  return 1;
};
// Which process a descriptor of the program stands for.
const processIn = (number) => {
  const at = "/proc/" + asker + "/";
  const found = /^Pid:\s*(-?\d+)/m.exec(readText(at + "fdinfo/" + number) ?? "") ?? /^\/proc\/(\d+)$/.exec(readlink(at + "fd/" + number) ?? "");
  return found ? Number(found[1]) : undefined;
};
// The kernel doesn't say more than "Operation not permitted", so GoodVibes says it with what the command has said.
const toldForeign = new Set();
const tellForeign = (who) => {
  if (takenAt === undefined || toldForeign.has(who) || toldForeign.size >= 20) return;
  toldForeign.add(who);
  const name = readlink("/proc/" + who + "/exe")?.replace(/ \(deleted\)$/, "").replace(/^.*\//s, "") ?? readText("/proc/" + who + "/comm") ?? "";
  const out = call("open", takenAt, 0o2002101, 0o600);
  const line = Buffer.from("//" + who + " " + name.replace(/[\\\n]/g, "") + "\n", "latin1");
  if (out >= 0) { call("write", out, line, line.length); call("close", out); }
};
`;
