/**
 * How a helper beside a command brings a file to another disk, where it can't just get another name. The copy has all that the
 * file had: what is in it, with the holes that take no room, its group, who may use it, its attributes, and when it was read
 * and changed. The same as `copyFile` in `move-entry.ts`, but with the rights of the helper and without what Bun or Node have.
 *
 * Both take an open file and the path of a new one, and say whether that is written. Where the copy can't have the same group or
 * access list, fewer may use it, never more.
 */
const PERL_COPY = String.raw`
sub copy_whole {
  my ($in, $path, $mode) = @_;
  # Before it is read, which changes the first of its times.
  my $times = times_of('/proc/self/fd/' . fileno($in), 0) // return 0;
  sysopen(my $out, $path, 0301, 0600) or return 0;
  # Where both are parts of one disk, the two can share what is in them (FICLONE).
  ioctl($out, 0x40049409, fileno($in) + 0) || copy_parts($in, $out) or return 0;
  give_rest($in, $out, $mode);
  syscall($n{utimensat}, fileno $out, 0, $times, 0);
  return close $out;
}
sub copy_whole_link {
  my ($link, $from, $path) = @_;
  my $times = times_of($from, 0x100) // return 0;
  symlink $link, $path or return 0;
  syscall($n{utimensat}, -100, $path, $times, 0x100);
  return 1;
}
sub times_of {
  my ($path, $flags) = @_;
  my $about = "\0" x 256;
  # A buffer of its own, see "memory".
  substr($about, 0, 1) = "\0";
  return syscall($n{newfstatat}, -100, $path, $about, $flags) == 0 ? substr($about, 72, 32) : undef;
}
# Only the parts of a file that have something in them.
sub copy_parts {
  my ($in, $out) = @_;
  # 3 and 4: the next part with something in it, and its end. Not every disk can tell.
  my $can_tell = sysseek $in, 0, 4;
  my ($at, $end, $data) = (0);
  while (1) {
    if ($can_tell) {
      $at = sysseek($in, $at, 3) or last;
      $end = sysseek $in, $at, 4;
      sysseek $out, $at, 0;
    }
    sysseek $in, $at, 0;
    my $got = 1;
    while (!defined $end || $at < $end) {
      $got = sysread $in, $data, !defined $end || $end - $at > 1 << 20 ? 1 << 20 : $end - $at;
      return 0 unless defined $got;
      last unless $got;
      for (my $put = 0; $put < $got;) { $put += syswrite($out, $data, $got - $put, $put) // return 0 }
      $at += $got;
    }
    last unless $can_tell && $got;
  }
  return truncate $out, (stat $in)[7];
}
# $was: the permissions it had before it was opened for this. Nobody can read the attributes of what is closed.
sub give_rest {
  my ($in, $out, $was) = @_;
  my ($list, $names, @s) = ('system.posix_acl_access', "\0" x 65536, stat $in);
  substr($names, 0, 1) = "\0";
  my @made = stat $out;
  my $mode = ($was // $s[2]) & ($s[4] == $made[4] ? 07777 : 03777);
  my $has_group = $s[5] == $made[5] || chown -1, $s[5], $out;
  $mode = $mode & 0700 | $mode & 07 & $mode >> 3 unless $has_group;
  my $length = syscall($n{flistxattr}, fileno $in, $names, 65536);
  my $has_list;
  for my $name ($length > 0 ? split /\0/, substr $names, 0, $length : ()) {
    my $value = "\0" x 65536;
    substr($value, 0, 1) = "\0";
    my $size = syscall($n{fgetxattr}, fileno $in, $name, $value, 65536);
    my $is_list = $name eq $list;
    my $is_given = $size >= 0 && ($has_group || !$is_list) && syscall($n{fsetxattr}, fileno $out, $name, $value, $size, 0) == 0;
    $has_list ||= $is_list && $is_given;
    $mode &= 0700 if $is_list && !$is_given;
  }
  # The folder can have given it one, as to each new file.
  syscall($n{fremovexattr}, fileno $out, $list) unless $has_list;
  chmod $mode, $out;
}
`;

