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
  /** The number of a call to the kernel, its arguments, what comes of it, and the next instruction. */
  readonly call: number;
  readonly given: readonly number[];
  readonly result: number;
  readonly next: number;
  /** Only on x64: the number of the call that the process is in, which the kernel makes once more when it was interrupted. */
  readonly inside: number;
  /** The instruction that calls the kernel, and what it stands behind in the part of the kernel that every process has. */
  readonly instruction: string;
  readonly before: string;
}

const REGISTERS: Readonly<Partial<Record<NodeJS.Architecture, Registers>>> = {
  // syscall, behind "mov eax, <number>". The same two bytes can be a piece of something else.
  x64: { length: 216, call: 10, given: [14, 13, 12, 7, 9, 8], result: 10, next: 16, inside: 15, instruction: '\\x0f\\x05', before: '\\xb8..\\x00\\x00' },
  // svc #0
  arm64: { length: 272, call: 8, given: [0, 1, 2, 3, 4, 5], result: 0, next: 32, inside: -1, instruction: '\\x01\\x00\\x00\\xd4', before: '' },
};
const { length, call, given, result, next, inside, instruction, before }: Registers =
  REGISTERS[process.arch] ?? { length: -1, call: 0, given: [], result: 0, next: 0, inside: -1, instruction: '', before: '' };

/** The calls that start a program: clone, and on x64 fork and vfork, and clone3. */
const starting = process.arch === 'arm64' ? [220, 435] : [56, 57, 58, 435];

/**
 * The calls on x64 that the kernel doesn't make again by itself, when they wait without a time limit: semop (65), rt_sigtimedwait (128),
 * semtimedop (220), and epoll_wait (232), epoll_pwait (281) and epoll_pwait2 (441) when they don't wait for signals as well. How much of a
 * limit is left isn't known. On arm64 the first argument is lost by then.
 */
const waitsWithoutEnd = (first: string, third: string, fourth: string, fifth: string): string =>
  `${first} == 65 || ${first} == 128 && !${third} || ${first} == 220 && !${fourth} || ${first} == 441 && !${fourth} && !${fifth} || (${first} == 232 || ${first} == 281 && !${fifth}) && `;

/**
 * How the helper gets to know that the folder of a program was moved. $went: programs have gone to other folders, and so often it is still
 * to be looked where they are. %ways: by the number of a program, the numbers of the folders that are watched for it. $has_moved: one of
 * these is somewhere else now. %gone: who was looked for already without a folder that the command sees. %found: the folders of those that
 * are led, open here. @late: which folder it is, and who is still to be led there.
 */
