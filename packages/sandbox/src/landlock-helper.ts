import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { BUN_LANDLOCK, SHELL_WAITS } from './landlock-bun.ts';
import { BUN_START, PERL_ANSWERS } from './mount-helper.ts';
import { callsForLandlock } from './mounts.ts';

/**
 * The programs that run a command under Landlock and do for it what Landlock can't allow.
 *
 * Landlock gives a right for a folder with everything below it. So where a folder holds something closed, a command can use
 * the other things in it, but not make, delete or rename any there: Git can't commit, because its settings lie beside the
 * file it has to replace. The same goes for `/tmp`, where the things of other programs lie. A filter sends those calls to
 * a process outside of Landlock, which does them in the folders it is told to look after, and only these:
 *
 * - `held`: a folder of which some names are closed (`never`), whether there is something or not. `unread`: it can't be read
 *   as a whole either, so it is opened for the command when that wants to list it. `later`: a folder that is missing and will
 *   hold something closed. It can be made, and is `held` then.
 * - `shared`: a folder that belongs to nobody. What the commands of the session have made there is theirs, by the number
 *   and the time of birth of each thing, as `names` lists them. Everything else is closed.
 *
 * Every other call goes on as if nobody had looked, and Landlock decides. So nothing closed depends on this process.
 *
 * A right belongs to a file or folder, not to its name, and all of them are given before the command starts. So that the
 * command can use what it makes in a folder that is closed otherwise, there is a store (`pool`) of empty files and folders
 * that it has the rights to already. They get their name when it makes one. That goes only on one disk, so there is another
 * store in `/tmp`, for as long as the command runs (`brief`): nothing deletes it there with the session.
 *
 * Arguments: the numbers of the system calls, the filter, how many parts the list has, these parts, and the command. The
 * list has one line for each thing: its kind, a space, and a path.
 *
 * Three processes: the first waits for the command and ends as it does. The second one answers, for as long as anything the
 * command has started is still running: only a process above another may look into it. The third becomes the command.
 */