/** It is seldom needed, so it is only read then. */
export const PERL_COPY_WHEN_NEEDED = String.raw`
sub read_copying {
  return if defined &copy_whole;
  # What it uses has to be named here.
  my @in_use = (\%n);
  eval <<'END_OF_COPY' . '; 1' or print STDERR $@;
${PERL_COPY}
END_OF_COPY
}
sub copy_file { read_copying(); return copy_whole(@_) }
# The first one is where the link leads.
sub copy_link { read_copying(); return copy_whole_link(@_) }
# For a folder: when it was read and changed, and then all that its copy gets once everything is in it.
sub moments { read_copying(); return times_of($_[0], 0) }
sub copy_rights { my ($in, $out, $times, $mode) = @_; give_rest($in, $out, $mode); return syscall($n{utimensat}, fileno $out, 0, $times, 0) == 0 }
`;

/** The same for a helper in JavaScript, sub by sub. `s` is what `stat` has said of the first file, which is closed then. */
export const BUN_COPY = String.raw`
const copyFile = (input, s, path) => {
  const output = call("open", path, 0o301, 0o600);
  // Where both are parts of one disk, the two can share what is in them (FICLONE).
  const isDone = output >= 0 && (call("ioctl", output, 0x40049409, input) === 0 || copyParts(input, output));
  if (isDone) {
    giveRest(input, output, s);
    call("futimens", output, s.times);
  }
  call("close", input);
  return output >= 0 && does("close", output) && isDone;
};
const copyLink = (link, from, path) => {
  const s = lstat(from);
  if (!s || !does("symlink", link, path)) return false;
  call("utimensat", -100, path, s.times, 0x100);
  return true;
};
// Only the parts of a file that have something in them.
const copyParts = (input, output) => {
  const data = Buffer.allocUnsafe(1 << 20);
  // 3 and 4: the next part with something in it, and its end. Not every disk can tell.
  const canTell = call("lseek", input, 0, 4) >= 0;
  for (let at = 0, end = Infinity; ;) {
    if (canTell) {
      at = call("lseek", input, at, 3);
      if (at < 0) break;
      end = call("lseek", input, at, 4);
      call("lseek", output, at, 0);
    }
    call("lseek", input, at, 0);
    let got = 1;
    while (at < end && (got = call("read", input, data, Math.min(data.length, end - at))) > 0) {
      for (let put = 0; put < got;) {
        const count = call("write", output, data.subarray(put, got), got - put);
        if (count < 0) return false;
        put += count;
      }
      at += got;
    }
    if (got < 0) return false;
    if (!got || !canTell) break;
  }
  const s = stat("/proc/self/fd/" + input);
  return s !== null && does("ftruncate", output, s.size);
};
const giveRest = (input, output, s) => {
  const list = "system.posix_acl_access";
  const made = stat("/proc/self/fd/" + output);
  const hasGroup = made?.group === s.group || does("fchown", output, -1, s.group);
  let mode = hasGroup ? s.permissions & (made?.owner === s.owner ? 0o7777 : 0o3777) : (s.permissions & 0o700) | (s.permissions & 0o7 & (s.permissions >> 3));
  const [names, value] = [Buffer.alloc(65536), Buffer.alloc(65536)];
  const length = call("flistxattr", input, names, names.length);
  let hasList = false;
  for (const name of length > 0 ? names.toString("latin1", 0, length - 1).split("\0") : []) {
    const size = call("fgetxattr", input, name, value, value.length);
    const isList = name === list;
    const isGiven = size >= 0 && (hasGroup || !isList) && does("fsetxattr", output, name, value, size, 0);
    hasList ||= isList && isGiven;
    if (isList && !isGiven) mode &= 0o700;
  }
  // The folder can have given it one, as to each new file.
  if (!hasList) call("fremovexattr", output, list);
  call("fchmod", output, mode);
};
`;
