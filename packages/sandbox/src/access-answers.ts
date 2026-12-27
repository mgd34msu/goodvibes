/**
 * What the helpers for Landlock do when a command changes who may use a file or folder: its permissions, its owner and group,
 * and the access lists and other notes that are kept with it. Landlock has no rights for any of that, and without this a
 * command could open a key to everybody that it can't even read.
 *
 * So each call for that comes here, and is made here, where the command may write. None is left to the kernel: what a path
 * leads to could be something else by the time the kernel looks. A file that the command has open for writing is one it may
 * write to.
 *
 * Perl reads this part only when a command does that, as it would hold up the start of every command. It has `$asker`,
 * `memory`, `as_seen`, `place_in`, `same_open`, `may_use`, `terminal` and `%folder_at`.
 */
const PERL_ACCESS = String.raw`
sub change_access {
  my ($call, $is_older, @given) = @_;
  my ($how, $what, $kind) = $call =~ /\A([lf]?)(chmod|chown|setxattr|removexattr)(at2?|32|)\z/;
  my ($is_at, $is_note) = (index($kind, 'at') == 0, index($what, 'xattr') > 0);
  my @place = $is_at ? splice @given, 0, 2 : $how eq 'f' ? shift @given : (0xffffff9c, shift @given);
  my $flags = !$is_at ? ($how eq 'l' ? 0x100 : 0) : $call eq 'fchmodat' ? 0 : $is_note ? shift @given : $given[$what eq 'chmod' ? 1 : 2];
  return 22 if ($flags &= 0xffffffff) & ~0x1100;
  my ($error, $path) = to_change($flags, @place);
  return $error if $error;
  return chmod($given[0] & 07777, $path) ? 0 : $! + 0 if $what eq 'chmod';
  if ($what eq 'chown') {
    # The older ones have half as many digits. With all of them set, it stays as it is.
    my $most = $is_older && $kind eq '' ? 0xffff : 0xffffffff;
    my @to = map { ($_ & $most) == $most ? -1 : $_ & $most } @given[0, 1];
    return chown(@to, $path) ? 0 : $! + 0;
  }
  my $name = memory($given[0], 256) // return 14;
  my $length = index $name, "\0";
  return 34 if $length < 1;
  $name = substr $name, 0, $length;
  return syscall($n{removexattr}, $path, $name) == 0 ? 0 : $! + 0 if $what eq 'removexattr';
  my ($from, $size, $way) = @given[1 .. 3];
  if ($is_at) {
    return 22 if $size < 16;
    ($from, $size, $way) = unpack 'Q L2', memory($from, 16) // return 14;
  }
  return 7 if $size > 65536;
  my $value = '';
  if ($size) {
    # It can end before that.
    defined memory($from + $size - 1, 1) && defined($value = memory($from, $size)) or return 14;
  }
  return syscall($n{setxattr}, $path, $name, $value, $size + 0, ($way & 0xffffffff) + 0) == 0 ? 0 : $! + 0;
}

# What is to be changed, as a path that stays the same, behind 0. Or an error. Without $at, it is something open.
sub to_change {
  my ($flags, $folder, $at) = @_;
  my $text;
  if (defined $at) {
    # A program that nobody may look into can't have it done.
    $text = memory($at, 4096) // return $! == 1 ? 13 : 14;
    my $length = index $text, "\0";
    return 36 if $length < 0;
    $text = substr $text, 0, $length;
    return 2 if $text eq '' && !($flags & 0x1000);
    # The folder it is in.
    undef $text if $text eq '' && ($folder & 0xffffffff) != 0xffffff9c;
  }
  my ($open, $path);
  if (defined $text) {
    # Git writes new settings beside the copy of them that it has.
    my ($f, $name, $dir) = $text =~ m{(?:\A|/)config\.lock\z} ? place_in($folder, $text) : ();
    my $is_copy = $f && $f->{is_copy};
    $open = syscall($n{openat}, -100, $is_copy ? "$dir/$name" : as_seen($folder, $text), 0x280000 | ($is_copy || $flags & 0x100 ? $n{nofollow} : 0), 0);
    return $! + 0 if $open < 0;
    push @opened, $open;
    $path = "/proc/self/fd/$open";
    return is_kind($path, 0120000) ? 13 : (0, $path) if $is_copy;
  } else {
    $open = same_open($folder);
    return $! == 1 ? 13 : 9 if $open < 0;
    $path = "/proc/self/fd/$open";
    my $how = syscall($n{fcntl}, $open, 3, 0);
    return 9 if !defined $at && $how & 010000000;
    # With 3 it is open for nothing at all, and Landlock lets a program have that of any file.
    return (0, $path) if !($how & 010000000) && (($how & 3) == 1 || ($how & 3) == 2);
  }
  my @s = stat $path or return $! + 0;
  my $real = readlink($path) // '';
  # It isn't in any folder: a pipe, a socket, or a file that is deleted.
  return (0, $path) if ord $real != 47 || !$s[3] && $real =~ / \(deleted\)\z/;
  return (0, $path) if is_kind($path, 0020000) && is_its_terminal($open, @s);
  my $copy = settings_at($open, 1);
  return (0, $copy) if defined $copy;
  my $itself = $folder_at{$real};
  return (0, $path) if $itself && $itself->{project} || may_use($real, 1);
  # The kernel says it like this when it has another owner.
  return $> && $s[4] != $> ? 1 : 13;
}
sub is_kind { return (((stat $_[0])[2] // 0) & 0170000) == $_[1] }
# The one that the program runs in, or one that the command has made.
sub is_its_terminal {
  my ($open, @s) = @_;
  local $/;
  open my $in, '<', "/proc/$asker/stat" or return 0;
  my ($number) = (<$in> // '') =~ /.*\) \S(?: -?\d+){3} (-?\d+)/s;
  return $number && $number == $s[6] || defined terminal($open, @s);
}
`;

