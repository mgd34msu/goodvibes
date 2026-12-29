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
 * It is read when a folder is first moved like that. The calls of `ptrace`: 7 has a process go on, 9 for one instruction, and 17 without
 * this one, 0x4204 reads its registers and 0x4205 sets them, 0x4206 takes hold of it, 0x4207 stops it, 0x420a reads which signals it
 * holds back and 0x420b sets them.
 */
export const PERL_MOVED_FOLDERS = String.raw`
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
# Stops those in this folder or in one of its folders, and says in which each one is. From then on none of them does anything until it has
# been seen to by "lead_on". What one of them has started a moment before is in the same folder.
sub stop_in {
  my ($path) = @_;
  my (@in, %is_known);
  while (my @more = grep { !$is_known{$_->[0]}++ } map { with_threads(@$_) } grep { index("$_->[1]/", "$path/") == 0 } programs()) {
    push @in, map { [$_->[0], substr $_->[1], length $path] } grep { stop($_->[0], $_->[2]) && !$_->[2] } @more;
    # Until it has stopped, it can still start another one.
    for (@more) { while ($led{$_->[0]} && is_awake($_->[0])) { select undef, undef, undef, 0.0001 } }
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
# Has them go to where that folder is now.
sub lead {
  my ($to, @in) = @_;
  for (@in) {
    my ($who, $rest) = @$_;
    next if length "$to$rest" > 4000 || !is_same_file("/proc/$who/cwd", "$view$to$rest") || !stop($who);
    @{$led{$who}}{'to', 'has_to_go'} = ("$to$rest", 1);
  }
}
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
# Another program has moved the folder that was under this path. Where it is by now says the kernel about the mount of it.
sub lead_after {
  my ($path) = @_;
  my @in = stop_in($path) or return;
  my ($is) = grep { $_->[1] eq $path } mounts_of($in[0][0]) or return;
  my ($now, $real) = ($is->[0], "$host/real");
  for (mounts_of('self')) {
    my ($root, $at) = @$_;
    next if index("$now/", $root =~ s{/*\z}{/}r) != 0 || index("$at/", "$real/") != 0;
    my $to = substr($at, length $real) . ($root eq '/' ? $now : substr $now, length $root);
    return lead($to, @in) if is_same_file("/proc/$in[0][0]/cwd", "$view$to$in[0][1]");
  }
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
// Stops those in this folder or in one of its folders, and says in which each one is. From then on none of them does anything until it
// has been seen to by "leadOn". What one of them has started a moment before is in the same folder.
const stopIn = (path) => {
  const [all, known] = [[], new Set()];
  for (let more; (more = programs().filter(({ at }) => (at + "/").startsWith(path + "/")).flatMap(withThreads).filter(({ who }) => !known.has(who))).length;) {
    for (const { who, at, behind } of more) {
      known.add(who);
      if (stop(who, behind) && !behind) all.push({ who, rest: at.slice(path.length) });
    }
    // Until it has stopped, it can still start another one.
    for (const { who } of more) while (led.has(who) && isAwake(who)) call("ppoll", 0, 0, within(100_000n), 0, 0);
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
// Has them go to where that folder is now.
const lead = (to, all) => {
  for (const { who, rest } of all) {
    if (to.length + rest.length > 4000 || !isSameFile("/proc/" + who + "/cwd", view + to + rest) || !stop(who)) continue;
    Object.assign(led.get(who), { to: to + rest, hasToGo: true });
  }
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
// Another program has moved the folder that was under this path. Where it is by now says the kernel about the mount of it.
const leadAfter = (path) => {
  const all = stopIn(path);
  if (!all.length) return;
  const is = mountsOf(all[0].who).find(([, at]) => at === path);
  if (!is) return;
  const now = is[0];
  for (const [root, at] of mountsOf("self")) {
    if (!(now + "/").startsWith(root.replace(/\/*$/, "/")) || !(at + "/").startsWith(host + "/real/")) continue;
    const to = at.slice((host + "/real").length) + (root === "/" ? now : now.slice(root.length));
    if (isSameFile("/proc/" + all[0].who + "/cwd", view + to + all[0].rest)) return lead(to, all);
  }
};
// Of the mounts that a process sees, the last one first, which folder of its disk it is, and where that is.
const mountsOf = (who) => (readText("/proc/" + who + "/mountinfo") ?? "").split("\n").filter(Boolean).reverse()
  .map((line) => line.split(" ").slice(3, 5).map((one) => one.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)))));
`;
