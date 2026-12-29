/**
 * For the kernel, each entry of a folder that the command has its own one for is a disk of its own (see `mount-helper.ts`). When a
 * folder is moved from one of these to another, a program that is in it stays on the old one, where that folder is nowhere any more:
 * it has no path, and what is above it is something else or not there. A process can only be brought to another place by itself. So
 * each of these is held for a moment, as a debugger does it, goes to the same folder at its new path with a `chdir`, and goes on with
 * what it was doing. Nothing waits for that but the process itself.
 */

/** Where in its registers a process has what matters here, in the order in which `ptrace` gives them. */
interface Registers {
  /** So many bytes are all of them. A program for another kind of processor has fewer. */
  readonly length: number;
  /** The number of a call to the kernel, its arguments, what comes of it, the next instruction, and how far its stack goes. */
  readonly call: number;
  readonly given: readonly number[];
  readonly result: number;
  readonly next: number;
  readonly stack: number;
  /** Only on x64: the number of the call that the process is in, which the kernel makes once more when it was interrupted. */
  readonly inside: number;
  /** The instruction that calls the kernel, and what it stands behind in the part of the kernel that every process has. */
  readonly instruction: string;
  readonly before: string;
}

const REGISTERS: Readonly<Partial<Record<NodeJS.Architecture, Registers>>> = {
  // syscall, behind "mov eax, <number>". The same two bytes can be a piece of something else.
  x64: { length: 216, call: 10, given: [14, 13, 12, 7, 9, 8], result: 10, next: 16, stack: 19, inside: 15, instruction: '\\x0f\\x05', before: '\\xb8..\\x00\\x00' },
  // svc #0
  arm64: { length: 272, call: 8, given: [0, 1, 2, 3, 4, 5], result: 0, next: 32, stack: 31, inside: -1, instruction: '\\x01\\x00\\x00\\xd4', before: '' },
};
const { length, call, given, result, next, stack, inside, instruction, before }: Registers =
  REGISTERS[process.arch] ?? { length: -1, call: 0, given: [], result: 0, next: 0, stack: 0, inside: -1, instruction: '', before: '' };

/** The calls that start a program: clone, and on x64 fork and vfork, and clone3. */
const starting = process.arch === 'arm64' ? [220, 435] : [56, 57, 58, 435];

/**
 * Which argument of a call says how long it waits: in thousandths of a second (ms), or where that time is (at), or where it says that
 * (ring), or which socket it is, for which it was set how long it waits to get (in) or send something (out).
 */
type Limit = readonly [] | readonly [number, 'ms' | 'at' | 'ring' | 'in' | 'out'];
/**
 * The calls that end with an error when a program is stopped while it waits in them, and that the kernel doesn't make again by itself: for
 * events (epoll), for a signal, for a semaphore, for what was asked of the disk or of a ring, and those that send, get, connect or accept
 * something, when such a time is set for the socket.
 */
const LIMITS: Readonly<Partial<Record<NodeJS.Architecture, Readonly<Record<number, Limit>>>>> = {
  x64: {
    232: [3, 'ms'], 281: [3, 'ms'], 441: [3, 'at'], 128: [2, 'at'], 65: [], 220: [3, 'at'], 208: [4, 'at'], 333: [4, 'at'], 426: [4, 'ring'],
    0: [0, 'in'], 19: [0, 'in'], 43: [0, 'in'], 45: [0, 'in'], 47: [0, 'in'], 288: [0, 'in'], 299: [0, 'in'],
    1: [0, 'out'], 20: [0, 'out'], 40: [0, 'out'], 42: [0, 'out'], 44: [0, 'out'], 46: [0, 'out'], 307: [0, 'out'],
  },
  arm64: {
    22: [3, 'ms'], 441: [3, 'at'], 137: [2, 'at'], 193: [], 192: [3, 'at'], 4: [4, 'at'], 292: [4, 'at'], 426: [4, 'ring'],
    63: [0, 'in'], 65: [0, 'in'], 202: [0, 'in'], 207: [0, 'in'], 212: [0, 'in'], 242: [0, 'in'], 243: [0, 'in'],
    64: [0, 'out'], 66: [0, 'out'], 71: [0, 'out'], 203: [0, 'out'], 206: [0, 'out'], 211: [0, 'out'], 269: [0, 'out'],
  },
};
const limits = Object.entries(LIMITS[process.arch] ?? {});

/**
 * How the helper gets to know that the folder of a program was moved. $went: programs have gone to other folders, and so often it is still
 * to be looked where they are. %ways: by the number of a program, the numbers of the folders that are watched for it. $has_moved: one of
 * these is somewhere else now. %gone: who was looked for already without a folder that the command sees. %near: the folders that programs
 * are in, open here. %found: those of the ones that are led. @late: which folder it is, and who is still to be led there. @to_set_back: see
 * "limit_socket".
 */
export const PERL_PLACES = String.raw`
# The programs of the command that see what it sees, and the path of the folder that each is in, or on its way to. With $each, each is seen
# to by that at once, and the last one that was started comes first: it is the one that most likely has only just begun with something.
sub programs {
  my ($each) = @_;
  opendir my $all, '/proc' or return;
  my @all = map { /\A(\d+)\z/ ? $1 + 0 : () } readdir $all;
  return map {
    # Of the one that waits for the answer, the thread that does goes there before it does anything else.
    my $who = $asker && -e "/proc/$_/task/$asker" ? $asker : $_;
    my $at = $led{$who} && $led{$who}{to} // readlink "/proc/$who/cwd";
    my @space = stat "/proc/$who/ns/mnt";
    my @its_top = stat "/proc/$who/root";
    if (!(defined $at && @space && @its_top && $space[1] == (stat $space)[1] && $its_top[0] == $top[0] && $its_top[1] == $top[1])) { () }
    elsif ($each) { $each->($who, $at); () }
    else { [$who, $at] }
  } $each ? reverse @all : @all;
}
# Whether the folder of a program, unless it is deleted, is somewhere else than its path says.
sub is_lost {
  my ($who, $at) = @_;
  my @s = stat "/proc/$who/cwd";
  return 0 unless $s[3];
  my @shown = stat "$view$at";
  return !@shown || $s[0] != $shown[0] || $s[1] != $shown[1];
}
# A folder further down than the entries of one of the command's own can be moved from one of these to another without a word: only of the
# entries themselves, this process hears of every change. So for each program, the folder that it is in is watched, and those above it. This
# looks twice, as a program that asks to go may not have got there yet, and at all of them: the one that went can have started others there
# and be somewhere else by now.
sub settle_places {
  $went--;
  my (%known, %now, %is_gone, %is_sought, %is_near);
  for (programs()) {
    my ($who, $at) = @$_;
    # This one hasn't got to its new path yet.
    $went ||= 1 if $led{$who};
    if (!$led{$who} && !is_lost($who, $at)) {
      $is_near{hold_near($who, $at)} = 1 unless $known{$at};
      $now{$who} = $known{$at} //= watch_way("/proc/$who/cwd", $at);
      # It has ended meanwhile, and maybe before it was watched. Others can still be there.
      delete $known{$at} unless -e "/proc/$who/cwd";
      next unless is_lost($who, $at);
    }
    $is_sought{which_file("/proc/$who/cwd")} = 1;
    # One that the command can't see any more may come back.
    $now{$who} = [map { @{$_ // []} } $now{$who}, $ways{$who}];
    next if $led{$who};
    # Moved before it was watched.
    $has_moved = 1 unless $is_gone{"$who $at"}++ || $gone{"$who $at"};
  }
  my %is_used = map { $_ => 1 } map { @$_ } values %now;
  syscall($n{inotify_rm_watch}, $changes, $_ + 0)
    for grep { !$is_used{$_}++ && !$watched{$_} && !$guarded{$_} && !$made_in{$_} } map { @$_ } values %ways;
  %ways = %now;
  %gone = %is_gone;
  syscall($n{close}, $_) for map { delete $found{$_} } grep { !$is_sought{$_} } keys %found;
  syscall($n{close}, $_) for map { delete $near{$_} } grep { !$is_near{$_} } keys %near;
}
# Opens the real folder that a program is in, and says which one it is. When it is moved, nobody has to find out first where to.
sub hold_near {
  my ($who, $at) = @_;
  my $is = join ' ', (stat "/proc/$who/cwd")[0, 1];
  my $f = own_around($at);
  return $is if !$f || defined $near{$is};
  my $open = open_exactly($f->{path} . substr $at, length $f->{seen});
  return $is if $open < 0;
  if (join(' ', (stat "/proc/self/fd/$open")[0, 1]) eq $is) { $near{$is} = $open } else { syscall($n{close}, $open) }
  return $is;
}
# Hears from now on when this folder is moved, or one above it. $at is its path for the command.
sub watch_way {
  my ($way, $at) = @_;
  my $f = own_around($at) // return [];
  my @all;
  for (1 .. substr($at, length $f->{seen}) =~ tr{/}{}) {
    # As well as of what is watched for there already.
    push @all, syscall($n{inotify_add_watch}, $changes, $way, 0x21000800);
    $way .= '/..';
  }
  return [grep { $_ >= 0 } @all];
}
# The innermost folder of the command's own that this path is in.
sub own_around {
  my ($path) = @_;
  my ($f) = sort { length $b->{seen} <=> length $a->{seen} } grep { index("$path/", "$_->{seen}/") == 0 } values %apart_from;
  return $f;
}
`;