export const PERL_ACCESS_WHEN_NEEDED = String.raw`
my %access_by;
# An error, or 0. Nothing if the call is for something else.
sub about_access {
  my ($number, $is_older, @given) = @_;
  if (!%access_by) {
    for (keys %n) { $access_by{(/\Aold_/ ? 'old ' : '') . $n{$_}} = s/\Aold_//r if /\A(?:old_)?[lf]?(?:chmod|chown|(?:set|remove)xattr)(?:at2?|32)?\z/ }
  }
  # The second row of numbers is the same with one bit more.
  my $call = $access_by{$is_older ? "old $number" : $number & 0xbfffffff} // return;
  if (!defined &change_access) {
    # What it uses has to be named here.
    my @in_use = (\%n, \@opened, \%folder_at, $asker);
    eval <<'END_OF_ACCESS' . '; 1' or print STDERR $@;
${PERL_ACCESS}
END_OF_ACCESS
  }
  return change_access($call, $is_older, @given);
}
# The same can be done through io_uring, where no filter sees it. The kernel can be told to leave that out for the command
# and all it starts. Where it can't, there is no io_uring.
sub without_ring_changes {
  my $never = pack 'S C2 L', 6, 0, 0, 0;
  my $is_told = 1;
  for (41, 42) {
    my $about = pack 'S x6 L3 x4 P x40', 1, $_, 0, 1, $never;
    $is_told &&= syscall($n{io_uring_register}, -1, 37, $about, 1) == 0;
  }
  return 1 if $is_told;
  my $code = pack '(S C2 L)*', 0x20, 0, 0, 0, 0x54, 0, 0, 0xbfffffff, 0x15, 0, 1, 425, 0x06, 0, 0, 0x50000 + 38, 0x06, 0, 0, 0x7fff0000;
  my $program = pack 'S x6 P', 5, $code;
  return syscall($n{seccomp}, 1, 0, $program) == 0;
}
`;

