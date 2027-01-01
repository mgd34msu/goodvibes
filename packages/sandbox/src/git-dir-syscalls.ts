/**
 * What a command does in a Git folder besides making, moving and deleting files and folders. The kernel takes all of that folder for
 * read-only there, so the helper of `mount-helper.ts` answers these calls too: the permissions, owner, times, length and attributes
 * of a file, by its path or through one that is only open to be read, pipes and sockets, files without a name (O_TMPFILE), and
 * whether something can be written to. A program that has made a file itself has it open from the helper, and needs none of this.
 */

/** The calls, all of which are the helper's in such a folder. `utimensat` without a path belongs to them. */
export const REST_IN_GIT: readonly string[] = [
  'fchmod', 'fchown', 'fsetxattr', 'fremovexattr', 'chown', 'lchown', 'fchownat', 'truncate', 'utime', 'utimes', 'futimesat', 'setxattr', 'lsetxattr',
  'removexattr', 'lremovexattr', 'mknod', 'mknodat', 'bind',
];
/** Those that ask whether a file may be written to, and which argument says what is asked. */
export const MAY_WRITE: Readonly<Record<string, number>> = { access: 1, faccessat: 2, faccessat2: 2 };

const NAMES = [...REST_IN_GIT, ...Object.keys(MAY_WRITE)].join(' ');