/**
 * It is read when a folder is first moved like that. The calls of `ptrace`: 7 has a process go on, 9 for one instruction, and 17 without
 * this one, 0x4204 reads its registers and 0x4205 sets them, 0x4206 takes hold of it, 0x4207 stops it, 0x420a reads which signals it
 * holds back and 0x420b sets them.
 */
export const PERL_MOVED_FOLDERS = String.raw`
my (%ahead, %since, %limits) = ();
%limits = (${limits.map(([which, [i, how]]) => `${which} => [${how === undefined ? '' : `${i}, '${how}'`}]`).join(', ')});
# Stops those in this folder or in one of its folders, and says in which each one is.
sub stop_in {
  my ($path) = @_;
  return map { [$_->[0], substr $_->[1], length $path] } stop_those(sub { index("$_[1]/", "$path/") == 0 });
}
# Stops those that it says yes to. From then on none of them does anything until it has been seen to by "lead_on". What one of them has
# started a moment before is in the same folder.
sub stop_those {
  my ($is_one) = @_;
  my ($has_more, @in, %is_known) = 1;
  while ($has_more) {
    ($has_more, my @new) = 0;
    # Each at once: until it is stopped, it finds nothing under a path that begins with "..".
    programs(sub {
      return unless $is_one->(@_);
      for (grep { !$is_known{$_->[0]}++ } with_threads(@_)) {
        $has_more = 1;
        # One that is led already makes no call of its own, and the one that it is made to make can wait for this process.
        push @new, $_->[0] unless $led{$_->[0]};
        push @in, $_ if stop($_->[0], $_->[2]) && !$_->[2];
      }
    });
    # Until it has stopped, it can still start another one.
    for (@new) { while ($led{$_} && is_awake($_)) { select undef, undef, undef, 0.0001 } }
  }
  return @in;
}
# All threads of a program are in the same folder, so one goes there for all. The others wait behind that one: what they start before is
# in the old folder.
sub with_threads {
  my ($who, $at) = @_;
  opendir my $all, "/proc/$who/task" or return;
  return [$who, $at], map { /\A\d+\z/ && $_ != $who ? [$_ + 0, $at, $who] : () } readdir $all;
}
sub stop {
  my ($who, $behind) = @_;
  if (!$led{$who}) {
    %ahead = () unless %led;
    # What it waits in, and for how long it has slept on which processor, can only be read before.
    my %one = (call => text_of("/proc/$who/syscall"));
    if ($one{call} =~ /\A(\d+)/ && @{$limits{$1} // []}) {
      $one{slept} = text_of("/proc/$who/sched");
      $one{on} = (split ' ', text_of("/proc/$who/stat") =~ s/\A.*\) //sr)[36];
    }
    return 0 unless syscall($n{ptrace}, 0x4206, $who, 0, 0) == 0 && syscall($n{ptrace}, 0x4207, $who, 0, 0) == 0;
    $led{$who} = \%one;
  }
  $led{$who}{behind} = $behind;
  return 1;
}
# While it starts another one, it can also be in state D. It is as well when it has started one that has its memory until that has ended or
# is another program, and it waits for that.
sub is_awake {
  my ($who) = @_;
  my $state = text_of("/proc/$who/stat") =~ /\A.*\) ([RSD])/s ? $1 : return 0;
  return 1 if $state ne 'D';
  return 0 unless -e "/proc/$who/task/$who/children" && text_of("/proc/$who/syscall") =~ /\A(?:running|${starting.join('|')})\b/;
  return !grep { syscall($n{kcmp}, $who, $_ + 0, 1, 0, 0) <= 0 } split ' ', text_of("/proc/$who/task/$who/children");
}
sub text_of { local $/; open my $its, '<', $_[0] or return ''; return <$its> // '' }
# One of them has ended (0) or has stopped (1).
sub lead_on {
  my ($who, $status) = @_;
  my $one = $led{$who};
  if (($status & 0xff) != 0x7f) { let_go($who); return 0 }
  my ($signal, $event) = ($status >> 8 & 0xff, $status >> 16);
  # Some signal was there before, which is for the program. 5: the instruction is done.
  if ($one->{had} ? $signal != 5 || $event : !$event) { syscall($n{ptrace}, $one->{had} ? 9 : 7, $who, 0, $event ? 0 : $signal); return 1 }
  $one->{since} = since_when($who, $one) unless exists $one->{since};
  my $first = $led{$one->{behind} // ''};
  if ($first && !$one->{had} && !$one->{has_to_go}) {
    $one->{waits} = $status;
    # That one may have waited behind this one, for the folder's last move.
    lead_on($one->{behind}, delete $first->{waits}) if $first->{waits};
    return 1;
  }
  return 1 if next_call($who, $one);
  syscall($n{ptrace}, 0x420b, $who, 8, $one->{signals}) if $one->{had};
  # A buffer of its own, see "memory".
  my $all = $one->{had} // "\0" x 272;
  substr($all, 0, 1) = substr $all, 0, 1;
  registers($who, 0x4205, $all) if ($one->{had} || registers($who, 0x4204, $all)) && make_again($who, $all) || $one->{had};
  syscall($n{ptrace}, 17, $who, 0, 0);
  let_go($who);
  return 1;
}
# Some calls that wait for something end with an error (4) when the program is stopped, which it may take for the end of everything. They
# are made once more, for the rest of their time.
sub make_again {
  my ($who) = @_;
  my ($one, @now) = ($led{$who}, unpack 'Q*', $_[1]);
  return 0 if $now[${result}] != ~3;
  my ($call, @given) = ${inside < 0 ? `$one->{call} =~ /\\A(\\d+)((?: 0x[0-9a-f]+){6})/ ? ($1, map { hex } split ' ', $2) : return 0` : `@now[${inside}, ${given.join(', ')}]`};
  my ($i, $how) = @{$limits{$call} // return 0};
  $given[$i] = limit_left($who, $one, $now[${stack}], $how, @given[3, $i]) // return 0 if defined $i;
${inside < 0 ? String.raw`
  # The first argument is gone when it has ended. A signal that has come for the program ends it, and those that it only lets through
  # while it waits could still come.
  return 0 if $now[${call}] != $call || grep { $given[$_] != $now[$_] && $_ != ($i // 0) } 1 .. 5 or $call == 22 && $given[4] || $call == 441 && $given[4] || $call == 292 && $given[5];
  my $about = text_of("/proc/$who/status") || return 0;
  my ($own, $shared, $held, $caught) = map { $about =~ /^$_:\s*([0-9a-f]+)/m ? hex $1 : 0 } 'SigPnd', 'ShdPnd', 'SigBlk', 'SigCgt';
  return 0 if ($own | $shared) & ~$held & $caught;
  @now[${given.join(', ')}, ${next}] = (@given, $now[${next}] - 4);` : String.raw`
  # 514: the kernel makes it again, unless a signal comes that the program is told of.
  @now[${given.join(', ')}, ${result}] = (@given, ~513);`}
  $_[1] = pack 'Q*', @now;
  return 1;
}
# What the argument for its limit has to be for the rest of the time, or nothing when that isn't known.
sub limit_left {
  my ($who, $one, $stack, $how, $flags, $is) = @_;
  if ($how eq 'in' || $how eq 'out') { limit_socket($who, $one, $is, $how eq 'in' ? 20 : 21); return $is }
  local $asker = $who;
  my ($at, $more, $limit) = ($is, '');
  # 8: it is told there, 32: until a time of day, 64: as a number of something that the kernel has.
  if ($how eq 'ring') {
    return $is if ($flags & 104) != 8;
    $more = memory($is, 24) // return;
    $at = unpack 'x16 Q', $more;
  }
  if ($how eq 'ms') {
    return $is if $is >> 31 & 1;
    $limit = ($is & 0x7fffffff) * 1_000_000;
  } else {
    return $is unless $at;
    my ($seconds, $rest) = unpack 'q2', memory($at, 16) // return;
    return $is if $seconds >= 1_000_000_000;
    $limit = $seconds * 1_000_000_000 + $rest;
  }
  $limit -= clock() - ($one->{since} // return);
  $limit = 0 if $limit < 0;
  return int(($limit + 999_999) / 1_000_000) if $how eq 'ms';
  # Below everything that the program has on its stack.
  my $to = $stack - 256 & ~63;
  my $text = pack('q2', int($limit / 1_000_000_000), $limit % 1_000_000_000) . ($more eq '' ? '' : substr($more, 0, 16) . pack 'Q', $to);
  my ($from, $there) = (pack('P Q', $text, length $text), pack 'Q2', $to, length $text);
  return if syscall($n{process_vm_writev}, $who, $from, 1, $there, 1, 0) != length $text;
  return $more eq '' ? $to : $to + 16;
}
# The time that is set for a socket becomes the rest of it, until the program waits again.
sub limit_socket {
  my ($who, $one, $is, $which) = @_;
  my $process = defined $one->{since} && text_of("/proc/$who/status") =~ /^Tgid:\s*(\d+)/m ? syscall($n{pidfd_open}, $1 + 0, 0) : -1;
  return if $process < 0;
  my $open = syscall($n{pidfd_getfd}, $process, $is, 0);
  syscall($n{close}, $process);
  return if $open < 0;
  my $had = time_of($open, $which);
  my ($seconds, $rest) = unpack 'q2', $had;
  my $limit = $seconds * 1_000_000_000 + $rest * 1000;
  if ($limit) {
    $limit -= clock() - $one->{since};
    # None at all would be no limit.
    $limit = 1_000_000 if $limit < 1_000_000;
    my $left = pack 'q2', int($limit / 1_000_000_000), int($limit % 1_000_000_000 / 1000);
    if (syscall($n{setsockopt}, $open, 1, $which, $left, 16) == 0) { push @to_set_back, [$who, $open, $which, $had, time_of($open, $which), $one->{since}, clock() + 20_000_000]; return }
  }
  syscall($n{close}, $open);
}
sub time_of {
  my ($open, $which) = @_;
  my ($time, $length) = ("\0" x 16, pack 'l', 16);
  substr($time, 0, 1) = "\0";
  syscall($n{getsockopt}, $open, 1, $which, $time, $length);
  return $time;
}
# Unless the program has set another one by now.
sub set_back {
  @to_set_back = grep {
    my ($who, $open, $which, $had, $now, $since, $until) = @$_;
    my $slept = text_of("/proc/$who/sched");
    my $goes_on = text_of("/proc/$who/syscall") =~ /\Arunning/ && clock() < $until;
    if (!$goes_on) {
      # When it is stopped once more, the kernel only says since when it waits this time.
      delete @since{grep { !-e "/proc/$_" } keys %since};
      $since{$who} = [$slept =~ /\bnr_voluntary_switches\s*:\s*(\d+)/ ? $1 : -1, $since];
      syscall($n{setsockopt}, $open, 1, $which, $had, 16) if time_of($open, $which) eq $now;
      syscall($n{close}, $open);
    }
    $goes_on;
  } @to_set_back;
}
# Since when it has waited, by "clock", or nothing when the kernel doesn't say it.
sub since_when {
  my ($who, $one) = @_;
  return clock() unless defined $one->{slept};
  # From then on it has really stopped.
  my $all = "\0" x 272;
  substr($all, 0, 1) = "\0";
  registers($who, 0x4204, $all);
  my ($then, $times, undef, $times_now) = map { /exec_start\s*:\s*([\d.]+).*\bnr_voluntary_switches\s*:\s*(\d+)/s } $one->{slept}, text_of("/proc/$who/sched");
  return unless defined $times_now;
  # It has woken up meanwhile, and has just begun with this.
  return clock() if $times_now != $times + 1;
  return $since{$who}[1] if $since{$who} && $since{$who}[0] == $times;
  my $ahead = how_far_ahead($one->{on}) // return;
  return $then * 1_000_000 - $ahead;
}
# How far the clock of this processor is ahead of "clock". Each has its own, and says it only of what is on it.
sub how_far_ahead {
  my ($on) = @_;
  return $ahead{$on} if defined $ahead{$on};
  my ($all, $only) = ("\0" x 1024, "\0" x 1024);
  substr($_, 0, 1) = "\0" for $all, $only;
  vec($only, $on, 1) = 1;
  my $length = syscall($n{sched_getaffinity}, 0, 1024, $all);
  return if $length <= 0 || syscall($n{sched_setaffinity}, 0, 1024, $only) != 0;
  # It is noted when this process goes on.
  select undef, undef, undef, 0.00001;
  $ahead{$on} = $1 * 1_000_000 - clock() if text_of('/proc/self/sched') =~ /exec_start\s*:\s*([\d.]+)/;
  syscall($n{sched_setaffinity}, 0, $length, $all);
  return $ahead{$on};
}
# And with it those that waited behind it.
sub let_go {
  my $one = delete $led{$_[0]};
  return if $one->{behind} && !$one->{had};
  # As numbers: "syscall" gives the place of a text.
  for my $who (map { $_ + 0 } grep { !$led{$led{$_}{behind} // ''} } keys %led) {
    # The one before can have let it go.
    my $its = $led{$who} // next;
    if ($its->{waits}) { lead_on($who, delete $its->{waits}) }
    # A thread that has started another program in place of its own is gone without a word.
    elsif (!-e "/proc/$who") { delete $led{$who} }
  }
}
# Into the text given as the third argument, or out of it.
sub registers {
  my ($who, $what) = @_;
  my $about = pack 'P Q', $_[2], ${length};
  return syscall($n{ptrace}, $what, $who, 1, $about) == 0 && (unpack 'Q2', $about)[1] == ${length};
}
# The next call that it makes for that, or 0. The path gets a page of its own there: any other place can be in use by one of its threads.
sub next_call {
  my ($who, $one) = @_;
  # Buffers of their own, see "memory".
  my ($all, $signals) = ("\0" x 272, "\0" x 8);
  substr($_, 0, 1) = "\0" for $all, $signals;
  if (!$one->{had}) {
    return 0 unless $one->{has_to_go} && registers($who, 0x4204, $all) && syscall($n{ptrace}, 0x420a, $who, 8, $signals) == 0;
    $one->{call_at} = call_in($who, unpack 'Q*', $all) // return 0;
    # All but 5.
    my $held = pack 'Q', ~(1 << 4);
    syscall($n{ptrace}, 0x420b, $who, 8, $held) == 0 or return 0;
    @$one{'had', 'signals'} = ($all, $signals);
  } elsif (delete $one->{asks}) {
    my $page = registers($who, 0x4204, $all) ? (unpack 'Q*', $all)[${result}] : ~0;
    return 0 if $page > ~4095;
    $one->{page} = $page;
  }
  # Meanwhile the folder can have been moved once more, also to where it was before. That is another disk then.
  if ($one->{has_to_go}) {
    $one->{asks} = !$one->{page} and return make_call_in($who, $one, 'mmap', 0, 4096, 3, 0x22, ~0, 0);
    my $path = "$one->{to}\0";
    my ($from, $to) = (pack('P Q', $path, length $path), pack 'Q2', $one->{page}, length $path);
    $one->{has_to_go} = 0;
    return make_call_in($who, $one, 'chdir', $one->{page}) if syscall($n{process_vm_writev}, $who, $from, 1, $to, 1, 0) == length $path;
  }
  my $page = delete $one->{page} or return 0;
  return make_call_in($who, $one, 'munmap', $page, 4096);
}
sub make_call_in {
  my ($who, $one, $name, @given) = @_;
  my @now = unpack 'Q*', substr $one->{had}, 0, ${length};
  @now[${call}, ${next}, (${given.join(', ')})[0 .. $#given]] = ($n{$name}, $one->{call_at}, @given);
  $now[${inside}] = ~0 if ${inside} >= 0;
  my $all = pack 'Q*', @now;
  return registers($who, 0x4205, $all) && syscall($n{ptrace}, 9, $who, 0, 0) == 0;
}
# Where a program has an instruction that calls the kernel.
sub call_in {
  my ($who, @now) = @_;
  local $asker = $who;
  return $now[${next}] - 2 if ${inside} >= 0 && $now[${inside}] != ~0 && (memory($now[${next}] - 2, 2) // '') eq "${instruction}";
  open my $maps, '<', "/proc/$who/maps" or return;
  my ($from, $to) = map { /\A([0-9a-f]+)-([0-9a-f]+) .*\[vdso\]$/ ? (hex $1, hex $2) : () } <$maps> or return;
  return (memory($from, $to - $from) // '') =~ /${before}(?=${instruction})/s ? $from + $+[0] : undef;
}
# Another program has moved or deleted the folder that was under this path, and what is mounted there goes now. From then on the kernel
# doesn't say any more where the programs are that are on it.
sub lead_after {
  my ($path) = @_;
  my %in;
  push @{$in{which_file("/proc/$_->[0]/cwd")}}, $_->[0]
    for stop_those(sub { my ($who, $at) = @_; index("$at/", "$path/") == 0 && (stat "/proc/$who/cwd")[3] || is_lost($who, $at) });
  for (keys %in) { folder_of($in{$_}[0]); push @late, [$_, @{$in{$_}}] }
}
# The command has moved something itself to $target, and these were in it.
sub lead_to {
  my ($target, @all) = @_;
  my %in;
  push @{$in{$_->[1]}}, $_->[0] for @all;
  for my $rest (keys %in) {
    my ($one, @others) = @{$in{$rest}};
    my $is = which_file("/proc/$one/cwd");
    my $open = $found{$is} ? -1 : syscall($n{openat}, -100, my $path = "$target$rest", 0x280000, 0);
    if ($open >= 0) { if (which_file("/proc/self/fd/$open") eq $is) { $found{$is} = $open } else { syscall($n{close}, $open) } }
    folder_of($one);
    push @late, [$is, $one, @others];
  }
}
# Leads all that have to be led. It comes last, when what is new at the top of the project is there for the command.
sub lead_late {
  while (@late || $has_moved) {
    if ($has_moved) {
      # The others can be in other folders now as well.
      ($has_moved, $went) = (0, 2);
      my %in;
      for (stop_those(sub {
        my ($who, $at) = @_;
        my $is = is_lost($who, $at) && folder_of($who);
        # The command may not see it any more. Then it isn't stopped for nothing.
        return $is && defined path_shown($found{$is});
      })) { push @{$in{which_file("/proc/$_->[0]/cwd")}}, $_->[0] }
      push @late, map { [$_, @{$in{$_}}] } keys %in;
    }
    my ($is, @who) = @{shift @late // next};
    my $open = $found{$is // ''} // next;
    while (defined(my $to = path_shown($open))) {
      my $way = watch_way("$view$to", $to);
      push @{$ways{$_} //= []}, @$way for @who;
      # Moved once more before that was watched.
      next unless is_same_file("/proc/self/fd/$open", "$view$to");
      @{$led{$_}}{'to', 'has_to_go'} = ($to, 1) for grep { is_same_file("/proc/$_/cwd", "$view$to") && stop($_) } @who;
      last;
    }
    $went = 2;
  }
}
# The path under which the command sees a folder that is open here, when all that is new is shown to it. It can be moved at any moment.
sub path_shown {
  my ($is, $before) = ("/proc/self/fd/$_[0]", '');
  while (1) {
    my $path = readlink($is) // return;
    return if $path eq $before || index($path, "$host/real/") != 0;
    my $to = substr $path, length "$host/real";
    return length $to < 4096 ? $to : undef if is_same_file($is, "$view$to");
    my $f = own_around($to) // return;
    renew($f, $1) if substr($to, length $f->{seen}) =~ m{\A/([^/]+)} && is_open($f);
    return length $to < 4096 ? $to : undef if is_same_file($is, "$view$to");
    $before = $path;
  }
}
# Opens the folder of a program where it really is by now, and says which one it is, or nothing. It stays open until the program has got to
# its new path, as nobody can find it any more when what it is on isn't mounted there.
sub folder_of {
  my ($who) = @_;
  my $is = which_file("/proc/$who/cwd");
  return $is if $found{$is};
  my $there = delete $near{$is} // real_place("/proc/$who/cwd") // return;
  $found{$is} = $there;
  return $is;
}
# The paths that something can have by now which this link of a process leads to. The kernel says where it is on its disk about a mount of
# it, which has to be made where the program has it. It makes none of something that is deleted.
sub places_of {
  my ($link) = @_;
  my $is_folder = -d $link;
  my $place = $is_folder ? "$host/closed" : "$host/closed-file";
  make_mark($place, $is_folder);
  my ($open, @all) = syscall($n{openat}, -100, $link, 0x280000, 0);
  return if $open < 0;
  my $tree = syscall($n{setns}, fileno $space, 0x20000) == 0 ? syscall($n{open_tree}, $open, $itself, 0x89001) : -1;
  syscall($n{setns}, fileno $own_space, 0x20000) == 0 or exit 126;
  syscall($n{close}, $open);
  return if $tree < 0;
  if (syscall($n{move_mount}, $tree, $itself, -100, $place, 4) == 0) {
    @all = mounts_of('self');
    syscall($n{umount2}, $place, 2);
  }
  syscall($n{close}, $tree);
  my ($now) = map { $_->[1] eq $place ? $_->[0] : () } @all or return;
  return map {
    my ($root, $at) = @$_;
    index("$now/", $root =~ s{/*\z}{/}r) == 0 && index("$at/", "$host/real/") == 0 ? $at . ($root eq '/' ? $now : substr $now, length $root) : ();
  } @all;
}
# Opens what this link of a process leads to where it really is by now, or returns nothing.
sub real_place {
  my ($link) = @_;
  my $is = which_file($link);
  # Again when it is moved meanwhile.
  for (1 .. 9) {
    for (places_of($link)) {
      my $there = open_exactly($_);
      next if $there < 0;
      return $there if which_file("/proc/self/fd/$there") eq $is;
      syscall($n{close}, $there);
    }
  }
  return;
}
# The path that this has for the command. An open file stays on what it was opened on, and so does the file that a program was started
# from: when it is moved from there, the kernel only says "/" of it.
sub name_of {
  my ($link) = @_;
  my @s = stat $link or return;
  my $is = "$s[0] $s[1]";
  # What was opened here for the program always has its path of now.
  my $to = readlink($link) // '';
  return substr $to, length "$host/real" if index($to, "$host/real/") == 0;
  my $kept = $kept{$is} // $found{$is};
  if (!$s[3]) {
    return $kept if defined $kept && ord $kept == 47;
    return "$went_to{$is} (deleted)" if !defined $kept && defined $went_to{$is};
  }
  # Another file can get the number of one that was deleted.
  $kept = undef if defined $kept && ord $kept == 47;
  my $place = $kept // real_place($link) // return;
  my $name = path_shown($place) // (readlink("/proc/self/fd/$place") =~ / \(deleted\)\z/ ? name_kept($place) : undef);
  syscall($n{close}, $place) unless defined $kept;
  return $name;
}
sub name_kept { return substr(readlink("/proc/self/fd/$_[0]") =~ s/ \(deleted\)\z//r, length "$host/real") . ' (deleted)' }
# What was under this path goes, with what is mounted there. For what programs have open in it, the kernel has no path from then on, and
# nobody can find that any more. So it is opened here, where it really is. Of something deleted, the path is all there is.
sub keep_those_in {
  my ($path) = @_;
  for (programs()) {
    my $its = "/proc/$_->[0]";
    opendir my $all, "$its/fd" or next;
    for my $link ("$its/exe", map { /\A\d/ ? "$its/fd/$_" : () } readdir $all) {
      my $to = readlink($link) // next;
      next unless $to eq '/' || $to eq "$path (deleted)" || index("$to/", "$path/") == 0;
      my @s = stat $link or next;
      my $is = "$s[0] $s[1]";
      next if defined $kept{$is} && (ord $kept{$is} != 47 || !$s[3]);
      my $place = $s[3] ? real_place($link) // next : $to;
      $kept{$is} = $place;
      push @kept, $is;
      if (@kept > 1000) { my $oldest = delete $kept{shift @kept} // '/'; syscall($n{close}, $oldest) if ord $oldest != 47 }
      next unless $s[3];
      my $number = syscall($n{inotify_add_watch}, $changes, "/proc/self/fd/$place", 0x20000004);
      $kept_by{$number} = $is if $number >= 0;
    }
  }
}
# The disk has the room of a deleted file again only when nobody has it open, so here it isn't any longer.
sub let_go_of {
  my ($number) = @_;
  my $is = $kept_by{$number};
  my $place = $kept{$is} // '/';
  return if ord $place == 47 || (stat "/proc/self/fd/$place")[3];
  $kept{$is} = name_kept($place);
  delete $kept_by{$number};
  syscall($n{close}, $place);
}
# Answers a call that reads such a link.
sub tell_name {
  my ($link, $to, $length) = @_;
  $length = unpack 'l', pack 'L', $length & 0xffffffff;
  return unless defined $link && $length > 0;
  my $name = name_of($link) // return;
  return tell_text($to, substr $name, 0, $length);
}
# Of the mounts that a process sees, the last one first, which folder of its disk it is, and where that is.
sub mounts_of {
  my ($who) = @_;
  open my $all, '<', "/proc/$who/mountinfo" or return;
  return reverse map { my @one = (split ' ')[3, 4]; s/\\(\d{3})/chr oct $1/ge for @one; \@one } <$all>;
}
`;

/** The same for the helper in JavaScript, sub by sub. */
export const BUN_MOVED_FOLDERS = String.raw`
// By the number of a process, how far it is with that.
const led = new Map();
let [ways, gone, went, hasMoved, toSetBack] = [new Map(), new Set(), 0, false, []];
const [late, near, found, ahead, sleptSince, limits] = [[], new Map(), new Map(), new Map(), new Map(), new Map(${JSON.stringify(limits)})];
// How long to wait at most. A new one each time: what is left of it is written into it.
const within = (time) => new BigInt64Array([0n, time]);
// The programs of the command that see what it sees, and the path of the folder that each is in, or on its way to. One after the other, so
// that each can be seen to at once. Then the last one that was started comes first: it is the one that most likely has only just begun with
// something.
const programNames = () => namesIn("/proc").filter((name) => /^\d+$/.test(name));
const eachProgram = function* (names) {
  const own = stat("/proc/self/fd/" + space);
  for (const name of names) {
    // Of the one that waits for the answer, the thread that does goes there before it does anything else.
    const who = stat("/proc/" + name + "/task/" + asker) ? asker : Number(name);
    const at = led.get(who)?.to ?? readlink("/proc/" + who + "/cwd");
    const [its, itsTop] = [stat("/proc/" + who + "/ns/mnt"), stat("/proc/" + who + "/root")];
    if (at !== null && its && itsTop && its.number === own.number && isSame(itsTop, top)) yield { who, at };
  }
};
const programs = () => [...eachProgram(programNames())];
// Whether the folder of a program, unless it is deleted, is somewhere else than its path says.
const isLost = (who, at) => {
  const s = stat("/proc/" + who + "/cwd");
  if (!s?.links) return false;
  const shown = stat(view + at);
  return !shown || !isSame(s, shown);
};
// A folder further down than the entries of one of the command's own can be moved from one of these to another without a word: only of the
// entries themselves, this process hears of every change. So for each program, the folder that it is in is watched, and those above it. This
// looks twice, as a program that asks to go may not have got there yet, and at all of them: the one that went can have started others there
// and be somewhere else by now.
const settlePlaces = () => {
  went -= 1;
  const [known, now, lost, sought, isNear] = [new Map(), new Map(), new Set(), new Set(), new Set()];
  for (const { who, at } of programs()) {
    // This one hasn't got to its new path yet.
    if (led.has(who)) went ||= 1;
    else if (!isLost(who, at)) {
      if (!known.has(at)) {
        isNear.add(holdNear(who, at));
        known.set(at, watchWay("/proc/" + who + "/cwd", at));
      }
      now.set(who, known.get(at));
      // It has ended meanwhile, and maybe before it was watched. Others can still be there.
      if (!stat("/proc/" + who + "/cwd")) known.delete(at);
      if (!isLost(who, at)) continue;
    }
    sought.add(folderNow({ who }));
    // One that the command can't see any more may come back.
    now.set(who, [...now.get(who) ?? [], ...ways.get(who) ?? []]);
    if (led.has(who)) continue;
    // Moved before it was watched.
    if (!gone.has(who + " " + at)) hasMoved = true;
    lost.add(who + " " + at);
  }
  const used = new Set([...now.values()].flat());
  for (const one of new Set([...ways.values()].flat())) {
    if (![used, watched, guarded, madeIn].some((all) => all.has(one))) call("inotify_rm_watch", changes, one);
  }
  [ways, gone] = [now, lost];
  for (const [all, isUsed] of [[found, sought], [near, isNear]]) for (const [is, open] of all) if (!isUsed.has(is)) { all.delete(is); call("close", open); }
};
// Opens the real folder that a program is in, and says which one it is. When it is moved, nobody has to find out first where to.
const holdNear = (who, at) => {
  const [is, f] = [folderNow({ who }), ownAround(at)];
  if (!f || near.has(is)) return is;
  const open = openExactly(f.path + at.slice(f.seen.length));
  if (open >= 0) { if (whichFile("/proc/self/fd/" + open) === is) near.set(is, open); else call("close", open); }
  return is;
};
// Hears from now on when this folder is moved, or one above it. "at" is its path for the command.
const watchWay = (way, at) => {
  const f = ownAround(at);
  // As well as of what is watched for there already.
  return f ? at.slice(f.seen.length).split("/").slice(1).map((_, i) => call("inotify_add_watch", changes, way + "/..".repeat(i), 0x21000800)).filter((one) => one >= 0) : [];
};
// The innermost folder of the command's own that this path is in.
const ownAround = (path) => [...apartFrom.values()].filter(({ seen }) => (path + "/").startsWith(seen + "/")).sort((one, other) => other.seen.length - one.seen.length)[0];
// Stops those in this folder or in one of its folders, and says in which each one is.
const stopIn = (path) => stopThose(({ at }) => (at + "/").startsWith(path + "/")).map(({ who, at }) => ({ who, rest: at.slice(path.length) }));
// Stops those that it says yes to. From then on none of them does anything until it has been seen to by "leadOn". What one of them has
// started a moment before is in the same folder.
const stopThose = (isOne) => {
  const [all, known] = [[], new Set()];
  for (let hasMore = true; hasMore;) {
    hasMore = false;
    const others = [];
    // Each at once: until it is stopped, it finds nothing under a path that begins with "..".
    for (const program of eachProgram(programNames().reverse())) {
      for (const one of isOne(program) ? withThreads(program) : []) {
        if (known.has(one.who)) continue;
        known.add(one.who);
        hasMore = true;
        // One that is led already makes no call of its own, and the one that it is made to make can wait for this process.
        if (!led.has(one.who)) others.push(one.who);
        if (stop(one.who, one.behind) && !one.behind) all.push(one);
      }
    }
    // Until it has stopped, it can still start another one.
    for (const who of others) while (led.has(who) && isAwake(who)) call("ppoll", 0, 0, within(100_000n), 0, 0);
  }
  return all;
};
// All threads of a program are in the same folder, so one goes there for all. The others wait behind that one: what they start before is
// in the old folder.
const withThreads = ({ who, at }) => [{ who, at }, ...namesIn("/proc/" + who + "/task").map(Number).filter((one) => one !== who).map((one) => ({ who: one, at, behind: who }))];
const stop = (who, behind) => {
  if (!led.has(who)) {
    if (!led.size) ahead.clear();
    // What it waits in, and for how long it has slept on which processor, can only be read before.
    const one = { call: (readText("/proc/" + who + "/syscall") ?? "").split(" ") };
    if (limits.get(one.call[0])?.length) {
      one.slept = readText("/proc/" + who + "/sched") ?? "";
      one.on = Number((readText("/proc/" + who + "/stat") ?? "").replace(/^.*\) /s, "").split(" ")[36]);
    }
    if (!does("ptrace", 0x4206, who, 0, 0) || !does("ptrace", 0x4207, who, 0, 0)) return false;
    led.set(who, one);
  }
  led.get(who).behind = behind;
  return true;
};
// While it starts another one, it can also be in state D. It is as well when it has started one that has its memory until that has ended or
// is another program, and it waits for that.
const isAwake = (who) => {
  const [, is] = /^.*\) ([RSD])/s.exec(readText("/proc/" + who + "/stat") ?? "") ?? [];
  if (is !== "D") return is !== undefined;
  const [started, children] = [readText("/proc/" + who + "/syscall"), readText("/proc/" + who + "/task/" + who + "/children")];
  if (children === null || children === undefined || !/^(?:running|${starting.join('|')})\b/.test(started ?? "")) return false;
  return !children.split(" ").filter(Boolean).some((one) => call("kcmp", who, Number(one), 1, 0, 0) <= 0);
};
// One of them has ended (false) or has stopped (true).
const leadOn = (who, status) => {
  const one = led.get(who);
  if ((status & 0xff) !== 0x7f) { letGo(who); return false; }
  const [signal, event] = [status >> 8 & 0xff, status >> 16];
  // Some signal was there before, which is for the program. 5: the instruction is done.
  if (one.had ? signal !== 5 || event : !event) { call("ptrace", one.had ? 9 : 7, who, 0, event ? 0 : signal); return true; }
  if (!("since" in one)) one.since = sinceWhen(who, one);
  const first = led.get(one.behind);
  if (first && !one.had && !one.hasToGo) {
    one.waits = status;
    // That one may have waited behind this one, for the folder's last move.
    if (first.waits) waitsNoMore(one.behind);
    return true;
  }
  if (nextCall(who, one)) return true;
  if (one.had) call("ptrace", 0x420b, who, 8, one.signals);
  const all = one.had ?? new BigUint64Array(34);
  if ((one.had || registers(who, 0x4204, all)) && makeAgain(who, all) || one.had) registers(who, 0x4205, all);
  call("ptrace", 17, who, 0, 0);
  letGo(who);
  return true;
};
// Some calls that wait for something end with an error (4) when the program is stopped, which it may take for the end of everything. They
// are made once more, for the rest of their time.
const makeAgain = (who, now) => {
  if (now[${result}] !== 0xfffffffffffffffcn) return false;
  const one = led.get(who);
  const [made, ...its] = ${inside < 0 ? 'one.call.length > 6 ? one.call.slice(0, 7).map(BigInt) : []' : `[${inside}, ${given.join(', ')}].map((i) => now[i])`};
  const [i, how] = limits.get(String(made)) ?? [-1];
  if (i === -1) return false;
  if (i !== undefined) {
    const left = limitLeft(who, one, now[${stack}], how, its[3], its[i]);
    if (left === undefined) return false;
    its[i] = left;
  }
${inside < 0 ? String.raw`
  // The first argument is gone when it has ended. A signal that has come for the program ends it, and those that it only lets through
  // while it waits could still come.
  if (now[${call}] !== made || [1, 2, 3, 4, 5].some((at) => its[at] !== now[at] && at !== i)) return false;
  if ((made === 22n || made === 441n) && its[4] || made === 292n && its[5]) return false;
  const about = readText("/proc/" + who + "/status") ?? "";
  const [own, shared, held, caught] = ["SigPnd", "ShdPnd", "SigBlk", "SigCgt"].map((name) => BigInt("0x" + (new RegExp("^" + name + ":\\s*([0-9a-f]+)", "m").exec(about)?.[1] ?? "0")));
  if (!about || (own | shared) & ~held & caught) return false;
  now[${next}] -= 4n;` : String.raw`
  // 514: the kernel makes it again, unless a signal comes that the program is told of.
  now[${result}] = ~513n;`}
  [${given.join(', ')}].forEach((at, which) => { now[at] = its[which]; });
  return true;
};
// What the argument for its limit has to be for the rest of the time, or nothing when that isn't known.
const limitLeft = (who, one, stack, how, flags, is) => {
  if (how === "in" || how === "out") { limitSocket(who, one, is, how === "in" ? 20 : 21); return is; }
  const asks = asker;
  asker = who;
  try {
    let [at, more, limit] = [is];
    // 8: it is told there, 32: until a time of day, 64: as a number of something that the kernel has.
    if (how === "ring") {
      if ((flags & 104n) !== 8n) return is;
      more = memory(is, 24);
      if (!more) return;
      at = more.readBigUInt64LE(16);
    }
    if (how === "ms") {
      if (is >> 31n & 1n) return is;
      limit = Number(is & 0x7fffffffn) * 1e6;
    } else {
      if (!at) return is;
      const time = memory(at, 16);
      if (!time) return;
      if (time.readBigInt64LE(0) >= 1_000_000_000n) return is;
      limit = Number(time.readBigInt64LE(0)) * 1e9 + Number(time.readBigInt64LE(8));
    }
    if (one.since === undefined) return;
    limit = Math.max(0, limit - (performance.now() - one.since) * 1e6);
    if (how === "ms") return BigInt(Math.ceil(limit / 1e6));
    // Below everything that the program has on its stack.
    const to = stack - 256n & ~63n;
    const text = Buffer.alloc(more ? 40 : 16);
    text.writeBigInt64LE(BigInt(Math.floor(limit / 1e9)), 0);
    text.writeBigInt64LE(BigInt(Math.floor(limit % 1e9)), 8);
    if (more) { more.copy(text, 16, 0, 16); text.writeBigUInt64LE(to, 32); }
    const [from, there] = [new BigUint64Array([BigInt(ptr(text)), BigInt(text.length)]), new BigUint64Array([to, BigInt(text.length)])];
    if (call("process_vm_writev", who, from, 1, there, 1, 0) !== text.length) return;
    return more ? to + 16n : to;
  } finally { asker = asks; }
};
// The time that is set for a socket becomes the rest of it, until the program waits again.
const limitSocket = (who, one, is, which) => {
  const [, whole] = /^Tgid:\s*(\d+)/m.exec(readText("/proc/" + who + "/status") ?? "") ?? [];
  const process = one.since !== undefined && whole ? call("pidfd_open", Number(whole), 0) : -1;
  if (process < 0) return;
  const open = call("pidfd_getfd", process, is, 0);
  call("close", process);
  if (open < 0) return;
  const had = timeOf(open, which);
  if (had[0] || had[1]) {
    // None at all would be no limit.
    const limit = Math.max(1, Number(had[0]) * 1000 + Number(had[1]) / 1000 - (performance.now() - one.since));
    const left = new BigInt64Array([BigInt(Math.floor(limit / 1000)), BigInt(Math.floor(limit % 1000 * 1000))]);
    if (does("setsockopt", open, 1, which, left, 16)) { toSetBack.push({ who, open, which, had, now: timeOf(open, which), since: one.since, until: performance.now() + 20 }); return; }
  }
  call("close", open);
};
const timeOf = (open, which) => {
  const time = new BigInt64Array(2);
  call("getsockopt", open, 1, which, time, new Int32Array([16]));
  return time;
};
// Unless the program has set another one by now.
const setBack = () => {
  toSetBack = toSetBack.filter(({ who, open, which, had, now, since, until }) => {
    const slept = readText("/proc/" + who + "/sched") ?? "";
    if ((readText("/proc/" + who + "/syscall") ?? "").startsWith("running") && performance.now() < until) return true;
    // When it is stopped once more, the kernel only says since when it waits this time.
    for (const one of sleptSince.keys()) if (!lstat("/proc/" + one)) sleptSince.delete(one);
    sleptSince.set(who, { times: /\bnr_voluntary_switches\s*:\s*(\d+)/.exec(slept)?.[1], since });
    if (timeOf(open, which).join() === now.join()) call("setsockopt", open, 1, which, had, 16);
    call("close", open);
    return false;
  });
};
// Since when it has waited, by "performance.now", or nothing when the kernel doesn't say it.
const sinceWhen = (who, one) => {
  if (one.slept === undefined) return performance.now();
  // From then on it has really stopped.
  registers(who, 0x4204, new BigUint64Array(34));
  const [before, after] = [one.slept, readText("/proc/" + who + "/sched")].map((text) => /exec_start\s*:\s*([\d.]+).*\bnr_voluntary_switches\s*:\s*(\d+)/s.exec(text ?? ""));
  if (!before || !after) return;
  // It has woken up meanwhile, and has just begun with this.
  if (Number(after[2]) !== Number(before[2]) + 1) return performance.now();
  if (sleptSince.get(who)?.times === before[2]) return sleptSince.get(who).since;
  const isAhead = howFarAhead(one.on);
  return isAhead === undefined ? undefined : Number(before[1]) - isAhead;
};
// How far the clock of this processor is ahead of "performance.now". Each has its own, and says it only of what is on it.
const howFarAhead = (on) => {
  if (ahead.has(on)) return ahead.get(on);
  const [all, only] = [Buffer.alloc(1024), Buffer.alloc(1024)];
  only[on >> 3] = 1 << (on & 7);
  const length = call("sched_getaffinity", 0, 1024, all);
  if (length <= 0 || !does("sched_setaffinity", 0, 1024, only)) return;
  // It is noted when this process goes on.
  call("ppoll", 0, 0, within(10_000n), 0, 0);
  const now = /exec_start\s*:\s*([\d.]+)/.exec(readText("/proc/thread-self/sched") ?? "")?.[1];
  if (now !== undefined) ahead.set(on, Number(now) - performance.now());
  call("sched_setaffinity", 0, length, all);
  return ahead.get(on);
};
const waitsNoMore = (who) => {
  const one = led.get(who);
  const status = one.waits;
  one.waits = undefined;
  leadOn(who, status);
};
// And with it those that waited behind it.
const letGo = (who) => {
  const { behind, had } = led.get(who);
  led.delete(who);
  if (behind && !had) return;
  for (const [other, one] of [...led].filter(([, one]) => !led.has(one.behind))) {
    if (one.waits) waitsNoMore(other);
    // A thread that has started another program in place of its own is gone without a word.
    else if (!lstat("/proc/" + other)) led.delete(other);
  }
};
const registers = (who, what, all) => {
  const about = new BigUint64Array([BigInt(ptr(all)), ${length}n]);
  return does("ptrace", what, who, 1, about) && about[1] === ${length}n;
};
// The next call that it makes for that, or false. The path gets a page of its own there: any other place can be in use by one of its threads.
const nextCall = (who, one) => {
  if (!one.had) {
    const [had, signals] = [new BigUint64Array(34), new BigUint64Array(1)];
    if (!one.hasToGo || !registers(who, 0x4204, had) || !does("ptrace", 0x420a, who, 8, signals)) return false;
    one.callAt = callIn(who, had);
    // All but 5.
    if (one.callAt === undefined || !does("ptrace", 0x420b, who, 8, new BigUint64Array([~(1n << 4n)]))) return false;
    Object.assign(one, { had, signals });
  } else if (one.asks) {
    const now = new BigUint64Array(34);
    if (!registers(who, 0x4204, now) || now[${result}] > 0xfffffffffffff000n) return false;
    Object.assign(one, { page: now[${result}], asks: false });
  }
  // Meanwhile the folder can have been moved once more, also to where it was before. That is another disk then.
  if (one.hasToGo) {
    if (!one.page) {
      one.asks = true;
      return makeCallIn(who, one, "mmap", 0n, 4096n, 3n, 0x22n, ~0n, 0n);
    }
    const path = Buffer.from(one.to + "\0", "latin1");
    const [from, to] = [new BigUint64Array([BigInt(ptr(path)), BigInt(path.length)]), new BigUint64Array([one.page, BigInt(path.length)])];
    one.hasToGo = false;
    if (call("process_vm_writev", who, from, 1, to, 1, 0) === path.length) return makeCallIn(who, one, "chdir", one.page);
  }
  const { page } = one;
  if (!page) return false;
  one.page = undefined;
  return makeCallIn(who, one, "munmap", page, 4096n);
};
const makeCallIn = (who, one, name, ...given) => {
  const now = one.had.slice();
  [now[${call}], now[${next}]] = [BigInt(n[name]), one.callAt];
  given.forEach((value, i) => { now[[${given.join(', ')}][i]] = value; });
  if (${inside} >= 0) now[${inside}] = ~0n;
  return registers(who, 0x4205, now) && does("ptrace", 9, who, 0, 0);
};
// Where a program has an instruction that calls the kernel.
const callIn = (who, now) => {
  const [asks, next] = [asker, now[${next}]];
  asker = who;
  try {
    if (${inside} >= 0 && now[${inside}] !== 0xffffffffffffffffn && memory(next - 2n, 2)?.toString("latin1") === "${instruction}") return next - 2n;
    const [, from, to] = /^([0-9a-f]+)-([0-9a-f]+) .*\[vdso\]$/m.exec(readText("/proc/" + who + "/maps") ?? "") ?? [];
    if (from === undefined) return;
    const found = /(${before})${instruction}/s.exec(memory(BigInt("0x" + from), Number(BigInt("0x" + to) - BigInt("0x" + from)))?.toString("latin1") ?? "");
    return found ? BigInt("0x" + from) + BigInt(found.index + found[1].length) : undefined;
  } finally { asker = asks; }
};
const groupedBy = (all, keyOf) => {
  const groups = new Map();
  for (const one of all) groups.set(keyOf(one), [...groups.get(keyOf(one)) ?? [], one.who]);
  return groups;
};
const folderNow = ({ who }) => whichFile("/proc/" + who + "/cwd");
// Another program has moved or deleted the folder that was under this path, and what is mounted there goes now. From then on the kernel
// doesn't say any more where the programs are that are on it.
const leadAfter = (path) => {
  const all = stopThose(({ who, at }) => ((at + "/").startsWith(path + "/") && Boolean(stat("/proc/" + who + "/cwd")?.links)) || isLost(who, at));
  for (const [is, whom] of groupedBy(all, folderNow)) { folderOf(whom[0]); late.push({ is, whom }); }
};
// The command has moved something itself to "target", and these were in it.
const leadTo = (target, all) => {
  for (const [rest, whom] of groupedBy(all, (one) => one.rest)) {
    const is = folderNow({ who: whom[0] });
    const open = found.has(is) ? -1 : call("openat", -100, target + rest, 0x280000, 0);
    if (open >= 0) { if (whichFile("/proc/self/fd/" + open) === is) found.set(is, open); else call("close", open); }
    folderOf(whom[0]);
    late.push({ is, whom });
  }
};
// Leads all that have to be led. It comes last, when what is new at the top of the project is there for the command.
const leadLate = () => {
  while (late.length || hasMoved) {
    if (hasMoved) {
      // The others can be in other folders now as well.
      [hasMoved, went] = [false, 2];
      for (const [is, whom] of groupedBy(stopThose(({ who, at }) => {
        const is = isLost(who, at) && folderOf(who);
        // The command may not see it any more. Then it isn't stopped for nothing.
        return is && pathShown(found.get(is)) !== undefined;
      }), folderNow)) late.push({ is, whom });
    }
    const { is, whom } = late.shift() ?? {};
    const open = found.get(is);
    if (open === undefined) continue;
    for (let to; (to = pathShown(open)) !== undefined;) {
      const way = watchWay(view + to, to);
      for (const who of whom) ways.set(who, [...ways.get(who) ?? [], ...way]);
      // Moved once more before that was watched.
      if (!isSameFile("/proc/self/fd/" + open, view + to)) continue;
      for (const who of whom) if (isSameFile("/proc/" + who + "/cwd", view + to) && stop(who)) Object.assign(led.get(who), { to, hasToGo: true });
      break;
    }
    went = 2;
  }
};
// The path under which the command sees a folder that is open here, when all that is new is shown to it. It can be moved at any moment.
const pathShown = (open) => {
  const is = "/proc/self/fd/" + open;
  for (let path, before; (path = readlink(is)) !== before && path?.startsWith(host + "/real/"); before = path) {
    const to = path.slice((host + "/real").length);
    if (!isSameFile(is, view + to)) {
      const f = ownAround(to);
      if (!f) return;
      const [, name] = to.slice(f.seen.length).split("/");
      if (name && isOpen(f)) renew(f, name);
    }
    if (isSameFile(is, view + to)) return to.length < 4096 ? to : undefined;
  }
};
// Opens the folder of a program where it really is by now, and says which one it is, or nothing. It stays open until the program has got to
// its new path, as nobody can find it any more when what it is on isn't mounted there.
const folderOf = (who) => {
  const is = folderNow({ who });
  if (found.has(is)) return is;
  const there = near.get(is) ?? realPlace("/proc/" + who + "/cwd");
  if (there === undefined) return;
  near.delete(is);
  found.set(is, there);
  return is;
};
// The paths that something can have by now which this link of a process leads to. The kernel says where it is on its disk about a mount of
// it, which has to be made where the program has it. It makes none of something that is deleted.
const placesOf = (link) => {
  const isFolder = Boolean(stat(link)?.isFolder);
  const place = host + (isFolder ? "/closed" : "/closed-file");
  makeMark(place, isFolder);
  const open = call("openat", -100, link, 0x280000, 0);
  if (open < 0) return [];
  const tree = goTo(space) ? call("open_tree", open, "", 0x89001) : -1;
  if (!goTo(ownSpace)) failed("watching");
  call("close", open);
  if (tree < 0) return [];
  let all = [];
  if (does("move_mount", tree, "", -100, place, 4)) { all = mountsOf("self"); call("umount2", place, 2); }
  call("close", tree);
  const now = all.find(([, at]) => at === place)?.[0];
  if (now === undefined) return [];
  return all.filter(([root, at]) => (now + "/").startsWith(root.replace(/\/*$/, "/")) && (at + "/").startsWith(host + "/real/"))
    .map(([root, at]) => at + (root === "/" ? now : now.slice(root.length)));
};
// Opens what this link of a process leads to where it really is by now, or returns nothing.
const realPlace = (link) => {
  const is = whichFile(link);
  // Again when it is moved meanwhile.
  for (let i = 0; i < 9; i += 1) {
    for (const path of placesOf(link)) {
      const there = openExactly(path);
      if (there < 0) continue;
      if (whichFile("/proc/self/fd/" + there) === is) return there;
      call("close", there);
    }
  }
};
// By which file it is: where it is open here, or the path that it had if it is deleted. keptBy: which one a number of a watch is for.
// wentTo: the path that the command has given it itself.
const [keptOpen, keptBy, wentTo] = [new Map(), new Map(), new Map()];
// The path that this has for the command. An open file stays on what it was opened on, and so does the file that a program was started
// from: when it is moved from there, the kernel only says "/" of it.
const nameOf = (link) => {
  const s = stat(link);
  if (!s) return;
  const is = folderKey(s);
  // What was opened here for the program always has its path of now.
  const to = readlink(link);
  if (to?.startsWith(host + "/real/")) return to.slice((host + "/real").length);
  let its = keptOpen.get(is) ?? found.get(is);
  if (!s.links) {
    if (typeof its === "string") return its;
    if (its === undefined && wentTo.has(is)) return wentTo.get(is) + " (deleted)";
  }
  // Another file can get the number of one that was deleted.
  if (typeof its === "string") its = undefined;
  const open = its ?? realPlace(link);
  if (open === undefined) return;
  const name = pathShown(open) ?? (readlink("/proc/self/fd/" + open)?.endsWith(" (deleted)") ? nameKept(open) : undefined);
  if (its === undefined) call("close", open);
  return name;
};
const nameKept = (open) => readlink("/proc/self/fd/" + open).replace(/ \(deleted\)$/, "").slice((host + "/real").length) + " (deleted)";
// What was under this path goes, with what is mounted there. For what programs have open in it, the kernel has no path from then on, and
// nobody can find that any more. So it is opened here, where it really is. Of something deleted, the path is all there is.
const keepThoseIn = (path) => {
  for (const { who } of programs()) {
    const its = "/proc/" + who;
    for (const link of [its + "/exe", ...namesIn(its + "/fd").map((name) => its + "/fd/" + name)]) {
      const to = readlink(link);
      if (to === null || !(to === "/" || to === path + " (deleted)" || (to + "/").startsWith(path + "/"))) continue;
      const s = stat(link);
      if (!s) continue;
      const is = folderKey(s);
      if (keptOpen.has(is) && (typeof keptOpen.get(is) === "number" || !s.links)) continue;
      const place = s.links ? realPlace(link) : to;
      if (place === undefined) continue;
      keptOpen.set(is, place);
      if (keptOpen.size > 1000) {
        const [[oldest, open]] = keptOpen;
        keptOpen.delete(oldest);
        if (typeof open === "number") call("close", open);
      }
      if (typeof place === "string") continue;
      const number = call("inotify_add_watch", changes, "/proc/self/fd/" + place, 0x20000004);
      if (number >= 0) keptBy.set(number, is);
    }
  }
};
// The disk has the room of a deleted file again only when nobody has it open, so here it isn't any longer.
const letGoOf = (number) => {
  const is = keptBy.get(number);
  const place = keptOpen.get(is);
  if (typeof place !== "number" || stat("/proc/self/fd/" + place)?.links) return;
  keptOpen.set(is, nameKept(place));
  keptBy.delete(number);
  call("close", place);
};
// Answers a call that reads such a link.
const tellName = (link, to, length) => {
  const most = Number(BigInt.asIntN(32, length));
  const name = link !== undefined && most > 0 ? nameOf(link) : undefined;
  return name === undefined ? undefined : tellText(to, name.slice(0, most));
};
// Of the mounts that a process sees, the last one first, which folder of its disk it is, and where that is.
const mountsOf = (who) => (readText("/proc/" + who + "/mountinfo") ?? "").split("\n").filter(Boolean).reverse()
  .map((line) => line.split(" ").slice(3, 5).map((one) => one.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)))));
`;