/** The same for the helper in JavaScript, sub by sub. */
export const BUN_ACCESS = String.raw`
const accessBy = new Map(Object.entries(n).flatMap(([name, number]) => {
  const [, old, call] = /^(old_)?([lf]?(?:chmod|chown|(?:set|remove)xattr)(?:at2?|32)?)$/.exec(name) ?? [];
  return call ? [[(old ? "old " : "") + number, call]] : [];
}));
// An error, or 0. undefined if the call is for something else.
const aboutAccess = (number, isOlder, given) => {
  // The second row of numbers is the same with one bit more.
  const call = accessBy.get(isOlder ? "old " + number : String(number & 0xbfffffff));
  return call === undefined ? undefined : changeAccess(call, isOlder, given);
};
const changeAccess = (call, isOlder, all) => {
  const [, how, what, kind] = /^([lf]?)(chmod|chown|setxattr|removexattr)(at2?|32|)$/.exec(call);
  const [isAt, isNote, given] = [kind.startsWith("at"), what.endsWith("xattr"), [...all]];
  const low = (one) => Number(one & 0xffffffffn);
  const place = isAt ? given.splice(0, 2) : how === "f" ? given.splice(0, 1) : [0xffffff9cn, ...given.splice(0, 1)];
  const flags = !isAt ? (how === "l" ? 0x100 : 0) : call === "fchmodat" ? 0 : low(isNote ? given.shift() : given[what === "chmod" ? 1 : 2]);
  if (flags & ~0x1100) return 22;
  const path = toChange(flags, ...place);
  if (typeof path === "number") return path;
  if (what === "chmod") return change("chmod", path, low(given[0]) & 0o7777);
  if (what === "chown") {
    // The older ones have half as many digits. With all of them set, it stays as it is.
    const most = isOlder && !kind ? 0xffffn : 0xffffffffn;
    return change("fchownat", -100, path, ...given.slice(0, 2).map((id) => ((id & most) === most ? -1 : Number(id & most))), 0);
  }
  const text = memory(given[0], 256);
  if (!text) return 14;
  const length = text.indexOf(0);
  if (length < 1) return 34;
  const name = text.toString("latin1", 0, length);
  if (what === "removexattr") return change("removexattr", path, name);
  let [from, size, way] = [given[1], Number(given[2]), given[3]];
  if (isAt) {
    if (size < 16) return 22;
    const more = memory(from, 16);
    if (!more) return 14;
    [from, size, way] = [more.readBigUInt64LE(0), more.readUInt32LE(8), BigInt(more.readUInt32LE(12))];
  }
  if (size > 65536) return 7;
  // It can end before that.
  const value = size && memory(from + BigInt(size - 1), 1) ? memory(from, size) : null;
  if (size && !value) return 14;
  return change("setxattr", path, name, value ?? 0, size, low(way));
};
const change = (...given) => (does(...given) ? 0 : error);

// What is to be changed, as a path that stays the same. Or an error. Without at, it is something open.
const toChange = (flags, folder, at) => {
  let text;
  if (at !== undefined) {
    const all = memory(at, 4096);
    // A program that nobody may look into can't have it done.
    if (!all) return error === 1 ? 13 : 14;
    const length = all.indexOf(0);
    if (length < 0) return 36;
    text = all.toString("latin1", 0, length);
    if (text === "" && !(flags & 0x1000)) return 2;
    // The folder it is in.
    if (text === "" && Number(folder & 0xffffffffn) !== 0xffffff9c) text = undefined;
  }
  let open;
  if (text !== undefined) {
    // Git writes new settings beside the copy of them that it has.
    const found = /(?:^|\/)config\.lock$/.test(text) ? placeIn(folder, text) : null;
    const isCopy = Boolean(found?.f.isCopy);
    open = call("openat", -100, isCopy ? found.dir + "/" + found.name : asSeen(folder, text), 0x280000 | (isCopy || flags & 0x100 ? n.nofollow : 0), 0);
    if (open < 0) return error;
    opened.push(open);
    if (isCopy) return stat("/proc/self/fd/" + open)?.isLink !== false ? 13 : "/proc/self/fd/" + open;
  } else {
    open = sameOpen(Number(folder & 0xffffffffn));
    if (open < 0) return error === 1 ? 13 : 9;
    const how = call("fcntl", open, 3, 0);
    if (at === undefined && how & 0o10000000) return 9;
    // With 3 it is open for nothing at all, and Landlock lets a program have that of any file.
    if (!(how & 0o10000000) && ((how & 3) === 1 || (how & 3) === 2)) return "/proc/self/fd/" + open;
  }
  const path = "/proc/self/fd/" + open;
  const s = stat(path);
  if (!s) return error;
  const real = readlink(path) ?? "";
  // It isn't in any folder: a pipe, a socket, or a file that is deleted.
  if (!real.startsWith("/") || !s.links && real.endsWith(" (deleted)")) return path;
  if (s.device && isItsTerminal(open, s)) return path;
  const copy = settingsAt(open, true);
  if (copy) return copy;
  if (folderAt.get(real)?.isInProject || mayUse(real, true)) return path;
  // The kernel says it like this when it has another owner.
  return process.geteuid() && s.owner !== process.geteuid() ? 1 : 13;
};
// The one that the program runs in, or one that the command has made.
const isItsTerminal = (open, s) => {
  const [, number] = /.*\) \S(?: -?\d+){3} (-?\d+)/s.exec(readText("/proc/" + asker + "/stat") ?? "") ?? [];
  return Number(number) === s.device || Boolean(terminal(open, s));
};
`;

/** For the process that becomes the command, before its filter: see `without_ring_changes`. */
export const BUN_WITHOUT_RING_CHANGES = String.raw`
// Who may use a file can also be changed through io_uring, where no filter sees it. The kernel can be told to leave that out
// for the command and all it starts. Where it can't, there is no io_uring.
const withoutRingChanges = () => {
  const never = new Uint32Array([6, 0]);
  const code = new Uint32Array([0x20, 0, 0x54, 0xbfffffff, 0x01000015, 425, 0x06, 0x50000 + 38, 0x06, 0x7fff0000]);
  kept.push(never, code);
  const isTold = [41, 42].every((operation) => {
    const about = new Uint32Array(18);
    about.set([1, 0, operation, 0, 1, 0]);
    new BigUint64Array(about.buffer)[3] = BigInt(ptr(never));
    return does("io_uring_register", -1, 37, about, 1);
  });
  return isTold || does("seccomp", 1, 0, new BigUint64Array([5n, BigInt(ptr(code))]));
};
`;