/** It is read when one of these is first called. What else is needed is in `mount-helper.ts` and `worktree-helper-scripts.ts`. */
export const PERL_REST_IN_GIT = String.raw`
sub act_on_rest {
  my ($number, @given) = @_;
  my ($call) = grep { ($n{$_} // -1) == $number } qw(${NAMES}) or return;
  my $here = 0xffffff9c;
  my $is_link = $call =~ s/\Al//;
  my ($folder, $at, @more) = $call =~ /at2?\z/ ? @given : ($here, @given);
  my $open = $call =~ /\Af(?:ch(?:mod|own)|\w+xattr)\z/ ? $at : undef;
  if (defined $open) { $at = path_of_open($open) // return }
  my $what = $call =~ s/\Af|at2?\z//gr;
  return name_socket_there(@given) if $what eq 'bind';
  return make_other($folder, $at, @more) if $what eq 'mknod';
  return is_writable($folder, $at, $more[0]) if $what eq 'access';
  $is_link ||= $call eq 'fchownat' && $more[2] & 0x100;
  if ($what eq 'chmod') { my $mode = $more[0] & 07777; return change($folder, $at, sub { chmod $mode, $_[0] }, 0, $open) }
  if ($what eq 'chown') { return change($folder, $at, sub { syscall($n{fchownat}, -100, $_[0], @more[0, 1], $_[1] ? 0x100 : 0) == 0 }, $is_link, $open) }
  if ($what eq 'truncate') { return change($folder, $at, sub { syscall($n{truncate}, $_[0], $more[0]) == 0 }) }
  if ($what =~ /\Autime/) {
    my $times = 0;
    if ($more[0]) {
      my @moments = unpack 'q4', memory($more[0], $what eq 'utime' ? 16 : 32) // return 14;
      $times = $what eq 'utime' ? pack 'q4', $moments[0], 0, $moments[1], 0 : pack 'q4', $moments[0], $moments[1] * 1000, $moments[2], $moments[3] * 1000;
    }
    return change($folder, $at, sub { syscall($n{utimensat}, -100, $_[0], $times, 0) == 0 });
  }
  my $name = text_at($more[0]) // return 14;
  return change($folder, $at, sub { syscall($n{$_[1] ? "l$what" : $what}, $_[0], $name) == 0 }, $is_link, $open) if $what eq 'removexattr';
  # 7: too long.
  return 7 if $more[2] > 65536;
  my $value = $more[2] ? memory(@more[1, 2]) // return 14 : '';
  return change($folder, $at, sub { syscall($n{$_[1] ? "l$what" : $what}, $_[0], $name, $value, $more[2] + 0, $more[3] + 0) == 0 }, $is_link, $open);
}
# The path of something that the program has open, for "text_at".
sub path_of_open {
  my $path = readlink("/proc/$asker/fd/" . ($_[0] & 0xffffffff)) // return;
  return ord $path == 47 ? \$path : undef;
}
sub is_same_file { my ($one, $other) = @_; my @s = stat $one; my @t = stat $other; return @s && @t && $s[0] == $t[0] && $s[1] == $t[1] }
sub may_make { my ($f, $is_closed) = @_; return $f->{git} && !$is_closed && !defined $f->{trees} && !($f->{in_trees} && is_shut($f)) }
# A pipe, a socket or an empty file.
sub make_other {
  my ($folder, $at, $mode, $device) = @_;
  my ($f, $name, $is_closed) = place_of($folder, $at) or return;
  return if !may_make($f, $is_closed) || is_only_its_own($f, $name);
  my $was = umask umask_of();
  my $error = syscall($n{mknodat}, -100, "$f->{real}/$name", $mode + 0, $device + 0) == 0 ? 0 : $! + 0;
  umask $was;
  return $error;
}
sub name_socket_there {
  my ($number, $at, $length) = @_;
  $length &= 0xffffffff;
  return if $length < 4 || $length > 110;
  my $address = memory($at, $length) // return;
  # A name that isn't in any folder begins with a zero.
  return unless unpack('S', $address) == 1 && ord substr $address, 2;
  my $path = unpack 'Z*', substr $address, 2;
  my ($f, $name, $is_closed) = place_of(0xffffff9c, \$path) or return;
  return unless may_make($f, $is_closed);
  $address = pack 'S Z*', 1, "$f->{real}/$name";
  return if length $address > 110;
  # The same socket as the command has it.
  my $process = syscall($n{pidfd_open}, $asker, 0x80);
  if ($process < 0) {
    open my $status, '<', "/proc/$asker/status" or return;
    my ($whole) = map { /^Tgid:\s*(\d+)/ } <$status>;
    $process = syscall($n{pidfd_open}, $whole + 0, 0);
    return if $process < 0;
  }
  push @opened, $process;
  my $socket = syscall($n{pidfd_getfd}, $process, ($number & 0xffffffff) + 0, 0);
  return if $socket < 0;
  push @opened, $socket;
  my $was = umask umask_of();
  my $error = syscall($n{bind}, $socket, $address, length $address) == 0 ? 0 : $! + 0;
  umask $was;
  return $error;
}
# A folder by its own path, and not by that of something in it.
sub open_folder {
  my ($folder, $at) = @_;
  my $path = way_at($at, 1) // return;
  $folder &= 0xffffffff;
  my $start = ord $path == 47 ? '' : readlink("/proc/$asker/" . ($folder == 0xffffff9c ? 'cwd' : "fd/$folder")) // return;
  return open_in($view, "$start/$path");
}
# The same for a Git folder.
sub git_at {
  my $open = &open_folder // return;
  my @s = stat "/proc/self/fd/$open";
  my $f = $known{$s[1]};
  return $f && $f->{git} && !$f->{free} && !$f->{is_copy} && $f->{disk} == $s[0] && may_make($f) && is_at_home() ? $f : undef;
}
sub is_writable {
  my ($folder, $at, $mode) = @_;
  my $path;
  if (my $git = git_at($folder, $at)) { $path = $git->{real} }
  else {
    my ($f, $name, $is_closed) = place_of($folder, $at, 0, 1) or return;
    return unless may_make($f, $is_closed);
    $path = "$f->{real}/$name";
  }
  return syscall($n{faccessat}, -100, $path, $mode & 7) == 0 ? 0 : $! + 0;
}
# The real folder where the command has its own one, or has something of its own around it. The folders in there are mounts of their
# own for the command, and only what is made in the real ones can get a name in each of them.
sub real_folder {
  my $open = &open_folder // return;
  my $here = "/proc/self/fd/$open";
  my @s = stat $here;
  return if !@s || !$has_own || syscall($n{faccessat}, -100, $here, 3) != 0 || !is_at_home();
  my $f = $known{$s[1]};
  return $f->{git} || $f->{free} ? undef : $f->{real} if $f && $f->{disk} == $s[0];
  my $seen = readlink $here;
  return unless grep { index("$seen/", "$_->{seen}/") == 0 } values %apart_from;
  my $real = real_at($seen) // return;
  my @r = stat $real;
  return @r && $r[0] == $s[0] && $r[1] == $s[1] ? $real : undef;
}
# A file without a name in a folder, which "name_nameless" can give one.
sub make_nameless {
  my ($id, $folder, $at, $flags, $mode) = @_;
  my $f = git_at($folder, $at);
  my $real = $f ? $f->{real} : real_folder($folder, $at) // return;
  my $was = umask umask_of();
  my $open = syscall($n{openat}, -100, $real, $flags & ~$n{nofollow} | 0x80000, ($mode || 0) + 0);
  my $error = $! + 0;
  umask $was;
  return $error if $open < 0;
  my $value = hand_over($id, $open, $flags);
  return defined $value ? (0, $value) : ();
}
# Returns nothing if this is no open file.
sub name_nameless {
  my ($folder, $at, $to_folder, $to_at, $flags) = @_;
  my $text = text_at($at) // return;
  my ($open, $rest) = $text ne '' ? process_link($text) : $flags & 0x1000 ? ("/proc/$asker/fd/" . ($folder & 0xffffffff), '') : ();
  return unless defined $open && $rest eq '' && $open =~ m{/fd/\d+\z} && ($text eq '' || $flags & 0x400);
  my ($f, $name, $is_closed) = place_of($to_folder, $to_at);
  if ($f && may_make($f, $is_closed) && !is_only_its_own($f, $name)) {
    return syscall($n{linkat}, -100, $open, -100, "$f->{real}/$name", 0x400) == 0 ? 0 : $! + 0;
  }
  return if !$has_own || $f && $f->{git};
  my @s = stat $open or return;
  # By its name it is found like any other. One that was made without a name isn't known by those it has got since.
  my $path = $s[3] ? path_through($open) : undef;
  return put_link(0, $path, $to_folder, $to_at) if defined $path;
  # A folder that the command has just made is found by its name in the real one.
  for (1 .. 64) { read_changes() or last }
  my ($target, $is_over_own);
  if ($f) { ($target, $is_over_own) = entry_in($f, $name, 1) }
  else {
    my ($above, $to_name) = path_at($to_folder, $to_at) or return;
    $target = entry_at($above, $to_name, open_in($view, $above) // return, 1);
  }
  return unless defined $target;
  if (syscall($n{linkat}, -100, $open, -100, $target, 0x400) != 0) {
    # 18: one that the command has not from "make_nameless".
    return $! + 0 if $! != 18;
    $path = ($s[3] ? find_name(@s) : undef) // return;
    my $done = put_link(0, \$path, $to_folder, $to_at);
    return $done if defined $done;
    # What stays in its folder is left to the kernel, which only does it for a name.
    my ($here, $its, $there, $to_name) = (path_at(0, \$path), path_at($to_folder, $to_at));
    my ($in, $to_in) = map { open_in($view, $_) // return } $here, $there // return;
    return syscall($n{linkat}, $in, $its, $to_in, $to_name, 0) == 0 ? 0 : $! + 0;
  }
  if ($f) { delete $f->{carried}{$name}; renew($f, $name, $is_over_own) }
  return 0;
}
# For an open file whose own name is gone, as after it was moved: another one that it has in the folders of the command.
sub find_name {
  my ($disk, $number) = @_;
  my @all = values %apart_from;
  # Nearly always it is right where something was moved to, and not anywhere among all files of a large project. A link that is there by
  # now is not followed.
  my @in = grep { (readlink($_->[0] // '') // '') eq "$host/real$_->[1]" } map { [scalar real_at($_), $_] } keys %moved_to;
  push @in, map { [@$_{'real', 'seen'}] } grep { my $f = $_; !grep { index($f->{seen}, "$_->{seen}/") == 0 } @all } @all;
  my %looked_through;
  while (my $next = shift @in) {
    my ($real, $seen) = @$next;
    next if $looked_through{$seen}++;
    opendir my $names, $real or next;
    while (defined(my $name = readdir $names)) {
      next if $name =~ /\A\.\.?\z/;
      my @s = lstat "$real/$name" or next;
      next if $s[0] != $disk;
      if (-d _) { push @in, ["$real/$name", "$seen/$name"] }
      elsif ($s[1] == $number) { return "$seen/$name" }
    }
  }
  return;
}
`;