export const PERL_LANDLOCK = String.raw`
my ($numbers, $filter, $parts) = splice @ARGV, 0, 3;
my %n;
{ my @all = split /[=,]/, $numbers; while (@all) { my $name = shift @all; $n{$name} = 0 + shift @all } }
my ($itself, $rights, @rules, @held, @above, @pools, $shared, $names, $names_read, $names_number) = ('', (1 << 13) - 1);
for (split /\n/, join '', splice @ARGV, 0, $parts) {
  my ($kind, $value) = split / /, $_, 2;
  $value =~ s/\\(.)/$1 eq 'n' ? "\n" : $1/ge if index($value, '\\') >= 0;
  if ($kind eq 'never') { $held[-1]{never}{$value} = 1 }
  elsif ($kind eq 'later') { $held[-1]{never}{$value} = 2 }
  elsif ($kind eq 'unread') { $held[-1]{unread} = 1 }
  elsif ($kind eq 'held') { push @held, { path => $value, never => {} } }
  elsif ($kind eq 'shared') { push @held, $shared = { path => $value, never => {}, own => {} } }
  elsif ($kind eq 'above') { push @above, [$value, ''] }
  elsif ($kind eq 'instead') { $above[-1][1] = $value }
  elsif ($kind eq 'names') { $names = $value }
  elsif ($kind eq 'pool' || $kind eq 'brief') { push @pools, { path => $value, brief => $kind eq 'brief' } }
  elsif ($kind eq 'abi') { $rights |= 1 << 13 if $value >= 2; $rights |= 1 << 14 if $value >= 3 }
  elsif ($kind eq 'set') { my ($name, $text) = split /=/, $value, 2; $ENV{$name} = $text }
  elsif ($kind eq 'first') { $ENV{PATH} = defined $ENV{PATH} ? "$value:$ENV{PATH}" : $value }
  elsif ($kind eq 'tmpdir') { for ('TMPDIR', 'TEMP', 'TMP') { $ENV{$_} = $value if ($ENV{$_} // '') =~ m{\A(?:/tmp|/private/tmp|/var/tmp|)\z} } }
  else { push @rules, [$kind, $value] }
}
delete $ENV{BUN_BE_BUN};
delete $ENV{PERL_BADLANG};
# The command ends with GoodVibes, as it does with bubblewrap.
syscall($n{prctl}, 1, 9, 0, 0, 0);
become(-1) unless @held;

fill($_) for @pools;
if (defined $names) { shorten_names(); read_names() }
# HUP, INT, QUIT, USR1, USR2, TERM, CHLD.
my ($signals, $before) = (pack('Q', 0x14a07), "\0" x 8);
syscall($n{rt_sigprocmask}, 0, $signals, $before, 8);
pipe(my $done, my $tell_done) or failed('pipe');
my $first = $$;
my $answering = fork;
defined $answering or failed('fork');
wait_for_command() if $answering;
close $done;
# What the command starts belongs to this process when the one above it has ended.
syscall($n{prctl}, 36, 1, 0, 0, 0);
syscall($n{prctl}, 1, 10, 0, 0, 0);
exit 0 if getppid != $first;
socketpair(my $said, my $say, 1, 1, 0) or failed('socketpair');
my $second = $$;
my $command = fork;
defined $command or failed('fork');
if (!$command) {
  close $_ for $tell_done, $said;
  syscall($n{prctl}, 1, 9, 0, 0, 0);
  exit 126 if getppid != $second;
  become(fileno $say);
}
close $say;
# It must not end with the group of the command, and not keep its output or its folder in use.
setpgrp 0, 0;
chdir '/';
open STDIN, '<', '/dev/null';
open STDOUT, '>', '/dev/null';
open STDERR, '>', '/dev/null';
syswrite $tell_done, pack 'l', $command;
my ($listener, $calls, $asker, $request, %untold, %known, %above, %given, @opened) = (-1);
# Told when somebody opens a file that is just being cleared.
$SIG{IO} = 'IGNORE';
{
  my ($text, $control) = ("\0" x 65536, "\0" x 24);
  my $parts = pack 'P Q', $text, 65536;
  my $message = pack 'Q2 P Q P Q2', 0, 0, $parts, 1, $control, 24, 0;
  my $socket = fileno $said;
  my $got = syscall($n{recvmsg}, $socket, $message, 0x40000000);
  $listener = unpack 'x16 l', $control if $got > 0 && unpack('Q', $control) == 20;
  for my $name (split ' ', substr $text, 0, $got > 0 ? $got : 0) { delete $_->{all}{$name} for @pools }
  for my $pool (@pools) {
    for my $kind ('f', 'd', 'p') { @{$pool->{$kind}} = grep { $pool->{all}{$_} } @{$pool->{$kind}} }
    # Other commands of the session delete what this one has made from it, and the other way round.
    for (map { @$_ } @$pool{'f', 'd', 'r'}) { my ($id) = id_of("$pool->{path}/$_"); $given{$id} = [$pool, s/\Ar\d+-//r] if defined $id }
  }
  if ($listener >= 0 && open $calls, '+<&=', $listener) {
    # Answers without a detour over another processor. Newer kernels only.
    ioctl $calls, 0x40082104, 1;
    # A folder that is looked after stays open, so that no other one gets its number.
    my $most = pack 'Q2', 0, 0;
    syscall($n{prlimit64}, 0, 7, 0, $most);
    substr($most, 0, 8) = substr $most, 8;
    syscall($n{prlimit64}, 0, 7, $most, 0);
    look_after(open_exactly($_->{path}), $_) for @held;
    for (@above) { my @s = stat $_->[0]; $above{"$s[0] $s[1]"} = $_->[1] if @s }
    syswrite $said, 'x';
  }
  close $said;
}
my ($ended, $junk) = (syscall($n{signalfd4}, -1, $signals, 8, 0x80000), "\0" x 128);
my $poll = pack 'l s s l s s', $ended, 1, 0, $listener, 1, 0;
while (1) {
  my $count = syscall($n{ppoll}, $poll, 2, 0, 0, 0);
  next if $count <= 0;
  my (undef, undef, $signal, undef, undef, $asks) = unpack 'l s s l s s', $poll;
  if ($asks & 1) { answer(); syscall($n{close}, $_) for splice @opened }
  elsif ($asks) { $poll = pack 'l s s l s s', $ended, 1, 0, -1, 1, 0 }
  next unless $signal;
  syscall($n{read}, $ended, $junk, 128);
  # The first process is gone: whoever ended it wants the command to end.
  kill 9, $command if unpack('L', $junk) == 10 && $command;
  my $who;
  while (($who = waitpid -1, 1) > 0) {
    next if $who != $command;
    syswrite $tell_done, pack 'l', $? & 127 ? 128 + ($? & 127) : $? >> 8;
    close $tell_done;
    $command = 0;
  }
  next if $who >= 0;
  for (@pools) {
    rmdir $_ or unlink $_ for keys %{$_->{aside} || {}};
    if ($_->{brief} && defined $_->{disk}) { empty($_->{path}); rmdir $_->{brief} }
  }
  syscall($n{exit_group}, 0);
}

sub failed { print STDERR "goodvibes: the sandbox could not be set up: $_[0]: $!\n"; exit 126 }

sub wait_for_command {
  close $tell_done;
  my ($ended, $which, $number) = (syscall($n{signalfd4}, -1, $signals, 8, 0x80000), "\0" x 128);
  my ($poll, $command) = (pack('l s s l s s', $ended, 1, 0, fileno $done, 1, 0), 0);
  while (1) {
    next if syscall($n{ppoll}, $poll, 2, 0, 0, 0) <= 0;
    my (undef, undef, $signal, undef, undef, $has_said) = unpack 'l s s l s s', $poll;
    if ($has_said) {
      (sysread($done, $number, 4) || 0) == 4 or syscall($n{exit_group}, 126);
      syscall($n{exit_group}, unpack 'l', $number) if $command;
      $command = unpack 'l', $number;
    }
    if ($signal && syscall($n{read}, $ended, $which, 128) == 128) {
      # What the terminal sends to the whole group, the command gets by itself.
      my ($kind, undef, $from) = unpack 'L l l', $which;
      kill $kind, $command if $command && $kind != 17 && $from <= 0;
    }
  }
}

# Takes away all rights but the ones on the list, and becomes the command.
sub become {
  my ($say) = @_;
  my $which = pack 'Q', $rights;
  my $set = syscall($n{landlock_create_ruleset}, $which, 8, 0);
  $set >= 0 or failed('landlock');
  my %of = (
    # Run, write, read, and shorten a file. Make anything in a folder, and so on.
    ro => [0b1101, 0b101], rw => [$rights, 1 << 14 | 0b111], read => [0b100, 0b100], list => [0b1000, 0],
  );
  # What the command can run something from, and the folders that hold a file it can run.
  my (%has, %holds);
  for (@rules) {
    my ($kind, $path) = @$_;
    lstat $path or next;
    next if -l _;
    my $is_folder = -d _;
    allow($set, $path, $of{$kind}[$is_folder ? 0 : 1]) && $kind =~ /\Ar[ow]\z/ or next;
    $has{$path} = 1;
    $holds{$1} = 1 if !$is_folder && $path =~ m{\A(.*)/};
  }
  # Another command of the session may just be taking something.
  my @taken;
  for my $pool (@pools) {
    for (map { @$_ } @$pool{'f', 'd', 'p', 'r'}) { allow($set, "$pool->{path}/$_", $of{rw}[/\A(?:r\d+-)?d/ ? 0 : 1]) or push @taken, s/\Ar\d+-//r }
  }
  # What other commands have made since the list was. Everything that is closed is there by its name.
  for my $f ($say >= 0 ? @held : ()) {
    next if $f->{own};
    opendir my $all, $f->{path} or next;
    for (readdir $all) {
      my $path = "$f->{path}/$_";
      next if $f->{never}{$_} || $has{$path} || $_ eq '.' || $_ eq '..' || -l $path;
      my $is_folder = -d _;
      allow($set, $path, $of{rw}[$is_folder ? 0 : 1]) or next;
      $has{$path} = 1;
      $holds{$f->{path}} = 1 if !$is_folder;
    }
  }
  if ($shared) {
    read_names();
    my $own = $shared->{own};
    for (keys %$own) {
      my ($path, $was) = ("$shared->{path}/$_", $own->{$_});
      my $open = syscall($n{openat}, -100, $path, 0x280000 | $n{nofollow}, 0);
      next if $open < 0;
      my ($id, $mode) = id_of($open);
      my $kind = $mode & 0170000;
      $has{$path} = give($set, $open, $of{rw}[$kind == 0040000 ? 0 : 1]) if $id eq $was && $kind != 0120000;
      syscall($n{close}, $open);
    }
  }
  $ENV{PATH} = join ':', grep { is_of_use($_, \%has, \%holds) } split /:/, $ENV{PATH}, -1 if defined $ENV{PATH};
  syscall($n{prctl}, 38, 1, 0, 0, 0) == 0 or failed('prctl');
  my $listener = -1;
  if ($say >= 0) {
    my $code = pack 'H*', $filter;
    my $program = pack 'S x6 P', length($code) / 8, $code;
    for (44, 12, 8) { $listener = syscall($n{seccomp}, 1, $_, $program); last if $listener >= 0 }
    $listener >= 0 or failed('seccomp');
  }
  syscall($n{landlock_restrict_self}, $set, 0) == 0 or failed('landlock');
  syscall($n{close}, $set);
  if ($say >= 0) {
    # Hands it over with a message, because a container may not let a process take it.
    my ($text, $control) = (" @taken", pack 'Q l3 x4', 20, 1, 1, $listener);
    my $parts = pack 'P Q', $text, length $text;
    my $message = pack 'Q2 P Q P Q2', 0, 0, $parts, 1, $control, 24, 0;
    syscall($n{sendmsg}, $say, $message, 0) == length $text or failed('watching');
    open my $in, '<&=', $say;
    sysread($in, $text, 1) or $! = 0, failed('watching');
    syscall($n{rt_sigprocmask}, 2, $before, 0, 8);
  }
  exec { $ARGV[0] } @ARGV or print STDERR "goodvibes: $ARGV[0]: $!\n";
  exit 127;
}
sub allow {
  my ($set, $path, $which) = @_;
  my $open = syscall($n{openat}, -100, $path, 0x280000 | $n{nofollow}, 0);
  return 0 if $open < 0;
  my $is_given = give($set, $open, $which);
  syscall($n{close}, $open);
  return $is_given;
}
sub give {
  my ($set, $open, $which) = @_;
  my $rule = pack 'Q l', $which & $rights, $open;
  return syscall($n{landlock_add_rule}, $set, 1, $rule, 0) == 0;
}
# Whether a folder on PATH is of use to the command. A shell gives up at a program that it finds in a closed one, and doesn't
# go on to the next folder.
sub is_of_use {
  my ($folder, $has, $holds) = @_;
  return 1 if ord $folder != 47;
  my $open = syscall($n{openat}, -100, $folder, 0x280000, 0);
  return 1 if $open < 0;
  my $path = readlink("/proc/self/fd/$open") // '';
  syscall($n{close}, $open);
  return 1 if $holds->{$path};
  while ($path ne '') { return 1 if $has->{$path}; $path =~ s{/[^/]*\z}{} }
  return 0;
}

# Makes what is missing in a store. Each thing in it has a name that is never used again.
sub fill {
  my ($pool) = @_;
  my ($path, $made) = ($pool->{path}, 0);
  # Files, folders, pipes, and what is not to be used right now. All that is there when the command starts.
  @$pool{'f', 'd', 'p', 'r', 'all'} = ([], [], [], [], {});
  mkdir $path, 0700;
  my @s = lstat $path;
  # Anybody can make one in /tmp.
  return unless @s && -d _ && $s[4] == $> && !($s[2] & 077);
  if ($pool->{brief}) {
    # One for this command alone, beside those of others that still run.
    opendir my $others, $path or return;
    for (readdir $others) { empty("$path/$_") if /\A(\d+)-\d+\z/ && is_over($1) }
    $pool->{brief} = $path;
    $pool->{path} = "$path/$$-" . time;
    # The last one of them may just be taking the folder away.
    mkdir $pool->{path}, 0700 or mkdir $path, 0700 and mkdir $pool->{path}, 0700 or return;
    $path = $pool->{path};
  }
  $pool->{disk} = $s[0];
  # Commands that start at once have the same things in their lists, and take the oldest first. So each can use what the
  # other one makes.
  open my $lock, '<', $path and flock $lock, 2;
  opendir my $all, $path or return;
  my ($new, %age) = (time);
  for (readdir $all) {
    my ($closed, $by, $kind, $time, $number) = /\A(r(\d+)-)?([fdp])(\d+)-(\d+)/ or next;
    if ($closed && is_over($by)) { rmdir "$path/$_" or unlink "$path/$_"; next }
    if ($closed) { push @{$pool->{r}}, $_ } else { push @{$pool->{$kind}}, $_ }
    $age{$_} = $time * 1000 + $number;
    $new = $time + 1 if $time >= $new;
  }
  for (['f', 128], ['d', 32], ['p', 4]) {
    my ($kind, $count) = @$_;
    @{$pool->{$kind}} = sort { $age{$a} <=> $age{$b} } @{$pool->{$kind}};
    $count = 0 if @{$pool->{$kind}} + grep({ /-$kind/ } @{$pool->{r}}) > $count / 2;
    while (@{$pool->{$kind}} < $count) {
      my $name = $kind . $new . '-' . ++$made . "-$$";
      if ($kind eq 'd') { mkdir "$path/$name", 0700 or last }
      else {
        my $file = "$path/$name";
        syscall($n{mknodat}, -100, $file, $kind eq 'f' ? 0100600 : 0010600, 0) == 0 or last;
      }
      push @{$pool->{$kind}}, $name;
    }
  }
  $pool->{all} = { map { (s/\Ar\d+-//r => 1) } map { @$_ } @$pool{'f', 'd', 'p', 'r'} };
}

sub empty {
  my ($path) = @_;
  opendir my $all, $path or return;
  for (readdir $all) { rmdir "$path/$_" or unlink "$path/$_" if /\A[fdpr]\d/ }
  rmdir $path;
}
sub is_over { return !kill(0, $_[0]) && $! == 3 }

# The number of a thing and when it was made, so that nothing made later is taken for it. For a path or something open.
sub id_of {
  my ($at) = @_;
  my $all = "\0" x 256;
  my $is_open = $at =~ /\A\d+\z/;
  return if syscall($n{statx}, $is_open ? $at + 0 : -100, $is_open ? $itself : $at, 0x1100, 0x901, $all) != 0;
  my ($mode, $number, $second, $part) = unpack 'x28 S x2 Q x40 q L', $all;
  return ("$number.$second.$part", $mode);
}
# What belongs to the session. Each command adds to the list.
sub open_names {
  while (open my $list, '+>>', $names) {
    flock $list, 2;
    # Another command may have written it anew.
    return $list if ((stat $list)[1] // 0) == ((stat $names)[1] // 1);
  }
  return;
}
sub shorten_names {
  return if (-s $names || 0) < 1 << 16;
  my $list = open_names() or return;
  seek $list, 0, 0;
  my @lines = <$list>;
  # What another command is just about to make isn't there yet.
  my $sure = @lines - 100;
  open my $out, '>', "$names.next" or return;
  for (@lines) {
    chomp;
    my ($id, $name) = split / /, $_, 2;
    $name =~ s/\\(.)/$1 eq 'n' ? "\n" : $1/ge;
    print $out "$_\n" if $sure-- <= 0 || (id_of("$shared->{path}/$name") // '') eq $id;
  }
  close $out and rename "$names.next", $names;
}
sub read_names {
  open my $in, '<', $names or return;
  my $number = (stat $in)[1];
  my $size = -s _;
  if (($names_number // 0) != $number) { ($names_number, $names_read) = ($number, 0) }
  return if $size <= $names_read;
  seek $in, $names_read, 0;
  while (<$in>) {
    last unless s/\n\z//;
    $names_read = tell $in;
    my ($id, $name) = split / /, $_, 2;
    $name =~ s/\\(.)/$1 eq 'n' ? "\n" : $1/ge if index($name, '\\') >= 0;
    $shared->{own}{$name} = $id;
  }
}
sub claim {
  my ($f, $name, $id) = @_;
  return 1 unless $f->{own};
  (my $text = $name) =~ s/([\\\n])/$1 eq "\n" ? '\\n' : '\\\\'/ge;
  my $list = open_names();
  $list && syswrite $list, "$id $text\n" or return 0;
  $f->{own}{$name} = $id;
  return 1;
}

# Opens a path only to refer to it, and not if there is a link in it.
sub open_exactly {
  my ($path) = @_;
  my $how = pack 'Q3', 0x280000, 0, 4;
  return syscall($n{openat2}, -100, $path, $how, 24);
}
sub look_after {
  my ($open, $f) = @_;
  return if $open < 0;
  my @s = stat "/proc/self/fd/$open";
  $f->{open} = $open;
  $known{"$s[0] $s[1]"} = $f;
}

${PERL_ANSWERS}
# The folder that a path of the command lies in, if it is one to look after, with the name in it and a path to it that
# stays the same whatever is renamed meanwhile. The last value says that the name is closed.
sub place_of {
  my ($folder, $at) = @_;
  my $path = path_at($at);
  return defined $path ? place_in($folder, $path) : ();
}
sub path_at { my $text = memory($_[0], 4096); return defined $text ? substr $text, 0, index $text, "\0" : undef }
# The path to the folder, as this process can follow it, and the name.
sub cut {
  my ($folder, $path) = @_;
  $path =~ s{/+\z}{} if substr($path, -1) eq '/';
  my $cut = rindex $path, '/';
  my $name = substr $path, $cut + 1;
  return if $name eq '' || $name eq '.' || $name eq '..';
  return (as_seen($folder, substr $path, 0, $cut + 1), $name);
}
sub as_seen {
  my ($folder, $path) = @_;
  if (ord $path == 47) {
    # What it calls itself there is not this process.
    if (index($path, '/proc/') == 0) { $path =~ s{\A/proc/(?:thread-)?self(?=/|\z)}{/proc/$asker} }
    elsif (index($path, '/dev/fd') == 0) { $path =~ s{\A/dev/fd(?=/|\z)}{/proc/$asker/fd} }
    return "/proc/$asker/root$path";
  }
  $folder = unpack 'l', pack('L', $folder & 0xffffffff);
  return $folder == -100 ? "/proc/$asker/cwd/$path" : "/proc/$asker/fd/$folder/$path";
}
sub place_in {
  my ($above, $name) = cut(@_) or return;
  my @s = stat $above or return;
  my $f = $known{"$s[0] $s[1]"} or return;
  my $dir = syscall($n{openat}, -100, $above, 0x280000, 0);
  return if $dir < 0;
  push @opened, $dir;
  $dir = "/proc/self/fd/$dir";
  @s = stat $dir or return;
  return if ($known{"$s[0] $s[1]"} // 0) != $f;
  return ($f, $name, $dir, $f->{never}{$name});
}
sub allowed { my ($f, $name, $dir, $is_closed) = place_of(@_); return $f && !$is_closed ? ($f, $name, $dir) : () }

# The same for a folder that the command has all rights to: one on the list, or anywhere in one.
my $writable;
sub in_writable {
  my ($folder, $at) = @_;
  my $path = path_at($at);
  my ($above, $name) = defined $path ? cut($folder, $path) : ();
  return unless defined $above;
  my $dir = syscall($n{openat}, -100, $above, 0x280000, 0);
  return if $dir < 0;
  push @opened, $dir;
  $dir = "/proc/self/fd/$dir";
  return may_write($dir) ? ($name, $dir) : ();
}
sub may_write {
  my ($dir) = @_;
  if (!$writable) {
    $writable = {};
    for (@rules) { my @s = $_->[0] eq 'rw' ? lstat $_->[1] : (); $writable->{"$s[0] $s[1]"} = 1 if @s && -d _ }
  }
  my $last = '';
  while (my @s = stat $dir) {
    my $id = "$s[0] $s[1]";
    return 1 if $writable->{$id};
    return 0 if $id eq $last;
    ($dir, $last) = ("$dir/..", $id);
  }
  return 0;
}

# Whether something may be changed (1) or not (0). Nothing, if there is nothing.
sub is_own {
  my ($f, $name, $dir) = @_;
  return lstat "$dir/$name" ? 1 : undef unless $f->{own};
  my ($id) = id_of("$dir/$name");
  return undef unless defined $id;
  # Another command of the session may have made it.
  read_names() if ($f->{own}{$name} // '') ne $id;
  return ($f->{own}{$name} // '') eq $id ? 1 : 0;
}

# Gives something from the store its name. 17 if there is one of that name, and nothing if there is nothing to take.
sub take {
  my ($kind, $mode, $f, $name, $dir, $use) = @_;
  my $tries = 0;
  my @s = stat $dir;
  # What is made in such a folder belongs to its group.
  return if $s[2] & 02000;
  for my $pool (@pools) {
    next if !defined $pool->{disk} || $pool->{disk} != $s[0] || $f->{other}{$pool->{path}};
    while (@{$pool->{$kind}} || look_again($pool, $kind)) {
      my $from = $pool->{$kind}[0];
      my $path = "$pool->{path}/$from";
      my ($id) = id_of($path);
      # Another command of the session has taken it.
      if (!defined $id) { shift @{$pool->{$kind}}; next }
      my $used = $use ? $use->($path) : 0;
      next if $used == 2;
      return $used if $used;
      chmod $mode, $path;
      utime undef, undef, $path;
      claim($f, $name, $id) or return 5;
      my $error = rename_with($path, "$dir/$name", 1);
      # Another disk after all.
      if ($error == 18) { $f->{other}{$pool->{path}} = 1; last }
      # It is back by now, or the folder is gone.
      next if $error == 2 && (!defined id_of($path) || ++$tries < 20);
      if (!$error) { shift @{$pool->{$kind}}; $given{$id} = [$pool, $from] }
      return $error;
    }
  }
  return;
}

# Only what was there before the command started can have rights. So what it deletes goes back to the store. A file gets a
# second name there before it loses its first one, and is used again as soon as nothing has it open.
sub put_aside {
  my ($path) = @_;
  my ($pool, $was) = @{$given{(id_of($path))[0] // ''} or return};
  my @s = lstat $path;
  return unless -f _ && $s[3] == 1;
  my $aside = "$pool->{path}/r$$-$was";
  return link($path, $aside) ? [$aside, $pool, $was] : undef;
}
sub use_again {
  my ($path, $pool, $was) = @_;
  delete $pool->{aside}{$path};
  chmod 0600, $path;
  if (is_plain($path) && open my $file, '+<', $path) {
    # Refused if it is open anywhere else.
    my $is_free = (stat $file)[3] == 1 && syscall($n{fcntl}, fileno $file, 1024, 1) == 0;
    if (!$is_free && ($! == 0 || $! == 11)) { $pool->{aside}{$path} = $was; return }
    return if $is_free && truncate($file, 0) && rename $path, "$pool->{path}/$was";
  }
  unlink $path;
}
# When a file is gone: also one that was still open before, so that it doesn't take up room for longer than needed.
sub after {
  my ($error, $path, $pool, $was) = @_;
  return unless $path;
  if ($error) { unlink $path; return }
  my ($other) = grep { $pool->{aside}{$_} =~ /\Af/ } keys %{$pool->{aside}};
  use_again($path, $pool, $was);
  use_again($other, $pool, $pool->{aside}{$other}) if $other;
}
# Rights and notes that a program has given it would stay with it.
sub is_plain {
  my $names = "\0" x 256;
  my $length = syscall($n{llistxattr}, $_[0], $names, 256);
  return $length <= 0 ? $length == 0 || $! == 95 : substr($names, 0, $length) eq "security.selinux\0";
}
# A folder waits there until the store is empty, and closed: whoever is still in it can't make anything in it, as in a
# deleted one.
sub remove_folder {
  my ($path) = @_;
  my ($pool, $was) = @{$given{(id_of($path))[0] // ''} or return};
  my $mode = (lstat $path)[2] & 07777;
  my $aside = "$pool->{path}/r$$-$was";
  my $has_some = has_some($path);
  return $has_some ? 39 : undef unless defined $has_some && !$has_some;
  my $error = rename_with($path, $aside, 1);
  return $error if $error;
  chmod 0500, $aside;
  if (has_some($aside)) {
    chmod $mode, $aside;
    return 39 unless rename_with($aside, $path, 1);
  }
  $pool->{aside}{$aside} = $was;
  return 0;
}
sub has_some { opendir my $all, $_[0] or return; return 2 < (() = readdir $all) ? 1 : 0 }

# When the store is empty: what has come back to it, also from other commands of the session.
sub look_again {
  my ($pool, $kind) = @_;
  opendir my $all, $pool->{path} or return;
  my @aside = grep { /\Ar\d+-($kind.+)\z/ && $pool->{all}{$1} } readdir $all;
  my $used = @aside && $kind eq 'd' ? open_folders("$pool->{path}/") : {};
  for (@aside) {
    my $was = s/\Ar\d+-//r;
    my $mine = "$pool->{path}/r$$-$was";
    # Another command may be doing the same.
    rename "$pool->{path}/$_", $mine or next;
    if ($kind eq 'f') { use_again($mine, $pool, $was) }
    elsif ($used->{$was}) { $pool->{aside}{$mine} = $was }
    else { rmdir $mine if !is_plain($mine) || !chmod(0700, $mine) || !rename $mine, "$pool->{path}/$was" }
  }
  rewinddir $all;
  return @{$pool->{$kind}} = grep { $pool->{all}{$_} && substr($_, 0, 1) eq $kind } readdir $all;
}
# The closed folders of the store that a program is in or has open.
sub open_folders {
  my ($path) = @_;
  my %used;
  opendir my $all, '/proc' or return {};
  for my $process (grep { /\A\d+\z/ } readdir $all) {
    opendir my $open, "/proc/$process/fd" or next;
    for ('cwd', map { "fd/$_" } readdir $open) {
      my $to = readlink("/proc/$process/$_") // '';
      $used{$1} = 1 if index($to, $path) == 0 && $to =~ /r\d+-(d.+)\z/;
    }
  }
  return \%used;
}

# Landlock can only let a folder be listed together with all that lies in it. So a folder that holds something closed is
# opened here, and also the ones above it: Bun wants to see all of them.
sub open_folder {
  my ($id, $folder, $at, $flags) = @_;
  my $path = path_at($at);
  return unless defined $path && $path ne '';
  $path = as_seen($folder, $path);
  my $instead = instead_of($path);
  return unless defined $instead;
  my $open = syscall($n{openat}, -100, $path, 0x280000 | $flags & $n{nofollow}, 0);
  return if $open < 0;
  push @opened, $open;
  $instead = instead_of("/proc/self/fd/$open");
  return unless defined $instead;
  $path = $instead eq '' ? "/proc/self/fd/$open" : $instead;
  $open = syscall($n{openat}, -100, $path, $flags & ~$n{nofollow} | 0x80000, 0);
  return $! + 0 if $open < 0;
  my $value = hand_over($id, $open, $flags);
  return defined $value ? (0, $value) : ();
}
# For a folder that is opened here: which one takes its place, or '' for none.
sub instead_of {
  my @s = stat $_[0] or return;
  my $which = "$s[0] $s[1]";
  return $above{$which} // ($known{$which} && $known{$which}{unread} ? '' : undef);
}

sub make_file {
  my ($id, $folder, $at, $flags, $mode) = @_;
  return if $flags & 010000000;
  if (!($flags & (0103 | 020000000))) { return $flags & $n{directory} ? open_folder($id, $folder, $at, $flags) : () }
  if ($flags & 020000000) {
    # A file without a name can't be made here. Told that the disk can't do that, programs make one with a name.
    my $path = path_at($at);
    my ($f) = defined $path ? place_in($folder, "$path/name") : ();
    return $f ? 95 : undef;
  }
  my ($f, $name, $dir) = allowed($folder, $at) or return;
  my $path = "$dir/$name";
  $mode = ($mode || 0) + 0;
  for (1 .. 5) {
    my ($open, $error, $is_new) = (-1, 0, 0);
    if (lstat $path) {
      return 17 if ($flags & 0300) == 0300;
      return unless -f _ && is_own($f, $name, $dir);
      $open = syscall($n{openat}, -100, $path, $flags & ~0100 | $n{nofollow} | 0x80000, 0);
      $error = $! + 0;
    } elsif (!($flags & 0100)) {
      return 2;
    } else {
      my $umask = umask_of();
      $is_new = 1;
      # Where everything can be read, the command needs no more than what it gets here.
      $error = $f->{own} || $f->{unread} ? take('f', $mode & 07777 & ~$umask, $f, $name, $dir, sub {
        syscall($n{close}, $open) if $open >= 0;
        $open = syscall($n{openat}, -100, $_[0], $flags & ~0300 | $n{nofollow} | 0x80000, 0);
        return $open < 0 ? $! + 0 : 0;
      }) : undef;
      if (!defined $error) {
        my $was = umask $umask;
        $open = syscall($n{openat}, -100, $path, $flags | 0200 | $n{nofollow} | 0x80000, $mode);
        $error = $open < 0 ? $! + 0 : 0;
        umask $was;
        claim($f, $name, id_of($open)) if !$error && $f->{own};
      } elsif ($error && $open >= 0) {
        syscall($n{close}, $open);
        $open = -1;
      }
      next if $error == 17;
    }
    return $error if $open < 0;
    my $value = hand_over($id, $open, $flags);
    return (0, $value) if defined $value;
    # The program has ended meanwhile, or asks again. Its lock would stay for good.
    unlink $path if $is_new;
    return;
  }
  return 17;
}

sub make_folder {
  my ($folder, $at, $mode) = @_;
  my ($f, $name, $dir, $is_closed) = place_of($folder, $at) or return;
  return if ($is_closed || 0) == 1;
  my ($path, $umask, $error, $next) = ("$dir/$name", umask_of());
  return 17 if lstat $path;
  if ($is_closed) { ($next) = grep { $_->{path} eq "$f->{path}/$name" } @held; return unless $next }
  else { $error = take('d', $mode & 07777 & ~$umask, $f, $name, $dir) }
  return $error if defined $error;
  my $was = umask $umask;
  my $made = mkdir $path, $mode & 07777;
  $error = $! + 0;
  umask $was;
  return $error unless $made;
  # The command has no rights there, so what it makes in it is made here too.
  my $open = open_exactly_in($dir, $name);
  return 0 if $open < 0;
  claim($f, $name, id_of($open)) if $f->{own};
  look_after($open, $next || { never => {}, unread => $f->{unread} || $f->{own} });
  return 0;
}
sub open_exactly_in {
  my ($dir, $name) = @_;
  my $how = pack 'Q3', 0x280000 | $n{nofollow}, 0, 4;
  return $dir =~ /(\d+)\z/ ? syscall($n{openat2}, $1 + 0, $name, $how, 24) : -1;
}

sub remove {
  my ($folder, $at, $flags) = @_;
  my ($f, $name, $dir) = allowed($folder, $at) or return;
  my $is_own = is_own($f, $name, $dir);
  return 2 unless defined $is_own;
  return unless $is_own;
  my $path = "$dir/$name";
  my @s = lstat $path;
  if ($flags & 0x200) {
    my $error = remove_folder($path);
    return $error if defined $error;
    rmdir $path or return $! + 0;
  } else {
    my $aside = put_aside($path);
    my $error = unlink($path) ? 0 : $! + 0;
    after($error, @{$aside || []});
    return $error;
  }
  my $gone = @s && ($flags & 0x200) ? delete $known{"$s[0] $s[1]"} : undef;
  syscall($n{close}, $gone->{open}) if $gone;
  return 0;
}

sub move {
  my ($folder, $at, $to_folder, $to_at, $flags) = @_;
  my ($f, $from, $dir, $is_closed) = place_of($folder, $at);
  my ($g, $to, $to_dir, $is_closed_to) = place_of($to_folder, $to_at);
  return if $is_closed || $is_closed_to || !$f && !$g;
  if (!$f || !$g) {
    # The rights of a folder stay behind when something leaves it. Told that it is another disk, programs copy.
    return 18 if ($f || $g)->{own} || $flags & 2 || $g && $g->{unread};
    if ($f) {
      ($to, $to_dir) = in_writable($to_folder, $to_at) or return 18;
      $g = {};
    } else {
      ($from, $dir) = in_writable($folder, $at) or return 18;
      return 18 if -d "$dir/$from";
      $f = {};
    }
  }
  my ($is_own, $is_own_to) = (is_own($f, $from, $dir), is_own($g, $to, $to_dir));
  return 2 unless defined $is_own;
  return if !$is_own || defined $is_own_to && !$is_own_to;
  my ($path, $path_to) = ("$dir/$from", "$to_dir/$to");
  claim($g, $to, id_of($path)) or return 5 if $g->{own};
  claim($f, $from, id_of($path_to)) or return 5 if $f->{own} && $flags & 2 && $is_own_to;
  my $aside = $is_own_to && !$flags ? put_aside($path_to) : undef;
  my $error = rename_with($path, $path_to, $flags & 0xffffffff);
  after($error, @{$aside || []});
  return $error;
}

sub act_more {
  my ($number, @given) = @_;
  my $here = 0xffffff9c;
  return make_link(@given) if $number == $n{linkat};
  return make_link($here, $given[0], $here, $given[1], 0) if defined $n{link} && $number == $n{link};
  return make_pointer(@given) if $number == $n{symlinkat};
  return make_pointer($given[0], $here, $given[1]) if defined $n{symlink} && $number == $n{symlink};
  return make_node(@given) if $number == $n{mknodat};
  return make_node($here, @given) if defined $n{mknod} && $number == $n{mknod};
  return at_socket($number == $n{bind}, @given) if $number == $n{bind} || $number == $n{connect};
  return;
}

sub make_link {
  my ($folder, $at, $to_folder, $to_at, $flags) = @_;
  my ($f, $from, $dir, $is_closed) = place_of($folder, $at);
  my ($g, $to, $to_dir, $is_closed_to) = place_of($to_folder, $to_at);
  return if $is_closed || $is_closed_to || !$f && !$g;
  return 18 unless $f && $g;
  my ($path, $path_to) = ("$dir/$from", "$to_dir/$to");
  my $is_own = is_own($f, $from, $dir);
  return 2 unless defined $is_own;
  return if !$is_own || $flags & 0x400 && -l $path;
  return 17 if lstat $path_to;
  claim($g, $to, id_of($path)) or return 5;
  return link($path, $path_to) ? 0 : $! + 0;
}

sub make_pointer {
  my ($text_at, $folder, $at) = @_;
  my ($f, $name, $dir) = allowed($folder, $at) or return;
  my $text = path_at($text_at);
  return unless defined $text;
  my $path = "$dir/$name";
  symlink $text, $path or return $! + 0;
  claim($f, $name, id_of($path)) if $f->{own};
  return 0;
}

sub make_node {
  my ($folder, $at, $mode) = @_;
  my $kind = $mode & 0170000;
  my $letter = $kind == 0010000 ? 'p' : $kind == 0 || $kind == 0100000 ? 'f' : return;
  my ($f, $name, $dir) = allowed($folder, $at) or return;
  my $path = "$dir/$name";
  return 17 if lstat $path;
  $mode &= 07777 & ~umask_of();
  my $error = take($letter, $mode, $f, $name, $dir);
  return $error if defined $error;
  $error = syscall($n{mknodat}, -100, $path, $kind | $mode, 0) == 0 ? 0 : $! + 0;
  claim($f, $name, id_of($path)) if !$error && $f->{own};
  return $error;
}

# A socket with a name. Landlock doesn't look at who talks to one, so what others have in a shared folder is closed here.
sub at_socket {
  my ($is_bind, $number, $at, $length) = @_;
  $length &= 0xffffffff;
  return if $length < 3 || $length > 110;
  my $address = memory($at, $length);
  return unless defined $address && unpack('S', $address) == 1;
  my $path = unpack 'Z*', substr $address, 2;
  return if $path eq '';
  if (!$is_bind) {
    return unless $shared;
    my $start = ord $path == 47 ? "/proc/$asker/root" : "/proc/$asker/cwd/";
    my $where = "$start$path";
    my $open = syscall($n{openat}, -100, $where, 0x280000, 0);
    return if $open < 0;
    push @opened, $open;
    my $real = readlink "/proc/self/fd/$open";
    return unless index($real, "$shared->{path}/") == 0;
    my ($name) = split m{/}, substr $real, 1 + length $shared->{path};
    return if is_own($shared, $name, $shared->{path});
    # The project of the command can lie in there too.
    my $cut = rindex $real, '/';
    return may_write(substr $real, 0, $cut) ? undef : 13;
  }
  my ($f, $name, $dir) = place_in(0xffffff9c, $path) or return;
  return if $f->{never}{$name};
  return 98 if lstat "$dir/$name";
  my $seen = readlink($dir) . "/$name";
  return if length $seen > 107;
  open my $status, '<', "/proc/$asker/status" or return;
  my ($who) = map { /^Tgid:\s*(\d+)/ } <$status>;
  my $process = syscall($n{pidfd_open}, $who + 0, 0);
  return if $process < 0;
  push @opened, $process;
  my $socket = syscall($n{pidfd_getfd}, $process, $number + 0, 0);
  return if $socket < 0;
  push @opened, $socket;
  my $was = umask umask_of();
  $address = pack 'S Z*', 1, $seen;
  my $error = syscall($n{bind}, $socket, $address, length $address) == 0 ? 0 : $! + 0;
  umask $was;
  claim($f, $name, id_of("$dir/$name")) if !$error && $f->{own};
  return $error;
}
`;