export const PERL_PLACES = String.raw`
# The programs of the command that see what it sees, and the path of the folder that each is in, or on its way to.
sub programs {
  opendir my $all, '/proc' or return;
  return map {
    # Of the one that waits for the answer, the thread that does goes there before it does anything else.
    my $who = $asker && -e "/proc/$_/task/$asker" ? $asker : $_;
    my $at = $led{$who} && $led{$who}{to} // readlink "/proc/$who/cwd";
    my @space = stat "/proc/$who/ns/mnt";
    my @its_top = stat "/proc/$who/root";
    defined $at && @space && @its_top && $space[1] == (stat $space)[1] && $its_top[0] == $top[0] && $its_top[1] == $top[1] ? [$who, $at] : ();
  } map { /\A(\d+)\z/ ? $1 + 0 : () } readdir $all;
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
  my (%known, %now, %is_gone, %is_sought);
  for (programs()) {
    my ($who, $at) = @$_;
    # This one hasn't got to its new path yet.
    $went ||= 1 if $led{$who};
    if (!$led{$who} && !is_lost($who, $at)) {
      $now{$who} = $known{$at} //= watch_way("/proc/$who/cwd", $at);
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
# Stops those in this folder or in one of its folders, and says in which each one is.
sub stop_in {
  my ($path) = @_;
  return map { [$_->[0], substr $_->[1], length $path] } stop_those(sub { index("$_[1]/", "$path/") == 0 });
}
# Stops those that it says yes to. From then on none of them does anything until it has been seen to by "lead_on". What one of them has
# started a moment before is in the same folder.
sub stop_those {
  my ($is_one) = @_;
  my (@in, %is_known);
  while (my @more = grep { !$is_known{$_->[0]}++ } map { with_threads(@$_) } grep { $is_one->(@$_) } programs()) {
    # One that is led already makes no call of its own, and the one that it is made to make can wait for this process.
    my @new = grep { !$led{$_->[0]} } @more;
    push @in, grep { stop($_->[0], $_->[2]) && !$_->[2] } @more;
    # Until it has stopped, it can still start another one.
    for (@new) { while ($led{$_->[0]} && is_awake($_->[0])) { select undef, undef, undef, 0.0001 } }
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
  return 0 unless $led{$who} || syscall($n{ptrace}, 0x4206, $who, 0, 0) == 0 && syscall($n{ptrace}, 0x4207, $who, 0, 0) == 0;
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
# Some calls that wait for something end with an error (4) when the program is stopped, which it may take for the end of everything. When
# no signal has come that it is for, they are made once more.
sub make_again {
  my ($who) = @_;
  my @now = unpack 'Q*', $_[1];
  return 0 if ${inside} < 0 || $now[${result}] != ~3;
  my ($call, $third, $fourth, $fifth) = @now[${inside}, ${given.slice(2, 5).join(', ')}];
  return 0 unless ${waitsWithoutEnd('$call', '$third', '$fourth', '$fifth')}$fourth >> 31 & 1;
  my $about = text_of("/proc/$who/status") || return 0;
  my ($own, $shared, $held, $caught) = map { $about =~ /^$_:\s*([0-9a-f]+)/m ? hex $1 : 0 } 'SigPnd', 'ShdPnd', 'SigBlk', 'SigCgt';
  return 0 if ($own | $shared) & ~$held & $caught;
  @now[${result}, ${next}, ${inside}] = ($call, $now[${next}] - 2, ~0);
  $_[1] = pack 'Q*', @now;
  return 1;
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
# Opens the folder of a program where it really is by now, and says which one it is, or nothing. The kernel says where that is about a mount
# of the folder, which has to be made where the program has it. Nobody can do that any more when what it is on isn't mounted there now, so
# the folder stays open until the program has got to its new path.
sub folder_of {
  my ($who) = @_;
  my ($cwd, $place) = ("/proc/$who/cwd", "$host/closed");
  my $is = which_file($cwd);
  return $is if $found{$is};
  make_mark($place, 1);
  # Again when it is moved meanwhile.
  for (1 .. 9) {
    my ($open, @all) = syscall($n{openat}, -100, $cwd, 0x280000, 0);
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
    for (@all) {
      my ($root, $at) = @$_;
      next if index("$now/", $root =~ s{/*\z}{/}r) != 0 || index("$at/", "$host/real/") != 0;
      my $there = open_exactly($at . ($root eq '/' ? $now : substr $now, length $root));
      next if $there < 0;
      if (which_file("/proc/self/fd/$there") eq $is) { $found{$is} = $there; return $is }
      syscall($n{close}, $there);
    }
  }
  return;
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
let [ways, gone, went, hasMoved] = [new Map(), new Set(), 0, false];
const [late, found] = [[], new Map()];
// How long to wait at most. A new one each time: what is left of it is written into it.
const within = (time) => new BigInt64Array([0n, time]);
// The programs of the command that see what it sees, and the path of the folder that each is in, or on its way to.
const programs = () => {
  const own = stat("/proc/self/fd/" + space);
  return namesIn("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    // Of the one that waits for the answer, the thread that does goes there before it does anything else.
    const who = stat("/proc/" + name + "/task/" + asker) ? asker : Number(name);
    const at = led.get(who)?.to ?? readlink("/proc/" + who + "/cwd");
    const [its, itsTop] = [stat("/proc/" + who + "/ns/mnt"), stat("/proc/" + who + "/root")];
    return at !== null && its && itsTop && its.number === own.number && isSame(itsTop, top) ? [{ who, at }] : [];
  });
};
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
  const [known, now, lost, sought] = [new Map(), new Map(), new Set(), new Set()];
  for (const { who, at } of programs()) {
    // This one hasn't got to its new path yet.
    if (led.has(who)) went ||= 1;
    else if (!isLost(who, at)) {
      if (!known.has(at)) known.set(at, watchWay("/proc/" + who + "/cwd", at));
      now.set(who, known.get(at));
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
  for (const [is, open] of found) if (!sought.has(is)) { found.delete(is); call("close", open); }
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
  for (let more; (more = programs().filter(isOne).flatMap(withThreads).filter(({ who }) => !known.has(who))).length;) {
    // One that is led already makes no call of its own, and the one that it is made to make can wait for this process.
    const others = more.filter(({ who }) => !led.has(who));
    for (const one of more) {
      known.add(one.who);
      if (stop(one.who, one.behind) && !one.behind) all.push(one);
    }
    // Until it has stopped, it can still start another one.
    for (const { who } of others) while (led.has(who) && isAwake(who)) call("ppoll", 0, 0, within(100_000n), 0, 0);
  }
  return all;
};
// All threads of a program are in the same folder, so one goes there for all. The others wait behind that one: what they start before is
// in the old folder.
const withThreads = ({ who, at }) => [{ who, at }, ...namesIn("/proc/" + who + "/task").map(Number).filter((one) => one !== who).map((one) => ({ who: one, at, behind: who }))];
const stop = (who, behind) => {
  if (!led.has(who) && does("ptrace", 0x4206, who, 0, 0) && does("ptrace", 0x4207, who, 0, 0)) led.set(who, {});
  if (led.has(who)) led.get(who).behind = behind;
  return led.has(who);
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
// Some calls that wait for something end with an error (4) when the program is stopped, which it may take for the end of everything. When
// no signal has come that it is for, they are made once more.
const makeAgain = (who, now) => {
  if (${inside} < 0 || now[${result}] !== 0xfffffffffffffffcn) return false;
  const [made, third, fourth, fifth] = [${inside}, ${given.slice(2, 5).join(', ')}].map((i) => now[i]);
  if (!(${waitsWithoutEnd('made', 'third', 'fourth', 'fifth')}fourth >> 31n & 1n)) return false;
  const about = readText("/proc/" + who + "/status") ?? "";
  const [own, shared, held, caught] = ["SigPnd", "ShdPnd", "SigBlk", "SigCgt"].map((name) => BigInt("0x" + (new RegExp("^" + name + ":\\s*([0-9a-f]+)", "m").exec(about)?.[1] ?? "0")));
  if (!about || (own | shared) & ~held & caught) return false;
  [now[${result}], now[${next}], now[${inside}]] = [made, now[${next}] - 2n, ~0n];
  return true;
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
// Opens the folder of a program where it really is by now, and says which one it is, or nothing. The kernel says where that is about a mount
// of the folder, which has to be made where the program has it. Nobody can do that any more when what it is on isn't mounted there now, so
// the folder stays open until the program has got to its new path.
const folderOf = (who) => {
  const [is, place] = [folderNow({ who }), host + "/closed"];
  if (found.has(is)) return is;
  makeMark(place, true);
  // Again when it is moved meanwhile.
  for (let i = 0; i < 9; i += 1) {
    const open = call("openat", -100, "/proc/" + who + "/cwd", 0x280000, 0);
    if (open < 0) return;
    const tree = goTo(space) ? call("open_tree", open, "", 0x89001) : -1;
    if (!goTo(ownSpace)) failed("watching");
    call("close", open);
    if (tree < 0) return;
    let all = [];
    if (does("move_mount", tree, "", -100, place, 4)) { all = mountsOf("self"); call("umount2", place, 2); }
    call("close", tree);
    const now = all.find(([, at]) => at === place)?.[0];
    if (now === undefined) return;
    for (const [root, at] of all) {
      if (!(now + "/").startsWith(root.replace(/\/*$/, "/")) || !(at + "/").startsWith(host + "/real/")) continue;
      const there = openExactly(at + (root === "/" ? now : now.slice(root.length)));
      if (there < 0) continue;
      if (whichFile("/proc/self/fd/" + there) === is) { found.set(is, there); return is; }
      call("close", there);
    }
  }
};
// Of the mounts that a process sees, the last one first, which folder of its disk it is, and where that is.
const mountsOf = (who) => (readText("/proc/" + who + "/mountinfo") ?? "").split("\n").filter(Boolean).reverse()
  .map((line) => line.split(" ").slice(3, 5).map((one) => one.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)))));
`;