/** The same for a helper in JavaScript, sub by sub. */
export const BUN_REST_IN_GIT = String.raw`
const restInGit = new Map(${JSON.stringify(NAMES.split(' '))}.flatMap((name) => (n[name] === undefined ? [] : [[n[name], name]])));
const actOnRest = (number, given) => {
  const name = restInGit.get(number);
  if (name === undefined) return;
  let isLink = name.startsWith("l");
  const own = isLink ? name.slice(1) : name;
  let [folder, at, ...more] = /at2?$/.test(own) ? given : [0xffffff9cn, ...given];
  const low = (i) => Number(more[i] & 0xffffffffn);
  const open = /^f(?:chmod|chown|\w+xattr)$/.test(own) ? at : undefined;
  if (open !== undefined) { at = pathOfOpen(open); if (at === undefined) return; }
  const what = own.replace(/^f/, "").replace(/at2?$/, "");
  if (what === "bind") return nameSocketThere(given[0], given[1], Number(given[2] & 0xffffffffn));
  if (what === "mknod") return makeOther(folder, at, low(0), low(1));
  if (what === "access") return isWritable(folder, at, low(0));
  if (own === "fchownat" && low(2) & 0x100) isLink = true;
  if (what === "chmod") return change(folder, at, (path) => does("chmod", path, low(0) & 0o7777), false, open);
  if (what === "chown") return change(folder, at, (path, isOne) => does("fchownat", -100, path, low(0), low(1), isOne ? 0x100 : 0), isLink, open);
  if (what === "truncate") return change(folder, at, (path) => does("truncate", path, Number(BigInt.asIntN(64, more[0]))));
  if (what.startsWith("utime")) {
    let times = 0;
    if (more[0]) {
      const text = memory(more[0], what === "utime" ? 16 : 32);
      if (!text) return 14;
      const moment = (i) => text.readBigInt64LE(8 * i);
      times = new BigInt64Array(what === "utime" ? [moment(0), 0n, moment(1), 0n] : [moment(0), moment(1) * 1000n, moment(2), moment(3) * 1000n]);
    }
    return change(folder, at, (path) => does("utimensat", -100, path, times, 0));
  }
  const attribute = textAt(more[0]);
  if (attribute === null) return 14;
  if (what === "removexattr") return change(folder, at, (path, isOne) => does(isOne ? "lremovexattr" : what, path, attribute), isLink, open);
  const size = Number(more[2]);
  // 7: too long.
  if (size > 65536) return 7;
  const value = size ? memory(more[1], size) : Buffer.alloc(1);
  return value ? change(folder, at, (path, isOne) => does(isOne ? "lsetxattr" : what, path, attribute, value, size, low(3)), isLink, open) : 14;
};
// The path of something that the program has open, for textAt.
const pathOfOpen = (open) => { const path = readlink("/proc/" + asker + "/fd/" + (open & 0xffffffffn)); return path?.startsWith("/") ? path : undefined; };
const isSameFile = (one, other) => { const [s, t] = [stat(one), stat(other)]; return Boolean(s && t && isSame(s, t)); };
const mayMake = (f, isClosed) => Boolean(f.isGit) && !isClosed && f.trees === undefined && !(f.inTrees && isShut(f));
// A pipe, a socket or an empty file.
const makeOther = (folder, at, mode, device) => {
  const found = placeOf(folder, at);
  if (!found || !mayMake(found[0], found[2]) || isOnlyItsOwn(found[0], found[1])) return;
  return withItsUmask(() => (does("mknodat", -100, found[0].real + "/" + found[1], mode, device) ? 0 : error));
};
const withItsUmask = (act) => {
  const was = call("umask", umaskOf());
  const result = act();
  call("umask", was);
  return result;
};
const nameSocketThere = (number, at, length) => {
  const address = length < 4 || length > 110 ? null : memory(at, length);
  // A name that isn't in any folder begins with a zero.
  if (address?.readUInt16LE(0) !== 1 || !address[2]) return;
  const end = address.indexOf(0, 2);
  const found = placeOf(0xffffff9cn, address.toString("latin1", 2, end < 0 ? length : end));
  if (!found || !mayMake(found[0], found[2])) return;
  const text = Buffer.from("\x01\0" + found[0].real + "/" + found[1] + "\0", "latin1");
  if (text.length > 110) return;
  // The same socket as the command has it.
  let whose = call("pidfd_open", asker, 0x80);
  if (whose < 0) whose = call("pidfd_open", Number(/^Tgid:\s*(\d+)/m.exec(readText("/proc/" + asker + "/status") ?? "")?.[1] ?? 0), 0);
  if (whose < 0) return;
  opened.push(whose);
  const socket = call("pidfd_getfd", whose, Number(number & 0xffffffffn), 0);
  if (socket < 0) return;
  opened.push(socket);
  return withItsUmask(() => (does("bind", socket, text, text.length) ? 0 : error));
};
// A folder by its own path, and not by that of something in it.
const openFolder = (given, at) => {
  const path = wayAt(at, true);
  if (path === null) return -1;
  const folder = Number(BigInt.asIntN(32, given));
  const start = path.startsWith("/") ? "" : readlink("/proc/" + asker + (folder === -100 ? "/cwd" : "/fd/" + folder));
  return start === null ? -1 : openIn(view, start + "/" + path);
};
// The same for a Git folder.
const gitAt = (given, at) => {
  const open = openFolder(given, at);
  const s = open < 0 ? null : stat("/proc/self/fd/" + open);
  const f = s ? known.get(folderKey(s)) : undefined;
  return f?.isGit && !f.isFree && !f.isCopy && mayMake(f, false) && isAtHome() ? f : undefined;
};
const isWritable = (folder, at, mode) => {
  const git = gitAt(folder, at);
  const found = git ? undefined : placeOf(folder, at, false, 1);
  if (!git && !(found && mayMake(found[0], found[2]))) return;
  return does("faccessat", -100, git ? git.real : found[0].real + "/" + found[1], mode & 7) ? 0 : error;
};
// The real folder where the command has its own one, or has something of its own around it. The folders in there are mounts of their
// own for the command, and only what is made in the real ones can get a name in each of them.
const realFolder = (folder, at) => {
  const open = openFolder(folder, at);
  const here = "/proc/self/fd/" + open;
  const s = open < 0 ? null : stat(here);
  if (!s || !hasOwn || !does("faccessat", -100, here, 3) || !isAtHome()) return;
  const f = known.get(folderKey(s));
  if (f) return f.isGit || f.isFree ? undefined : f.real;
  const seen = readlink(here);
  if (![...apartFrom.values()].some((own) => (seen + "/").startsWith(own.seen + "/"))) return;
  const real = realAt(seen);
  return real !== null && isSameFile(real, here) ? real : undefined;
};
// A file without a name in a folder, which nameNameless can give one.
const makeNameless = (id, folder, at, flags, mode) => {
  const real = gitAt(folder, at)?.real ?? realFolder(folder, at);
  if (real === undefined) return;
  const open = withItsUmask(() => call("openat", -100, real, (flags & ~n.nofollow) | 0x80000, mode));
  return open < 0 ? error : handOver(id, open, flags);
};
// Returns nothing if this is no open file.
const nameNameless = (folder, at, toFolder, toAt, flags) => {
  const text = textAt(at);
  const its = text === null || text !== "" && !(flags & 0x400) ? null : processLink(text !== "" ? text : flags & 0x1000 ? "/proc/self/fd/" + (folder & 0xffffffffn) : "");
  if (!its || its.rest !== "" || !/\/fd\/\d+$/.test(its.link)) return;
  const open = its.link;
  const found = placeOf(toFolder, toAt);
  if (found && mayMake(found[0], found[2]) && !isOnlyItsOwn(found[0], found[1])) return does("linkat", -100, open, -100, found[0].real + "/" + found[1], 0x400) ? 0 : error;
  const s = stat(open);
  if (!hasOwn || found?.[0].isGit || !s) return;
  // By its name it is found like any other. One that was made without a name isn't known by those it has got since.
  let path = s.links ? pathThrough(open) : undefined;
  if (path !== undefined) return putLink(0n, path, toFolder, toAt);
  // A folder that the command has just made is found by its name in the real one.
  for (let i = 0; i < 64 && readChanges(); i += 1);
  const to = found ? null : pathAt(toFolder, toAt);
  if (!found && (!to || (to.open = openIn(view, to.above)) < 0)) return;
  const target = found ? entryIn(found, 1) : entryAt(to, 1);
  if (!target) return;
  const isOverOwn = found && mark(found[0].at + "/" + found[1]) === false;
  if (!does("linkat", -100, open, -100, target, 0x400)) {
    // 18: one that the command has not from makeNameless.
    if (error !== 18) return error;
    path = s.links ? findName(s) : undefined;
    if (path === undefined) return;
    const done = putLink(0n, path, toFolder, toAt);
    if (done !== undefined) return done;
    // What stays in its folder is left to the kernel, which only does it for a name.
    const [from, there] = [pathAt(0n, path), pathAt(toFolder, toAt)];
    const [inside, toInside] = [from, there].map((place) => (place ? openIn(view, place.above) : -1));
    if (inside < 0 || toInside < 0) return;
    return does("linkat", inside, from.name, toInside, there.name, 0) ? 0 : error;
  }
  if (found) { found[0].carried.delete(found[1]); renew(found[0], found[1], isOverOwn); }
  return 0;
};
// For an open file whose own name is gone, as after it was moved: another one that it has in the folders of the command.
const findName = ({ disk, number }) => {
  const all = [...apartFrom.values()];
  // Nearly always it is right where something was moved to, and not anywhere among all files of a large project. A link that is there by
  // now is not followed.
  const within = [...movedTo].map((seen) => [realAt(seen), seen]).filter(([real, seen]) => real !== null && readlink(real) === host + "/real" + seen);
  within.push(...all.filter((f) => !all.some(({ seen }) => f.seen.startsWith(seen + "/"))).map((f) => [f.real, f.seen]));
  const lookedThrough = new Set();
  for (const [real, seen] of within) {
    if (lookedThrough.has(seen)) continue;
    lookedThrough.add(seen);
    for (const name of namesIn(real)) {
      const s = lstat(real + "/" + name);
      if (s?.disk !== disk) continue;
      if (s.isFolder) within.push([real + "/" + name, seen + "/" + name]);
      else if (s.number === number) return seen + "/" + name;
    }
  }
};
`;