/**
 * One line of the list. `ro`, `rw`: a file or a folder with everything in it. `read`: only to read files in it. `list`: only
 * to list it and the folders in it. `above`: a folder that can be listed, but not what is in it. `instead`: which one is
 * shown in its place. `set`: a variable for the command. `first`: a folder that comes first on `PATH`. `tmpdir`: where the
 * command's temporary files go.
 */
export type LandlockEntry = readonly [
  kind: 'abi' | 'ro' | 'rw' | 'read' | 'list' | 'above' | 'instead' | 'held' | 'unread' | 'never' | 'later' | 'shared' | 'names' | 'pool' | 'brief' | 'set' | 'first' | 'tmpdir',
  value: string,
];

export interface LandlockHelper {
  readonly before: readonly string[];
  /** The same where there is nothing to look after, so that only the rights are taken away. */
  readonly alone: readonly string[];
}

const PERL = '/usr/bin/perl';
/** Linux takes no single argument of 128 KiB or more. */
const PART_BYTES = 100 * 1024;

/** The whole command. */
export function landlockArgs({ before, alone }: LandlockHelper, list: readonly LandlockEntry[], argv: readonly string[]): string[] {
  const parts: string[] = [];
  let part = '';
  let size = 0;
  for (const [kind, value] of list) {
    const line = `${kind} ${/[\\\n]/.test(value) ? value.replace(/[\\\n]/g, (char) => (char === '\n' ? '\\n' : '\\\\')) : value}\n`;
    const length = Buffer.byteLength(line);
    if (size + length > PART_BYTES) {
      parts.push(part);
      [part, size] = ['', 0];
    }
    part += line;
    size += length;
  }
  if (part) parts.push(part);
  return [...(list.some(([kind]) => kind === 'held' || kind === 'shared') ? before : alone), String(parts.length), ...parts, ...argv];
}

let found: LandlockHelper | null | undefined;

/** The helper that works on this computer, or null. Tried once. */
export function detectLandlockHelper(abiVersion: number): LandlockHelper | null {
  if (found !== undefined) return found;
  found = null;
  const calls = callsForLandlock();
  if (!calls) return found;
  const perl = [PERL, '-e', PERL_LANDLOCK, '--', calls.numbers, calls.filter];
  const bun = [process.execPath, '-e', BUN_START, '--', BUN_LANDLOCK, calls.numbers, calls.filter];
  const helpers = [
    ...(existsSync(PERL) ? [{ before: perl, alone: perl }] : []),
    { before: ['/bin/sh', '-c', SHELL_WAITS, 'sh', ...bun], alone: bun },
  ];
  for (const helper of helpers) if (works(helper, abiVersion)) return (found = helper);
  return found;
}

/** Makes a file with it in a folder that holds something closed. */
function works(helper: LandlockHelper, abiVersion: number): boolean {
  let folder = '';
  try {
    folder = mkdtempSync(join(tmpdir(), 'gv-landlock-'));
    const list: readonly LandlockEntry[] = [
      ['abi', String(abiVersion)],
      ...['/usr', '/lib', '/lib64', '/bin', '/etc'].filter((path) => existsSync(path)).map((path) => ['ro', path] as const),
      ['held', folder], ['never', 'closed'],
    ];
    const { exitCode } = runBackendSyncProbe(
      landlockArgs(helper, list, ['/bin/sh', '-c', 'cd "$0" && echo > a && ! echo > closed', folder]),
      { stdout: 'ignore', stderr: 'ignore' },
    );
    return exitCode === 0;
  } catch {
    return false;
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}
