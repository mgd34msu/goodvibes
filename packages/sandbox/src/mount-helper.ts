import { PERL_OLDER_CALLS } from './legacy-kernel-syscalls.ts';
import { BUN_REST_IN_GIT, PERL_REST_IN_GIT } from './git-dir-syscalls.ts';
import { BUN_MOVED_FOLDERS, PERL_MOVED_FOLDERS, PERL_PLACES } from './cross-mount-moves.ts';
import { STAYS } from './background-process-rules.ts';
import { BUN_TREES, PERL_TREES_WHEN_NEEDED } from './worktree-helper-scripts.ts';
import { BUN_COPY, PERL_COPY_WHEN_NEEDED } from './cross-disk-copy.ts';

/** Stands at the beginning of the programs that run beside a command and do things for it. */
export const HELPER = 'A helper of GoodVibes.';
/**
 * The two pipes of `HelperQuestions` begin with this. The helper gets the path up to here (see `ask`), or knows that they lie
 * beside the copies of Git's settings.
 */
export const QUESTIONS = 'questions';
/** After the path of such a copy: what a program is to read instead (see `lookAndPutRealFirst` in `git-settings.ts`). */
export const ASIDE = '.aside';
/**
 * What GoodVibes puts into a folder of the command's own only to mount something on it has this time, in seconds since 1970: that
 * is when it was last read and changed. The entry itself says so, because the helpers rename and remove such entries, and because
 * it still has to be known after a crash. Its permissions can't say it, as a command can make files and folders with any of them.
 * The number has no meaning. Every disk can keep it, also one that only knows even seconds since 1980.
 */
export const MOUNT_POINT_TIME = 611_953_274;

/**
 * How a helper in Perl opens the paths it was given. They were checked some time ago, and a command may have put a link in the
 * way since. 38 and 1: the kernel (before 5.6), or what GoodVibes itself runs in, doesn't have the call for it.
 */
export const PERL_OPEN = String.raw`
# Opens a path only to refer to it, and not if there is a link in it.
sub open_exactly {
  my ($path) = @_;
  my $how = pack 'Q3', 0x280000, 0, 4;
  my $open = syscall($n{openat2}, -100, $path, $how, 24);
  return $open >= 0 || $! != 38 && $! != 1 ? $open : open_checked(-100, $path, $path);
}
# The same for something in a folder that is open here, given as its path in /proc.
sub open_exactly_in {
  my ($dir, $path) = @_;
  my $in = $dir =~ /(\d+)\z/ ? $1 + 0 : return -1;
  my $how = pack 'Q3', 0x280000, 0, 4;
  my $open = syscall($n{openat2}, $in, $path, $how, 24);
  return $open >= 0 || $! != 38 && $! != 1 ? $open : open_checked($in, $path, (readlink($dir) // '') =~ s{/\z}{}r . "/$path");
}
# The same on every kernel: what is open has the path it was asked for only if there was no link in the way.
sub open_checked {
  my ($in, $path, $whole) = @_;
  my $open = syscall($n{openat}, $in, $path, 0x280000 | $n{nofollow}, 0);
  return $open if $open < 0;
  my $at = "/proc/self/fd/$open";
  return $open if (readlink($at) // '') eq $whole && ((stat $at)[2] // 0) >> 12 != 10;
  syscall($n{close}, $open);
  $! = 40;
  return -1;
}
sub leads_elsewhere { print STDERR "goodvibes: \"$_[0]\" leads somewhere else by now: there is a link in its way that was not there before\n"; exit 126 }
`;

/**
 * The programs that set up a sandbox from the inside (see `mounts.ts`). Both do the same: Perl starts in 2 ms, and the one in
 * JavaScript is for computers without Perl.
 *
 * Arguments: the list, how many bytes of it are about watching, the folder with the whole computer in it, the folder to
 * start in, the numbers of the system calls, the filter, the part of the program that watches, and the command. The list
 * is made of three texts each, with a zero byte after every text:
 *
 * - `own`, `of`, `held`, `project`, `git`, `free`, `never`: the folders to watch over. `fixed`, `hidden`, `first`, `missing`: what is protected in other folders.
 * - What to mount. `in`: a folder of the command's own is next, with the entries of a real one. What goes into it is there with
 *   its name only, and without what it comes from if that is the entry of this name.
 *
 * The first process of the sandbox watches. It keeps the mounts it was started with, in which nothing is mounted on the
 * entries of a watched folder, so it can delete and rename them, and what is mounted on them goes along. The command
 * can't: for the kernel, such an entry is in use. So its calls that delete or rename something come here (`act`).
 *
 * - In a folder of the command's own (`own`) with the entries of a real one (`of`) mounted into it, each step is done
 *   in both. What comes, goes or is replaced in the real folder meanwhile is shown to the command (`renew`). With
 *   `project`, it stands in for a folder of the project or of another repository: what the command makes there is made in the
 *   real one right away.
 * - A `git` folder is read-only for the command. What it makes in there directly is made here. With `trees`, it is the one
 *   of a repository, and its worktrees are watched over as well (`worktree-helper-scripts.ts`).
 * - Names under `never` are left alone, as is every other call: it goes on as if nobody had looked. So nothing protected
 *   depends on this process. It stays closed by the mounts.
 * - Only where another program replaces a `fixed` or `hidden` file, the mount on it is made once more (`cover_again`).
 *
 * Two things need a newer kernel. Before Linux 5.9, nothing can be handed over, so no file is made for the command. It makes
 * them itself in a folder of its own, also where something is closed in a Git folder, and there they get their second name
 * right away (`carry`). Such a Git folder is saved to by `save`, which sees to it that no change of another Git is lost.
 * A file can only have two names on one disk. So where the project is on another disk than GoodVibes' data, the command's own
 * folders for it are on that one (`disk-backed-folders.ts`). Commands of other sessions may get there, so each is opened once and
 * only used through that handle (`held`). Where there can be none, as on a network drive, or no Git folder that can be replaced:
 *
 * - In a folder of the project, only what is there is protected.
 * - The command writes to the Git folder itself: `free`. New settings for Git go to the copy that the command has of the old
 *   ones (`take_settings`). What isn't there for a worktree that the command can't change, nothing can get as its new name, and if
 *   the command makes it all the same, it is deleted (`missing`, `take_from_command`). `first`: if another program puts another
 *   folder in the place of that one, the new one is `fixed`.
 *
 * It is the same with submodules, wherever they are: there can be thousands, too many for a folder of the command's own each.
 *
 * Before Linux 5.5, no call can go on once it has come here. The helper in Perl makes it instead (`legacy-kernel-syscalls.ts`).
 *
 * All of it goes by names read once and folders known by their number, never by what a path leads to a moment later.
 * The first process keeps the rights it needs for that. The command has none, and can't look into it.
 *
 * Other commands may be at work in the same folders while the mounts are made. So what is mounted, and what it is mounted on,
 * are opened first, and not if there is a link on the way: the list has only real paths. For the entries of an open folder, that
 * isn't needed: if one has become a link by now, that is mounted itself, and the first process shows what is there instead.
 */
export const PERL_HELPER = String.raw`# ${HELPER}
# With "our", what is read later can use it too.
our ($list, $watching, $host, $cwd, $numbers, $filter, $watcher) = splice @ARGV, 0, 7;
our %n;
{ my @all = split /[=,]/, $numbers; while (@all) { my $name = shift @all; $n{$name} = 0 + shift @all } }
# In a terminal, the shell below gives the command a group of its own. It can only do that from the group the terminal has.
setpgrp 0, 0 unless ioctl STDIN, 0x540F, my $group = "\0" x 4;
our ($none, $tmpfs, $mode, $itself) = ('none', 'tmpfs', 'mode=0755', '');
# Without a list: started before there is a command. What it needs comes later, over STDIN.
my $is_early = $list eq '';
# What to say at the end, see "say_end". The command doesn't know it.
my $last_word = '';
# What the command leaves running goes on, see "background-process-rules.ts": 3 and 4 are its input and output, and 5 is told when it has ended.
my $stays = delete $ENV{${STAYS}};
# How each path of the list is shown, see "close_inside".
my ($is_open_inside, %shown_as);
socketpair(my $said, my $say, 1, 1, 0) && pipe(my $told, my $tell) or failed('pipe');
# CHLD, and PWR: GoodVibes ends, and everything in the sandbox has its time to do that too, not only the command.
my ($ends, $before) = (pack('Q', 1 << 16 | 1 << 29), "\0" x 8);
syscall($n{rt_sigprocmask}, 0, $ends, $before, 8);
our $command = fork;
defined $command or failed('fork');
if (!$command) {
  close $said;
  close $tell;
  begin_mounts();
  if ($is_early) {
    make_devices();
    get_ready(told(\*STDIN));
    my $count;
    ($list, $watching, $cwd, $last_word, $filter, $count, @ARGV) = told(\*STDIN);
    %ENV = splice @ARGV, 0, 2 * $count;
    open STDIN, '<', '/dev/null';
    my $about = join "\0", $list, $watching, $cwd, $last_word, '';
    syswrite $say, pack('L', length $about) . $about;
  }
  make_mounts(fields($watching));
  my $start = open_exactly($cwd);
  $start >= 0 && chdir "/proc/self/fd/$start" or failed($cwd);
  if ($watching) {
    my $code = pack 'H*', $filter;
    my $program = pack 'S x6 P', length($code) / 8, $code;
    my $listener = -1;
    for (44, 12, 8) { $listener = syscall($n{seccomp}, 1, $_, $program); last if $listener >= 0 }
    $listener >= 0 && send_open($say, 'x', $listener) or failed('seccomp');
  }
  sysread($told, my $answer, 1) or exit 126;
  for (0 .. 63) { last if syscall($n{prctl}, 24, $_, 0, 0, 0) != 0 }
  syscall($n{prctl}, 47, 4, 0, 0, 0);
  rights(0) or failed('capset');
  syscall($n{rt_sigprocmask}, 2, $before, 0, 8);
  $ENV{PWD} = $cwd;
  delete $ENV{PERL_BADLANG};
  if ($stays) {
    syscall($n{dup3}, $_ + 3, $_, 0) for 0, 1;
    syscall($n{close}, $_) for 3 .. 5;
    # The shell outside has been told to pass over them.
    $SIG{$_} = 'DEFAULT' for qw(HUP INT QUIT TERM);
  }
  exec { $ARGV[0] } @ARGV or print STDERR "goodvibes: $ARGV[0]: $!\n";
  exit 127;
}
close $say;
close $told;
if ($stays) { syscall($n{close}, $_) for 3, 4 }
rights(1 << 18 | 1 << 19 | 1 << 21);
syscall($n{prctl}, 4, 0, 0, 0, 0);
# %led, %ways, %gone, %near, %found, %held, $went, $has_moved, @to_set_back, @late: see "cross-mount-moves.ts".
our ($listener, $changes, $must_look, $waits, @makers, %led, %ways, %gone, %near, %found, %held, $went, $has_moved, @to_set_back, @late) = (-1, -1, 0);
# Read here, because this process has nothing else to do while the other one makes the mounts.
if ($watching || $is_early) { eval "$watcher; 1" or failed($@) }
if ($is_early) {
  ($list, $watching, $cwd, $last_word) = told($said);
  open STDIN, '<', '/dev/null';
}
if ($watching) {
  begin_to_watch();
  (undef, $listener) = receive_open($said, 1);
  # Without one, the other process has said why and has ended.
  $listener //= -1;
  watch() or failed('watching') if $listener >= 0;
}
syswrite $tell, 'x';
my ($ended, $which, $code) = (syscall($n{signalfd4}, -1, $ends, 8, 0x80000), "\0" x 256);
my $first = pack 'l s s l s s l s s', $ended, 1, 0, $listener, 1, 0, $changes, 1, 0;
my $settle_at;
while (1) {
  lead_late() if @late || $has_moved;
  lead_held() if %held;
  my $poll = @makers ? join '', $first, map { pack 'l s s', $_->{open}, 1, 0 } @makers : $first;
  # Where the kernel can't tell about changes, it is looked for them twice a second. A new one each time: what is left of it is written into it.
  my $until = @to_set_back ? pack 'q2', 0, 200_000 : @pending || $went ? pack 'q2', 0, 50_000_000 : %held ? pack 'q2', 0, 10_000_000 : $must_look ? pack 'q2', 0, 500_000_000 : 0;
  my $count = syscall($n{ppoll}, $poll, 3 + @makers, $until, 0, 0);
  next if $count < 0;
  my $is_quiet = !$count && !@to_set_back;
  set_back() if @to_set_back;
  if ($is_quiet) { look() if $must_look; settle_trees() if @pending }
  # Not at once: it costs more than such a call itself, and some programs make thousands of them.
  if ($went) {
    $settle_at ||= clock() + 50_000_000;
    if ($is_quiet || clock() > $settle_at) { settle_places(); $settle_at = 0 }
  }
  my(undef, undef, $has_ended, undef, undef, $asks, undef, undef, $changed) = unpack 'l s s l s s l s s', $poll;
  if (@makers) {
    my @said = unpack 'x24 (x6 s)*', $poll;
    my @heard = @makers[grep { $said[$_] } 0 .. $#said];
    hear_maker($_) for @heard;
  }
  if ($has_ended) {
    # Both can have come. The lower number is given first.
    my $got = syscall($n{read}, $ended, $which, 256);
    $waits ||= grep { $got > $_ && unpack("x$_ L", $which) == 30 } 0, 128;
    my $who;
    # Perl's own "waitpid" doesn't say when one has only stopped.
    while (($who = syscall $n{wait4}, -1, my $status = "\0" x 4, 1, 0) > 0) {
      my $how = unpack 'l', $status;
      next if $led{$who} && lead_on($who, $how);
      $code = $how & 127 ? 128 + ($how & 127) : $how >> 8 & 255 if $who == $command;
    }
    if (defined $code && ($stays || !$waits || $who < 0)) {
      # The last thing it did may still be waiting here. There are never more than 16384 changes.
      if ($must_look) { look() }
      elsif ($listener >= 0) { for (1 .. 64) { read_changes() or last } }
      if ($stays && $who >= 0) {
        settle_trees(1) if @trees;
        my $end = "$code left\n";
        syscall($n{write}, 5, $end, length $end);
        syscall($n{close}, 5);
        ($stays, $waits) = (0, 1);
      } else {
        finish_trees() if @trees;
        # If this ended first, the others would get no answers any more, and say that their calls don't work here.
        end_others() if $who >= 0;
        say_end($code) if $last_word ne '';
        # At once, without Perl putting everything in order first.
        syscall($n{exit_group}, $code);
      }
    }
    end_makers() if $waits && @makers;
  }
  if ($asks & 1) { answer(); syscall($n{close}, $_) for splice @opened }
  elsif ($asks) { substr($first, 8, 4) = pack 'l', -1 }
  read_changes() if $changed;
}
# In billionths of a second.
sub clock {
  my $now = "\0" x 16;
  syscall($n{clock_gettime}, 1, $now);
  my ($seconds, $rest) = unpack 'q2', $now;
  return $seconds * 1_000_000_000 + $rest;
}

sub failed {
  my ($error, $path) = ($! + 0, $_[0] =~ s{\A\Q$host\E/real}{}r);
  leads_elsewhere($path) if $error == 40;
  $! = $error;
  print STDERR $error == 2 && $path eq $cwd
    ? "goodvibes: The folder \"$path\" isn't there, so nothing can be started in it.\n"
    : "goodvibes: the sandbox could not be set up: $_[0]: $!\n";
  exit 126;
}
sub end_others {
  kill 'KILL', -1;
  1 while waitpid(-1, 0) > 0 || $! == 4;
}
# The kernel takes longer to take the mounts down than many a command runs. Nobody has to wait for that, only until nothing runs in here
# any more. So this says so behind all that the command has written, with its exit code.
sub say_end {
  my ($code) = @_;
  for my $to (\*STDOUT, \*STDERR) {
    my $text = sprintf '%s%03d', $last_word, $code;
    while ($text ne '') {
      my $count = syswrite $to, $text;
      if (defined $count) { substr($text, 0, $count) = '' }
      # A program can have set it up so that this doesn't wait by itself.
      elsif ($! == 11) { my $full = ''; vec($full, fileno $to, 1) = 1; select undef, $full, undef, undef }
      elsif ($! != 4) { last }
    }
  }
}
${PERL_OPEN}
# So many bytes, or nothing when the other end is closed.
sub take {
  my ($from, $count) = @_;
  my $text = '';
  while (length $text < $count) { return unless sysread $from, $text, $count - length $text, length $text }
  return $text;
}
# The texts that somebody says at once, with a zero byte after each. If he has ended without a word, nobody has needed this.
sub told {
  my ($from) = @_;
  my $length = take($from, 4) // exit 126;
  my $text = take($from, unpack 'L', $length) // exit 126;
  chop $text;
  return split /\0/, $text, -1;
}
# The texts of the list from one place to another. For the first try on a computer, the list itself is given.
sub fields {
  my ($from, $length) = @_;
  my $text;
  if ($list =~ /\n/) {
    $text = defined $length ? substr $list, $from, $length : substr $list, $from;
    $text =~ tr/\n/\0/;
  } else {
    open my $in, '<', $list or failed($list);
    seek $in, $from, 0;
    local $/;
    if (defined $length) { read $in, $text, $length } else { $text = use_ready(<$in>) }
  }
  chop $text;
  return split /\0/, $text, -1;
}

sub rights {
  my ($which) = @_;
  my ($low, $high) = ($which & 0xffffffff, $which >> 32);
  my ($who, $rights) = (pack('L2', 0x20080522, 0), pack('L6', $low, $low, 0, $high, $high, 0));
  return syscall($n{capset}, $who, $rights) == 0;
}

# Sends a text over a socket, and with it what is open here under these numbers.
sub send_open {
  my ($socket, $text, @open) = @_;
  my $control = pack 'Q l*', 16 + 4 * @open, 1, 1, @open;
  my $parts = pack 'P Q', $text, length $text;
  my $message = pack 'Q2 P Q P Q2', 0, 0, $parts, 1, $control, @open ? length $control : 0, 0;
  return syscall($n{sendmsg}, fileno $socket, $message, 0x4000) == length $text;
}
# Waits for such a text, with at most this many bytes. Returns it with the new numbers, or nothing if there will be no more.
sub receive_open {
  my ($socket, $most) = @_;
  my ($text, $control) = ("\0" x $most, "\0" x 40);
  # Buffers of their own, see "memory".
  substr($_, 0, 1) = "\0" for $text, $control;
  my $parts = pack 'P Q', $text, $most;
  my $message = pack 'Q2 P Q P Q2', 0, 0, $parts, 1, $control, 40, 0;
  my $got = syscall($n{recvmsg}, fileno $socket, $message, 0x40000000);
  return if $got <= 0;
  my $length = unpack('x40 Q', $message) ? unpack 'Q', $control : 16;
  return (substr($text, 0, $got), unpack 'x16 l' . ($length - 16) / 4, $control);
}

# Opens a folder, and makes it first if it is missing.
sub folder_at {
  my ($path, $mode) = @_;
  my $open = open_exactly($path);
  return $open if $open >= 0 || $! != 2;
  my ($above, $name) = cut($path);
  my $in = folder_at($above, $mode);
  return $in if $in < 0;
  syscall($n{mkdirat}, $in, $name, $mode // 0755);
  syscall($n{close}, $in);
  return open_exactly($path);
}
sub cut { my ($above, $name) = $_[0] =~ m{\A(.*)/([^/]+)\z}s; return ($above eq '' ? '/' : $above, $name) }
# Makes something to mount on.
sub place {
  my ($path, $folder, $is_mark) = @_;
  my ($above, $name) = cut($path);
  my $in = folder_at($above);
  return if $in < 0;
  make_mark($name, $folder, $in, $is_mark ? () : (0755, 0644));
  syscall($n{close}, $in);
}
# In a folder of the command's own, it has a time that tells it from what the command makes, and nobody can use it.
sub make_mark {
  my ($path, $folder, $in, $for_folder, $for_file) = @_;
  $in //= -100;
  my $times = pack 'q4', (${MOUNT_POINT_TIME}, 0) x 2;
  return syscall($n{mkdirat}, $in, $path, $for_folder // 0400) == 0 && (defined $for_folder || syscall($n{utimensat}, $in, $path, $times, 0x100) == 0) if $folder;
  my $open = syscall($n{openat}, $in, $path, 0300, $for_file // 0100);
  my $is_done = $open >= 0 && (defined $for_file || syscall($n{utimensat}, $open, 0, $times, 0) == 0);
  syscall($n{close}, $open) if $open >= 0;
  return $is_done;
}
sub attach {
  my ($kind, $source, $path) = @_;
  my ($from, $tree, $result) = ($kind eq 'tmpfs' ? 0 : open_exactly($source), -1, -1);
  my $to = $from < 0 ? -1 : open_exactly($path);
  my ($what, $at) = ("/proc/self/fd/$from", "/proc/self/fd/$to");
  if ($to < 0) { }
  elsif ($kind eq 'tmpfs') { $result = syscall($n{mount}, $tmpfs, $at, $tmpfs, 6, $mode) }
  else {
    # Read-only before it is there. Needs Linux 5.12.
    if ($kind eq 'ro') {
      my $closed = pack 'Q4', 1, 0, 0, 0;
      $tree = syscall($n{open_tree}, $from, $itself, 0x89001);
      $result = syscall($n{move_mount}, $tree, $itself, $to, $itself, 0x44) if $tree >= 0 && syscall($n{mount_setattr}, $tree, $itself, 0x9000, $closed, 32) == 0;
    }
    if ($result != 0) {
      $result = syscall($n{mount}, $what, $at, 0, 20480, 0);
      if ($result == 0 && $kind eq 'ro') { close_mount($path); $is_open_inside = 1 }
    }
  }
  my $error = $! + 0;
  for ($from, $to, $tree) { syscall($n{close}, $_) if $_ > 0 }
  $! = $error;
  return $result;
}
sub close_mount {
  my ($path) = @_;
  my $open = open_exactly($path);
  $open >= 0 && make_read_only("/proc/self/fd/$open") or failed($path);
  syscall($n{close}, $open);
}
sub make_read_only { my ($at) = @_; return syscall($n{mount}, $none, $at, 0, 4135, 0) == 0 || syscall($n{mount}, $none, $at, 0, 4143, 0) == 0 }
# What came along with a folder that is read-only: each mount for which that is the nearest one in the list. The command hasn't
# begun, so this is one look at all of them. There can be thousands, too many to go through them again for each folder. What was
# mounted by its name (attach_in) isn't noted: it is closed already, or as open as the folder of the command's own that it is in.
sub close_inside {
  my %all = map { $_ => 1 } mounts_in('');
  for my $path (grep { index($_, "$host/") != 0 && !$shown_as{$_} } keys %all) {
    my $above = $path;
    ($above) = cut($above) until $shown_as{$above} || $above eq '/';
    close_mount($path) if ($shown_as{$above} // '') eq 'ro';
  }
}
# What is mounted at a path and below it.
sub mounts_in {
  my ($path) = @_;
  open my $all, '<', '/proc/self/mountinfo' or failed('mountinfo');
  return grep { $_ eq $path || index($_, "$path/") == 0 } map { (split ' ')[4] =~ s/\\(\d{3})/chr oct $1/ger } <$all>;
}
sub make_devices {
  my $new = "$host/devices";
  mkdir $new, 0755;
  attach('tmpfs', '', $new) == 0 or failed($new);
  my $terminal = -t STDOUT ? readlink '/proc/self/fd/1' : undef;
  for ('null', 'zero', 'full', 'random', 'urandom', 'tty', defined $terminal && $terminal =~ m{^/dev/} ? 'console' : ()) {
    my ($source, $path) = ($_ eq 'console' ? $terminal : "/dev/$_", "$new/$_");
    open my $file, '>', $path;
    attach('bind', $source, $path) == 0 or $_ eq 'console' or failed($source);
  }
  symlink "/proc/self/fd/$_->[0]", "$new/$_->[1]" for [0, 'stdin'], [1, 'stdout'], [2, 'stderr'];
  symlink '/proc/self/fd', "$new/fd";
  symlink '/proc/kcore', "$new/core";
  symlink 'pts/ptmx', "$new/ptmx";
  mkdir "$new/$_", 0755 for 'shm', 'pts';
  my ($type, $pts, $how, $dev) = ('devpts', "$new/pts", 'newinstance,ptmxmode=0666,mode=620', '/dev');
  syscall($n{mount}, $type, $pts, $type, 10, $how) == 0 or failed($pts);
  syscall($n{mount}, $new, $dev, 0, 8192, 0) == 0 or failed($dev);
}
# Mounts something in the open folder $in, from there in $of or from $source: one call for what, and one for where.
my %sources;
sub attach_in {
  my ($of, $in, $kind, $source, $name) = @_;
  my $tree = $kind eq 'link' ? syscall($n{open_tree}, -100, $source, 0x80101) : $source eq '' ? syscall($n{open_tree}, $of, $name, 0x88101) : syscall($n{open_tree}, $sources{$source} //= open_exactly($source), $itself, 0x89001);
  return 0 if $tree < 0;
  my $closed = pack 'Q4', 1, 0, 0, 0;
  my $is_done = ($kind !~ /^ro/ || syscall($n{mount_setattr}, $tree, $itself, 0x9000, $closed, 32) == 0) && syscall($n{move_mount}, $tree, $itself, $in, $name, 4) == 0;
  syscall($n{close}, $tree);
  return $is_done;
}
# Most of the mounts are the entries of the person's folders, and the same for one command after the other. So a sandbox without
# a command gets those of the last one ready, each folder with all that goes into it. A command only gets the ones that would
# be the same if they were made now: its list says the same about the folder, and nothing about what they come from and what
# they are on has changed since before they were made. Even a file that was replaced changes the folder it is in.
# What the list begins with is in the top folder and the same for every command of a session, such as "/etc", and its "/tmp". That is
# in its place already.
#
# A "tree" is a folder with all that goes into it, up to its "end": the modules of a repository, in which there can be thousands of
# Git folders with something closed in each. It is made ready as a whole, and put in its place at once.
my (@first, @ready, %ready);
sub get_ready {
  my ($list) = @_;
  my $changes = syscall($n{inotify_init1}, 0x80000);
  return if $changes < 0;
  open my $in, '<', $list or return;
  open my $mounted, '<', '/proc/self/mountinfo' or return;
  my %mounts = map { my $at = (split ' ')[4]; $at =~ s/\\(\d{3})/chr oct $1/ge; $at => 1 } <$mounted>;
  local $/;
  my $text = <$in>;
  chop $text;
  my @all = split /\0/, $text, -1;
  my (%own, %is_own, $last_own, @groups, $of_own, $is_first, @wholes, $tree);
  my $on = sub { my ($path) = @_; $path =~ s{/[^/]*\z}{} until $mounts{$path} || $path eq ''; return $path };
  # What is on a disk of its own waits for the command: here it would keep that disk busy after the person has unmounted it.
  # The top one stays, and GoodVibes itself keeps the one that its folders are on.
  my $stays = sub {
    return 1 if index($_[0], "$host/real/") != 0;
    my $mount = $on->($_[0]);
    return $mount eq "$host/real" || $mount eq $of_own;
  };
  while (@all) {
    my ($kind, $first, $second) = splice @all, 0, 3;
    if ($tree) {
      $tree->{said} .= "\0$kind\0$first\0$second";
      if ($kind eq 'end') { undef $tree } else { push @{$tree->{all}}, [$kind, $first, $second] }
    }
    elsif ($kind eq 'tree') { push @wholes, $tree = { of => $first, seen => $second, said => "\0tree\0$first\0$second", all => [] } }
    elsif ($kind eq 'own') { ($own{$second}, $is_own{$first}, $last_own) = ($first, 1, $second) }
    # On a disk of its own. It is gone when its command has ended.
    elsif ($kind eq 'held') { delete $own{$last_own} }
    elsif ($kind eq 'devices') { ($is_first, $of_own) = (1, map { $on->($_) } (values %own)[0] // ()) }
    elsif ($is_first &&= $kind =~ /\A(?:bind|ro)\z/ && $second =~ m{\A/[^/]+\z} && !$is_own{$first} && $stays->($first)) {
      mount_all("$kind-try", $first, $second);
      my $which = which_one($second);
      if ($which ne '' && $which eq which_one($first)) { push @first, { said => "$kind\0$first\0$second\0", source => $first, path => $second, which => $which } }
      else { take_away($second); $is_first = 0 }
    }
    elsif ($kind eq 'in') { push @groups, { of => $first, seen => $second, own => $own{$second}, said => "\0in\0$first\0$second", all => [], apart => [] } }
    elsif (@groups && $second ne '' && ord $second != 47) {
      my $group = $groups[-1];
      push @{$group->{$stays->($first eq '' ? "$group->{of}/$second" : $first) ? 'all' : 'apart'}}, [$kind, $first, $second];
      $group->{said} .= "\0$kind\0$first\0$second";
    }
  }
  my %of_change;
  # When anything is made, renamed or deleted there.
  for (@groups) { $of_change{syscall($n{inotify_add_watch}, $changes, $_->{of}, 0x83000fc0)} = $_ }
  open my $now, '>', "$host/now";
  my @now = split / /, last_change("$host/now");
  # The clock of the kernel goes on in steps. In the same one, a later change could look like the last.
  # The real folder may be missing, and then it has to be missing still.
  my $is_settled = sub {
    my ($group, @paths) = @_;
    @$group{'paths', 'changes'} = (\@paths, [map { known_of($_) } @paths]);
    return !grep { my @last = unpack 'Q2 q4', $_; @last && ($last[4] > $now[4] || $last[4] == $now[4] && $last[5] >= $now[5]) } @{$group->{changes}};
  };
  for my $group (grep { defined $_->{own} && @{$_->{all}} } @groups) {
    my %from = map { $_->[1] => 1 } @{$group->{all}};
    $is_settled->($group, @$group{'own', 'of'}, grep { $_ ne '' && $_ ne "$host/null" && $_ ne "$host/empty" } keys %from) or next;
    my $at = "$host/ready-" . @ready;
    mkdir $at, 0755;
    next if attach('bind', $group->{own}, $at) != 0;
    $group->{at} = $at;
    my ($of, $to) = (open_exactly($group->{of}), open_exactly($at));
    # Before Linux 5.12, what is to be read-only is closed once it is there, and that goes by its path.
    my $is_there = sub {
      my ($kind, $source, $name) = @_;
      return 1 if attach_in($of, $to, $kind, $source, $name);
      $kind =~ s/-try\z//;
      return $group->{goes_by_path} = attach($kind, $source eq '' ? "$group->{of}/$name" : $source, "$at/$name") == 0;
    };
    if (grep { !$is_there->(@$_) } @{$group->{all}}) { drop_ready($group) } else { push @ready, $group }
    for ($of, $to) { syscall($n{close}, $_) if $_ >= 0 }
  }
  for my $group (grep { $stays->($_->{of}) } @wholes) {
    # There can be too many of these folders to look at each again when the command comes. But it is told here when one changes.
    my %folders = ($group->{of} => 1);
    for (grep { ord $_->[2] == 47 } @{$group->{all}}) {
      for (my $at = $group->{of} . substr $_->[2], length $group->{seen}; !$folders{$at}++;) { ($at) = cut($at) }
    }
    # Before Linux 5.11, a person can have 8,192 of these for everything, and the commands need them more.
    next if keys %folders > 2000;
    my $is_told = 1;
    for (keys %folders) {
      my $added = syscall($n{inotify_add_watch}, $changes, $_, 0x83000fc0);
      if ($added >= 0) { $of_change{$added} = $group }
      # What isn't there, or is a file: the folder above says so. Otherwise there are too many already.
      else { $is_told &&= $! == 2 || $! == 20 }
    }
    next if !$is_told;
    my %from = map { $_->[0] eq 'in' || index("$_->[1]/", "$group->{of}/") == 0 ? () : ($_->[1] => 1) } @{$group->{all}};
    $is_settled->($group, grep { $_ ne '' && $_ ne "$host/null" && $_ ne "$host/empty" } keys %from) && make_whole($group) and push @ready, $group;
  }
  syscall($n{close}, $_) for grep { $_ >= 0 } values %sources;
  %sources = ();
  # Until there is a command. A folder that changes isn't ready any more, and what was deleted there must not take up room.
  my $both = '';
  vec($both, $_, 1) = 1 for 0, $changes;
  while (@ready) {
    my $which = $both;
    next if select($which, undef, undef, undef) <= 0;
    if (vec $which, $changes, 1) {
      my $events = "\0" x 16384;
      my $got = syscall($n{read}, $changes, $events, 16384);
      for (my $at = 0; $at < $got;) {
        my ($number, undef, undef, $length) = unpack 'l L3', substr $events, $at, 16;
        $at += 16 + $length;
        # Below 0, some of them are lost.
        drop_ready($_) for my @its = $number < 0 ? @ready : $of_change{$number} // ();
      }
    }
    # Not before all that has changed until now is known.
    last if vec($which, 0, 1) && !vec $which, $changes, 1;
  }
  syscall($n{close}, $changes);
}
sub make_whole {
  my ($group) = @_;
  my ($at, $of, $in, $of_path, $in_path) = ("$host/tree-" . @ready, -1, -1);
  mkdir $at, 0755;
  my $is_done = attach('ro', $group->{of}, $at) == 0;
  $group->{at} = $at if $is_done;
  for (@{$group->{all}}) {
    last if !$is_done;
    my ($kind, $source, $path) = @$_;
    if ($path !~ s{\A\Q$group->{seen}\E/}{$at/}) {
      next if attach_in($of, $in, $kind, $source, $path);
      ($source, $path) = ($source eq '' ? "$of_path/$path" : $source, "$in_path/$path");
    } elsif ($kind eq 'in') {
      for ($of, $in) { syscall($n{close}, $_) if $_ >= 0 }
      ($of_path, $in_path) = ($source, $path);
      ($of, $in) = (open_exactly($of_path), open_exactly($in_path));
      next;
    } elsif ($kind eq 'bind') { push @{$group->{open}}, $_->[2] }
    $is_done = $kind =~ /\A(?:bind|ro)\z/ && attach($kind, $source, $path) == 0;
  }
  for ($of, $in) { syscall($n{close}, $_) if $_ >= 0 }
  drop_ready($group) if !$is_done;
  return $is_done;
}
sub drop_ready {
  my ($group) = @_;
  my $at = delete $group->{at} // return;
  syscall($n{umount2}, $at, 2);
  @ready = grep { $_ != $group } @ready;
}
# With what was made to mount it on, as the top folder is the sandbox's own.
sub take_away {
  my ($path) = @_;
  syscall($n{umount2}, $path, 2);
  rmdir $path or unlink $path;
}
# Whatever is mounted keeps its number for as long.
sub which_one { return join ' ', (split / /, last_change($_[0]))[0, 1] }
# Which file or folder it is, and when it was changed, in itself or in what is known of it. Nobody can set the last of these.
sub last_change { return join ' ', unpack 'Q2 q4', known_of($_[0]) }
sub known_of {
  my ($path) = @_;
  my $all = "\0" x 256;
  return syscall($n{newfstatat}, -100, $path, $all, 0x100) == 0 ? substr($all, 0, 16) . substr $all, 88, 32 : '';
}
# Takes out of the list what is ready for it.
sub use_ready {
  my ($text) = @_;
  my $devices = "devices\0\0\0";
  my ($same, @others) = (index($text, $devices) == 0 ? length $devices : -1);
  for (@first) {
    $same = -1 if $same >= 0 && (substr($text, $same, length $_->{said}) ne $_->{said} || which_one($_->{source}) ne $_->{which});
    if ($same < 0) { unshift @others, $_->{path} } else { substr($text, $same, length $_->{said}) = '' }
  }
  take_away($_) for @others;
  my ($from, %now) = (0);
  my $is_as_before = sub {
    my @paths = @{$_[0]{paths}};
    return !grep { ($now{$paths[$_]} //= known_of($paths[$_])) ne $_[0]{changes}[$_] } 0 .. $#paths;
  };
  for my $group (grep { defined $_->{own} } @ready) {
    # They are in the same order. Two commands at once have different folders of their own for the same real one.
    my $begin = index $text, $group->{said}, $from;
    next if $begin < 0 || index($text, "\0bind\0$group->{own}\0$group->{seen}\0") < 0;
    # More may go into the folder now.
    pos($text) = $begin + length $group->{said};
    next if $text !~ m{\G\0(?:\z|[^\0]*\0[^\0]*\0/)};
    $is_as_before->($group) or next;
    substr($text, $begin, length $group->{said}) = '';
    $from = $begin;
    $ready{$group->{own}} = $group;
  }
  for my $group (grep { !defined $_->{own} } @ready) {
    my $begin = index $text, "$group->{said}\0";
    next if $begin < 0 || !$is_as_before->($group);
    substr($text, $begin, length $group->{said}) = "\0ready\0$group->{of}\0$group->{seen}";
    $ready{$group->{of}} = $group;
  }
  return $text;
}
# Puts such a folder in its place.
sub put_ready {
  my ($group, $path) = @_;
  my ($at, $to) = ($group->{at}, folder_at($path));
  my $is_done = $to >= 0 && syscall($n{move_mount}, -100, $at, $to, $itself, 0x40) == 0;
  syscall($n{close}, $to) if $to >= 0;
  return $is_done;
}
sub begin_mounts {
  syscall($n{unshare}, 0x20000) == 0 or failed('unshare');
  my ($empty, $null, $nothing) = ("$host/empty", "$host/null", "$host/real/dev/null");
  mkdir $empty, 0755;
  syscall($n{mount}, $tmpfs, $empty, $tmpfs, 7, $mode) == 0 or failed($empty);
  open my $file, '>', $null;
  close $file;
  attach('bind', $nothing, $null) == 0 or failed($null);
  close_mount($null);
}
sub make_mounts {
  mount_all(@_);
  close_inside() if $is_open_inside;
  syscall($n{mount}, $tmpfs, $host, $tmpfs, 7, $mode) == 0 or failed($host);
}
sub mount_all {
  my @mounts = @_;
  my ($of, $in, $of_path, $in_path) = (-1, -1);
  while (@mounts) {
    my ($kind, $source, $path) = splice @mounts, 0, 3;
    if ($kind eq 'in') {
      for ($of, $in) { syscall($n{close}, $_) if $_ >= 0 }
      ($of_path, $in_path) = ($source, $path);
      ($of, $in) = (open_exactly($of_path), open_exactly($in_path));
      next;
    }
    if ($path ne '' && ord $path != 47) {
      next if attach_in($of, $in, $kind, $source, $path);
      # Older kernels, and what is missing.
      $source = "$of_path/$path" if $source eq '';
      $path = "$in_path/$path";
    }
    if ($kind eq 'symlink') {
      my ($above, $name) = cut($path);
      my $in = folder_at($above);
      my $at = "/proc/self/fd/$in/$name";
      $in >= 0 and symlink($source, $at) || -l $at || rmdir($at) && symlink($source, $at) or failed($path);
      syscall($n{close}, $in);
      next;
    }
    if ($kind eq 'closed') { close_mount($path); next }
    next if $kind eq 'end';
    $kind = 'ro' if $kind eq 'tree';
    if ($kind eq 'ready') {
      my $group = delete $ready{$source};
      if (put_ready($group, $path)) { ($shown_as{$path}, @shown_as{@{$group->{open}}}) = ('ro', ('bind') x @{$group->{open}}) }
      else { unshift @mounts, split /\0/, substr($group->{said}, 1), -1 }
      next;
    }
    if ($kind eq 'devices') { make_devices() unless $is_early; $shown_as{'/dev'} = $kind; next }
    if ($kind eq 'bind' && $ready{$source}) {
      $shown_as{$path} = $kind;
      my $group = delete $ready{$source};
      my $is_done = put_ready($group, $path);
      if ($is_done && $group->{goes_by_path}) { $shown_as{"$path/$_->[2]"} = $_->[0] =~ s/-try\z//r for @{$group->{all}} }
      # The rest of it, or all.
      unshift @mounts, $is_done ? ('in', $group->{of}, $path, map { @$_ } @{$group->{apart}}) : split /\0/, substr($group->{said}, 1), -1;
      next if $is_done;
    }
    if ($kind eq 'link') {
      $shown_as{$path} = $kind;
      my ($made, $to) = (syscall($n{open_tree}, -100, $source, 0x80101), open_exactly($path));
      my $is_done = $made >= 0 && $to >= 0 && syscall($n{move_mount}, $made, $itself, $to, $itself, 0x44) == 0;
      for ($made, $to) { syscall($n{close}, $_) if $_ >= 0 }
      # Its folder is read-only by now.
      $is_done or attach('ro', "$host/real$path", $path) == 0 or failed($path);
      next;
    }
    my $may_be_gone = $kind =~ s/-try\z//;
    $shown_as{$path} = $kind;
    if (attach($kind, $source, $path) != 0) {
      $! != 40 || $may_be_gone or failed($path);
      $kind eq 'tmpfs' || $may_be_gone || -e $source or failed($source);
      place($path, $kind eq 'tmpfs' || -d $source, $may_be_gone);
      if (attach($kind, $source, $path) != 0) {
        $may_be_gone or failed($path);
        # Gone again. If it comes back, it is shown then.
        delete $shown_as{$path};
        my ($above, $name) = cut($path);
        my $in = open_exactly($above);
        next if $in < 0;
        rmdir "/proc/self/fd/$in/$name" or unlink "/proc/self/fd/$in/$name";
        syscall($n{close}, $in);
      }
    }
  }
}
`;

/**
 * What every helper in Perl needs to answer the calls that come to it. The program around it has `remove`, `move`,
 * `make_file`, `make_folder` and `act_more`. Each of them returns the error for the command, 0 for none, and nothing to let
 * the call go on. `is_elsewhere` says of a call at once that it goes on. `open_project` returns whether something closed has been
 * opened, so that it is worth another try. `is_folder_at` says whether a path is that of a folder itself, and not of a link to one.
 */
export const PERL_ANSWERS = String.raw`
my $goes_nowhere;
sub answer {
  $request = "\0" x 80;
  ioctl $calls, 0xC0502100, $request or return;
  my ($id, $who, undef, $number, undef, undef, @given) = unpack 'Q L L l L Q Q6', $request;
  $asker = $who;
  # Where a program goes only has to be known, see "settle_places".
  my $is_going = $number == $n{chdir} || $number == $n{fchdir};
  $went = 2 if $is_going;
  if ($is_going || !$goes_nowhere && is_elsewhere($number, \@given)) {
    my $goes_on = pack 'Q q l L', $id, 0, 0, 1;
    return if ioctl($calls, 0xC0182101, $goes_on) || $is_going;
  }
  # An older kernel lets a signal end the wait, and the same call is made once more. It has been done already.
  # Perl has made the text longer than what was asked, with whatever was in its memory.
  my $same = $who . substr $request, 8, 72;
  # Or it is being done at this moment, see "make_call".
  return $untold{$same}{id} = $id if ref $untold{$same};
  my ($error, $value) = split / /, delete($untold{$same}) // '';
  ($error, $value) = act($id, $number, @given) unless defined $error;
  ($error, $value) = act($id, $number, @given) if ($error // 0) == 13 && open_project();
  return if defined $value && $value < 0;
  my $reply = pack 'Q q l L', $id, $value || 0, -($error || 0), defined $error ? 0 : 1;
  return if (defined $error || !$goes_nowhere) && ioctl $calls, 0xC0182101, $reply;
  if (defined $error) { $untold{$same} = "$error " . ($value || 0) }
  # A kernel without Landlock (before 5.5) lets no call go on.
  elsif ($goes_nowhere ||= $! == 22) { make_call($id, $same, $number, @given) }
}

# Where the paths are in the calls that make, link, delete or rename something.
my %paths_of;
# With a slash at its end, a path means a folder. Of these calls, only one that deletes or renames a folder can do something with it,
# and what is wrong with every other one says the kernel.
sub is_for_kernel {
  my ($number, @given) = @_;
  # Not above: with Landlock, the calls are answered before this line is reached.
  %paths_of = map { my ($names, @at) = @$_; map { defined $n{$_} ? ($n{$_} => \@at) : () } split / /, $names }
    ['unlink mknod', 0], ['unlinkat mknodat symlink', 1], ['symlinkat', 2], ['rename link', 0, 1], ['renameat renameat2 linkat', 1, 3] unless %paths_of;
  my @at = @{$paths_of{$number} // return 0};
  return 0 if $number == $n{unlinkat} && $given[2] & 0x200 || !grep { (text_at($given[$_]) // '') =~ m{/\z} } @at;
  return 1 unless grep { defined $_ && $number == $_ } @n{'rename', 'renameat', 'renameat2'};
  # Of two that change places, each has to be a folder only when its own path says so.
  @at = defined $n{renameat2} && $number == $n{renameat2} && $given[4] & 2 ? grep { (text_at($given[$_]) // '') =~ m{/\z} } @at : $at[0];
  return !!grep { !is_folder_at($_ ? $given[$_ - 1] : 0xffffff9c, $given[$_]) } @at;
}

sub act {
  my ($id, $number, @given) = @_;
  my $here = 0xffffff9c;
  my $error;
  settle_trees() if @pending;
  return if is_for_kernel($number, @given);
  if ($number == $n{unlinkat}) { $error = remove(@given) }
  elsif ($number == $n{unlink}) { $error = remove($here, $given[0], 0) }
  elsif ($number == $n{rmdir}) { $error = remove($here, $given[0], 0x200) }
  elsif ($number == $n{renameat2}) { $error = move(@given) }
  elsif ($number == $n{rename}) { $error = move($here, $given[0], $here, $given[1], 0) }
  elsif ($number == $n{renameat}) { $error = move(@given[0 .. 3], 0) }
  elsif ($number == $n{openat}) { return make_file($id, @given) }
  elsif ($number == $n{open}) { return make_file($id, $here, @given) }
  elsif ($number == $n{creat}) { return make_file($id, $here, $given[0], 01101, $given[1]) }
  elsif ($number == $n{openat2}) {
    my $how = memory($given[2], 24);
    return defined $how ? make_file($id, @given[0, 1], unpack 'Q2', $how) : undef;
  }
  elsif ($number == $n{mkdirat}) { $error = make_folder(@given) }
  elsif ($number == $n{mkdir}) { $error = make_folder($here, @given) }
  else { return act_more($number, @given) }
  return $error;
}

sub memory {
  my ($at, $length) = @_;
  my $text = "\0" x $length;
  # A buffer of its own: the text above is shared with every other one like it.
  substr($text, 0, 1) = "\0";
  my $first = 4096 - ($at & 4095);
  $first = $length if $first > $length;
  my $to = pack 'P Q', $text, $length;
  my $from = pack 'Q4', $at, $first, $at + $first, $length - $first;
  return syscall($n{process_vm_readv}, $asker, $to, 1, $from, 2, 0) > 0 ? $text : undef;
}
# A path of the program. Nearly every one ends on the page of memory that it begins on, and to read the next one takes as long again.
sub text_at {
  my ($at) = @_;
  # One that is known already: "path_of_open".
  return $$at if ref $at;
  my $here = 4096 - ($at & 4095);
  my $text = memory($at, $here) // return;
  my $end = index $text, "\0";
  if ($end < 0 && $here < 4096) {
    $text .= memory($at + $here, 4096 - $here) // return;
    $end = index $text, "\0";
  }
  # The kernel says that such a long one is no path.
  return $end < 0 ? undef : substr $text, 0, $end;
}

sub umask_of {
  open my $status, '<', "/proc/$asker/status" or return 022;
  while (<$status>) { return oct $1 if /^Umask:\s*(\d+)/ }
  return 022;
}

# Gives the command a file that is open here, and closes it. Returns -1 if its call has been answered with that, the number
# of the file if it hasn't, and nothing if there is nobody to give it to any more.
sub hand_over {
  my ($id, $open, $flags) = @_;
  my ($value, $keep) = (undef, $flags & 0x80000);
  my $given = pack 'Q L4', $id, 2, $open, 0, $keep;
  # One that the command writes to is closed here before the answer: it may start the file at once, and Linux starts none that
  # somebody still has open for writing.
  if (!($flags & 3) && ioctl $calls, 0x40182103, $given) { $value = -1 }
  else {
    $given = pack 'Q L4', $id, 0, $open, 0, $keep;
    $value = ioctl $calls, 0x40182103, $given;
  }
  syscall($n{close}, $open);
  return defined $value ? $value + 0 : undef;
}

sub rename_with { return syscall($n{renameat2}, -100, $_[0], -100, $_[1], $_[2]) == 0 ? 0 : $! + 0 }
# Whether Git would go by settings in a "config.worktree" as well from now on. That is not saved, so what it says there would count
# for this command alone, but the files that "git sparse-checkout" takes away by it would stay away.
sub begins_with_more { return sets_more($_[0]) && !sets_more($_[1]) }
sub sets_more {
  sysopen my $in, $_[0], $n{nofollow} | 04000 or return 0;
  return 0 unless -f $in;
  local $/;
  return (<$in> // '') =~ /^\s*(?:\[[^\]\n]*\]\s*)?worktreeconfig\b(?!\s*=\s*(?:false|no|off|0)\b)/im;
}
# Puts a file in the place of the copy of Git's settings, which can be on another disk than the repository.
sub rename_to_copy {
  my ($from, $to) = @_;
  # 30: read-only. A link would lead the command and GoodVibes to another file from then on.
  return 30 if $to =~ m{/config\z} && (-l $from || begins_with_more($from, $to));
  my $error = rename_with($from, $to, 0);
  return $error if $error != 18;
  # Never through a link: this process gets further than the command.
  sysopen my $in, $from, $n{nofollow} | 04000 or return $! + 0;
  return -d $in ? 20 : 18 unless -f $in;
  my $part = "$to.part";
  unlink $part;
  my $done = copy_file($in, $part) && rename $part, $to;
  $error = $done ? 0 : $! + 0;
  unlink $done ? $from : $part;
  return $error;
}
${PERL_COPY_WHEN_NEEDED}
# Asks GoodVibes about a path. It answers with what the list would have said about it, or with nothing. $pipes is how the
# paths of the two pipes begin.
my ($question, $answers);
sub ask {
  my ($pipes, $path) = @_;
  # So that it is there in one piece. No path of Git's is as long.
  return '' if length $path > 4000;
  # When GoodVibes is gone, nobody waits: the first one can't be opened then, and the other one says that there is no more.
  local $SIG{PIPE} = 'IGNORE';
  if (!$answers) {
    sysopen $question, "$pipes.asked", 04001 and sysopen my $in, "$pipes.told", 04000 or return '';
    fcntl $in, 4, 0;
    $answers = $in;
  }
  syswrite $question, "$path\0" or return '';
  my $length = answered(4) // return '';
  return answered(unpack 'L', $length) // '';
}
sub answered {
  my ($count) = @_;
  my $text = '';
  while ($count) {
    my $got = sysread $answers, $text, $count, length $text;
    next if !defined $got && $! == 4;
    return unless $got;
    $count -= $got;
  }
  return $text;
}
`;

/**
 * The part of the helper in Perl that watches. All of it takes 5 ms to read, which is more than the mounts take. So only what
 * every command needs is read at the start: that, and what finds out whether something a command does is about a watched
 * folder. The rest is read when one of its parts is first called.
 */
export const PERL_WATCHER = String.raw`
# A folder of the command's own is in %known by its number, and in %apart_from by the real one it stands in for.
# @read_only: how the paths begin that lead into a Git folder. %moved_to: where something came to from another mount, see "find_name".
# %kept: by which file it is, where it is open here, or the path that it had if it is deleted, see "keep_those_in". @kept: the same, the
# oldest first. %kept_by: which one a number of a watch is for. %went_to: the path that the command has given it itself.
our ($calls, $space, $own_space, $view, $view_open, $whole, @top, %known, %apart_from, %watched, %made_in, %guarded, $asker, $request, %untold, @with_trees, @with_modules, %module_at, $has_own, $has_free, %closed, @asked, @read_only, %moved_to, %kept, @kept, %kept_by, %went_to);
# Told when somebody opens a file whose writers are just being looked for.
$SIG{IO} = 'IGNORE';

# What can be done while the mounts are made.
my (@folders, @covers);
sub begin_to_watch {
  my @all = fields(0, $watching);
  while (@all) {
    my ($kind, $first, $second) = splice @all, 0, 3;
    if ($kind eq 'fixed' || $kind eq 'hidden' || $kind eq 'first') { push @covers, { fixed => $kind ne 'hidden', root => $first, path => $second, is_free => $kind eq 'first' } }
    elsif ($kind eq 'missing') { push @covers, { root => $first, path => $second, is_missing => 1 } }
    else { note_folder(\@folders, $kind, $first, $second) }
  }
  # Folders stay open here.
  my $most = pack 'Q2', 0, 0;
  syscall($n{prlimit64}, 0, 7, 0, $most);
  substr($most, 0, 8) = substr $most, 8;
  syscall($n{prlimit64}, 0, 7, $most, 0);
  my $real = "$host/real";
  $whole = syscall($n{openat}, -100, $real, 0x280000, 0) if @with_trees || $has_own || $has_free;
  for (@folders) { know($_) if hold($_) || !$_->{git} }
  @read_only = map { "$_->{seen}/" } grep { $_->{git} && !$_->{free} } @folders;
  $changes = syscall($n{inotify_init1}, 0x80800);
  for (grep { !$_->{git} } @folders) { watch_real($_) }
  # What the command makes there is to be deleted at once, not only when this has been read.
  read_rest() if grep { $_->{is_missing} } @covers;
}
# With the other end of the filter. The process that has set it waits until this is done.
sub watch {
  open $calls, '+<&=', $listener or return 0;
  # Answers without a detour over another processor. Newer kernels only.
  ioctl $calls, 0x40082104, 1;
  my $root = "/proc/$command/root";
  $view_open = syscall($n{openat}, -100, $root, 0x280000, 0);
  return 0 if $view_open < 0;
  $view = "/proc/self/fd/$view_open";
  @top = stat $view;
  open $space, '<', "/proc/$command/ns/mnt" or return 0;
  open $own_space, '<', '/proc/self/ns/mnt' or return 0;
  for (grep { !$_->{git} } @folders) {
    # Where the folders of all running commands are.
    ($_->{commands} = called($_, '')) =~ s{[^/]+/[^/]+/\z}{};
    my $added = syscall($n{inotify_add_watch}, $changes, $_->{at}, $_->{carries} ? 0x10003cc : 0x10003c4);
    $made_in{$added} = $_ if $added >= 0;
    $must_look = 1 if $added < 0;
    my $now = "\0" x 256;
    renew_all($_) if syscall($n{newfstatat}, -100, $_->{real}, $now, 0) == 0 && $_->{since} ne join('.', (unpack 'x88 q2', $now));
  }
  # In a folder that is free, the settings are fixed themselves.
  my %links = map { ("$_->{seen}/config", "$_->{copy}{path}.link") } grep { $_->{free} && $_->{copy} } @folders;
  $_->{link} = $links{$_->{path}} for @covers;
  cover_again($_) for @covers;
  cover_settings(@folders);
  # The command can begin in such a folder, see "settle_places".
  $went = 1 if grep { $_->{project} && $cwd =~ m{\A\Q$_->{seen}\E/[^/]+/} } @folders;
  return 1;
}
# When another program puts new settings in the place of the old ones, the link to the command's copy goes with those. In a folder
# of the command's own, it stays.
sub cover_settings {
  for (grep { $_->{copy} && !$_->{locks} && !$_->{free} } @_) { cover_again({ fixed => 1, link => "$_->{copy}{path}.link", root => $_->{seen}, path => "$_->{seen}/config" }) }
}
# What the list or GoodVibes says about a folder: a new one, or something about the last one.
sub note_folder {
  my ($all, $kind, $first, $second) = @_;
  if ($kind eq 'never') { $all->[-1]{never}{$first} = 1 }
  elsif ($kind eq 'trees') { $all->[-1]{own_tree} = $first; push @with_trees, $all->[-1] }
  elsif ($kind eq 'asks') { $all->[-1]{asks} = $first; push @with_modules, $all->[-1] }
  elsif ($kind eq 'settings') { $all->[-1]{copy} = { git => 1, is_copy => 1, path => $first, seen => $all->[-1]{seen}, never => {}, inside => $all->[-1] } }
  elsif ($kind eq 'project') { @{$all->[-1]}{'project', 'carries', 'locks', 'all_stays'} = (1, $first ne '', $first eq 'git', $second ne '') }
  elsif ($kind eq 'of') { @{$all->[-1]}{'path', 'since'} = ($first, $second); $has_own = 1 }
  elsif ($kind eq 'held') { @{$all->[-1]}{'held', 'note'} = ($first, $second) }
  else {
    push @$all, { git => $kind ne 'own', free => $kind eq 'free', at => $first, path => $first, seen => $second, never => {} };
    $has_free = 1 if $kind eq 'free';
  }
}
# From now on, what the command does in it comes here.
sub know {
  my ($f) = @_;
  $f->{at} = $f->{real} if $f->{git};
  hold_own($f) if defined $f->{held};
  my @s = $f->{git} ? split / /, $f->{number} : stat $f->{at} or return;
  $f->{disk} = $s[0];
  $known{$s[1]} = $f;
  $apart_from{$f->{path}} = $f unless $f->{git};
  my $copy = $f->{copy} or return;
  return delete $f->{copy} unless hold($copy);
  # Git follows the link to the copy, and makes and renames its files right there.
  my @its = split / /, $copy->{number};
  @$copy{'at', 'disk'} = ($copy->{real}, $its[0]);
  $known{$its[1]} //= $copy;
}
# A real folder is opened once, and what the command does is done in the one that was opened. A command of another session can
# put a link in its place, and this process gets further than the command.
sub hold {
  my ($f) = @_;
  $f->{real} //= '/proc/self/fd/none';
  return keep_open($f, open_exactly($f->{path}));
}
# The same for a folder of the command's own that others can get to. "called" is where they find it.
sub hold_own {
  my ($f) = @_;
  my $open = open_exactly($f->{at});
  if ($open < 0 || (which_at($open, '', 0x1000))[1] ne $f->{held}) {
    $! = 40 if $open >= 0;
    failed($f->{at});
  }
  @$f{'called', 'at'} = ($f->{at}, "/proc/self/fd/$open");
}
# What everybody else calls something in a folder of the command's own.
sub called { my ($f, $name) = @_; return substr(($f->{called} // $f->{at}) . "/$name", length "$host/real") }
# Another folder gets the number of the one before, so that paths which begin with it lead to the new one.
sub keep_open {
  my ($f, $open) = @_;
  return 0 if $open < 0;
  if (defined $f->{open}) {
    syscall($n{dup3}, $open, $f->{open}, 0x80000);
    syscall($n{close}, $open);
  } else { @$f{'open', 'real'} = ($open, "/proc/self/fd/$open") }
  $f->{number} = join ' ', which_at($f->{open}, '', 0x1000);
  # A Git folder stays out of reach under another name, as it may get its old one back. It is held, so that nothing else has
  # its number.
  syscall($n{openat}, -100, $f->{real}, 0x280000, 0) if $f->{locks} && !$closed{$f->{number}}++;
  return 1;
}
sub watch_real {
  my ($f) = @_;
  my $added = syscall($n{inotify_add_watch}, $changes, $f->{real}, $f->{project} ? 0x10003c8 : 0x10003c0);
  $watched{$added} = $f if $added >= 0;
}
# Another program may have put a new folder there, or have made it only now.
sub follow {
  my ($f) = @_;
  my @s = lstat $f->{path};
  return if !@s || !-d _ || "$s[0] $s[1]" eq ($f->{number} // '') || !hold($f);
  watch_real($f);
  renew_all($f);
}
${PERL_PLACES}
# The disk and the number of what is at a path in an open folder, or with 0x1000 of that folder itself. Perl's own "stat" would have to
# go through /proc, which takes three times as long.
sub which_at {
  my ($in, $path, $how) = @_;
  my $all = "\0" x 256;
  return syscall($n{newfstatat}, $in, $path, $all, $how) == 0 ? unpack 'Q2', $all : ();
}
# Every folder on the way is watched, because one of them may be replaced as well. There can be thousands of covers in the same few
# folders: at the start each is watched once, and which covers a change is about is only looked for when there is one.
our (%on_the_way, %was_open, @all_covers);
sub cover_again {
  my ($c, $is_again) = @_;
  my ($path, $open, $at, %way) = ($c->{path}, -1);
  push @all_covers, $c if !$c->{is_known}++;
  for (0 .. ($is_again ? 1000 : 0)) {
    my $is_closed;
    $at = "$host/real$c->{root}";
    for (split m{/}, substr $path, 1 + length $c->{root}) {
      if (!$on_the_way{"$at/$_"}++ || $is_again) {
        # As well as what is watched for there already.
        my $added = syscall($n{inotify_add_watch}, $changes, $at, 0x210003c0);
        if ($added >= 0) { $guarded{$added}{$at} = $was_open{$at} = 1 }
        elsif ($! == 13 && $was_open{$at}) { $is_closed = 1 }
      }
      $at .= "/$_";
    }
    return if !$is_again && is_covered($c);
    $open = open_exactly($at);
    last unless ($is_closed || $open < 0 && $! == 13) && $is_again && open_way($c, \%way);
    syscall($n{close}, $open) if $open >= 0;
    $open = -1;
  }
  if ($c->{is_missing}) {
    syscall($n{close}, $open) if $open >= 0;
    # It can be a link as well.
    take_from_command($c, $at) if delete $c->{is_made};
    $open = -1;
  }
  if ($open < 0) { close_way(\%way) if %way; return }
  my @s = which_at($open, '', 0x1000);
  my $seen = substr $path, 1;
  my @shown = which_at($view_open, $seen, 0);
  my $is_same = @shown && $shown[0] == $s[0] && $shown[1] == $s[1];
  # The first one of these stays as it is.
  $c->{number} //= "$s[0] $s[1]" if $c->{is_free};
  my $is_first = $c->{is_free} && @shown && "$shown[0] $shown[1]" eq $c->{number};
  # In a folder of the command's own, the old one stays until the new one takes its place, which is closed from the start.
  my ($above, $name) = cut($path);
  my $is_apart = $apart_from{"$host/real$above"};
  # With a new Git folder comes everything else in it as well.
  follow($is_apart) if $is_apart && $is_apart->{locks};
  # 30: read-only.
  my $is_covered = !@shown || $is_first || ($is_apart ? $is_same : $c->{link} ? -l "$view$path" : $c->{fixed} ? syscall($n{faccessat}, $view_open, $seen, 2) != 0 && $! == 30 : !$is_same);
  my $is_folder = $is_covered || -d "/proc/self/fd/$open";
  my $source = $c->{fixed} ? $open : $is_folder ? "$host/empty" : "$host/real/dev/null";
  # Nobody can write to a link. Before Linux 6.5, one mark is exchanged for another.
  $is_covered || $c->{link} && show($c->{link}, $path) || show($source, $path, 1, $is_apart) || $is_apart && put_new($is_apart, $name, $source, $is_folder, 0, 1);
  # Under another name it stays out of reach, as it may get its old one back. It is held, so that nothing else has its number.
  syscall($n{close}, $open) unless $is_apart && !$closed{"$s[0] $s[1]"}++;
  close_way(\%way) if %way;
}
# Whether something is as it should be, with as few steps as that takes. If it says no, "cover_again" looks closer.
sub is_covered {
  my ($c) = @_;
  my ($path, $seen) = ($c->{path}, substr $c->{path}, 1);
  return 0 if !$c->{fixed} || $apart_from{"$host/real" . (cut($path))[0]};
  return !lstat("$view$path") || -l _ if $c->{link};
  # 30: read-only. 2: it isn't there.
  return syscall($n{faccessat}, $view_open, $seen, 2) != 0 && ($! == 30 || $! == 2) if !$c->{is_free};
  my ($real, $shown) = (join(' ', which_at(-100, "$host/real$path", 0x100)), join ' ', which_at($view_open, $seen, 0));
  return 0 if $real eq '' || $real ne $shown;
  $c->{number} = $real;
  return 1;
}

${PERL_ANSWERS}
# The calls that make, delete and rename files, and where each has the folder that its path begins in, and that path. Without such a
# folder (-1), it is the one the program is in.
my %paths_in = map { my ($name, @at) = split / /; defined $n{$name} ? ($n{$name} => \@at) : () } 'open -1 0', 'openat 0 1', 'mkdir -1 0', 'mkdirat 0 1',
  'unlink -1 0', 'rmdir -1 0', 'unlinkat 0 1', 'rename -1 0 -1 1', 'renameat 0 1 2 3', 'renameat2 0 1 2 3', 'link -1 0 -1 1', 'linkat 0 1 2 3',
  'chmod -1 0', 'fchmodat 0 1', 'fchmodat2 0 1', 'utimensat 0 1', 'chown -1 0', 'lchown -1 0', 'fchownat 0 1';
# The ones about something that is open, without a path. "utimensat" can be both.
my %of_open = map { defined $n{$_} ? ($n{$_} => 1) : () } 'fchmod', 'fchown', 'fsetxattr', 'fremovexattr';
# Those that go on where a link at the end of the path leads, an opening only without this flag.
my %through = map { defined $n{$_} ? ($n{$_} => /\Aopen/ ? 0200 : 0) : () } 'open', 'openat', 'chmod', 'fchmodat', 'fchmodat2', 'utimensat', 'chown', 'fchownat';
# Those that read a link: the same two, and where its text goes, and how much of it.
our %reads_link = map { my ($name, @at) = split / /; defined $n{$name} ? ($n{$name} => \@at) : () } 'readlink -1 0 1 2', 'readlinkat 0 1 2 3';
# The C library changes the permissions of something that is open by such a path.
our $OPEN_BY_PATH = qr{\A/proc/(?:self|thread-self|\d+)/fd/(\d+)\z};
# Where this process finds the link of a process that a path of the program begins with, such as /proc/self/cwd or /dev/fd/3, and what
# comes behind it. The numbers of processes are those that the command sees.
sub process_link {
  my ($who, $link, $rest) = $_[0] =~ m{\A/(?:proc/(self|thread-self|\d+)|dev(?=/fd/))/(cwd|root|fd/\d+)(/.*)?\z}s or return;
  return ("/proc/$asker/$link", $rest // '') if ($who // 'self') =~ /self/;
  return is_at_home() ? ("$view/proc/$who/$link", $rest // '') : ();
}
# A path of the program, without such a link at its beginning, which would lead this process somewhere else, or nowhere. $is_folder: the
# path is that of a folder, which can also be the link itself.
sub way_at {
  my ($at, $is_folder) = @_;
  my $path = text_at($at) // return;
  return $path if index($path, '/proc/') != 0 && index($path, '/dev/fd/') != 0;
  my ($link, $rest) = process_link($path);
  return $path unless defined $link && ($is_folder || $rest =~ m{[^/]});
  my ($to, @s) = (readlink($link) // '', stat $link);
  # For a program with another top folder, a path from there means something else.
  if ($link =~ m{/root\z}) { return $path unless @s && $s[0] == $top[0] && $s[1] == $top[1]; $to = '/' }
  return $to =~ m{\A/} ? "$to$rest" : $path;
}
# Whether nothing is said about the folder that a call is for, so that it goes on. Nearly all of them are such calls: four for each
# branch that Git fetches, and one for each file that is deleted with a folder. So this looks for nothing else, with as few steps as
# it can, and says no wherever "place_of" has to look closer.
sub is_elsewhere {
  my ($number, $given) = @_;
  if ($of_open{$number} || $number == $n{utimensat} && !$given->[1]) {
    my $path = readlink("/proc/$asker/fd/" . ($given->[0] & 0xffffffff)) // return 1;
    return !grep { index($path, $_) == 0 } @read_only;
  }
  return !defined nameless_at($reads_link{$number}, $given) if $reads_link{$number};
  my ($from, $at, $to_from, $to_at) = @{$paths_in{$number} // return 0};
  # A file without a name is made in the folder that the path is of, not in the one above it.
  return 0 if ($through{$number} // 0) && $given->[$at + 1] & 020000000;
  my $path = way_at($given->[$at]) // return 0;
  my $cut = 1 + rindex $path, '/';
  return 0 if $cut == length $path || @pending || index($path, '/proc/') == 0 && $path =~ $OPEN_BY_PATH;
  my $above = substr $path, 0, $cut;
  my $folder = ord $path == 47 ? undef : $from < 0 ? 0xffffff9c : $given->[$from] & 0xffffffff;
  # Something that is renamed or linked nearly always stays in its folder.
  if (defined $to_at) {
    my $to = way_at($given->[$to_at]) // return 0;
    return 0 if $cut == length $to || $cut != 1 + rindex($to, '/') || $above ne substr $to, 0, $cut;
    return 0 if defined $folder && $folder != ($to_from < 0 ? 0xffffff9c : $given->[$to_from] & 0xffffffff);
  }
  my $start = !defined $folder ? '' : $folder == 0xffffff9c ? "/proc/$asker/cwd" : "/proc/$asker/fd/$folder";
  my ($in, $dir, $all) = (defined $folder ? (-100, "$start/$above") : ($view_open, ".$above"), "\0" x 256);
  # A "stat" of Perl takes three times as long, as its path has to begin in /proc.
  return 0 if syscall($n{newfstatat}, $in, $dir, $all, 0) != 0;
  my ($disk, $its) = unpack 'Q2', $all;
  return 0 if $known{$its} || $cut && $disk == $top[0];
  # A link can lead to such a folder.
  my $flag = $through{$number};
  return 0 if defined $flag && !($flag && $given->[$at + 1] & $flag) && syscall($n{readlinkat}, $in, defined $folder ? "$start/$path" : ".$path", $all, 1) > 0;
  return 1 if !@with_trees;
  # 30: read-only.
  return 0 if @with_modules && syscall($n{faccessat}, $in, $dir, 2) != 0 && $! == 30;
  $above = (readlink($start) // '') . "/$above" if defined $folder;
  # The files of the session's own worktree can have such a path too.
  return index($above, '/worktrees/') < 0 || !(() = trees_around($above));
}
# Where this process finds the link that a call reads, if it is that of something open, or of the folder or the file of a program, and says
# a path where the command doesn't see that: the kernel has none any more for something that was moved, see "name_of".
sub nameless_at {
  my ($at, $given) = @_;
  my $path = text_at($given->[$at->[1]]) // return;
  return unless $path =~ m{(?:\A|/)(?:\d+|cwd|exe)\z} || $path eq '';
  if ($path eq '' || ord $path != 47) {
    my $folder = $at->[0] < 0 ? 0xffffff9c : $given->[$at->[0]] & 0xffffffff;
    my $start = readlink($folder == 0xffffff9c ? "/proc/$asker/cwd" : "/proc/$asker/fd/$folder") // return;
    $path = $path eq '' ? $start : "$start/$path";
  }
  $path =~ s{\A/(?:proc/(?:thread-)?self(?=/)|dev(?=/fd/))}{/proc/$asker} or $path = "$view$path";
  my ($who) = $path =~ m{\A((?:\Q$view\E)?/proc/\d+)/} or return;
  return is_nameless($path, $who) ? $path : undef;
}
sub is_nameless {
  my ($path, $who) = @_;
  my $to = readlink($path) // return 0;
  return 0 if ord $to != 47;
  my @s = stat $path or return 0;
  my @shown = stat "$view$to";
  return 0 if @shown && $shown[0] == $s[0] && $shown[1] == $s[1];
  # Something that is deleted was on the same disk as the folder that it was in.
  return 0 if $to =~ m{\A(.+)/[^/]+ \(deleted\)\z}s && (@shown = stat "$view$1") && $shown[0] == $s[0];
  my @space = stat "$who/ns/mnt";
  return @space && $space[1] == (stat $space)[1] && is_at_home();
}
# Says in which folder a program is, as the kernel does. That finds none from when another program has moved the folder until the program
# has been led there, and it can be moved between two steps.
sub tell_folder {
  my ($to, $length) = @_;
  my $link = "/proc/$asker/cwd";
  my $name = readlink($link) // return;
  return unless is_at_home();
  $name = name_of($link) // return if is_nameless($link, "/proc/$asker");
  return if $name =~ m{ \(deleted\)\z|\A[^/]};
  # 34: there is no room for it.
  return $length > length $name ? tell_text($to, "$name\0") : 34;
}
sub tell_text {
  my ($to, $text) = @_;
  my ($from, $there) = (pack('P Q', $text, length $text), pack 'Q2', $to, length $text);
  return syscall($n{process_vm_writev}, $asker, $from, 1, $there, 1, 0) == length $text ? (0, length $text) : 14;
}
sub act_more { my ($number, @given) = @_; return $number == $n{getcwd} ? tell_folder(@given) : act_on_more(@_) }
# With $is_target, something is to be renamed to that: also to new settings for Git. $is_refused is about the last one asked for.
# $links counts them for a call that goes on where a link leads. It is false for one that is about the link itself.
our $is_refused;
sub place_of {
  my ($folder, $at, $is_target, $links) = @_;
  $is_refused = 0;
  my $path = way_at($at) // return;
  if (substr($path, -1) eq '/') {
    $path =~ s{/+\z}{};
    $links = 0;
  }
  my $cut = rindex $path, '/';
  my $name = substr $path, $cut + 1;
  return if $name eq '' || $name eq '.' || $name eq '..';
  $folder = unpack 'l', pack('L', $folder & 0xffffffff);
  my $start = ord $path == 47 ? $view : $folder == -100 ? "/proc/$asker/cwd" : "/proc/$asker/fd/$folder";
  my $above = $cut < 0 ? '' : '/' . substr $path, 0, $cut;
  # The two folders of the last call, see "between".
  my $dir = "$start$above";
  @asked = ($asked[-1] // (), $dir);
  my @s = stat $dir;
  if ($cut >= 0 && (!@s || $s[0] == $top[0])) {
    # A link on the way leads to nowhere from here, or to an empty folder, because this process sees other mounts.
    my $open = open_in($view, (ord $path == 47 ? '' : readlink($start) // return) . $above) // return;
    $dir = "/proc/self/fd/$open";
    @s = stat $dir;
  }
  my $found = @s ? $known{$s[1]} : undef;
  $found = undef if $found && $found->{disk} != $s[0];
  # The command sees one of these names as a link that is not its own.
  if ($links && @s && !($found && $found->{never}{$name}) && defined(my $to = readlink "$dir/$name")) {
    # What a link of a process leads to, such as /proc/1/fd/3, isn't what its text says.
    return if $links > 40 || substr($to, -1) eq '/' || $s[0] == ((stat "$view/proc")[0] // 0);
    $to = substr($path, 0, $cut + 1) . $to unless ord $to == 47;
    return place_of($folder, \$to, 0, $links + 1);
  }
  # The command itself does what it wants there, except that it gives nothing one of these names.
  my $is_for_copy = $found && $found->{copy} && $is_target && $name eq 'config';
  $is_refused = $found->{never}{$name} if $found && ($found->{free} || $found->{locks}) && !$is_for_copy;
  # Nothing is mounted on a link, so only this keeps it there.
  $is_refused = 2 if $is_refused && -l "$dir/$name";
  return if $found && $found->{free} && !$is_for_copy;
  if (!$found && @with_trees && @s) {
    my $seen = (ord $path == 47 ? '' : readlink($start) // '') . $above;
    # Everything in the modules is read-only (30) until it is first used.
    $found = place_in_modules($seen, @s) if @with_modules && syscall($n{faccessat}, -100, $dir, 2) != 0 && $! == 30;
    $found = place_in_trees($seen, @s) if !$found && $seen =~ m{/worktrees(?:/|\z)};
  }
  # One that the command has closed to itself: the kernel says so.
  return if $found && !$found->{git} && ($s[2] & 0300) != 0300;
  # The folder with the worktrees can be made, and deleted while there is none in it.
  return unless $found && (!$found->{never}{$name} || defined $found->{tree} || $name eq 'worktrees' && defined $found->{own_tree} || $is_for_copy);
  return unless is_at_home();
  follow($found) unless $found->{git};
  # Git's settings are closed, and the command has a copy of them. Git writes new ones beside it, and so does whoever doesn't see
  # that they are somewhere else.
  return ($found->{copy}, $name) if $is_for_copy || $found->{copy} && !$found->{locks} && $name eq 'config.lock';
  return ($found, $name, $found->{never}{$name});
}
# Whether the program that asks sees what the command sees, and still waits for an answer. In a sandbox of its own it has other mounts,
# and those count for it.
sub is_at_home {
  my @space = stat "/proc/$asker/ns/mnt";
  my @its_top = stat "/proc/$asker/root";
  return @space && @its_top && $space[1] == (stat $space)[1] && $its_top[0] == $top[0] && $its_top[1] == $top[1] && is_waiting();
}
# Opens a path to refer to it, from the top folder of the command or of the whole computer.
sub open_in {
  my ($top, $path) = @_;
  my $how = pack 'Q3', 0x280000, 0, 0x10;
  my ($in, $open) = $top =~ /(\d+)\z/ ? $1 + 0 : -1;
  # Linux asks for another try when anything was renamed or mounted somewhere while it followed a "..".
  do { $open = syscall($n{openat2}, $in, $path, $how, 24) } while $open < 0 && $! == 11;
  $open = walk_in($in, $path) if $open < 0 && ($! == 38 || $! == 1);
  return if $open < 0;
  push @opened, $open;
  return $open;
}
# The repository whose worktrees this folder is among, if there is one, and where it really is.
sub trees_around {
  my ($path) = @_;
  my $open = open_in($view, $path) // return;
  my $seen = readlink "/proc/self/fd/$open";
  my ($g) = grep { index("$seen/", "$_->{seen}/worktrees/") == 0 } @with_trees or return;
  return ($g, $seen);
}
sub remove {
  my ($folder, $at, $flags) = @_;
  my ($f, $name) = place_of($folder, $at) or return +($is_refused || 0) == 2 ? 30 : undef;
  return remove_there($f, $name, $flags);
}
sub make_file {
  my ($id, $folder, $at, $flags, $mode) = @_;
  return make_nameless(@_) if $flags & 020000000;
  # Openings that make no file come here as well where there are submodules or a copy of the settings.
  # With a slash at its end, a path is that of a folder, which none of them opens.
  return if !($flags & 0103) || (text_at($at) // '') =~ m{/\z};
  # "openat2" is for programs that say which links they follow.
  my $links = !($flags & (0200 | $n{nofollow})) && unpack('x16 l', $request) != $n{openat2};
  my ($f, $name, $is_closed) = place_of($folder, $at, 0, $links) or return;
  return make_file_there($id, $f, $name, $is_closed, $flags, $mode);
}
sub make_folder {
  my ($folder, $at, $mode) = @_;
  my ($f, $name, $is_closed) = place_of($folder, $at) or return $is_refused ? 30 : undef;
  return make_folder_there($f, $name, $is_closed, $mode);
}
sub read_changes {
  my $events = "\0" x 16384;
  my $got = syscall($n{read}, $changes, $events, 16384);
  return 0 if $got <= 0;
  note_changes($events, $got);
  return 1;
}

my ($has_rest, $has_older_calls);
sub read_rest {
  $has_rest++ or eval <<'END_OF_REST' . '; 1' or print STDERR $@;
# Something the command has made for a worktree that it can't change: Git would go by it there. Before Linux 5.9, nothing can keep
# it from that. So that it isn't there again and again, the command can only read the folder of that worktree from then on.
sub take_from_command {
  my ($c, $at) = @_;
  my ($above, $name) = cut($at);
  my $in = open_exactly($above);
  return if $in < 0;
  my $path = "/proc/self/fd/$in/$name";
  return syscall($n{close}, $in) unless lstat $path;
  my $is_done = unlink($path) || rmdir $path;
  my ($folder) = cut($c->{path});
  my $seen = "$view$folder";
  # 30: read-only. The Git folder itself stays open: commits need it.
  my $is_shut = $folder =~ m{/worktrees/[^/]+\z} && (syscall($n{faccessat}, -100, $seen, 2) != 0 && $! == 30 || show($in, $folder, 1));
  $is_done ||= delete_whole($path);
  syscall($n{close}, $in);
  return if !$is_done || $c->{is_told}++;
  tell_kept("$c->{path} was deleted: it belongs to another worktree of the repository." . ($is_shut ? " This command can only read $folder from now on." : ''));
}
# The command can close a folder on the way to itself, and to this process with that. What could be read before is opened
# again. Returns how many have been, and notes in $way for each what it had, and what it has now.
sub open_way {
  my ($c, $way) = @_;
  my ($at, $done) = ("$host/real$c->{root}", 0);
  for (split m{/}, substr $c->{path}, 1 + length $c->{root}) {
    my $open = open_exactly($at);
    last if $open < 0;
    my $mode = (stat "/proc/self/fd/$open")[2] & 07777;
    my $more = ($was_open{$at} ? 0500 : 0100) & ~$mode;
    if ($more && chmod $mode | $more, "/proc/self/fd/$open") { $way->{$at} = [$mode, $mode | $more]; $done += 1 }
    syscall($n{close}, $open);
    $at .= "/$_";
  }
  return $done;
}
# Closes these again as the command had, unless it has changed them since. What is in a folder comes first.
sub close_way {
  my ($way) = @_;
  for my $at (sort { length $b <=> length $a } keys %$way) {
    my $open = open_exactly($at);
    next if $open < 0;
    my ($before, $opened) = @{$way->{$at}};
    chmod $before, "/proc/self/fd/$open" if ((stat "/proc/self/fd/$open")[2] & 07777) == $opened;
    syscall($n{close}, $open);
  }
}
# The command has opened a folder of the project that was closed: so is the real one, before anything is made there.
sub open_project {
  my $done = 0;
  for my $f (grep { $_->{project} } values %known) {
    my ($own, $real) = map { (stat $_)[2] } $f->{at}, $f->{real};
    $done += chmod $own & 07777, $f->{real} if defined $own && defined $real && ($own & 0300) == 0300 && ($real & 0300) != 0300;
  }
  return $done;
}

sub act_on_more {
  my ($number, @given) = @_;
  my $here = 0xffffff9c;
  return change_mode($here, @given) if $number == $n{chmod};
  return put_link($here, $given[0], $here, $given[1]) if $number == $n{link};
  return change_times(@given) if $number == $n{utimensat};
  return put_pointer(@given) if $number == $n{symlinkat};
  return put_pointer($given[0], $here, $given[1]) if $number == $n{symlink};
  return ($given[4] & 0x1400 ? name_nameless(@given) : undef) // put_link(@given[0 .. 4]) if $number == $n{linkat};
  if (my $at = $reads_link{$number}) { return tell_name(nameless_at($at, \@given), @given[@$at[2, 3]]) }
  return $number == $n{fchmodat} || $number == $n{fchmodat2} ? change_mode(@given) : act_on_rest($number, @given);
}
${PERL_REST_IN_GIT}

# Whether the one that asks still waits for an answer: another program can have its number by now. This way to ask is the
# first one there was, and still there.
sub is_waiting { my $id = substr $request, 0, 8; return ioctl $calls, 0x80082102, $id }

# The submodules of a repository: which of their Git folders this is, or a folder in one. There can be thousands of them, so
# GoodVibes says what is closed in one when the command first changes something there.
sub place_in_modules {
  my ($path, @s) = @_;
  my $open = open_in($view, $path) // return;
  my $seen = readlink "/proc/self/fd/$open";
  my ($g) = grep { index($seen, "$_->{seen}/modules/") == 0 } @with_modules or return;
  my $m = module_with($seen) || begin_module($g, $seen) || return;
  my $found = $m;
  my ($rest, $first) = substr($seen, length $m->{seen}) =~ m{\A/(([^/]+).*)\z}s;
  if (defined $rest) {
    # The folders in it are open now, but not to a program that has been in one since before.
    return if $m->{never}{$first};
    $found = { git => 1, inside => $m, never => {}, seen => $seen };
    hold_in($found, $m, $rest) or return;
    push @opened, $found->{open};
  }
  return $found->{number} eq "$s[0] $s[1]" ? $found : undef;
}
# The submodule that is known for this path, or a folder in one with something closed in it. A submodule that has been
# replaced isn't known any more, and one in its modules never was.
sub module_with {
  my ($seen) = @_;
  for (my $at = $seen; $at ne ''; $at =~ s{/[^/]*\z}{}) {
    my $m = $module_at{$at} or next;
    return if index(substr($seen, length $at) . '/', '/modules/') == 0;
    my @now = lstat $m->{path};
    return $m if @now && "$now[0] $now[1]" eq $m->{number};
    # What is known about its worktrees still needs the old one, so that stays open.
    my @its = grep { $_->{module} == $m->{module} } values %module_at;
    delete @known{map { (split / /, $_->{number})[1] } @its};
    delete @module_at{map { $_->{seen} } @its};
    @with_trees = grep { $_ != $m->{module} } @with_trees;
    return;
  }
  return;
}
sub begin_module {
  my ($g, $seen) = @_;
  my @all = split /\0/, ask($g->{asks}, $seen);
  my (@folders, @mounts);
  while (@all) {
    my ($kind, $first, $second) = (splice(@all, 0, 3), '', '');
    if ($kind eq 'bind' || $kind eq 'link') { push @mounts, [$first, $second] } else { note_folder(\@folders, $kind, $first, $second) }
  }
  my $m = $folders[0] or return;
  if (grep { !hold($_) } @folders) { @with_trees = grep { $_ != $m } @with_trees; return }
  for (@folders) { $_->{module} = $m; $module_at{$_->{seen}} = $_; know($_) }
  for my $f (@folders) {
    # One with something closed further down stays as it is too, and what the command makes there comes here.
    show_folders($f, sub { my $path = "$f->{seen}/$_[0]/"; return $f->{never}{$_[0]} || grep { index("$_->{seen}/", $path) == 0 } @folders });
  }
  show(@$_) for @mounts;
  cover_settings(@folders);
  return module_with($seen);
}
# Shows the folders in a folder that is read-only as a whole, except for the closed ones.
sub show_folders {
  my ($f, $is_closed) = @_;
  my $path = $f->{real};
  opendir my $all, $path or return 0;
  for (readdir $all) { show("$path/$_", "$f->{seen}/$_") if $_ ne '.' && $_ ne '..' && !-l "$path/$_" && -d _ && !$is_closed->($_) }
  return 1;
}

# The worktrees of a repository: which of its folders this is, if it is one of those. Looked for each time, because
# they come and go.
${PERL_TREES_WHEN_NEEDED}
sub place_in_trees {
  my ($path, @s) = @_;
  my ($g, $seen) = trees_around($path) or return;
  read_trees();
  my $top = $g->{trees_in} ||= { git => 1, in_trees => 1, trees => $g->{own_tree}, never => {}, seen => "$g->{seen}/worktrees" };
  hold_in($top, $g, 'worktrees') or return;
  my ($id, $rest) = substr($seen, length $top->{seen}) =~ m{\A(?:/([^/]+)(/.*)?)?\z}s;
  my $found = $top;
  if (defined $id) { $found = tree_in($top, $id) // return }
  if (defined $rest) {
    return if is_closed_to($found, $rest);
    my $t = $found;
    $found = $t->{folders}{$rest} ||= { git => 1, in_trees => 1, inside => $t, never => {}, seen => "$t->{seen}$rest", is_tables => $rest eq '/reftable' };
    hold_in($found, $t, substr $rest, 1) or return;
    # There can be many of these: only for this call.
    push @opened, delete $found->{open};
  }
  return $found->{number} eq "$s[0] $s[1]" ? $found : undef;
}
# The same as "hold", for a folder in one that is open.
sub hold_in {
  my ($f, $above, $path) = @_;
  return keep_open($f, open_exactly_in($above->{real}, $path));
}
sub tree_at { return $_[0]{real} }
sub tree_path { return $_[0]{seen} }
sub begin_tree {
  my ($t) = @_;
  my $number = delete $t->{number};
  @$t{'git', 'seen'} = (1, "$t->{above}{seen}/$t->{tree}");
  # Another one may be there since it was looked at.
  hold_in($t, $t->{above}, $t->{tree}) && $t->{number} eq $number or return 0;
  return show_folders($t, sub { return is_closed_to($t, "/$_[0]") });
}
# Follows a path before Linux 5.6: one step after the other, so that no link leads out of the top folder (open_in).
sub walk_in {
  my ($top, $path) = @_;
  my @left = grep { $_ ne '' && $_ ne '.' } split m{/}, $path;
  my $straight = join '/', @left;
  # Nearly always, there is no link on the way.
  my $open = $straight eq '' ? -1 : open_checked($top, $straight, (readlink("/proc/self/fd/$top") // '') =~ s{/\z}{}r . "/$straight");
  return $open if $open >= 0;
  my $here = '.';
  my @way = syscall($n{openat}, $top, $here, 0x280000, 0);
  return -1 if $way[0] < 0;
  my ($links, $error) = (0, 0);
  while (@left && !$error) {
    my $name = shift @left;
    next if $name eq '' || $name eq '.';
    if ($name eq '..') { syscall($n{close}, pop @way) if @way > 1; next }
    my $next = syscall($n{openat}, $way[-1], $name, 0x280000 | $n{nofollow}, 0);
    if ($next < 0) { $error = $! + 0; next }
    my $text = "\0" x 4096;
    my $length = syscall($n{readlinkat}, $next, $itself, $text, 4096);
    if ($length < 0) { push @way, $next; next }
    syscall($n{close}, $next);
    # What a link of a process leads to, such as /proc/1/fd/3, isn't what its text says. In /proc itself (1) are only others.
    my @in = stat "/proc/self/fd/$way[-1]";
    if (++$links > 40 || $in[1] != 1 && $in[0] == (stat '/proc')[0]) { $error = 40; next }
    $text = substr $text, 0, $length;
    if (ord $text == 47) { syscall($n{close}, pop @way) while @way > 1 }
    unshift @left, split m{/}, $text;
  }
  $open = $error ? -1 : pop @way;
  syscall($n{close}, $_) for @way;
  $! = $error if $error;
  return $open;
}
sub real_at { my $open = open_in($whole, $_[0]) // return; return "/proc/self/fd/$open" }
sub may_change {
  my ($path) = @_;
  my ($above) = $path =~ m{\A(.*)/}s;
  my $open = open_in($view, $above) // return 0;
  my $real = real_at($above) // return 0;
  my $at = "/proc/self/fd/$open";
  my @s = stat $at;
  my @r = stat $real;
  return @s && @r && $s[0] == $r[0] && $s[1] == $r[1] && syscall($n{faccessat}, -100, $at, 2) == 0;
}
# What the command writes there. It sees it in the place of a gitdir at once: only its writing calls come here.
my $scratches = 0;
sub make_scratch {
  my ($t, $name, $text) = @_;
  my $path = "$host/worktree-" . ++$scratches;
  write_new($path, $text) or return;
  if ($name eq 'gitdir') { lstat "$t->{real}/gitdir" or put_in_tree($t, 'gitdir', '') or return; show($path, "$t->{seen}/gitdir") }
  return $path;
}
sub tell_kept { print STDERR "goodvibes: $_[0]\n" }

# Whether a "stat" is of something made by make_mark. The one for a file can have been written to since then (tell_written).
sub is_mark {
  my ($mode, $size, $read, $changed) = @_[2, 7 .. 9];
  my $is_as_made = defined $mode && $changed == ${MOUNT_POINT_TIME};
  return $is_as_made && $mode >> 12 == 4 || defined $mode && $mode >> 12 == 8 && !$size && ($is_as_made || $read == ${MOUNT_POINT_TIME});
}
sub mark { my @s = lstat $_[0]; return @s ? is_mark(@s) ? 1 : 0 : undef }
sub take_mark { return rmdir $_[0] || unlink $_[0] }
# Before a mark goes that something is mounted on, see "keep_those_in". Nearly always, nobody has any of that open.
sub keep_names {
  my ($f, $name) = @_;
  my $path = "$f->{seen}/$name";
  # Takes nothing away: with 4, the kernel says 11 the first time that nobody uses it. 8: not where a link leads.
  my $is_used = syscall($n{setns}, fileno $space, 0x20000) == 0 && syscall($n{umount2}, $path, 12) != 0 && $! != 11;
  syscall($n{setns}, fileno $own_space, 0x20000) == 0 or exit 126;
  keep_those_in($path) if $is_used;
}

# Whether there is a real entry under this name (1), one of the command's own (0), or none. What another program has just
# made is shown first. A link is real if it is the same in both folders.
sub shown {
  my ($f, $name) = @_;
  my ($real, $here) = ("$f->{real}/$name", "$f->{at}/$name");
  renew($f, $name) unless defined mark($here);
  my $is_mark = mark($here);
  return defined $is_mark && !$is_mark && -l $here && readlink($here) eq (readlink($real) // '') ? 1 : $is_mark;
}
# Forgets what was known about names, and notes which links are there now.
sub note_links {
  my ($f, @names) = @_;
  for (@names) {
    delete $f->{carried}{$_};
    delete $f->{put}{$_};
    my $link = readlink "$f->{at}/$_";
    $f->{put}{$_} = $link if defined $link;
  }
}

# Gives what the command has made a name in the real folder too, so that it is there for every other program: the same file,
# or a link to a folder. When the command ends, GoodVibes moves the folder there.
sub carry {
  my ($f, $name) = @_;
  return if $f->{never}{$name};
  my ($real, $here) = ("$f->{real}/$name", "$f->{at}/$name");
  my $is_mark = mark($here);
  my $was = $f->{carried}{$name};
  my @own = defined $is_mark && !$is_mark ? identity($f, $name) : ();
  # When it was made, see "is_behind". Later on, the command may have read it.
  if ($f->{locks}) { @own ? $f->{born}{$name} //= moment_of($here) : delete $f->{born}{$name} }
  return if $was && @own && $own[0] == $was->[0] && $own[1] == $was->[1];
  drop_other($real, @{delete $f->{carried}{$name}}) if $was;
  # Not a link that was in the real folder and is gone from there by now.
  return if !@own || defined $f->{put}{$name} && -l $here && $f->{put}{$name} eq readlink $here;
  have_real($f);
  $real = "$f->{real}/$name";
  my $done = defined $own[2] ? symlink $own[2], $real : link $here, $real;
  $f->{carried}{$name} = [@own] if $done;
}
# The real folder may not exist yet.
sub have_real {
  my ($f) = @_;
  return follow($f) if lstat $f->{path};
  my $open = folder_at($f->{path}, 0777);
  return if $open < 0;
  syscall($n{close}, $open);
  watch_real($f) if hold($f);
}

# That other name goes with the first one, and before it: whatever happens in between, no two names are left for one file.
sub uncarry {
  my ($f, $name) = @_;
  delete $f->{carried}{$name};
  delete $f->{born}{$name};
  drop_other("$f->{real}/$name", identity($f, $name));
}
sub identity { my ($f, $name) = @_; my $path = "$f->{at}/$name"; my @s = lstat $path; return ($s[0], $s[1], -l _ ? readlink $path : -d _ ? called($f, $name) : undef) }
sub drop_other {
  my ($real, $disk, $number, $link) = @_;
  my @s = lstat $real or return;
  unlink $real if defined $link ? -l _ && readlink($real) eq $link : $s[0] == $disk && $s[1] == $number;
}

sub remove_there {
  my ($f, $name, $flags) = @_;
  if ($f->{in_trees}) { my $error = remove_in_tree($f, $name, $flags & 0x200); return $error if defined $error }
  my ($path, $here) = ("$f->{real}/$name", "$f->{at}/$name");
  my $is_real = $f->{git} || shown($f, $name);
  return 2 unless defined $is_real;
  return 1 if all_stays($f, $is_real);
  uncarry($f, $name) unless $is_real;
  my $error = ($flags & 0x200 ? rmdir($is_real ? $path : $here) : unlink($is_real ? $path : $here)) ? 0 : $! + 0;
  if (!$is_real) { carry($f, $name) if $error }
  elsif (!$f->{git} && (!$error || $error == 2)) {
    keep_names($f, $name) if mark($here);
    take_mark($here);
    note_links($f, $name);
    return 0;
  }
  # Some programs write to the settings themselves, and have this file only for as long as that takes.
  my $copy = $f->{is_copy} ? $f : $f->{copy};
  ask_to_save($copy) if $copy && $name eq 'config.lock' && !$error;
  return $error;
}
# Has GoodVibes save what the command has written to its copy. When GoodVibes or another program puts new settings in the place of
# the real ones, a command sees those until the link is there again (cover_settings), and would leave out what isn't saved yet. So
# the link is there before the command goes on.
sub ask_to_save {
  my ($copy) = @_;
  ask($copy->{path} =~ s{[^/]+\z}{${QUESTIONS}}r, substr $copy->{path}, length "$host/real");
  # There are never more than 16384 changes.
  for (1 .. 64) { read_changes() or last }
}

# Before Linux 5.9: what Git has in its folder for the worktree of another session stays there.
sub all_stays {
  my ($f, $is_real) = @_;
  return 0 unless $f->{all_stays} && $is_real;
  tell_kept("$f->{seen} was not deleted: it belongs to a worktree that this command can't change.") unless $f->{told}++;
  return 1;
}

sub move {
  my ($folder, $at, $to_folder, $to_at, $flags) = @_;
  @asked = ();
  my ($f, $from, $is_closed) = place_of($folder, $at);
  return 30 if ($is_refused || 0) == 2;
  return unless $f || $has_own || $has_free || @with_trees;
  my ($g, $to, $is_closed_to) = place_of($to_folder, $to_at, !$flags);
  # 30: as if the folder was read-only, which it is on newer kernels.
  return 30 if $is_refused;
  my $beside = $g && $g->{is_copy} && $g != ($f // 0) && $g->{inside};
  if ($beside && ($beside->{locks} || $beside->{free})) {
    return $f == $beside ? save_settings($f, $from) : 18 if $f;
    my ($above, $name) = path_at($folder, $at) or return 18;
    my $open = open_in($view, $above) // return 18;
    return take_settings($g, entry_at($above, $name, $open));
  }
  # From a folder of the Git folder. The copy is on another disk for the program, but the settings are not.
  if ($beside && !$f && !$flags && $to eq 'config') {
    my ($above, $name) = path_at($folder, $at);
    my $open = defined $name ? open_in($view, $above) : undef;
    return take_settings($g, entry_at($above, $name, $open)) if defined $open && index(readlink("/proc/self/fd/$open") . '/', "$beside->{seen}/") == 0;
  }
  # Two folders of one submodule, for a program that has been in one since before it was opened.
  my $is_same = $f && $g && ($f == $g || !$f->{in_trees} && !$g->{in_trees} && $f->{git} && ($f->{inside} || $f) == ($g->{inside} || $g));
  return between(0, $f, $from, $folder, $at, $g, $to, $to_folder, $to_at, $flags) unless $is_same;
  if ($f->{in_trees}) { my $error = move_in_tree($f, $from, $to, $flags); return $error if defined $error }
  elsif ($is_closed || $is_closed_to) { return }
  if ($f->{git}) {
    my ($path, $path_to) = ("$f->{real}/$from", "$g->{real}/$to");
    return rename_with($path, $path_to, $flags) unless $g->{is_copy} && !$flags;
    my $error = rename_to_copy($path, $path_to);
    ask_to_save($g) if !$error && $to eq 'config';
    return $error;
  }
  my ($real, $real_to, $here, $here_to) = map { ("$_/$from", "$_/$to") } @$f{'real', 'at'};
  return if $flags & ~3;
  return save($f, $from, $to, $flags) if $f->{locks} && !($flags & 2) && !(mark($here) // 1) && -f _;
  my ($is_real, $is_real_to) = (shown($f, $from), shown($f, $to));
  return 2 unless defined $is_real;
  return 1 if all_stays($f, $is_real) || $flags & 2 && all_stays($f, $is_real_to);
  return 17 if $flags & 1 && defined $is_real_to;
  if ($is_real) {
    if (defined $is_real_to && !$is_real_to) {
      return if $flags;
      my $is_folder = -d $here && !-l $here;
      if (-d $here_to && !-l $here_to) {
        return 21 unless $is_folder;
        rmdir $here_to or return $! + 0;
        unlink $real_to if -l $real_to;
      } elsif ($is_folder) { return 20 }
    }
    my $error = rename_with($real, $real_to, $flags);
    return $error if $error;
    if ($is_real_to && !$flags && !-l $here && !-l $here_to) {
      renew($f, $to);
      keep_names($f, $from);
      lead_after("$f->{seen}/$from") if -d $here;
      take_mark($here);
    }
    else {
      keep_names($f, $to) if !($flags & 2) && mark($here_to);
      rename_with($here, $here_to, $flags & 2);
    }
    note_links($f, $from, $to);
    return 0;
  }
  return if $flags & 2;
  my @own = identity($f, $from);
  if (-d $here && !-l $here) {
    if ($is_real_to) {
      rmdir $real_to or $! == 2 or return $! + 0;
      keep_names($f, $to) if mark($here_to);
      take_mark($here_to);
    }
    uncarry($f, $from);
    my $error = rename_with($here, $here_to, $flags);
    carry($f, $error ? $from : $to);
    return $error;
  }
  # A file goes to the real folder right away. So the last one to use a name wins, also among commands that run at once.
  my @there = lstat $here_to;
  return if @there && $there[0] == $own[0] && $there[1] == $own[1];
  return 21 if @there && -d _;
  uncarry($f, $from);
  have_real($f);
  $real_to = "$f->{real}/$to";
  my $error = $flags ? rename_with($here, $real_to, $flags) : replace($f, $here, $real_to) ? 0 : $! + 0;
  if ($error) {
    carry($f, $from);
    # Another disk, or one where this can't be told: the command's own folder does for now.
    return $flags && ($error == 18 || $error == 22) ? undef : $error;
  }
  delete $f->{carried}{$to};
  renew($f, $to, 1);
  return 0;
}

# Before Linux 5.9, for a Git folder: the command has written a file and renames it to the one that it is for.
sub save {
  my ($f, $from, $to, $flags) = @_;
  my ($real, $real_to, $here) = ("$f->{real}/$from", "$f->{real}/$to", "$f->{at}/$from");
  if (is_behind($f, $to)) {
    tell_kept("$f->{seen}/$to was not saved: another program changed it at the same moment. Try it again.");
    return 17;
  }
  carry($f, $from);
  return 17 if known_as($real) ne known_as($here);
  # In one step, as its lock can be the same file.
  my $error = rename_with($real, $real_to, $flags);
  return $error if $error;
  delete $f->{carried}{$to};
  renew($f, $to, 1);
  $f->{last}{$to} = known_as("$view$f->{seen}/$to");
  # Last, or the next Git of this command could take the lock and still read the file from before.
  unlink $here;
  delete @{$f->{$_}}{$from, $to} for 'carried', 'born';
  return 0;
}
# The same for new settings, of which the command has a copy. The Git of the command makes its lock beside that.
sub save_settings {
  my ($f, $from) = @_;
  my ($here, $to) = ("$f->{at}/$from", "$f->{copy}{real}/config");
  # One from an earlier command, or of another program.
  return take_settings($f->{copy}, entry_in($f, $from)) unless !(mark($here) // 1) && -f _;
  return 17 if is_late($here, $to);
  return 30 if begins_with_more($here, $to);
  return $! + 0 unless link $here, "$to.lock";
  my $error = rename("$to.lock", $to) ? 0 : $! + 0;
  if ($error) { unlink "$to.lock"; return $error }
  uncarry($f, $from);
  unlink $here;
  ask_to_save($f->{copy});
  return 0;
}
# From elsewhere, also from another disk.
sub take_settings {
  my ($copy, $source) = @_;
  return 18 unless defined $source;
  # Never through a link: this process gets further than the command.
  sysopen my $in, $source, $n{nofollow} | 04000 or return $! + 0;
  return 18 unless -f $in;
  my $to = "$copy->{real}/config";
  return 17 if is_late($source, $to);
  return 30 if begins_with_more($source, $to);
  my $done = copy_file($in, "$to.lock") && rename "$to.lock", $to;
  my $error = $done ? 0 : $! + 0;
  # 17: a Git of the command has the lock.
  unlink $done ? $source : "$to.lock" if $error != 17;
  ask_to_save($copy) if $done;
  return $error;
}
# The lock of the Git of the command is another one than that of a program which doesn't see that there is a copy. So the copy can
# have changed since that one was made, and what is in there doesn't have the change.
sub is_late { my ($lock, $copy) = @_; return $lock =~ m{/config\.lock\z} && moment_of($copy, 104) > moment_of($lock) }
# A Git that changes a file keeps every other one from that with a ".lock" beside it. The others see the one of the command only
# a moment after it was made, and the command sees only a moment later what they have saved. So whether they have come between
# is found out here: the lock is not the command's, or the file isn't the one that was there when it made the lock.
sub is_behind {
  my ($f, $name) = @_;
  my ($lock, $here) = ("$name.lock", "$f->{at}/$name.lock");
  return 0 if mark($here) // 1;
  carry($f, $lock);
  return 1 if known_as("$f->{real}/$lock") ne known_as($here) || known_as("$view$f->{seen}/$name") ne known_as("$f->{real}/$name");
  return ($f->{changed}{$name} // 0) >= ($f->{born}{$lock} // 0);
}
sub known_as { my @s = lstat $_[0] or return ''; return -l _ ? readlink $_[0] : "$s[0] $s[1]" }
# When a file was made, unless somebody has read it since then. With 104: when it was last changed or renamed.
sub moment_of {
  my ($path, $which, $all) = (@_[0, 1], "\0" x 256);
  my ($seconds, $rest) = syscall($n{newfstatat}, -100, $path, $all, 0x100) == 0 ? unpack 'x' . ($which // 72) . ' q2', $all : (0, 0);
  return $seconds * 1_000_000_000 + $rest;
}
# Since when the command sees another file under this name. What is in the real folder can be yet another one by now.
sub note_change {
  my ($f, $name) = @_;
  my ($now, $time) = (known_as("$view$f->{seen}/$name"), "\0" x 16);
  return if ($f->{last}{$name} // '') eq $now;
  syscall($n{clock_gettime}, 0, $time);
  my ($seconds, $rest) = unpack 'q2', $time;
  ($f->{last}{$name}, $f->{changed}{$name}) = ($now, $seconds * 1_000_000_000 + $rest);
}

# For a second name of the file that a link leads to, and not of the link: where that is, for the program. Nothing when the kernel has
# to follow it.
sub led_to {
  my ($folder, $at) = @_;
  for (1 .. 40) {
    my ($link, $rest) = process_link(text_at($at) // return);
    return path_through($link) if defined $link && $rest eq '';
    my ($above, $name) = path_at($folder, $at) or return;
    my $open = open_in($view, $above eq '' ? '/' : $above) // return;
    my $to = readlink("/proc/self/fd/$open/$name") // return $at;
    return if $to =~ m{(?:\A|/)\z} || (stat "/proc/self/fd/$open")[0] == ((stat "$view/proc")[0] // 0);
    $to = "$above/$to" if ord $to != 47;
    $at = \$to;
  }
  return;
}
# The link of a process can say something else than where it leads: the path of what it leads to, if that is still there, for "text_at".
sub path_through {
  my ($link) = @_;
  my $path = readlink($link) // return;
  return if ord $path != 47;
  my ($above, $name) = path_at(0, \$path) or return;
  my $dir = open_in($view, $above eq '' ? '/' : $above) // return;
  my @s = stat $link or return;
  my @t = lstat "/proc/self/fd/$dir/$name";
  return @t && $t[0] == $s[0] && $t[1] == $s[1] ? \$path : undef;
}
sub put_link {
  my ($folder, $at, $to_folder, $to_at, $flags) = @_;
  if (($flags || 0) & 0x400) { $at = led_to($folder, $at) // return }
  @asked = ();
  my ($f, $from) = place_of($folder, $at);
  my ($g, $to) = place_of($to_folder, $to_at);
  return 30 if $is_refused;
  return between(1, $f, $from, $folder, $at, $g, $to, $to_folder, $to_at, 0);
}
# A link that says where it leads, in a Git folder. Everywhere else the command makes it itself.
sub put_pointer {
  my ($text_at, $folder, $at) = @_;
  my ($f, $name, $is_closed) = place_of($folder, $at) or return $is_refused ? 30 : undef;
  return if !$f->{git} || $is_closed || defined $f->{trees} || $f->{in_trees} && is_shut($f);
  my $text = memory($text_at, 4096) // return;
  return symlink(substr($text, 0, index($text, "\0")), "$f->{real}/$name") ? 0 : $! + 0;
}
# The number of the mount something is on.
sub mount_at {
  my ($path) = @_;
  my $all = "\0" x 256;
  my ($what, $number) = syscall($n{statx}, -100, $path, 0, 0x1000, $all) == 0 ? unpack 'L x140 Q', $all : 0;
  return $number if $what & 0x1000;
  # Before Linux 5.8.
  my $open = syscall($n{openat}, -100, $path, 0x280000, 0);
  return if $open < 0;
  my $mount = mount_of($open);
  syscall($n{close}, $open);
  return $mount;
}

# Moves or links something from one folder to another, one of which may be the command's own: for the kernel, each entry of
# that is a disk of its own. So is each folder in a Git folder, and in that itself, nothing but the helper can make a second name.
sub between {
  my ($is_link, $f, $from, $folder, $at, $g, $to, $to_folder, $to_at, $flags) = @_;
  return if $flags & ~1 || !$has_own && !@with_trees;
  my $is_in_git = $f && $f->{git} || $g && $g->{git};
  if (!$f && !$g) {
    # Nearly always. On one mount, the kernel does it.
    return if @asked < 2 || $asked[0] eq $asked[1];
    my @on = map { mount_at($_) } @asked;
    return if @on < 2 || $on[0] eq $on[1];
  }
  my ($above, $name) = $f ? () : path_at($folder, $at);
  my ($to_above, $to_name) = $g ? () : path_at($to_folder, $to_at);
  return unless ($f || defined $name) && ($g || defined $to_name);
  return if !$f && !$g && $above eq $to_above;
  # A folder that the command has just made is found by its name in the real one ("real_at"), which it may not have yet.
  for (1 .. 64) { read_changes() or last }
  my $open = $f ? undef : open_in($view, $above) // return;
  my $to_open = $g ? undef : open_in($view, $to_above) // return;
  return if !$f && !$g && mount_of($open) eq mount_of($to_open);
  return if ($is_in_git || !$has_own) && !are_in_one_git($f ? $f->{seen} : readlink "/proc/self/fd/$open", $g ? $g->{seen} : readlink "/proc/self/fd/$to_open");
  my ($source, $is_own) = $f ? entry_in($f, $from) : entry_at($above, $name, $open);
  return unless defined $source && lstat $source;
  my $is_new = -d _ ? 2 : 1;
  my ($target, $is_over_own) = $g ? entry_in($g, $to, $is_new) : entry_at($to_above, $to_name, $to_open, $is_new);
  return unless defined $target;
  my @in = $is_new == 2 ? stop_in($f ? "$f->{seen}/$from" : readlink("/proc/self/fd/$open") . "/$name") : ();
  # What the command has made itself is in its own folder, with a second name in the real one.
  uncarry($f, $from) if $is_own && !$is_link;
  my $error = !$is_link ? rename_with($source, $target, $flags) : syscall($n{linkat}, -100, $source, -100, $target, 0) == 0 ? 0 : $! + 0;
  # The command's own folder can be on another disk than the real one, which the program has nothing to do with.
  if ($error == 18 && !$is_link && !$flags && !$is_in_git) {
    my ($disk, $own) = disk_at($f, $above, $open);
    my ($to_disk, $its_own) = disk_at($g, $to_above, $to_open);
    $error = replace($own // $its_own, $source, $target) ? 0 : $! + 0 if ($own || $its_own) && defined $disk && $disk == ($to_disk // 0);
  }
  if ($error) { carry($f, $from) if $is_own && !$is_link; return $error }
  lead_to($target, @in) if @in;
  return 0 if $is_in_git;
  if ($f && !$is_link) {
    if (!$is_own) { keep_names($f, $from) if mark("$f->{at}/$from"); take_mark("$f->{at}/$from") }
    note_links($f, $from);
  }
  if ($g) { delete $g->{carried}{$to}; renew($g, $to, $is_over_own) }
  return 0 if $is_link;
  my $its = $g ? $g->{seen} : readlink "/proc/self/fd/$to_open";
  $moved_to{$its} = 1;
  # When it is deleted there, nobody can find out any more where it was.
  if ($is_new == 2) { keep_those_in($its . '/' . ($to_name // $to)) }
  else { %went_to = () if keys %went_to > 10000; $went_to{which_file($target)} = $its . '/' . ($to_name // $to) }
  return 0;
}
sub are_in_one_git { my ($one, $other) = @_; return defined $one && defined $other && grep { index("$one/", "$_->{seen}/") == 0 && index("$other/", "$_->{seen}/") == 0 } @with_trees }
# The disk that a folder is on for the command: the one of the real folder, also where its own one stands in for that, or is
# around this one. That own one comes second.
sub disk_at {
  my ($f, $above, $open) = @_;
  if (!$f) {
    ($f) = sort { length $b->{seen} <=> length $a->{seen} } grep { index("$above/", "$_->{seen}/") == 0 } values %apart_from;
    my $top = $f && open_in($view, $f->{seen});
    return (stat "/proc/self/fd/$open")[0] unless defined $top && mount_of($top) eq mount_of($open);
  }
  return ((stat $f->{real})[0], $f);
}
# The path of a file, link or folder, or of one that may be made or replaced, if the command may change it, and whether it is
# one that the command has made itself in its own folder, or a link there that is to be replaced. $is_new: 1 for a file or a link,
# and 2 for a folder, which can also take the place of an empty one.
sub entry_in {
  my ($f, $name, $is_new) = @_;
  if ($f->{git}) {
    # A folder here is a mount of its own.
    return if $f->{is_copy} || $f->{never}{$name} || ($is_new // 0) == 2 || $f->{in_trees} && is_shut($f);
    lstat "$f->{real}/$name";
    return !$is_new && -d _ ? undef : "$f->{real}/$name";
  }
  my ($is_real, $path, $here) = (shown($f, $name), "$f->{real}/$name", "$f->{at}/$name");
  if (!defined $is_real) { have_real($f) if $is_new; return $is_new ? "$f->{real}/$name" : undef }
  return if $is_real && $f->{all_stays};
  # One that is only in the real folder stands for a folder that another command has just made.
  return ($path, $is_new) if $is_real && -l $here;
  lstat($is_real ? $path : $here);
  return is_no_folder() || -l _ || !$is_new && -d _ ? ($is_new ? $path : $here, 1) : undef unless $is_real;
  return (is_no_folder() || ($is_new // 0) != 1 && -d _ && !has_mounts("$f->{seen}/$name")) ? $path : undef;
}
# What was looked at last is a file, a pipe or a socket.
sub is_no_folder { return -f _ || -p _ || -S _ }
# Whether something is mounted in a folder, or on it: that would come with the folder, but not what closes it.
sub has_mounts {
  my ($path, $or_on_it) = @_;
  open my $all, '<', "/proc/$asker/mountinfo" or return 1;
  while (<$all>) {
    my $at = (split ' ')[4];
    $at =~ s/\\(\d{3})/chr oct $1/ge;
    return 1 if index($or_on_it ? "$at/" : $at, "$path/") == 0;
  }
  return 0;
}
# A folder and a name in it.
sub path_at {
  my ($folder, $at) = @_;
  my $path = way_at($at) // return;
  my ($above, $name) = $path =~ m{\A(?:(.*)/)?([^/]+)/*\z}s or return;
  return if $name eq '.' || $name eq '..';
  if (ord $path != 47) {
    $folder = unpack 'l', pack('L', $folder & 0xffffffff);
    my $start = readlink($folder == -100 ? "/proc/$asker/cwd" : "/proc/$asker/fd/$folder") // return;
    $above = defined $above ? "$start/$above" : $start;
  }
  return ($above, $name);
}
sub is_folder_at {
  my ($above, $name) = path_at(@_) or return 1;
  my $open = open_in($view, $above) // return 1;
  return lstat("/proc/self/fd/$open/$name") && -d _;
}
sub mount_of { open my $in, '<', "/proc/self/fdinfo/$_[0]" or return ''; my ($number) = grep { /^mnt_id:/ } <$in>; return $number // '' }
sub entry_at {
  my ($above, $name, $open, $is_new) = @_;
  my $real = real_at($above) // return;
  my $seen = "/proc/self/fd/$open";
  my @s = stat $seen;
  my @r = stat $real;
  return unless @s && @r && $s[0] == $r[0] && $s[1] == $r[1] && syscall($n{faccessat}, -100, $seen, 2) == 0;
  $seen .= "/$name";
  @s = lstat $seen;
  @r = lstat "$real/$name";
  return $is_new ? "$real/$name" : undef unless @s || @r;
  return unless @s && @r && $s[0] == $r[0] && $s[1] == $r[1] && (is_no_folder() || -l _ || ($is_new // 0) != 1 && -d _);
  if (-l _) {
    # Not one that stands for a folder that another command has just made.
    my $link = readlink("$real/$name") // return;
    return (grep { defined $_->{commands} && index($link, $_->{commands}) == 0 } values %known) ? undef : "$real/$name";
  }
  return if -d _ && has_mounts(readlink("/proc/self/fd/$open") . "/$name", 1);
  # 30: read-only, for something protected.
  return syscall($n{faccessat}, -100, $seen, 2) == 0 || $! != 30 ? "$real/$name" : undef;
}

sub replace {
  my ($f, $from, $to) = @_;
  return 1 if rename $from, $to;
  return 0 if $! != 18;
  # Another disk. What to take away after a crash is noted first. No other command uses this name, and it is short, as the
  # file's own can be as long as a name can be.
  my ($command, $number) = called($f, '') =~ m{([^/]+)/([^/]+)/\z};
  my $noted = $f->{note} // "$f->{at}.part";
  my $part = ".goodvibes-$command-$number.from-command";
  my ($at) = cut($to);
  return do { $! = 18; 0 } if lstat "$at/$part";
  # A folder can't take the place of a file (20), nor of a folder with something in it (39).
  if (!-l $from && -d $from && lstat $to) {
    return do { $! = 20; 0 } unless -d _;
    my $all;
    return do { $! = 39; 0 } if opendir($all, $to) && grep { !/\A\.\.?\z/ } readdir $all;
  }
  open my $note, '>', $noted or return 0;
  syswrite $note, substr(readlink($at) // $f->{path}, length "$host/real") . "/$part";
  close $note;
  my $done = copy_entry($from, "$at/$part", "$at/$part", {}) && rename("$at/$part", $to);
  my $error = $! + 0;
  delete_whole($done ? $from : "$at/$part");
  unlink $noted;
  $! = $error;
  return $done;
}
# Copies a file, a link, or a folder with all that is in it. $way is the path of the copy that lasts: while something is done in a
# folder, that is held open, so that no link is followed that the command puts on the way meanwhile. $known: the copies there
# are of files with several names. With all names in one folder, each stays one file.
sub copy_entry {
  my ($from, $to, $way, $known) = @_;
  my @s = lstat $from or return 0;
  return copy_link(readlink($from), $from, $to) if -l _;
  return copy_folder($from, $to, $way, $known) if -d _;
  # The socket or pipe of a program would be another one there.
  return do { $! = 18; 0 } unless -f _;
  my $one = $s[3] > 1 ? "$s[0] $s[1]" : undef;
  return 1 if defined $one && $known->{$one} && link_again(@{$known->{$one}}, $to);
  my $in = open_made($from) or return 0;
  my $mode = $s[2] & 07777;
  chmod $mode | 0400, $in unless $mode & 0400;
  my $done = copy_file($in, $to, $mode);
  my $error = $! + 0;
  chmod $mode, $in unless $mode & 0400;
  $known->{$one} = [$way, which_file($to)] if $done && defined $one;
  $! = $error;
  return $done;
}
sub which_file { my @s = stat $_[0]; return @s ? "$s[0] $s[1]" : '' }
sub link_again {
  my ($way, $made, $to) = @_;
  my $open = syscall($n{openat}, -100, $way, 0x280000 | $n{nofollow}, 0);
  return 0 if $open < 0;
  my $place = "/proc/self/fd/$open";
  my $done = which_file($place) eq $made && syscall($n{linkat}, -100, $place, -100, $to, 0x400) == 0;
  syscall($n{close}, $open);
  return $done;
}
sub copy_folder {
  my ($from, $to, $way, $known) = @_;
  my ($in, $mode) = open_folder_made($from) or return 0;
  my $here = '/proc/self/fd/' . fileno $in;
  my $times = moments($here);
  my ($out, $all);
  my $done = mkdir($to, 0700) && sysopen($out, $to, $n{nofollow}) && -d $out && opendir $all, $here;
  my $there = $done && '/proc/self/fd/' . fileno $out;
  my @names = $done ? grep { !/\A\.\.?\z/ } readdir $all : ();
  # One folder in the other can be many, and each one is open.
  undef $all;
  for (@names) { $done = copy_entry("$here/$_", "$there/$_", "$way/$_", $known) or last }
  my $error = $! + 0;
  copy_rights($in, $out, $times, $mode) if $done;
  chmod $mode, $here;
  $! = $error;
  return $done;
}
# Opens a folder of the command to do something in it, also one that it has closed to itself, and says what permissions it had.
sub open_folder_made {
  my ($path) = @_;
  my $open = syscall($n{openat}, -100, $path, 0x280000 | $n{nofollow}, 0);
  return if $open < 0;
  my $place = "/proc/self/fd/$open";
  my $mode = (stat $place)[2];
  my ($in, $is_open);
  if (-d _) {
    chmod $mode & 07777 | 0700, $place if ($mode & 0700) != 0700;
    $is_open = sysopen $in, $place, 0;
  }
  syscall($n{close}, $open);
  return $is_open ? ($in, $mode & 07777) : ();
}
sub delete_whole {
  my ($path) = @_;
  return 1 if unlink($path) || rmdir($path) || $! == 2;
  my ($in) = open_folder_made($path) or return 0;
  my $here = '/proc/self/fd/' . fileno $in;
  opendir my $all, $here or return 0;
  my @names = grep { !/\A\.\.?\z/ } readdir $all;
  undef $all;
  for (@names) { delete_whole("$here/$_") }
  return rmdir $path;
}
# Opens a file of the command to read it, also one that it has closed to itself. Never through a link: this process gets further
# than the command.
sub open_made {
  my ($path) = @_;
  my ($in, $is_open);
  return $in if sysopen $in, $path, $n{nofollow} | 04000;
  return if $! != 13;
  my $open = syscall($n{openat}, -100, $path, 0x280000 | $n{nofollow}, 0);
  return if $open < 0;
  my $place = "/proc/self/fd/$open";
  my $mode = (stat $place)[2];
  if (-f _) {
    chmod $mode & 07777 | 0400, $place;
    $is_open = sysopen $in, $place, 04000;
    chmod $mode & 07777, $place;
  }
  syscall($n{close}, $open);
  return $is_open ? $in : undef;
}

sub make_file_there {
  my ($id, $f, $name, $is_closed, $flags, $mode) = @_;
  my $may_make = $flags & 0100;
  return unless $f->{project} ? $may_make && !defined shown($f, $name) : $f->{git} && !defined $f->{trees};
  return defined $f->{tree} ? open_in_tree($id, $f, $name, $flags) : () if $is_closed;
  return if is_only_its_own($f, $name);
  # Git opens the settings twice while it has the lock, and takes from the first one what it has found in the second.
  cover_settings($f->{inside}) if $f->{is_copy} && $may_make && $name eq 'config.lock' && !-l "$view$f->{seen}/config";
  my $path = "$f->{real}/$name";
  my @s = lstat $path;
  return if @s && !-f _;
  my ($open, $error);
  # In a folder of the command's own, it is made with this, and opened once more where the command sees it. Nothing is written yet for
  # those who wait for that, so it isn't open for writing until then.
  my $to_make = $f->{project} ? $flags & ~01003 : $flags;
  for (1 .. 5) {
    my $was = umask umask_of();
    $open = syscall($n{openat}, -100, $path, $to_make | $n{nofollow} | 0x80000, ($mode || 0) + 0);
    $error = $! + 0;
    umask $was;
    # GoodVibes has the lock itself for a moment, but no longer once it has answered.
    last unless $open < 0 && $error == 17 && $f->{is_copy} && $name eq 'config.lock' && ((lstat $path)[7] // 0) < 2;
    ask_to_save($f);
  }
  # Another program has made it at this moment, and it can only be written to.
  $open = syscall($n{openat}, -100, $path, $flags | $n{nofollow} | 0x80000, ($mode || 0) + 0) if $open < 0 && $error == 13 && $to_make != $flags;
  return $error if $open < 0;
  if ($f->{project}) {
    renew($f, $name);
    $open = open_shown($open, $path, "$view$f->{seen}/$name", $flags & ~0300 | $n{nofollow} | 0x80000);
    return $! + 0 if $open < 0;
  }
  my $value = hand_over($id, $open, $flags);
  return (0, $value) if defined $value;
  # The program has ended meanwhile, or asks again. Its lock would stay for good.
  unlink $path if $flags & 0200;
  return;
}

# Opens what is open here where the command sees it, so that the program finds that path for it in /proc, and closes it here.
sub open_shown {
  my ($open, $path, $shown, $how) = @_;
  my $here = "/proc/self/fd/$open";
  # Nobody has to hear that nothing was taken out of an empty file.
  $how &= ~01000 unless -s $here;
  my $its = syscall($n{openat}, -100, $shown, $how, 0);
  if ($its < 0 && $! == 13) {
    # A program can make a file that nobody can open for writing any more, and still write to it.
    my $mode = (stat $here)[2] & 07777;
    if (chmod $mode | 0600, $here) { $its = syscall($n{openat}, -100, $shown, $how, 0); chmod $mode, $here }
  }
  if ($its >= 0 && !is_same_file("/proc/self/fd/$its", $here)) { syscall($n{close}, $its); $its = -1 }
  $its = syscall($n{openat}, -100, $path, $how, 0) if $its < 0;
  my $error = $! + 0;
  syscall($n{close}, $open);
  $! = $error;
  return $its;
}

sub make_folder_there {
  my ($f, $name, $is_closed, $mode) = @_;
  return unless $f->{project} ? !defined shown($f, $name) : $f->{git};
  return make_tree($f, $name, $mode) if defined $f->{trees};
  return if $f->{in_trees} && ($is_closed || is_shut($f));
  my $was = umask umask_of();
  my $made = mkdir "$f->{real}/$name", $mode & 07777;
  my $error = $! + 0;
  umask $was;
  return $error unless $made;
  if ($f->{project}) { renew($f, $name); return 0 }
  # Without the folder for the worktrees, and nothing twice.
  show("$f->{real}/$name", "$f->{seen}/$name") unless $is_closed || defined $f->{inside};
  return 0;
}

sub change_mode { my ($folder, $at, $mode) = @_; return change($folder, $at, sub { chmod $mode & 07777, $_[0] }) }
# When it was last read and changed. Without $times_at, that is now.
sub change_times {
  my ($folder, $at, $times_at, $flags) = @_;
  my $times = $times_at ? memory($times_at, 32) : 0;
  return 14 unless defined $times;
  # Without a path, it is about something that is open.
  my $open = $at ? undef : $folder;
  if (defined $open) { ($folder, $at) = (0xffffff9c, path_of_open($open) // return) }
  return change($folder, $at, sub { syscall($n{utimensat}, -100, $_[0], $times, $_[1] ? 0x100 : 0) == 0 }, $flags & 0x100, $open);
}
# $change gets a path, and whether it is to change a link itself, which $is_link says of the call. $opened: what the program has open
# and wants to change, which has to be that.
sub change {
  my ($folder, $at, $change, $is_link, $opened) = @_;
  if (!defined $opened && (text_at($at) // '') =~ $OPEN_BY_PATH) { $opened = $1; $at = path_of_open($opened) // return }
  my ($f, $name, $is_closed) = place_of($folder, $at, 0, !$is_link && !defined $opened) or return;
  return if !$f->{git} || $is_closed || defined $f->{trees};
  # When a branch is deleted, Git gives a new file in such a worktree the permissions of the old one. A new table gets its own.
  return 1 if $f->{in_trees} && $name !~ /\.lock\z/ && !is_free_table($f, $name) && is_of_another($f->{inside} || $f);
  if ($is_link && -l "$f->{real}/$name") { return $change->("$f->{real}/$name", 1) ? 0 : $! + 0 }
  my $open = open_exactly_in($f->{real}, $name);
  return if $open < 0;
  my $error;
  if (!defined $opened || is_same_file("/proc/self/fd/$open", "/proc/$asker/fd/" . ($opened & 0xffffffff))) { $error = $change->("/proc/self/fd/$open") ? 0 : $! + 0 }
  syscall($n{close}, $open);
  return $error;
}

# Mounts something for the command, whose mounts are not the ones of this process: it goes there and back. With $is_instead
# it takes the place of what is mounted there, with no moment in between. Needs Linux 6.5. $source is a path or the number
# of something open.
sub show {
  my ($source, $path, $is_closed, $is_instead) = @_;
  my $tree = $source =~ /^\d/ ? syscall($n{open_tree}, $source + 0, $itself, 0x89001) : syscall($n{open_tree}, -100, $source, 0x88101);
  return 0 if $tree < 0;
  my $closed = pack 'Q4', 1, 0, 0, 0;
  if ($is_closed && syscall($n{mount_setattr}, $tree, $itself, 0x9000, $closed, 32) != 0) {
    syscall($n{close}, $tree);
    $tree = closed_tree($source);
    return 0 if $tree < 0;
  }
  my $shown = syscall($n{setns}, fileno $space, 0x20000) == 0;
  my $to = $shown ? open_exactly($path) : -1;
  $shown = $to >= 0 && syscall($n{move_mount}, $tree, $itself, $to, $itself, $is_instead ? 0x244 : 0x44) == 0;
  if ($to >= 0) {
    # By its number: when another program replaces the file at this moment, the kernel has taken it away already.
    my $before = "/proc/self/fd/$to";
    syscall($n{umount2}, $before, 2) if $shown && $is_instead;
    syscall($n{close}, $to);
  }
  syscall($n{setns}, fileno $own_space, 0x20000) == 0 or exit 126;
  syscall($n{close}, $tree);
  return $shown;
}
# Before Linux 5.12, only what is mounted already can be made read-only. So it is mounted here first, where the command
# doesn't see it.
sub closed_tree {
  my ($source) = @_;
  $source = "/proc/self/fd/$source" if $source =~ /^\d/;
  my $is_folder = -d $source;
  my $place = $is_folder ? "$host/closed" : "$host/closed-file";
  make_mark($place, $is_folder);
  return -1 if syscall($n{mount}, $source, $place, 0, 20480, 0) != 0;
  my $is_closed = !grep { !make_read_only($_) } mounts_in($place);
  my $tree = $is_closed ? syscall($n{open_tree}, -100, $place, 0x88101) : -1;
  syscall($n{umount2}, $place, 2);
  return $tree;
}

# Shows the command what is in the real folder under this name now. Its own files stay, unless it has replaced one itself.
sub renew {
  my ($f, $name, $is_replaced) = @_;
  return if $f->{never}{$name};
  my ($source, $here, $next) = ("$f->{real}/$name", "$f->{at}/$name", "$f->{at}/.goodvibes-next");
  my $is_mark = mark($here);
  my $put = $f->{put}{$name};
  my $was = $f->{carried}{$name};
  if ($was && !defined $was->[2] && !$is_replaced) {
    my @s = lstat $source;
    return if @s && $s[0] == $was->[0] && $s[1] == $was->[1];
    # Another program has deleted or replaced a file of the command's.
    delete $f->{carried}{$name};
    return unlink $here unless @s;
    $is_replaced = 1;
  }
  return if defined $is_mark && !$is_mark && !$is_replaced && !(defined $put && ($put eq (readlink($here) // '')));
  my @s = lstat $source;
  my $link = -l _ ? readlink $source : undef;
  @s = () if @s && $closed{"$s[0] $s[1]"};
  return if defined $link && $link eq called($f, $name);
  if (defined $link && $link =~ m{\A\Q$f->{commands}\E\d+-\d+-\d+/\d+/\Q$name\E\z}) {
    # A folder that another command has just made. Any command can make such a link, so its text has to be exactly that. On
    # another disk than GoodVibes' data, one can also change the folders on the way, so none of them may be a link.
    push @opened, $source = open_exactly("$host/real$link");
    @s = $source >= 0 ? stat "/proc/self/fd/$source" : ();
    $link = undef;
  }
  if (!@s || defined $link || !(-d _ || -f _ || -S _ || -p _)) {
    return if defined $link && defined $is_mark && !$is_mark && !$is_replaced && $put eq $link;
    delete $f->{put}{$name};
    keep_names($f, $name) if $is_mark;
    lead_after("$f->{seen}/$name") if $is_mark && -d $here;
    if (!defined $link) { take_mark($here) if defined $is_mark }
    elsif (defined $is_mark && !(-d $here && !-l $here)) { symlink $link, $next and !put_instead($next, $here) || take_mark($next) || return }
    else { take_mark($here) if defined $is_mark; symlink $link, $here or return }
    $f->{put}{$name} = $link if defined $link;
    return;
  }
  my $is_folder = -d _;
  my @shown = $is_mark ? stat "$view$f->{seen}/$name" : ();
  return if @shown && $shown[0] == $s[0] && $shown[1] == $s[1];
  keep_names($f, $name) if $is_mark;
  lead_after("$f->{seen}/$name") if $is_mark && -d $here;
  if ($is_mark && !$is_folder == !-d $here) {
    # Refused when the file is replaced once more at this moment, so it is tried again.
    for (1 .. 5) { return if show($source, "$f->{seen}/$name", 0, 1) }
  }
  put_new($f, $name, $source, $is_folder, !defined $is_mark);
}
sub put_new {
  my ($f, $name, $source, $is_folder, $is_free, $is_closed) = @_;
  my ($here, $next) = ("$f->{at}/$name", "$f->{at}/.goodvibes-next");
  make_mark($next, $is_folder) or return take_mark($next);
  # It may be gone again.
  show($source, "$f->{seen}/.goodvibes-next", $is_closed) or return take_mark($next);
  delete $f->{put}{$name};
  if (!$is_free && !$is_folder != !(-d $here && !-l $here)) { take_mark($here); $is_free = 1 }
  # The command may be making something of this name at this very moment. That stays, and 22 is a disk that can't tell.
  my $error = $is_free ? rename_with($next, $here, 1) : put_instead($next, $here);
  $error = rename_with($next, $here, 0) if $error == 22;
  take_mark($next) if $error;
}
# In exchange. When one name simply takes the place of another, the kernel takes away what is mounted there a moment before.
sub put_instead {
  my ($next, $here) = @_;
  return rename_with($next, $here, 0) if rename_with($next, $here, 2);
  take_mark($next);
  return 0;
}
# Something was written to a file of the project. Programs that watch the folder for that hear of it in the one they see,
# because the mark under the file is written to as well: it is made as long as it is.
sub tell_written {
  my ($f, $name) = @_;
  return if $f->{never}{$name};
  my $mark = defined $f->{called} ? open_exactly_in($f->{at}, $name) : open_exactly("$f->{at}/$name");
  return if $mark < 0;
  my $path = "/proc/self/fd/$mark";
  if (is_mark(stat $path) && -f _ && chmod 0300, $path) {
    my $open = syscall($n{openat}, -100, $path, 0x80000 | 01001, 0);
    chmod 0100, $path;
    syscall($n{close}, $open) if $open >= 0;
  }
  syscall($n{close}, $mark);
}
# The other way round, before Linux 5.9: the command has written to a file that it has made itself in its own folder. Who
# watches the real one hears of it when that gets the owner that it has: the command can change everything else at this moment, such
# as its date. With one of these permissions, which go when the owner is set, nobody hears of it.
sub tell_carried {
  my ($f, $name) = @_;
  my $path = "$f->{real}/$name";
  my @s = $f->{carried}{$name} ? lstat $path : () or return;
  syscall($n{fchownat}, -100, $path, $s[4] + 0, -1, 0x100) unless $s[2] & 06000;
}

sub renew_all {
  my ($f) = @_;
  my %names;
  # From a moment at which the command had closed the folder.
  take_mark("$f->{at}/.goodvibes-next");
  for my $path (@$f{'real', 'at'}) { opendir my $all, $path or next; $names{$_} = 1 for readdir $all }
  delete @names{'.', '..', '.goodvibes-next'};
  for (keys %names) { carry($f, $_); renew($f, $_); note_change($f, $_) if $f->{locks} }
}
sub look { for (grep { !$_->{git} } values %known) { follow($_); renew_all($_) } }
sub is_open { my $mode = (stat $_[0]{at})[2] // 0; return ($mode & 0300) == 0300 }

sub note_changes {
  my ($events, $got) = @_;
  my (%which, @done, %covers, %written, %again);
  for (my $at = 0; $at < $got;) {
    my ($number, $what, undef, $length) = unpack 'l L3', substr $events, $at, 16;
    my $guarded = $guarded{$number};
    # A folder that a program is in, or one above it, is somewhere else, or it was too many at once.
    $has_moved = 1 if $what & 0x4800;
    let_go_of($number) if $kept_by{$number};
    if ($what & 0x4000) {
      # Too many at once.
      look();
      $covers{$_->{path}} = $_ for @all_covers;
    } elsif ($what & 4) { $again{$number} = 1 unless $length }
    elsif ($length) {
      my $name = unpack 'Z*', substr $events, $at + 16, $length;
      push @done, [$number, $name] unless $which{$number}{$name}++;
      $written{$number}{$name} = 1 if $what & 8;
      for my $here (grep { $on_the_way{"$_/$name"} } keys %{$guarded // {}}) {
        for (grep { index("$host/real$_->{path}/", "$here/$name/") == 0 && length "$host/real$_->{root}" <= length $here } @all_covers) {
          $covers{$_->{path}} = $_;
          # Only what was made there, as nobody but the command does. Another program puts a finished file in its place.
          $_->{is_made} = 1 if $what & 0x100 && $_->{is_missing} && "$host/real$_->{path}" eq "$here/$name";
        }
      }
      # Whoever changes the settings renames this file to them. With the link on it by then, the command never sees what it holds.
      if ($guarded && $what & 0x100 && $name eq 'config.lock') {
        for (grep { $_->{link} && $guarded->{"$host/real" . (cut($_->{path}))[0]} } @all_covers) { show($_->{link}, "$_->{path}.lock") unless -l "$view$_->{path}.lock" }
      }
    }
    $at += 16 + $length;
  }
  # A whole folder comes before what is in it.
  cover_again($_, 1) for sort { length $a->{path} <=> length $b->{path} } values %covers;
  for (@done) {
    my ($number, $name) = @$_;
    next if $name eq '.goodvibes-next';
    my $f = $made_in{$number} || $watched{$number} or next;
    next unless is_open($f);
    if ($made_in{$number}) {
      carry($f, $name);
      tell_carried($f, $name) if $written{$number}{$name};
    } else {
      renew($f, $name);
      note_change($f, $name) if $f->{locks};
      tell_written($f, $name) if $written{$number}{$name};
    }
  }
  # While the command has the folder closed to itself, it is closed to this process too. So what has come and gone
  # meanwhile is looked for each time its permissions change.
  renew_all($_) for grep { $_ && is_open($_) } @made_in{keys %again};
}
END_OF_REST
}
sub AUTOLOAD {
  my $called = our $AUTOLOAD;
  read_rest();
  defined &$called or $has_older_calls++ or eval <<'END_OF_CALLS' . '; 1' or print STDERR $@;
${PERL_OLDER_CALLS}
${PERL_MOVED_FOLDERS}
END_OF_CALLS
  defined &$called or failed($called);
  goto &$called;
}
`;

/** Runs the program in the arguments that begins with `BUN_CALLS`: Bun would go through all of it first if it was in here. */
export const BUN_START = `import * as ffi from "bun:ffi"; globalThis.ffi = ffi; (0, eval)(process.argv.find((one) => one.startsWith("/* ${HELPER} */")));`;

/** How a helper in JavaScript calls the kernel. Texts are kept byte for byte, as `latin1`. `all` are the arguments of Bun. */
export const BUN_CALLS = String.raw`/* ${HELPER} */
const { dlopen, FFIType, ptr, read } = ffi;
const { i64, i64_fast, i32 } = FFIType;
const numbered = (count, returns = i32) => ({ args: Array(count).fill(i64), returns });
/** Functions of the C library. Each one takes a third of a millisecond, so there are only a few. "node:fs" would take 6 ms. */
const functions = (wanted) => {
  for (const name of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so", "libdl.so.2"]) try { return dlopen(name, wanted).symbols; } catch {}
};
const c = functions({ syscall: numbered(7, i64_fast), __errno_location: { args: [], returns: FFIType.ptr } });
const errorAt = c.__errno_location();
/** The numbers of the system calls. */
const n = {};
for (const part of process.argv.find((one) => /^\w+=\d+,[\w=,]+$/.test(one)).split(",")) { const [name, number] = part.split("="); n[name] = Number(number); }

/** What not every kind of processor has as a call of its own. */
const LONGER = {
  open: (path, flags, mode = 0) => ["openat", -100, path, flags, mode],
  readlink: (path, text, length) => ["readlinkat", -100, path, text, length],
  mkdir: (path, mode) => ["mkdirat", -100, path, mode],
  rmdir: (path) => ["unlinkat", -100, path, 0x200],
  unlink: (path) => ["unlinkat", -100, path, 0],
  rename: (path, to) => ["renameat2", -100, path, -100, to, 0],
  link: (path, to) => ["linkat", -100, path, -100, to, 0],
  symlink: (text, path) => ["symlinkat", text, -100, path],
  chmod: (path, mode) => ["fchmodat", -100, path, mode],
  futimens: (open, times) => ["utimensat", open, 0, times, 0],
  pipe: (both) => ["pipe2", both, 0],
  dup2: (open, number) => ["dup3", open, number, 0],
  waitpid: (which, status, flags) => ["wait4", which, status, flags, 0],
  exit: (code) => ["exit_group", code],
};
let error = 0;
let inUse;
/** Calls the kernel. Texts and buffers stay where they are until the next call. */
const call = (name, ...given) => {
  const [which, ...all] = LONGER[name]?.(...given) ?? [name, ...given];
  inUse = all.map((one) => (typeof one === "string" ? Buffer.from(one + "\0", "latin1") : one));
  const values = inUse.map((one) => (typeof one === "object" ? ptr(one) : one));
  const result = c.syscall(n[which], ...values, ...Array(6 - values.length).fill(0));
  if (result < 0) error = read.i32(errorAt);
  return result;
};
const does = (name, ...given) => call(name, ...given) === 0;
const say = (text) => {
  const reason = functions({ strerror: { args: [i32], returns: FFIType.cstring } })?.strerror(error) ?? error;
  call("write", 2, Buffer.from("goodvibes: " + text + ": " + reason + "\n", "latin1"), text.length + reason.length + 14);
};
const stopWith = (sentence) => {
  const text = Buffer.from("goodvibes: " + sentence + "\n", "latin1");
  call("write", 2, text, text.length);
  call("exit", 126);
};
const leadsElsewhere = (path) => stopWith("\"" + path + "\" leads somewhere else by now: there is a link in its way that was not there before");
const failed = (what, isStart = false) => {
  const path = what.replace(/^\/run\/goodvibes-host\/real/, "");
  if (error === 40) leadsElsewhere(path);
  if (error === 2 && isStart) stopWith("The folder \"" + path + "\" isn't there, so nothing can be started in it.");
  say("the sandbox could not be set up: " + what);
  call("exit", 126);
};
/** Opens a path only to refer to it, and not if there is a link in it. */
const openExactly = (path) => call("openat2", -100, path, new BigUint64Array([0x280000n, 0n, 4n]), 24);
/** The same for something in a folder that is open here, given as its path in /proc. */
const openExactlyIn = (dir, path) => call("openat2", Number(dir.slice(14)), path, new BigUint64Array([0x280000n, 0n, 4n]), 24);
/** The same on every kernel. */
const openInPlace = (path) => {
  let open = openExactly(path);
  if (open >= 0 || (error !== 38 && error !== 1)) return open;
  open = call("openat", -100, path, 0x280000 | n.nofollow, 0);
  if (open < 0 || readlink("/proc/self/fd/" + open) === path) return open;
  call("close", open);
  error = 40;
  return -1;
};
const kept = [];
const pointersTo = (texts) => new BigUint64Array([...texts.map((text) => {
  const part = Buffer.from(text + "\0", "latin1");
  kept.push(part);
  return BigInt(ptr(part));
}), 0n]);
const readText = (path) => {
  const open = call("open", path, 0x80000);
  if (open < 0) return null;
  const part = Buffer.allocUnsafe(65536);
  let text = "";
  for (let got; (got = call("read", open, part, part.length)) > 0;) text += part.toString("latin1", 0, got);
  call("close", open);
  return text;
};
const all = readText("/proc/self/cmdline").split("\0").slice(0, -1);
const START = all.indexOf("--") + 1;
const environment = () => readText("/proc/self/environ").split("\0").filter(Boolean);
const readNumber = (from) => { const number = new Int32Array(1); return call("read", from, number, 4) === 4 ? number[0] : null; };
/**
 * How this process hears at once that another one has ended. Any thread of Bun can get the signal for that, and at that moment none of
 * them may run JavaScript. So the signal calls a function of the C library, which writes to what is open under the number it is
 * given: that of the signal, 17. This opens it, before anything else gets the number. "hearEnds" is for later.
 */
const openEnds = () => {
  if (call("fcntl", 17, 1) >= 0) return false;
  const made = call("eventfd2", 0, 0x80800);
  if (made < 0 || made === 17) return made === 17;
  const isThere = call("dup3", made, 17, 0x80000) === 17;
  call("close", made);
  return isThere;
};
/**
 * Once the other process has been started, which would get all of this too. Returns two things that can be read when a process has
 * ended. The first one is -1 where nothing is sure to tell that.
 */
const hearEnds = (isOpen) => {
  const { sigaction } = functions({ sigaction: numbered(3) }) ?? {};
  // Older ones have this in a library of its own.
  const { dlsym } = functions({ dlsym: numbered(2, i64_fast) }) ?? {};
  const [name, how, signal] = [Buffer.from("eventfd_write\0"), Buffer.alloc(152), new BigUint64Array([1n << 16n])];
  const write = dlsym?.(0, ptr(name));
  how.writeBigUInt64LE(BigInt(write || 0), 0);
  // 4: the function also gets the address of what the signal is about, and so writes a number that isn't zero. 1: not when a process
  // is only stopped. The last one: the call that was interrupted goes on.
  how.writeUInt32LE(4 | 1 | 0x10000000, 136);
  const isHeard = Boolean(isOpen && write && sigaction?.(17, ptr(how), 0) === 0);
  // Never in this thread: an answer to the command that the signal interrupts is lost, and the command waits for ever. When no other
  // thread is there to get it, it stays where the second one is read from.
  call("rt_sigprocmask", 0, signal, 0, 8);
  return [isHeard ? 17 : -1, call("signalfd4", -1, signal, 8, 0x80800)];
};
/** Starts a second Bun with the same program and other arguments. */
const startOther = (changed) => {
  const [started, path, args, env] = [new Int32Array(1), pointersTo([all[0]]), pointersTo(changed), pointersTo(environment())];
  error = functions({ posix_spawn: numbered(6) }).posix_spawn(ptr(started), path[0], 0, 0, ptr(args), ptr(env));
  if (error) failed("bun");
  return started[0];
};
/** The number of the other end of the filter. With [0], it has none. */
const setFilter = (filter, ways = [44, 12, 8]) => {
  const code = Buffer.from(filter, "hex");
  const program = Buffer.alloc(16);
  program.writeUInt16LE(code.length / 8, 0);
  program.writeBigUInt64LE(BigInt(ptr(code)), 8);
  let listener = -1;
  for (const flags of ways) if (listener < 0) listener = call("seccomp", 1, flags, program);
  if (listener < 0 || !code.length) failed("seccomp");
  return listener;
};
/** Nothing of Bun's stays: what it has open is closed, and signals do what they do otherwise. */
const becomeCommand = (argv, env) => {
  // The file it was started with (see "mac-process-marker.ts") goes on to the command.
  const first = readlink("/proc/self/fd/3")?.includes("/goodvibes-program-") ? 4 : 3;
  // Before Linux 5.11, one by one. 2, 1: that it is closed when the command starts.
  if (!does("close_range", first, 0xffffffff, 4)) for (const one of namesIn("/proc/self/fd")) if (Number(one) >= first) call("fcntl", Number(one), 2, 1);
  for (let signal = 1; signal < 32; signal += 1) call("rt_sigaction", signal, new BigUint64Array(4), 0, 8);
  const [args, variables] = [pointersTo(argv), pointersTo(env)];
  const folders = argv[0].includes("/") ? [""] : (env.find((one) => one.startsWith("PATH="))?.slice(5) ?? "/usr/bin:/bin").split(":").map((folder) => (folder || ".") + "/");
  let isClosed = false;
  for (const folder of argv[0] ? folders : []) {
    call("execve", folder + argv[0], args, variables);
    // A script without a first line that says what runs it.
    if (error === 8) call("execve", "/bin/sh", pointersTo(["/bin/sh", folder + argv[0], ...argv.slice(1)]), variables);
    isClosed ||= error === 13;
    if (error !== 2 && error !== 13 && error !== 20) break;
  }
  if (!argv[0]) error = 2;
  if (isClosed && error === 2) error = 13;
  say(argv[0]);
  call("exit", 127);
};

const modeAt = process.arch === "x64" ? 24 : 16;
const statWith = (path, flags) => {
  const all = Buffer.alloc(256);
  if (!does("newfstatat", -100, path, all, flags)) return null;
  const mode = all.readUInt32LE(modeAt);
  const kind = mode & 0o170000;
  return {
    disk: all.readBigUInt64LE(0), number: all.readBigUInt64LE(8), permissions: mode & 0o7777, size: Number(all.readBigInt64LE(48)),
    owner: all.readUInt32LE(process.arch === "x64" ? 28 : 24), group: all.readUInt32LE(process.arch === "x64" ? 32 : 28), links: all.readUInt32LE(process.arch === "x64" ? 16 : 20), isFolder: kind === 0o040000, isFile: kind === 0o100000, isLink: kind === 0o120000, isSocket: kind === 0o140000 || kind === 0o010000,
    device: kind === 0o020000 ? all.readUInt32LE(process.arch === "x64" ? 40 : 32) : 0,
    times: all.subarray(72, 104), changed: all.readBigInt64LE(88) + "." + all.readBigInt64LE(96), touched: Number(all.readBigInt64LE(104)),
  };
};
const stat = (path) => statWith(path, 0);
const lstat = (path) => statWith(path, 0x100);
const isSame = (one, other) => one.disk === other.disk && one.number === other.number;
const readlink = (path) => {
  const text = Buffer.alloc(4097);
  const length = call("readlink", path, text, 4096);
  return length < 0 ? null : text.toString("latin1", 0, length);
};
const namesIn = (path) => {
  const [names, part] = [[], Buffer.allocUnsafe(65536)];
  const open = call("open", path, 0x90000);
  if (open < 0) return names;
  for (let got; (got = call("getdents64", open, part, part.length)) > 0;) {
    for (let at = 0; at < got; at += part.readUInt16LE(at + 16)) names.push(part.toString("latin1", at + 19, part.indexOf(0, at + 19)));
  }
  call("close", open);
  return names.filter((name) => name !== "." && name !== "..");
};
const folderKey = (s) => s.disk + " " + s.number;
`;

/** The same as `PERL_ANSWERS`. Here `remove` and the others return the error for the command, or what `act` says. */
export const BUN_ANSWERS = String.raw`
const answer = () => {
  request = Buffer.alloc(80);
  if (call("ioctl", listener, 0xC0502100, request) < 0) return;
  const id = request.readBigUInt64LE(0);
  asker = request.readUInt32LE(8);
  const given = [0, 1, 2, 3, 4, 5].map((i) => request.readBigUInt64LE(32 + 8 * i));
  const reply = Buffer.alloc(24);
  reply.writeBigUInt64LE(id, 0);
  // Where a program goes only has to be known, see "settlePlaces".
  const isGoing = [n.chdir, n.fchdir].includes(request.readInt32LE(16));
  if (isGoing) went = 2;
  if (isGoing || isElsewhere(request.readInt32LE(16), given)) {
    reply.writeUInt32LE(1, 20);
    call("ioctl", listener, 0xC0182101, reply);
    return;
  }
  // An older kernel lets a signal end the wait, and the same call is made once more. It has been done already.
  const same = request.toString("latin1", 8);
  let result = untold.get(same);
  untold.delete(same);
  result ??= act(id, request.readInt32LE(16), given);
  if (result === 13 && openProject()) result = act(id, request.readInt32LE(16), given);
  if (result === true) return;
  if (typeof result === "object" && result) reply.writeBigInt64LE(BigInt(result.value), 8);
  else if (typeof result === "number") reply.writeInt32LE(-result, 16);
  else reply.writeUInt32LE(1, 20);
  if (call("ioctl", listener, 0xC0182101, reply) < 0 && result !== undefined) untold.set(same, result);
};

/** Where the paths are in the calls that make, link, delete or rename something. */
const pathsOf = new Map([["unlink mknod", 0], ["unlinkat mknodat symlink", 1], ["symlinkat", 2], ["rename link", 0, 1], ["renameat renameat2 linkat", 1, 3]]
  .flatMap(([names, ...at]) => names.split(" ").flatMap((name) => (n[name] === undefined ? [] : [[n[name], at]]))));
// With a slash at its end, a path means a folder. Of these calls, only one that deletes or renames a folder can do something with it,
// and what is wrong with every other one says the kernel.
const isForKernel = (number, given) => {
  const at = pathsOf.get(number);
  const isWithSlash = (i) => Boolean(textAt(given[i])?.endsWith("/"));
  if (!at || (number === n.unlinkat && given[2] & 0x200n) || !at.some(isWithSlash)) return false;
  if (![n.rename, n.renameat, n.renameat2].includes(number)) return true;
  // Of two that change places, each has to be a folder only when its own path says so.
  const folders = number === n.renameat2 && given[4] & 2n ? at.filter(isWithSlash) : at.slice(0, 1);
  return folders.some((i) => !isFolderAt(i ? given[i - 1] : 0xffffff9cn, given[i]));
};

/** The error for the command, 0 for none, undefined to let the call go on. With a value: an object. true: answered already. */
const act = (id, number, given) => {
  if (pending.size) settleTrees();
  if (isForKernel(number, given)) return;
  const here = 0xffffff9cn;
  const how = (i) => Number(given[i] & 0xffffffffn);
  switch (number) {
    case n.unlinkat: return remove(given[0], given[1], how(2));
    case n.unlink: return remove(here, given[0], 0);
    case n.rmdir: return remove(here, given[0], 0x200);
    case n.renameat2: return move(given[0], given[1], given[2], given[3], how(4));
    case n.rename: return move(here, given[0], here, given[1], 0);
    case n.renameat: return move(given[0], given[1], given[2], given[3], 0);
    case n.openat: return createFile(id, given[0], given[1], how(2), how(3));
    case n.open: return createFile(id, here, given[0], how(1), how(2));
    case n.creat: return createFile(id, here, given[0], 0o1101, how(1));
    case n.openat2: {
      const text = memory(given[2], 24);
      return text ? createFile(id, given[0], given[1], Number(text.readBigUInt64LE(0)), Number(text.readBigUInt64LE(8))) : undefined;
    }
    case n.mkdirat: return makeFolder(given[0], given[1], how(2));
    case n.mkdir: return makeFolder(here, given[0], how(1));
  }
  return actMore(number, given, how);
};

const memory = (at, length) => {
  const text = Buffer.alloc(length);
  const first = Math.min(4096 - Number(at & 4095n), length);
  const to = new BigUint64Array([BigInt(ptr(text)), BigInt(length)]);
  const from = new BigUint64Array([at, BigInt(first), at + BigInt(first), BigInt(length - first)]);
  return call("process_vm_readv", asker, to, 1, from, 2, 0) > 0 ? text : null;
};

/** A path of the program. Nearly every one ends on the page of memory that it begins on, and to read the next one takes as long again. */
const textAt = (at) => {
  // One that is known already: pathOfOpen.
  if (typeof at === "string") return at;
  const here = 4096 - Number(at & 4095n);
  let text = memory(at, here);
  let length = text ? text.indexOf(0) : -1;
  if (text && length < 0 && here < 4096) {
    const rest = memory(at + BigInt(here), 4096 - here);
    if (!rest) return null;
    text = Buffer.concat([text, rest]);
    length = text.indexOf(0);
  }
  return length < 0 ? null : text.toString("latin1", 0, length);
};

const umaskOf = () => parseInt(/^Umask:\s*(\d+)/m.exec(readText("/proc/" + asker + "/status") ?? "")?.[1] ?? "22", 8);

/** Gives the command a file that is open here, and closes it. Returns undefined if there is nobody to give it to any more. */
const handOver = (id, open, flags) => {
  const given = (how) => { const all = Buffer.alloc(24); all.writeBigUInt64LE(id, 0); [how, open, 0, flags & 0x80000].forEach((one, i) => all.writeUInt32LE(one, 8 + 4 * i)); return all; };
  let value;
  // One that the command writes to is closed here before the answer: it may start the file at once, and Linux starts none that
  // somebody still has open for writing.
  if (!(flags & 3) && call("ioctl", listener, 0x40182103, given(2)) >= 0) value = true;
  else {
    const number = call("ioctl", listener, 0x40182103, given(0));
    if (number >= 0) value = { value: number };
  }
  call("close", open);
  return value;
};

const renameWith = (from, to, flags) => (does("renameat2", -100, from, -100, to, flags) ? 0 : error);
/**
 * Whether Git would go by settings in a "config.worktree" as well from now on. That is not saved, so what it says there would count
 * for this command alone, but the files that "git sparse-checkout" takes away by it would stay away.
 */
const beginsWithMore = (from, to) => setsMore(from) && !setsMore(to);
const setsMore = (path) =>
  Boolean(lstat(path)?.isFile) && /^\s*(?:\[[^\]\n]*\]\s*)?worktreeconfig\b(?!\s*=\s*(?:false|no|off|0)\b)/im.test(readText(path) ?? "");
/** Puts a file in the place of the copy of Git's settings, which can be on another disk than the repository. */
const renameToCopy = (from, to) => {
  // 30: read-only. A link would lead the command and GoodVibes to another file from then on.
  if (to.endsWith("/config") && (readlink(from) !== null || beginsWithMore(from, to))) return 30;
  const result = renameWith(from, to, 0);
  if (result !== 18) return result;
  // Never through a link: this process gets further than the command.
  const input = call("open", from, n.nofollow | 0x80800, 0);
  if (input < 0) return error;
  const s = stat("/proc/self/fd/" + input);
  if (!s?.isFile) { call("close", input); return s?.isFolder ? 20 : 18; }
  const part = to + ".part";
  call("unlink", part);
  const isDone = copyFile(input, s, part) && does("rename", part, to);
  const failed = isDone ? 0 : error;
  call("unlink", isDone ? from : part);
  return failed;
};
${BUN_COPY}
/**
 * Asks GoodVibes about a path. It answers with what the list would have said about it, or with nothing. pipes is how the
 * paths of the two pipes begin.
 */
let [question, answers] = [-1, -1];
const ask = (pipes, path) => {
  // So that it is there in one piece. No path of Git's is as long.
  if (path.length > 4000) return "";
  // When GoodVibes is gone, nobody waits: the first one can't be opened then, and the other one says that there is no more.
  call("rt_sigaction", 13, new BigUint64Array([1n, 0n, 0n, 0n]), 0, 8);
  if (question < 0) question = call("open", pipes + ".asked", 0o2004001, 0);
  if (question >= 0 && answers < 0) {
    answers = call("open", pipes + ".told", 0o2004000, 0);
    call("fcntl", answers, 4, 0);
  }
  const text = Buffer.from(path + "\0", "latin1");
  if (question < 0 || answers < 0 || call("write", question, text, text.length) < 0) return "";
  const length = answered(4);
  return length ? answered(length.readUInt32LE(0))?.toString("latin1") ?? "" : "";
};
const answered = (count) => {
  const text = Buffer.alloc(count);
  for (let at = 0; at < count;) {
    const part = Buffer.alloc(count - at);
    const got = call("read", answers, part, part.length);
    if (got < 0 && error === 4) continue;
    if (got <= 0) return null;
    part.copy(text, at, 0, got);
    at += got;
  }
  return text;
};
`;

/**
 * The same as the helper in Perl, sub by sub. Bun can't go on in a second process after a `fork`, so the process that
 * becomes the command is a second Bun with the same program.
 */
export const BUN_HELPER = String.raw`${BUN_CALLS}
const [list, watchingText, host, cwd, numbers, filter, , ...argv] = all.slice(START);
const watching = Number(watchingText);
// What the command leaves running goes on, see "background-process-rules.ts": 3 and 4 are its input and output, and 5 is told when it has ended.
const stays = environment().includes("${STAYS}=1");
const rights = (which) => does("capset", new Uint32Array([0x20080522, 0]), new Uint32Array([which, which, 0, 0, 0, 0]));
const CLOSED = () => new BigUint64Array([1n, 0n, 0n, 0n]);

const fields = (from, to) => {
  const text = list.includes("\n") ? list.replaceAll("\n", "\0") : readText(list);
  const part = text.slice(from, to);
  return part === "" ? [] : part.slice(0, -1).split("\0");
};
const makeMark = (path, isFolder, folder = -100, modes) => {
  const times = new BigInt64Array([${MOUNT_POINT_TIME}n, 0n, ${MOUNT_POINT_TIME}n, 0n]);
  if (isFolder) return does("mkdirat", folder, path, modes?.[0] ?? 0o400) && (modes !== undefined || does("utimensat", folder, path, times, 0x100));
  const open = call("openat", folder, path, 0o300, modes?.[1] ?? 0o100);
  const isDone = open >= 0 && (modes !== undefined || does("futimens", open, times));
  if (open >= 0) call("close", open);
  return isDone;
};
const makeFile = (path) => { const open = call("open", path, 0o101, 0o666); if (open >= 0) call("close", open); };
/** The folder something lies in, and its name there. */
const cut = (path) => { const at = path.lastIndexOf("/"); return [path.slice(0, at) || "/", path.slice(at + 1)]; };
// Opens a folder, and makes it first if it is missing.
const folderAt = (path, mode = 0o755) => {
  const open = openInPlace(path);
  if (open >= 0 || error !== 2) return open;
  const [above, name] = cut(path);
  const folder = folderAt(above, mode);
  if (folder < 0) return folder;
  call("mkdirat", folder, name, mode);
  call("close", folder);
  return openInPlace(path);
};
const place = (path, isFolder, isMark) => {
  const [above, name] = cut(path);
  const folder = folderAt(above);
  if (folder < 0) return;
  makeMark(name, isFolder, folder, isMark ? undefined : [0o755, 0o644]);
  call("close", folder);
};
let isOpenInside = false;
const attach = (kind, source, path) => {
  const from = kind === "tmpfs" ? 0 : openInPlace(source);
  const to = from < 0 ? -1 : openInPlace(path);
  let [tree, isDone] = [-1, false];
  if (to < 0) {}
  else if (kind === "tmpfs") isDone = does("mount", "tmpfs", "/proc/self/fd/" + to, "tmpfs", 6, "mode=0755");
  else {
    // Read-only before it is there. Needs Linux 5.12.
    if (kind === "ro") {
      tree = call("open_tree", from, "", 0x89001);
      isDone = tree >= 0 && does("mount_setattr", tree, "", 0x9000, CLOSED(), 32) && does("move_mount", tree, "", to, "", 0x44);
    }
    if (!isDone) {
      isDone = does("mount", "/proc/self/fd/" + from, "/proc/self/fd/" + to, 0, 20480, 0);
      if (isDone && kind === "ro") { closeMount(path); isOpenInside = true; }
    }
  }
  for (const open of [from, to, tree]) if (open > 0) call("close", open);
  return isDone;
};
const closeMount = (path) => {
  const open = openInPlace(path);
  if (open < 0 || !makeReadOnly("/proc/self/fd/" + open)) failed(path);
  call("close", open);
};
const makeReadOnly = (at) => does("mount", "none", at, 0, 4135, 0) || does("mount", "none", at, 0, 4143, 0);
// What came along with a folder that is read-only: each mount for which that is the nearest one in the list. The command hasn't
// begun, so this is one look at all of them. There can be thousands, too many to go through them again for each folder.
const closeInside = (shownAs) => {
  for (const path of new Set(mountsIn(""))) {
    if (path.startsWith(host + "/") || shownAs.has(path)) continue;
    let above = path;
    while (!shownAs.has(above) && above !== "/") [above] = cut(above);
    if (shownAs.get(above) === "ro") closeMount(path);
  }
};
// What is mounted at a path and below it.
const mountsIn = (path) => readText("/proc/thread-self/mountinfo").split("\n").filter(Boolean)
  .map((line) => line.split(" ")[4].replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))))
  .filter((at) => at === path || at.startsWith(path + "/"));
const makeDevices = () => {
  const made = host + "/devices";
  call("mkdir", made, 0o755);
  if (!attach("tmpfs", "", made)) failed(made);
  const terminal = does("ioctl", 1, 0x5401, Buffer.alloc(64)) ? readlink("/proc/self/fd/1") : null;
  for (const name of ["null", "zero", "full", "random", "urandom", "tty", ...(terminal?.startsWith("/dev/") ? ["console"] : [])]) {
    const [source, path] = [name === "console" ? terminal : "/dev/" + name, made + "/" + name];
    makeFile(path);
    if (!attach("bind", source, path) && name !== "console") failed(source);
  }
  ["stdin", "stdout", "stderr"].forEach((name, i) => call("symlink", "/proc/self/fd/" + i, made + "/" + name));
  call("symlink", "/proc/self/fd", made + "/fd");
  call("symlink", "/proc/kcore", made + "/core");
  call("symlink", "pts/ptmx", made + "/ptmx");
  for (const name of ["shm", "pts"]) call("mkdir", made + "/" + name, 0o755);
  if (!does("mount", "devpts", made + "/pts", "devpts", 10, "newinstance,ptmxmode=0666,mode=620")) failed(made + "/pts");
  if (!does("mount", made, "/dev", 0, 8192, 0)) failed("/dev");
};
// Mounts something in an open folder, from there in another one or from a source: one call for what, and one for where.
const sources = new Map();
const attachIn = (from, folder, kind, source, name) => {
  if (source && kind !== "link" && !sources.has(source)) sources.set(source, openExactly(source));
  const tree = kind === "link" ? call("open_tree", -100, source, 0x80101) : source ? call("open_tree", sources.get(source), "", 0x89001) : call("open_tree", from, name, 0x88101);
  if (tree < 0) return false;
  const isDone = (!kind.startsWith("ro") || does("mount_setattr", tree, "", 0x9000, CLOSED(), 32)) && does("move_mount", tree, "", folder, name, 4);
  call("close", tree);
  return isDone;
};
const makeMounts = (mounts) => {
  let [from, folder, fromPath, folderPath] = [-1, -1];
  if (!does("unshare", 0x20000)) failed("unshare");
  const [empty, nothing] = [host + "/empty", host + "/null"];
  call("mkdir", empty, 0o755);
  if (!does("mount", "tmpfs", empty, "tmpfs", 7, "mode=0755")) failed(empty);
  makeFile(nothing);
  if (!attach("bind", host + "/real/dev/null", nothing)) failed(nothing);
  closeMount(nothing);
  const shownAs = new Map();
  for (let i = 0; i + 2 < mounts.length; i += 3) {
    let [kind, source, path] = mounts.slice(i, i + 3);
    // Only of use to the helper in Perl.
    if (kind === "end") continue;
    if (kind === "tree") kind = "ro";
    if (kind === "in") {
      for (const open of [from, folder]) if (open >= 0) call("close", open);
      [fromPath, folderPath] = [source, path];
      [from, folder] = [openExactly(source), openExactly(path)];
      continue;
    }
    if (path && !path.startsWith("/")) {
      if (attachIn(from, folder, kind, source, path)) continue;
      // Older kernels, and what is missing.
      source ||= fromPath + "/" + path;
      path = folderPath + "/" + path;
    }
    if (kind === "symlink") {
      const [above, name] = cut(path);
      const folder = folderAt(above);
      const at = "/proc/self/fd/" + folder + "/" + name;
      if (folder < 0 || !(does("symlink", source, at) || lstat(at)?.isLink || (does("rmdir", at) && does("symlink", source, at)))) failed(path);
      call("close", folder);
      continue;
    }
    if (kind === "closed") { closeMount(path); continue; }
    if (kind === "devices") { makeDevices(); shownAs.set("/dev", kind); continue; }
    if (kind === "link") {
      shownAs.set(path, kind);
      const [made, to] = [call("open_tree", -100, source, 0x80101), openInPlace(path)];
      const isDone = made >= 0 && to >= 0 && does("move_mount", made, "", to, "", 0x44);
      for (const open of [made, to]) if (open >= 0) call("close", open);
      // Its folder is read-only by now.
      if (!isDone && !attach("ro", host + "/real" + path, path)) failed(path);
      continue;
    }
    const mayBeGone = kind.endsWith("-try");
    if (mayBeGone) kind = kind.slice(0, -4);
    shownAs.set(path, kind);
    if (!attach(kind, source, path)) {
      if (error === 40 && !mayBeGone) failed(path);
      const there = kind === "tmpfs" ? null : stat(source);
      if (!there && kind !== "tmpfs" && !mayBeGone) failed(source, path === cwd);
      place(path, !there || there.isFolder, mayBeGone);
      if (!attach(kind, source, path)) {
        if (!mayBeGone) failed(path);
        // Gone again. If it comes back, it is shown then.
        shownAs.delete(path);
        const [above, name] = cut(path);
        const folder = openInPlace(above);
        if (folder < 0) continue;
        takeMark("/proc/self/fd/" + folder + "/" + name);
        call("close", folder);
      }
    }
  }
  if (isOpenInside) closeInside(shownAs);
  if (!does("mount", "tmpfs", host, "tmpfs", 7, "mode=0755")) failed(host);
};
const takeMark = (path) => does("rmdir", path) || does("unlink", path);
// Before a mark goes that something is mounted on, see "keepThoseIn". Nearly always, nobody has any of that open.
const keepNames = (f, name) => {
  const path = f.seen + "/" + name;
  // Takes nothing away: with 4, the kernel says 11 the first time that nobody uses it. 8: not where a link leads.
  const isUsed = goTo(space) && !does("umount2", path, 12) && error !== 11;
  if (!goTo(ownSpace)) failed("watching");
  if (isUsed) keepThoseIn(path);
};

if (n.say) {
  makeMounts(fields(watching));
  const start = openInPlace(cwd);
  if (start < 0 || !does("chdir", "/proc/self/fd/" + start)) failed(cwd, true);
  call("write", n.say, new Int32Array([watching ? setFilter(filter) : -1]), 4);
  if (readNumber(n.told) === null) call("exit", 126);
  for (let right = 0; right < 64; right += 1) if (!does("prctl", 24, right, 0, 0, 0)) break;
  call("prctl", 47, 4, 0, 0, 0);
  if (!rights(0)) failed("capset");
  if (stays) for (const given of [0, 1]) call("dup3", given + 3, given, 0);
  becomeCommand(argv, [...environment().filter((one) => !/^(BUN_BE_BUN|${STAYS}|PWD)=/.test(one)), "PWD=" + cwd]);
}

if (!does("ioctl", 0, 0x540f, new Int32Array(1))) call("setpgid", 0, 0);
const canHear = openEnds();
const [said, told] = [new Int32Array(2), new Int32Array(2)];
if (!does("pipe", said) || !does("pipe", told)) failed("pipe");
// 2, 0: Bun has seen to it that nothing it starts gets what it was given itself.
if (stays) for (const given of [3, 4]) call("fcntl", given, 2, 0);
const command = startOther(all.with(START + 4, numbers + ",say=" + said[1] + ",told=" + told[0]));
const [ends, leftEnds] = hearEnds(canHear);
call("close", said[1]);
call("close", told[0]);
if (stays) for (const given of [3, 4]) call("close", given);
rights(1 << 18 | 1 << 19 | 1 << 21);
call("prctl", 4, 0, 0, 0, 0);

let [changes, mustLook, whole, viewOpen, view, top, space, ownSpace, asker, request] = [-1, false, -1, -1];
// A folder of the command's own is in "known" by its number, and in "apartFrom" by the real one it stands in for.
const [known, apartFrom, watched, madeIn, guarded, untold] = [new Map(), new Map(), new Map(), new Map(), new Map(), new Map()];
const [withTrees, withModules, moduleAt, opened] = [[], [], new Map(), []];
// movedTo: where something came to from another mount, see findName.
const [closed, movedTo] = [new Set(), new Set()];
// readOnly: how the paths begin that lead into a Git folder.
let [hasOwn, hasFree, asked, readOnly] = [false, false, [], []];
// Told when somebody opens a file whose writers are just being looked for: SIGIO.
call("rt_sigaction", 29, new BigUint64Array([1n, 0n, 0n, 0n]), 0, 8);

// What can be done while the mounts are made.
const [folders, covers] = [[], []];
const beginToWatch = () => {
  const parts = fields(0, watching);
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [kind, first, second] = parts.slice(i, i + 3);
    if (kind === "fixed" || kind === "hidden" || kind === "first") covers.push({ isFixed: kind !== "hidden", root: first, path: second, wasOpen: new Set(), isFree: kind === "first" });
    else if (kind === "missing") covers.push({ isMissing: true, root: first, path: second, wasOpen: new Set() });
    else noteFolder(folders, kind, first, second);
  }
  // Folders stay open here.
  const most = new BigUint64Array(2);
  call("prlimit64", 0, 7, 0, most);
  call("prlimit64", 0, 7, most.fill(most[1]), 0);
  if (withTrees.length || hasOwn || hasFree) whole = call("openat", -100, host + "/real", 0x280000, 0);
  for (const f of folders) if (hold(f) || !f.isGit) know(f);
  readOnly = folders.filter((f) => f.isGit && !f.isFree).map((f) => f.seen + "/");
  changes = call("inotify_init1", 0x80800);
  for (const f of folders) if (!f.isGit) watchReal(f);
};
// Gets the other end of the filter from the process that has set it. Until then, that one waits.
const watch = () => {
  const process = call("pidfd_open", command, 0);
  listener = process < 0 ? -1 : call("pidfd_getfd", process, listener, 0);
  if (listener < 0) return false;
  // Answers without a detour over another processor. Newer kernels only.
  call("ioctl", listener, 0x40082104, 1);
  viewOpen = call("openat", -100, "/proc/" + command + "/root", 0x280000, 0);
  if (viewOpen < 0) return false;
  view = "/proc/self/fd/" + viewOpen;
  top = stat(view);
  space = call("open", "/proc/" + command + "/ns/mnt", 0x80000, 0);
  ownSpace = call("open", "/proc/self/ns/mnt", 0x80000, 0);
  if (space < 0 || ownSpace < 0) return false;
  for (const f of folders.filter(({ isGit }) => !isGit)) {
    // Where the folders of all running commands are.
    f.commands = called(f, "").replace(/[^/]+\/[^/]+\/$/, "");
    const added = call("inotify_add_watch", changes, f.at, f.isCarried ? 0x10003cc : 0x10003c4);
    if (added >= 0) madeIn.set(added, f);
    else mustLook = true;
    const now = stat(f.real);
    if (now && f.since !== now.changed) renewAll(f);
  }
  // In a folder that is free, the settings are fixed themselves.
  const links = new Map(folders.flatMap(({ isFree, copy, seen }) => (isFree && copy ? [[seen + "/config", copy.path + ".link"]] : [])));
  const first = new Map();
  for (const cover of covers) { cover.link = links.get(cover.path); coverAgain(cover, false, first); }
  coverSettings(folders);
  // The command can begin in such a folder, see "settlePlaces".
  if (folders.some(({ isProject, seen }) => isProject && cwd.startsWith(seen + "/") && cwd.slice(seen.length + 1).includes("/"))) went = 1;
  return true;
};
// When another program puts new settings in the place of the old ones, the link to the command's copy goes with those. In a folder
// of the command's own, it stays.
const coverSettings = (folders) => {
  for (const { copy, seen, hasLocks, isFree } of folders) {
    if (copy && !hasLocks && !isFree) coverAgain(copy.cover ??= { isFixed: true, link: copy.path + ".link", root: seen, path: seen + "/config", wasOpen: new Set() }, false);
  }
};
// What the list or GoodVibes says about a folder: a new one, or something about the last one.
const noteFolder = (folders, kind, first, second) => {
  const f = folders.at(-1);
  if (kind === "never") f.never.add(first);
  else if (kind === "trees") { f.ownTree = first; withTrees.push(f); }
  else if (kind === "asks") { f.asks = first; withModules.push(f); }
  else if (kind === "settings") f.copy = { isGit: true, isCopy: true, path: first, seen: f.seen, never: new Set(), inside: f };
  else if (kind === "project") Object.assign(f, { isProject: true, isCarried: first !== "", hasLocks: first === "git", allStays: second !== "", born: new Map(), last: new Map(), changed: new Map() });
  else if (kind === "of") { Object.assign(f, { path: first, since: second }); hasOwn = true; }
  else if (kind === "held") Object.assign(f, { held: first, note: second });
  else {
    const isFree = kind === "free";
    hasFree ||= isFree;
    folders.push({ isGit: kind !== "own", isFree, at: first, path: first, real: "/proc/self/fd/none", seen: second, never: new Set(), put: new Map(), carried: new Map() });
  }
};
// From now on, what the command does in it comes here.
const know = (f) => {
  if (f.isGit) f.at = f.real;
  if (f.held !== undefined) holdOwn(f);
  const s = stat(f.at);
  if (s) known.set(folderKey(s), f);
  if (s && !f.isGit) apartFrom.set(f.path, f);
  const { copy } = f;
  if (!copy) return;
  if (!hold(copy)) { delete f.copy; return; }
  // Git follows the link to the copy, and makes and renames its files right there.
  copy.at = copy.real;
  const its = stat(copy.real);
  if (its && !known.has(folderKey(its))) known.set(folderKey(its), copy);
};
// A real folder is opened once, and what the command does is done in the one that was opened. A command of another session can
// put a link in its place, and this process gets further than the command.
const hold = (f) => keepOpen(f, openExactly(f.path));
// The same for a folder of the command's own that others can get to. "called" is where they find it.
const holdOwn = (f) => {
  const open = openExactly(f.at);
  if (open < 0) failed(f.at);
  if (String(stat("/proc/self/fd/" + open)?.number) !== f.held) leadsElsewhere(f.at.slice((host + "/real").length));
  Object.assign(f, { called: f.at, at: "/proc/self/fd/" + open });
};
// What everybody else calls something in a folder of the command's own.
const called = (f, name) => ((f.called ?? f.at) + "/" + name).slice((host + "/real").length);
// Another folder gets the number of the one before, so that paths which begin with it lead to the new one.
const keepOpen = (f, open) => {
  if (open < 0) return false;
  if (f.open === undefined) Object.assign(f, { open, real: "/proc/self/fd/" + open });
  else {
    call("dup3", open, f.open, 0x80000);
    call("close", open);
  }
  f.key = folderKey(stat(f.real));
  // A Git folder stays out of reach under another name, as it may get its old one back. It is held, so that nothing else has
  // its number.
  if (f.hasLocks && !closed.has(f.key) && closed.add(f.key)) call("openat", -100, f.real, 0x280000, 0);
  return true;
};
const watchReal = (f) => {
  const added = call("inotify_add_watch", changes, f.real, f.isProject ? 0x10003c8 : 0x10003c0);
  if (added >= 0) watched.set(added, f);
};
// Another program may have put a new folder there, or have made it only now.
const follow = (f) => {
  const s = lstat(f.path);
  if (!s?.isFolder || folderKey(s) === f.key || !hold(f)) return;
  watchReal(f);
  renewAll(f);
};

// Every folder on the way is watched, because one of them may be replaced as well.
const coverAgain = (cover, isAgain, first) => {
  const way = new Map();
  let open = -1;
  for (let i = isAgain ? 1000 : 0; i >= 0; i -= 1) {
    let [at, isClosed] = [host + "/real" + cover.root, false];
    for (const part of cover.path.slice(1 + cover.root.length).split("/")) {
      // As well as what is watched for there already.
      const added = first?.get(at) ?? call("inotify_add_watch", changes, at, 0x210003c0);
      first?.set(at, added);
      if (added >= 0) {
        const names = guarded.get(added) ?? guarded.set(added, new Map()).get(added);
        (names.get(part) ?? names.set(part, new Set()).get(part)).add(cover);
        cover.wasOpen.add(at);
      } else if (error === 13 && cover.wasOpen.has(at)) isClosed = true;
      at += "/" + part;
    }
    if (first && isAsListed(cover, at)) return;
    open = openExactly(at);
    if (!(isClosed || (open < 0 && error === 13)) || !isAgain || !openWay(cover, way)) break;
    if (open >= 0) call("close", open);
    open = -1;
  }
  if (cover.isMissing) {
    if (open >= 0) call("close", open);
    // It can be a link as well.
    if (cover.isMade) takeFromCommand(cover, host + "/real" + cover.path);
    cover.isMade = false;
    return closeWay(way);
  }
  if (open < 0) return closeWay(way);
  const s = stat("/proc/self/fd/" + open);
  const seen = view + cover.path;
  const shown = stat(seen);
  // In a folder of the command's own, the old one stays until the new one takes its place, which is closed from the start.
  const [above, name] = cut(cover.path);
  const apart = apartFrom.get(host + "/real" + above);
  const isApart = apart !== undefined;
  // With a new Git folder comes everything else in it as well.
  if (apart?.hasLocks) follow(apart);
  // The first one of these stays as it is.
  if (cover.isFree) cover.key ??= folderKey(s);
  // 30: read-only.
  const isCovered = !shown || (cover.isFree && folderKey(shown) === cover.key)
    || (isApart ? isSame(shown, s) : cover.link ? readlink(seen) !== null : cover.isFixed ? !does("faccessat", -100, seen, 2) && error === 30 : !isSame(shown, s));
  const source = cover.isFixed ? open : s.isFolder ? host + "/empty" : host + "/real/dev/null";
  // Nobody can write to a link. Before Linux 6.5, one mark is exchanged for another.
  if (!isCovered && !(cover.link && show(cover.link, cover.path)) && !show(source, cover.path, true, isApart) && isApart) putNew(apart, name, source, s.isFolder, lstat(apart.at + "/" + name), true);
  // Under another name it stays out of reach, as it may get its old one back. It is held, so that nothing else has its number.
  if (isApart && !closed.has(folderKey(s))) closed.add(folderKey(s));
  else call("close", open);
  closeWay(way);
};
// Nearly always, nobody has changed anything since the list was made: the command sees what is there, and that is closed.
const isAsListed = (cover, at) => {
  if (!cover.isFixed || cover.link || apartFrom.has(host + "/real" + cut(cover.path)[0])) return false;
  const [s, shown] = [lstat(at), stat(view + cover.path)];
  if (!s || !shown || !isSame(s, shown)) return false;
  if (cover.isFree) { cover.key = folderKey(s); return true; }
  // 30: read-only.
  return !does("faccessat", -100, view + cover.path, 2) && error === 30;
};
// Something the command has made for a worktree that it can't change: Git would go by it there. Before Linux 5.9, nothing can keep
// it from that. So that it isn't there again and again, the command can only read the folder of that worktree from then on.
const takeFromCommand = (cover, at) => {
  const [above, name] = cut(at);
  const folder = openExactly(above);
  if (folder < 0) return;
  const path = "/proc/self/fd/" + folder + "/" + name;
  if (!lstat(path)) { call("close", folder); return; }
  let isDone = takeMark(path);
  const [seen] = cut(cover.path);
  // 30: read-only. The Git folder itself stays open: commits need it.
  const isShut = /\/worktrees\/[^/]+$/.test(seen) && ((!does("faccessat", -100, view + seen, 2) && error === 30) || show(folder, seen, true));
  isDone ||= deleteWhole(path);
  call("close", folder);
  if (!isDone || cover.isTold) return;
  cover.isTold = true;
  tellKept(cover.path + " was deleted: it belongs to another worktree of the repository." + (isShut ?" This command can only read " + seen + " from now on." : ""));
};
// The command can close a folder on the way to itself, and to this process with that. What could be read before is opened
// again. Returns whether something was closed, and notes in way for each what it had, and what it has now.
const openWay = (cover, way) => {
  let [at, isDone] = [host + "/real" + cover.root, false];
  for (const part of cover.path.slice(1 + cover.root.length).split("/")) {
    const open = openExactly(at);
    if (open < 0) break;
    const { permissions } = stat("/proc/self/fd/" + open);
    const more = (cover.wasOpen.has(at) ? 0o500 : 0o100) & ~permissions;
    if (more && does("chmod", "/proc/self/fd/" + open, permissions | more)) {
      way.set(at, [permissions, permissions | more]);
      isDone = true;
    }
    call("close", open);
    at += "/" + part;
  }
  return isDone;
};
// Closes these again as the command had, unless it has changed them since. What is in a folder comes first.
const closeWay = (way) => {
  for (const [at, [before, opened]] of [...way].sort(([a], [b]) => b.length - a.length)) {
    const open = openExactly(at);
    if (open < 0) continue;
    if (stat("/proc/self/fd/" + open).permissions === opened) does("chmod", "/proc/self/fd/" + open, before);
    call("close", open);
  }
};
// The command has opened a folder of the project that was closed: so is the real one, before anything is made there.
const openProject = () => {
  let isDone = false;
  for (const f of known.values()) {
    const [own, real] = f.isProject ? [stat(f.at), stat(f.real)] : [];
    if (own && real && (own.permissions & 0o300) === 0o300 && (real.permissions & 0o300) !== 0o300) isDone = does("chmod", f.real, own.permissions) || isDone;
  }
  return isDone;
};
${BUN_ANSWERS}
const actMore = (number, given, how) => {
  const here = 0xffffff9cn;
  if (number === n.chmod) return changeMode(here, given[0], how(1));
  if (number === n.link) return putLink(here, given[0], here, given[1]);
  if (number === n.utimensat) return changeTimes(given[0], given[1], given[2], how(3));
  if (number === n.symlinkat) return putPointer(given[0], given[1], given[2]);
  if (number === n.symlink) return putPointer(given[0], here, given[1]);
  if (number === n.linkat) return (how(4) & 0x1400 ? nameNameless(...given.slice(0, 4), how(4)) : undefined) ?? putLink(...given.slice(0, 4), how(4));
  const at = readsLink.get(number);
  if (at) return tellName(namelessAt(at, given), given[at[2]], given[at[3]]);
  if (number === n.getcwd) return tellFolder(given[0], given[1]);
  return number === n.fchmodat || number === n.fchmodat2 ? changeMode(given[0], given[1], how(2)) : actOnRest(number, given);
};
${BUN_REST_IN_GIT}

// The calls that make, delete and rename files, and where each has the folder that its path begins in, and that path. Without such a
// folder (-1), it is the one the program is in.
const pathsIn = new Map(Object.entries({
  open: [-1, 0], openat: [0, 1], mkdir: [-1, 0], mkdirat: [0, 1], unlink: [-1, 0], rmdir: [-1, 0], unlinkat: [0, 1],
  rename: [-1, 0, -1, 1], renameat: [0, 1, 2, 3], renameat2: [0, 1, 2, 3], link: [-1, 0, -1, 1], linkat: [0, 1, 2, 3],
  chmod: [-1, 0], fchmodat: [0, 1], fchmodat2: [0, 1], utimensat: [0, 1], chown: [-1, 0], lchown: [-1, 0], fchownat: [0, 1],
}).flatMap(([name, at]) => (n[name] === undefined ? [] : [[n[name], at]])));
// The ones about something that is open, without a path. "utimensat" can be both.
const ofOpen = new Set([n.fchmod, n.fchown, n.fsetxattr, n.fremovexattr]);
// Those that go on where a link at the end of the path leads, an opening only without this flag.
const through = new Map(["open", "openat", "chmod", "fchmodat", "fchmodat2", "utimensat", "chown", "fchownat"]
  .flatMap((name) => (n[name] === undefined ? [] : [[n[name], name.startsWith("open") ? 0o200 : 0]])));
// Those that read a link: the same two, and where its text goes, and how much of it.
const readsLink = new Map([["readlink", [-1, 0, 1, 2]], ["readlinkat", [0, 1, 2, 3]]].flatMap(([name, at]) => (n[name] === undefined ? [] : [[n[name], at]])));
// The C library changes the permissions of something that is open by such a path.
const OPEN_BY_PATH = /^\/proc\/(?:self|thread-self|\d+)\/fd\/(\d+)$/;
// Where this process finds the link of a process that a path of the program begins with, such as /proc/self/cwd or /dev/fd/3, and what
// comes behind it. The numbers of processes are those that the command sees.
const processLink = (path) => {
  const [, who = "self", link, rest = ""] = /^\/(?:proc\/(self|thread-self|\d+)|dev(?=\/fd\/))\/(cwd|root|fd\/\d+)(\/[^]*)?$/.exec(path) ?? [];
  if (link === undefined) return null;
  if (who.endsWith("self")) return { link: "/proc/" + asker + "/" + link, rest };
  return isAtHome() ? { link: view + "/proc/" + who + "/" + link, rest } : null;
};
// A path of the program, without such a link at its beginning, which would lead this process somewhere else, or nowhere. isFolder: the
// path is that of a folder, which can also be the link itself.
const wayAt = (at, isFolder = false) => {
  const path = textAt(at);
  if (path === null || !path.startsWith("/proc/") && !path.startsWith("/dev/fd/")) return path;
  const { link, rest } = processLink(path) ?? {};
  if (link === undefined || !isFolder && !/[^/]/.test(rest)) return path;
  const s = stat(link);
  // For a program with another top folder, a path from there means something else.
  const to = !link.endsWith("/root") ? readlink(link) : s && isSame(s, top) ? "/" : null;
  return to?.startsWith("/") ? to + rest : path;
};
// Whether nothing is said about the folder that a call is for, so that it goes on. Nearly all of them are such calls: four for each
// branch that Git fetches, and one for each file that is deleted with a folder. So this looks for nothing else, with as few steps as
// it can, and says no wherever placeOf has to look closer.
const isElsewhere = (number, given) => {
  if (ofOpen.has(number) || (number === n.utimensat && !given[1])) {
    const path = readlink("/proc/" + asker + "/fd/" + (given[0] & 0xffffffffn));
    return path === null || !readOnly.some((start) => path.startsWith(start));
  }
  if (readsLink.has(number)) return namelessAt(readsLink.get(number), given) === undefined;
  if (number === n.getcwd) return false;
  const [from, at, toFrom, toAt] = pathsIn.get(number) ?? [];
  if (at === undefined || pending.size) return false;
  // A file without a name is made in the folder that the path is of, not in the one above it.
  if (through.get(number) && Number(given[at + 1] & 0xffffffffn) & 0o20000000) return false;
  const path = wayAt(given[at]) ?? "";
  const cut = path.lastIndexOf("/") + 1;
  if (cut === path.length || OPEN_BY_PATH.test(path)) return false;
  const above = path.slice(0, cut);
  const folderIn = (i) => (i < 0 ? -100 : Number(BigInt.asIntN(32, given[i])));
  const folder = path.startsWith("/") ? undefined : folderIn(from);
  // Something that is renamed or linked nearly always stays in its folder.
  if (toAt !== undefined) {
    const to = wayAt(given[toAt]) ?? "";
    if (to.length === cut || to.lastIndexOf("/") + 1 !== cut || !to.startsWith(above) || (folder !== undefined && folder !== folderIn(toFrom))) return false;
  }
  const start = "/proc/" + asker + (folder === -100 ? "/cwd" : "/fd/" + folder);
  const [inside, dir] = folder === undefined ? [viewOpen, "." + above] : [-100, start + "/" + above];
  const all = new BigUint64Array(32);
  if (!does("newfstatat", inside, dir, all, 0)) return false;
  if (known.has(all[0] + " " + all[1]) || (cut && all[0] === top.disk)) return false;
  // A link can lead to such a folder.
  const flag = through.get(number);
  if (flag !== undefined && !(flag && Number(given[at + 1] & 0xffffffffn) & flag) && call("readlinkat", inside, folder === undefined ? "." + path : start + "/" + path, all, 1) > 0) return false;
  if (!withTrees.length) return true;
  // 30: read-only.
  if (withModules.length && !does("faccessat", inside, dir, 2) && error === 30) return false;
  const seen = folder === undefined ? above : (readlink(start) ?? "") + "/" + above;
  // The files of the session's own worktree can have such a path too.
  return !seen.includes("/worktrees/") || !treesAround(seen);
};
// Where this process finds the link that a call reads, if it is that of something open, or of the folder or the file of a program, and says
// a path where the command doesn't see that: the kernel has none any more for something that was moved, see "nameOf".
const namelessAt = ([from, at], given) => {
  let path = textAt(given[at]);
  if (path === null || (path !== "" && !/(?:^|\/)(?:\d+|cwd|exe)$/.test(path))) return;
  if (!path.startsWith("/")) {
    const folder = from < 0 ? 0xffffff9cn : given[from] & 0xffffffffn;
    const start = readlink("/proc/" + asker + (folder === 0xffffff9cn ? "/cwd" : "/fd/" + folder));
    if (start === null) return;
    path = path === "" ? start : start + "/" + path;
  }
  const [, start, rest] = /^(\/proc\/(?:self|thread-self|\d+)|\/dev(?=\/fd\/))(\/[^]*)$/.exec(path) ?? [];
  if (start === undefined) return;
  const who = /\d$/.test(start) ? view + start : "/proc/" + asker;
  path = who + rest;
  return isNameless(path, who) ? path : undefined;
};
const isNameless = (path, who) => {
  const to = readlink(path);
  if (!to?.startsWith("/")) return false;
  const s = stat(path);
  const shown = stat(view + to);
  if (!s || (shown && isSame(shown, s))) return false;
  // Something that is deleted was on the same disk as the folder that it was in.
  const [, above] = /^([^]+)\/[^/]+ \(deleted\)$/.exec(to) ?? [];
  if (above !== undefined && stat(view + above)?.disk === s.disk) return false;
  return stat(who + "/ns/mnt")?.number === stat("/proc/self/fd/" + space).number && isAtHome();
};
// Says in which folder a program is, as the kernel does. That finds none from when another program has moved the folder until the program
// has been led there, and it can be moved between two steps.
const tellFolder = (to, length) => {
  const link = "/proc/" + asker + "/cwd";
  let name = readlink(link) ?? undefined;
  if (!isAtHome()) return;
  if (isNameless(link, "/proc/" + asker)) name = nameOf(link);
  if (!name?.startsWith("/") || name.endsWith(" (deleted)")) return;
  // 34: there is no room for it.
  return length > name.length ? tellText(to, name + "\0") : 34;
};
const tellText = (to, what) => {
  const text = Buffer.from(what, "latin1");
  const [from, there] = [new BigUint64Array([BigInt(ptr(text)), BigInt(text.length)]), new BigUint64Array([to, BigInt(text.length)])];
  return call("process_vm_writev", asker, from, 1, there, 1, 0) === text.length ? { value: text.length } : 14;
};
// Whether the program that asks sees what the command sees, and still waits for an answer. In a sandbox of its own it has other mounts,
// and those count for it.
const isAtHome = () => {
  const [its, own, itsTop] = [stat("/proc/" + asker + "/ns/mnt"), stat("/proc/self/fd/" + space), stat("/proc/" + asker + "/root")];
  // The first way to ask whether it waits that there was, and still there.
  return Boolean(its && itsTop && its.number === own.number && isSame(itsTop, top) && call("ioctl", listener, 0x80082102, Buffer.from(request.subarray(0, 8))) >= 0);
};
// With isTarget, something is to be renamed to that: also to new settings for Git. isRefused is about the last one asked for.
// links counts them for a call that goes on where a link leads. It is 0 for one that is about the link itself.
let [isRefused, isLinkRefused] = [false, false];
const placeOf = (given, at, isTarget = false, links = 0) => {
  isRefused = isLinkRefused = false;
  const asIs = wayAt(at);
  const path = asIs?.replace(/\/+$/, "");
  if (path === undefined) return null;
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  if (name === "" || name === "." || name === "..") return null;
  const folder = Number(BigInt.asIntN(32, given));
  const isWhole = path.startsWith("/");
  const start = isWhole ? view : folder === -100 ? "/proc/" + asker + "/cwd" : "/proc/" + asker + "/fd/" + folder;
  const above = cut < 0 ? "" : "/" + path.slice(0, cut);
  // The two folders of the last call, see "between".
  let dir = start + above;
  asked = [...asked.slice(-1), dir];
  let s = stat(dir);
  if (cut >= 0 && (!s || s.disk === top.disk)) {
    // A link on the way leads to nowhere from here, or to an empty folder, because this process sees other mounts.
    const from = isWhole ? "" : readlink(start);
    const open = from === null ? -1 : openIn(view, from + above);
    if (open < 0) return null;
    dir = "/proc/self/fd/" + open;
    s = stat(dir);
  }
  let f = s ? known.get(folderKey(s)) : undefined;
  // The command sees one of these names as a link that is not its own.
  const to = links && path === asIs && s && !f?.never.has(name) ? readlink(dir + "/" + name) : null;
  if (to) {
    // What a link of a process leads to, such as /proc/1/fd/3, isn't what its text says.
    if (links > 40 || to.endsWith("/") || s.disk === stat(view + "/proc")?.disk) return null;
    return placeOf(given, to.startsWith("/") ? to : path.slice(0, cut + 1) + to, false, links + 1);
  }
  // The command itself does what it wants there, except that it gives nothing one of these names.
  const isForCopy = Boolean(f?.copy) && isTarget && name === "config";
  isRefused = Boolean(f?.isFree || f?.hasLocks) && f.never.has(name) && !isForCopy;
  // Nothing is mounted on a link, so only this keeps it there.
  isLinkRefused = isRefused && Boolean(lstat(dir + "/" + name)?.isLink);
  if (f?.isFree && !isForCopy) return null;
  if (!f && s && withTrees.length) {
    const seen = (isWhole ? "" : readlink(start) ?? "") + above;
    // Everything in the modules is read-only (30) until it is first used.
    if (withModules.length && !does("faccessat", -100, dir, 2) && error === 30) f = placeInModules(seen, s);
    if (!f && /\/worktrees(?:\/|$)/.test(seen)) f = placeInTrees(seen, s);
  }
  // One that the command has closed to itself: the kernel says so.
  if (f && !f.isGit && (s.permissions & 0o300) !== 0o300) return null;
  const isOfCopy = isForCopy || (Boolean(f?.copy) && !f.hasLocks && name === "config.lock");
  // The folder with the worktrees can be made, and deleted while there is none in it.
  if (!f || (f.never.has(name) && f.tree === undefined && !(name === "worktrees" && f.ownTree !== undefined) && !isOfCopy)) return null;
  if (!isAtHome()) return null;
  if (!f.isGit) follow(f);
  // Git's settings are closed, and the command has a copy of them. Git writes new ones beside it, and so does whoever doesn't
  // see that they are somewhere else.
  return isOfCopy ? [f.copy, name, false] : [f, name, f.never.has(name)];
};

// The submodules of a repository: which of their Git folders this is, or a folder in one. There can be thousands of them, so
// GoodVibes says what is closed in one when the command first changes something there.
const placeInModules = (path, s) => {
  const open = openIn(view, path);
  const seen = open < 0 ? "" : readlink("/proc/self/fd/" + open) ?? "";
  const g = withModules.find((one) => seen.startsWith(one.seen + "/modules/"));
  const m = g && (moduleWith(seen) ?? beginModule(g, seen));
  if (!m) return;
  const rest = seen.slice(m.seen.length + 1);
  let f = m;
  if (rest !== "") {
    // The folders in it are open now, but not to a program that has been in one since before.
    if (m.never.has(rest.split("/")[0])) return;
    f = { isGit: true, inside: m, never: new Map(), seen };
    if (!holdIn(f, m, rest)) return;
    opened.push(f.open);
  }
  return f.key === folderKey(s) ? f : undefined;
};
// The submodule that is known for this path, or a folder in one with something closed in it. A submodule that has been
// replaced isn't known any more, and one in its modules never was.
const moduleWith = (seen) => {
  for (let at = seen; at !== ""; at = at.slice(0, at.lastIndexOf("/"))) {
    const m = moduleAt.get(at);
    if (!m) continue;
    if ((seen.slice(at.length) + "/").startsWith("/modules/")) return;
    const now = lstat(m.path);
    if (now && folderKey(now) === m.key) return m;
    // What is known about its worktrees still needs the old one, so that stays open.
    for (const one of [...moduleAt.values()].filter(({ module }) => module === m.module)) { moduleAt.delete(one.seen); known.delete(one.key); }
    withTrees.splice(withTrees.indexOf(m.module), 1);
    return;
  }
};
const beginModule = (g, seen) => {
  const [folders, mounts] = [[], []];
  const parts = ask(g.asks, seen).split("\0");
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [kind, first, second] = parts.slice(i, i + 3);
    if (kind === "bind" || kind === "link") mounts.push([first, second]);
    else noteFolder(folders, kind, first, second);
  }
  const m = folders[0];
  if (!m) return;
  if (!folders.every(hold)) { withTrees.splice(withTrees.indexOf(m), 1); return; }
  for (const f of folders) { f.module = m; moduleAt.set(f.seen, f); know(f); }
  // One with something closed further down stays as it is too, and what the command makes there comes here.
  for (const f of folders) showFolders(f, (name) => f.never.has(name) || folders.some((one) => (one.seen + "/").startsWith(f.seen + "/" + name + "/")));
  for (const mount of mounts) show(...mount);
  coverSettings(folders);
  return moduleWith(seen);
};
// Shows the folders in a folder that is read-only as a whole, except for the closed ones.
const showFolders = (f, isClosed) => {
  for (const name of namesIn(f.real)) if (lstat(f.real + "/" + name)?.isFolder && !isClosed(name)) show(f.real + "/" + name, f.seen + "/" + name);
};

// The worktrees of a repository: which of its folders this is, if it is one of those. Looked for each time, because
// they come and go.
${BUN_TREES}
const placeInTrees = (path, s) => {
  const [g, seen] = treesAround(path) ?? [];
  if (!g) return;
  g.treesIn ??= { isGit: true, inTrees: true, trees: g.ownTree, never: new Map(), seen: g.seen + "/worktrees" };
  if (!holdIn(g.treesIn, g, "worktrees")) return;
  const [, id, rest] = /^(?:\/([^/]+)(\/[^]*)?)?$/.exec(seen.slice(g.treesIn.seen.length)) ?? [];
  let f = id === undefined ? g.treesIn : treeIn(g.treesIn, id);
  if (!f) return;
  if (rest !== undefined) {
    if (isClosedTo(f, rest)) return;
    const t = f;
    t.folders ??= new Map();
    f = t.folders.get(rest) ?? { isGit: true, inTrees: true, inside: t, never: new Map(), seen: t.seen + rest, isTables: rest === "/reftable" };
    t.folders.set(rest, f);
    if (!holdIn(f, t, rest.slice(1))) return;
    // There can be many of these: only for this call.
    opened.push(f.open);
    f.open = undefined;
  }
  return f.key === folderKey(s) ? f : undefined;
};
// The same as "hold", for a folder in one that is open.
const holdIn = (f, above, path) => keepOpen(f, openExactlyIn(above.real, path));
const treeAt = (t) => t.real;
const treePath = (t) => t.seen;
const beginTree = (t) => {
  const { key } = t;
  Object.assign(t, { isGit: true, seen: t.above.seen + "/" + t.tree });
  // Another one may be there since it was looked at.
  if (!holdIn(t, t.above, t.tree) || t.key !== key) return false;
  showFolders(t, (name) => isClosedTo(t, "/" + name));
  return true;
};
// Opens a path to refer to it, from the top folder of the command or of the whole computer.
const openIn = (from, path) => {
  let open;
  // Linux asks for another try when anything was renamed or mounted somewhere while it followed a "..".
  do open = call("openat2", typeof from === "number" ? from : Number(from.slice(14)), path, new BigUint64Array([0x280000n, 0n, 0x10n]), 24); while (open < 0 && error === 11);
  if (open >= 0) opened.push(open);
  return open;
};
// The repository whose worktrees this folder is among, if there is one, and where it really is.
const treesAround = (path) => {
  const open = openIn(view, path);
  const seen = open < 0 ? null : readlink("/proc/self/fd/" + open);
  const g = withTrees.find((one) => (seen + "/").startsWith(one.seen + "/worktrees/"));
  return g ? [g, seen] : null;
};
const closeOpened = () => { for (const open of opened.splice(0)) call("close", open); };
const realAt = (path) => { const open = openIn(whole, path); return open < 0 ? null : "/proc/self/fd/" + open; };
const mayChange = (path) => {
  const above = path.slice(0, path.lastIndexOf("/"));
  const [open, real] = [openIn(view, above), realAt(above)];
  if (open < 0 || real === null) return false;
  const at = "/proc/self/fd/" + open;
  const [s, r] = [stat(at), stat(real)];
  return Boolean(s && r && isSame(s, r) && does("faccessat", -100, at, 2));
};
// What the command writes there. It sees it in the place of a gitdir at once: only its writing calls come here.
let scratches = 0;
const makeScratch = (t, name, text) => {
  scratches += 1;
  const path = host + "/worktree-" + scratches;
  const open = call("open", path, 0o301, 0o600);
  const all = Buffer.from(text, "latin1");
  if (open < 0 || (all.length && call("write", open, all, all.length) !== all.length) || !does("close", open)) return null;
  if (name === "gitdir") {
    if (!lstat(t.real + "/gitdir") && !putInTree(t, "gitdir", "")) return null;
    show(path, t.seen + "/gitdir");
  }
  return path;
};
const tellKept = (text) => { const all = Buffer.from("goodvibes: " + text + "\n", "latin1"); call("write", 2, all, all.length); };

// Whether this is something made by makeMark. The one for a file can have been written to since then (tellWritten).
const isMarkAt = (s) => {
  const [wasRead, isAsMade] = [0, 16].map((at) => s.times.readBigInt64LE(at) === ${MOUNT_POINT_TIME}n);
  return isAsMade && s.isFolder || s.isFile && !s.size && (isAsMade || wasRead);
};
/** Whether there is a mark (true), something else (false) or nothing (undefined). */
const mark = (path) => { const s = lstat(path); return s ? isMarkAt(s) : undefined; };

// Whether there is a real entry under this name (true), one of the command's own (false), or none. What another program has
// just made is shown first. A link is real if it is the same in both folders.
const shown = (f, name) => {
  const [real, here] = [f.real + "/" + name, f.at + "/" + name];
  if (mark(here) === undefined) renew(f, name);
  const isMark = mark(here);
  const link = isMark === false ? readlink(here) : null;
  return link !== null && link === readlink(real) ? true : isMark;
};
// Forgets what was known about names, and notes which links are there now.
const noteLinks = (f, ...names) => {
  for (const name of names) {
    f.carried.delete(name);
    f.put.delete(name);
    const link = readlink(f.at + "/" + name);
    if (link !== null) f.put.set(name, link);
  }
};

// Gives what the command has made a name in the real folder too, so that it is there for every other program: the same file,
// or a link to a folder. When the command ends, GoodVibes moves the folder there.
const carry = (f, name) => {
  if (f.never.has(name)) return;
  const [real, here] = [f.real + "/" + name, f.at + "/" + name];
  const was = f.carried.get(name);
  const own = mark(here) === false ? identity(f, name) : null;
  // When it was made, see "isBehind". Later on, the command may have read it.
  if (f.hasLocks && !own) f.born.delete(name);
  else if (f.hasLocks && !f.born.has(name)) f.born.set(name, own.times.readBigInt64LE(0) * 1000000000n + own.times.readBigInt64LE(8));
  if (was && own && isSame(was, own)) return;
  f.carried.delete(name);
  if (was) dropOther(real, was);
  // Not a link that was in the real folder and is gone from there by now.
  if (!own || (f.put.has(name) && own.isLink && f.put.get(name) === own.link)) return;
  haveReal(f);
  const target = f.real + "/" + name;
  if (own.link !== null ? does("symlink", own.link, target) : does("link", here, target)) f.carried.set(name, own);
};
// The real folder may not exist yet.
const haveReal = (f) => {
  if (lstat(f.path)) return follow(f);
  const open = folderAt(f.path, 0o777);
  if (open < 0) return;
  call("close", open);
  if (hold(f)) watchReal(f);
};

// That other name goes with the first one, and before it: whatever happens in between, no two names are left for one file.
const uncarry = (f, name) => {
  f.carried.delete(name);
  f.born?.delete(name);
  const own = identity(f, name);
  if (own) dropOther(f.real + "/" + name, own);
};
const identity = (f, name) => {
  const path = f.at + "/" + name;
  const s = lstat(path);
  return s && { ...s, link: s.isLink ? readlink(path) : s.isFolder ? called(f, name) : null };
};
const dropOther = (real, own) => {
  const s = lstat(real);
  if (s && (own.link !== null ? s.isLink && readlink(real) === own.link : isSame(s, own))) call("unlink", real);
};

const remove = (folder, at, flags) => {
  const found = placeOf(folder, at);
  if (!found) return isLinkRefused ? 30 : undefined;
  const [f, name] = found;
  if (f.inTrees) { const answer = removeInTree(f, name, Boolean(flags & 0x200)); if (answer !== undefined) return answer; }
  const [path, here] = [f.real + "/" + name, f.at + "/" + name];
  const isReal = f.isGit || shown(f, name);
  if (isReal === undefined) return 2;
  if (allStays(f, isReal)) return 1;
  if (!isReal) uncarry(f, name);
  const result = does(flags & 0x200 ? "rmdir" : "unlink", isReal ? path : here) ? 0 : error;
  if (!isReal) { if (result) carry(f, name); }
  else if (!f.isGit && (!result || result === 2)) {
    if (mark(here)) keepNames(f, name);
    takeMark(here);
    noteLinks(f, name);
    return 0;
  }
  // Some programs write to the settings themselves, and have this file only for as long as that takes.
  const copy = f.isCopy ? f : f.copy;
  if (copy && name === "config.lock" && !result) askToSave(copy);
  return result;
};
// Has GoodVibes save what the command has written to its copy. When GoodVibes or another program puts new settings in the place of
// the real ones, a command sees those until the link is there again (coverSettings), and would leave out what isn't saved yet. So
// the link is there before the command goes on.
const askToSave = (copy) => {
  ask(copy.path.replace(/[^/]+$/, "${QUESTIONS}"), copy.path.slice((host + "/real").length));
  // There are never more than 16384 changes.
  for (let i = 0; i < 64 && readChanges(); i += 1);
};

// Before Linux 5.9: what Git has in its folder for the worktree of another session stays there.
const allStays = (f, isReal) => {
  if (!f.allStays || !isReal) return false;
  if (!f.isTold) tellKept(f.seen + " was not deleted: it belongs to a worktree that this command can't change.");
  return f.isTold = true;
};

const move = (folder, at, toFolder, toAt, flags) => {
  asked = [];
  const found = placeOf(folder, at);
  if (isLinkRefused) return 30;
  if (!found && !hasOwn && !hasFree && !withTrees.length) return;
  const foundTo = placeOf(toFolder, toAt, !flags);
  // 30: as if the folder was read-only, which it is on newer kernels.
  if (isRefused) return 30;
  const beside = foundTo?.[0].isCopy && foundTo[0] !== found?.[0] ? foundTo[0].inside : undefined;
  if (beside?.hasLocks || beside?.isFree) {
    if (found) return found[0] === beside ? saveSettings(beside, found[1]) : 18;
    const place = pathAt(folder, at);
    if (!place || (place.open = openIn(view, place.above)) < 0) return 18;
    return takeSettings(foundTo[0], entryAt(place, false));
  }
  // From a folder of the Git folder. The copy is on another disk for the program, but the settings are not.
  if (beside && !found && !flags && foundTo[1] === "config") {
    const place = pathAt(folder, at);
    if (place && (place.open = openIn(view, place.above)) >= 0 && (readlink("/proc/self/fd/" + place.open) + "/").startsWith(beside.seen + "/")) return takeSettings(foundTo[0], entryAt(place, false));
  }
  // Two folders of one submodule, for a program that has been in one since before it was opened.
  const isSameModule = (one, other) => one.isGit && !one.inTrees && !other.inTrees && (one.inside ?? one) === (other.inside ?? other);
  if (!found || !foundTo || (found[0] !== foundTo[0] && !isSameModule(found[0], foundTo[0]))) return between(false, found, folder, at, foundTo, toFolder, toAt, flags);
  const [f, from] = found;
  const [g, to] = foundTo;
  if (f.inTrees) { const answer = moveInTree(f, from, to, flags); if (answer !== undefined) return answer; }
  else if (found[2] || foundTo[2]) return;
  if (f.isGit) {
    const [path, pathTo] = [f.real + "/" + from, g.real + "/" + to];
    if (!g.isCopy || flags) return renameWith(path, pathTo, flags);
    const result = renameToCopy(path, pathTo);
    if (!result && to === "config") askToSave(g);
    return result;
  }
  const [real, realTo, here, hereTo] = [f.real, f.at].flatMap((path) => [path + "/" + from, path + "/" + to]);
  if (flags & ~3) return;
  if (f.hasLocks && !(flags & 2) && mark(here) === false && lstat(here)?.isFile) return save(f, from, to, flags);
  const [isReal, isRealTo] = [shown(f, from), shown(f, to)];
  if (isReal === undefined) return 2;
  if (allStays(f, isReal) || (flags & 2 && allStays(f, isRealTo))) return 1;
  if (flags & 1 && isRealTo !== undefined) return 17;
  const [own, there] = [identity(f, from), lstat(hereTo)];
  if (isReal) {
    if (isRealTo === false) {
      if (flags) return;
      if (there?.isFolder) {
        if (!own?.isFolder) return 21;
        if (!does("rmdir", hereTo)) return error;
        if (lstat(realTo)?.isLink) call("unlink", realTo);
      } else if (own?.isFolder) return 20;
    }
    const result = renameWith(real, realTo, flags);
    if (result) return result;
    if (isRealTo && !flags && !own?.isLink && !there?.isLink) {
      renew(f, to);
      keepNames(f, from);
      if (own?.isFolder) leadAfter(f.seen + "/" + from);
      takeMark(here);
    }
    else {
      if (!(flags & 2) && mark(hereTo)) keepNames(f, to);
      renameWith(here, hereTo, flags & 2);
    }
    noteLinks(f, from, to);
    return 0;
  }
  if (flags & 2 || !own) return;
  if (own.isFolder) {
    if (isRealTo) {
      if (!does("rmdir", realTo) && error !== 2) return error;
      if (mark(hereTo)) keepNames(f, to);
      takeMark(hereTo);
    }
    uncarry(f, from);
    const result = renameWith(here, hereTo, flags);
    carry(f, result ? from : to);
    return result;
  }
  // A file goes to the real folder right away. So the last one to use a name wins, also among commands that run at once.
  if (there && isSame(there, own)) return;
  if (there?.isFolder) return 21;
  uncarry(f, from);
  haveReal(f);
  const target = f.real + "/" + to;
  const result = flags ? renameWith(here, target, flags) : replace(f, here, target);
  if (result) {
    carry(f, from);
    // Another disk, or one where this can't be told: the command's own folder does for now.
    return flags && (result === 18 || result === 22) ? undefined : result;
  }
  f.carried.delete(to);
  renew(f, to, true);
  return 0;
};

// Before Linux 5.9, for a Git folder: the command has written a file and renames it to the one that it is for.
const save = (f, from, to, flags) => {
  const [real, realTo, here] = [f.real + "/" + from, f.real + "/" + to, f.at + "/" + from];
  if (isBehind(f, to)) {
    tellKept(f.seen + "/" + to + " was not saved: another program changed it at the same moment. Try it again.");
    return 17;
  }
  carry(f, from);
  if (knownAs(real) !== knownAs(here)) return 17;
  // In one step, as its lock can be the same file.
  const result = renameWith(real, realTo, flags);
  if (result) return result;
  f.carried.delete(to);
  renew(f, to, true);
  f.last.set(to, knownAs(view + f.seen + "/" + to));
  // Last, or the next Git of this command could take the lock and still read the file from before.
  call("unlink", here);
  for (const name of [from, to]) for (const all of [f.carried, f.born]) all.delete(name);
  return 0;
};
// The same for new settings, of which the command has a copy. The Git of the command makes its lock beside that.
const saveSettings = (f, from) => {
  const [here, to] = [f.at + "/" + from, f.copy.real + "/config"];
  // One from an earlier command, or of another program.
  if (mark(here) !== false || !lstat(here)?.isFile) return takeSettings(f.copy, entryIn([f, from], false));
  if (isLate(here, to)) return 17;
  if (beginsWithMore(here, to)) return 30;
  if (!does("linkat", -100, here, -100, to + ".lock", 0)) return error;
  const result = renameWith(to + ".lock", to, 0);
  if (result) { call("unlink", to + ".lock"); return result; }
  uncarry(f, from);
  call("unlink", here);
  askToSave(f.copy);
  return 0;
};
// From elsewhere, also from another disk.
const takeSettings = (copy, source) => {
  if (source === null) return 18;
  const to = copy.real + "/config";
  if (isLate(source, to)) return 17;
  if (beginsWithMore(source, to)) return 30;
  // Never through a link: this process gets further than the command.
  const input = call("open", source, n.nofollow | 0x80800, 0);
  if (input < 0) return error;
  const s = stat("/proc/self/fd/" + input);
  if (!s?.isFile) { call("close", input); return 18; }
  const isDone = copyFile(input, s, to + ".lock") && does("rename", to + ".lock", to);
  const result = isDone ? 0 : error;
  // 17: a Git of the command has the lock.
  if (result !== 17) call("unlink", isDone ? source : to + ".lock");
  if (isDone) askToSave(copy);
  return result;
};
// The lock of the Git of the command is another one than that of a program which doesn't see that there is a copy. So the copy can
// have changed since that one was made, and what is in there doesn't have the change.
const isLate = (lock, copy) => lock.endsWith("/config.lock") && momentOf(copy, 104) > momentOf(lock);
// When a file was made, unless somebody has read it since then. With 104: when it was last changed or renamed.
const momentOf = (path, which = 72) => {
  const all = Buffer.alloc(256);
  return does("newfstatat", -100, path, all, 0x100) ? all.readBigInt64LE(which) * 1000000000n + all.readBigInt64LE(which + 8) : 0n;
};
// A Git that changes a file keeps every other one from that with a ".lock" beside it. The others see the one of the command only
// a moment after it was made, and the command sees only a moment later what they have saved. So whether they have come between
// is found out here: the lock is not the command's, or the file isn't the one that was there when it made the lock.
const isBehind = (f, name) => {
  const [lock, here] = [name + ".lock", f.at + "/" + name + ".lock"];
  if (mark(here) !== false) return false;
  carry(f, lock);
  if (knownAs(f.real + "/" + lock) !== knownAs(here) || knownAs(view + f.seen + "/" + name) !== knownAs(f.real + "/" + name)) return true;
  return f.changed.has(name) && f.changed.get(name) >= (f.born.get(lock) ?? 0n);
};
const knownAs = (path) => { const s = lstat(path); return s?.isLink ? readlink(path) : s ? folderKey(s) : ""; };
// Since when the command sees another file under this name. What is in the real folder can be yet another one by now.
const noteChange = (f, name) => {
  const [now, time] = [knownAs(view + f.seen + "/" + name), new BigInt64Array(2)];
  if ((f.last.get(name) ?? "") === now) return;
  call("clock_gettime", 0, time);
  f.last.set(name, now);
  f.changed.set(name, time[0] * 1000000000n + time[1]);
};

// For a second name of the file that a link leads to, and not of the link: where that is, for the program. undefined when the kernel
// has to follow it.
const ledTo = (folder, at) => {
  for (let i = 0; i < 40; i += 1) {
    const its = processLink(textAt(at) ?? "");
    if (its?.rest === "") return pathThrough(its.link);
    const { above, name } = pathAt(folder, at) ?? {};
    const open = name === undefined ? -1 : openIn(view, above || "/");
    if (open < 0) return;
    const to = readlink("/proc/self/fd/" + open + "/" + name);
    if (to === null) return at;
    if (to === "" || to.endsWith("/") || stat("/proc/self/fd/" + open)?.disk === stat(view + "/proc")?.disk) return;
    at = to.startsWith("/") ? to : above + "/" + to;
  }
};
// The link of a process can say something else than where it leads: the path of what it leads to, if that is still there.
const pathThrough = (link) => {
  const path = readlink(link);
  const place = path?.startsWith("/") ? pathAt(0n, path) : null;
  const dir = place ? openIn(view, place.above || "/") : -1;
  const [s, its] = dir < 0 ? [] : [stat(link), lstat("/proc/self/fd/" + dir + "/" + place.name)];
  return s && its && isSame(its, s) ? path : undefined;
};
const putLink = (folder, given, toFolder, toAt, flags = 0) => {
  const at = flags & 0x400 ? ledTo(folder, given) : given;
  if (at === undefined) return;
  asked = [];
  const [found, foundTo] = [placeOf(folder, at), placeOf(toFolder, toAt)];
  return isRefused ? 30 : between(true, found, folder, at, foundTo, toFolder, toAt, 0);
};
// A link that says where it leads, in a Git folder. Everywhere else the command makes it itself.
const putPointer = (textIsAt, folder, at) => {
  const found = placeOf(folder, at);
  if (isRefused) return 30;
  if (!found) return;
  const [f, name, isClosed] = found;
  if (!f.isGit || isClosed || f.trees !== undefined || (f.inTrees && isShut(f))) return;
  const text = textAt(textIsAt);
  if (text !== null) return does("symlink", text, f.real + "/" + name) ? 0 : error;
};
/** The number of the mount something is on. */
const mountAt = (path) => {
  const all = Buffer.alloc(256);
  if (does("statx", -100, path, 0, 0x1000, all) && all.readUInt32LE(0) & 0x1000) return all.readBigUInt64LE(144);
  // Before Linux 5.8.
  const open = call("openat", -100, path, 0x280000, 0);
  if (open < 0) return null;
  const mount = mountOf(open);
  call("close", open);
  return mount;
};

// Moves or links something from one folder to another, one of which may be the command's own: for the kernel, each entry of
// that is a disk of its own. So is each folder in a Git folder, and in that itself, nothing but the helper can make a second name.
const between = (isLink, found, folder, at, foundTo, toFolder, toAt, flags) => {
  if (flags & ~1 || (!hasOwn && !withTrees.length)) return;
  const isInGit = Boolean(found?.[0].isGit || foundTo?.[0].isGit);
  if (!found && !foundTo) {
    // Nearly always. On one mount, the kernel does it.
    if (asked[0] === asked[1]) return;
    const [one, other] = asked.map(mountAt);
    if (one === undefined || other === undefined || one === other) return;
  }
  const [from, to] = [found ? null : pathAt(folder, at), foundTo ? null : pathAt(toFolder, toAt)];
  if (!(found || from) || !(foundTo || to) || (from && to && from.above === to.above)) return;
  // A folder that the command has just made is found by its name in the real one ("realAt"), which it may not have yet.
  for (let i = 0; i < 64 && readChanges(); i += 1);
  for (const path of [from, to]) if (path && (path.open = openIn(view, path.above)) < 0) return;
  if (from && to && mountOf(from.open) === mountOf(to.open)) return;
  if ((isInGit || !hasOwn) && !areInOneGit(...[[found, from], [foundTo, to]].map(([known, path]) => (known ? known[0].seen : readlink("/proc/self/fd/" + path.open))))) return;
  const source = found ? entryIn(found, 0) : entryAt(from, 0);
  const its = source && lstat(source);
  if (!its) return;
  const isNew = its.isFolder ? 2 : 1;
  const target = foundTo ? entryIn(foundTo, isNew) : entryAt(to, isNew);
  if (!target) return;
  const inside = isNew === 2 ? stopIn(found ? found[0].seen + "/" + found[1] : readlink("/proc/self/fd/" + from.open) + "/" + from.name) : [];
  // What the command has made itself is in its own folder, with a second name in the real one.
  const isOwn = found && source !== found[0].real + "/" + found[1];
  // Or over a link, which stays in the command's own folder until another one is put there.
  const isOverOwn = foundTo && !isInGit && mark(foundTo[0].at + "/" + foundTo[1]) === false;
  if (isOwn && !isLink) uncarry(...found);
  let result = !isLink ? renameWith(source, target, flags) : does("linkat", -100, source, -100, target, 0) ? 0 : error;
  // The command's own folder can be on another disk than the real one, which the program has nothing to do with.
  if (result === 18 && !isLink && !flags && !isInGit) {
    const [one, other] = [diskAt(found?.[0], from), diskAt(foundTo?.[0], to)];
    if ((one.own || other.own) && one.disk !== undefined && one.disk === other.disk) result = replace(one.own ?? other.own, source, target);
  }
  if (result) { if (isOwn && !isLink) carry(...found); return result; }
  if (inside.length) leadTo(target, inside);
  if (isInGit) return 0;
  if (found && !isLink) {
    const here = found[0].at + "/" + found[1];
    if (!isOwn) { if (mark(here)) keepNames(found[0], found[1]); takeMark(here); }
    noteLinks(...found.slice(0, 2));
  }
  if (foundTo) { foundTo[0].carried.delete(foundTo[1]); renew(foundTo[0], foundTo[1], isOverOwn); }
  if (isLink) return 0;
  const [there, name] = foundTo ? [foundTo[0].seen, foundTo[1]] : [readlink("/proc/self/fd/" + to.open), to.name];
  movedTo.add(there);
  // When it is deleted there, nobody can find out any more where it was.
  if (isNew === 2) keepThoseIn(there + "/" + name);
  else { if (wentTo.size > 10000) wentTo.clear(); wentTo.set(whichFile(target), there + "/" + name); }
  return 0;
};
const areInOneGit = (one, other) => withTrees.some(({ seen }) => (one + "/").startsWith(seen + "/") && (other + "/").startsWith(seen + "/"));
// The disk that a folder is on for the command: the one of the real folder, also where its own one stands in for that, or is
// around this one. That own one is "own".
const diskAt = (f, place) => {
  let own = f;
  if (!own) {
    const [around] = [...apartFrom.values()].filter(({ seen }) => (place.above + "/").startsWith(seen + "/")).sort((a, b) => b.seen.length - a.seen.length);
    const top = around ? openIn(view, around.seen) : -1;
    if (top < 0 || mountOf(top) !== mountOf(place.open)) return { disk: stat("/proc/self/fd/" + place.open)?.disk };
    own = around;
  }
  return { disk: stat(own.real)?.disk, own };
};
// The path of a file, link or folder, or of one that may be made or replaced, if the command may change it. One that the command has
// made itself is in its own folder. isNew: 1 for a file or a link, and 2 for a folder, which can also take the place of an empty one.
const entryIn = ([f, name], isNew) => {
  // A folder there is a mount of its own.
  if (f.isGit) return f.isCopy || f.never.has(name) || isNew === 2 || (f.inTrees && isShut(f)) || (!isNew && lstat(f.real + "/" + name)?.isFolder) ? null : f.real + "/" + name;
  const [isReal, path, here] = [shown(f, name), f.real + "/" + name, f.at + "/" + name];
  if (isReal === undefined) { if (isNew) haveReal(f); return isNew ? f.real + "/" + name : null; }
  if (isReal && f.allStays) return null;
  // One that is only in the real folder stands for a folder that another command has just made.
  if (isReal && lstat(here)?.isLink) return path;
  const s = lstat(isReal ? path : here);
  if (!isReal) return s?.isFile || s?.isSocket || s?.isLink || (!isNew && s?.isFolder) ? (isNew ? path : here) : null;
  return s?.isFile || s?.isSocket || (isNew !== 1 && s?.isFolder && !hasMounts(f.seen + "/" + name, false)) ? path : null;
};
// Whether something is mounted in a folder, or on it: that would come with the folder, but not what closes it.
const hasMounts = (path, orOnIt) => {
  const all = readText("/proc/" + asker + "/mountinfo");
  return all === null || all.split("\n").some((line) => {
    const at = (line.split(" ")[4] ?? "").replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    return (orOnIt ? at + "/" : at).startsWith(path + "/");
  });
};
// A folder and a name in it.
const pathAt = (given, at) => {
  const path = wayAt(at);
  const [, over, name] = /^(?:([^]*)\/)?([^/]+)\/*$/.exec(path ?? "") ?? [];
  if (name === undefined || name === "." || name === "..") return null;
  let above = over ?? "";
  if (!path.startsWith("/")) {
    const folder = Number(BigInt.asIntN(32, given));
    const start = readlink(folder === -100 ? "/proc/" + asker + "/cwd" : "/proc/" + asker + "/fd/" + folder);
    if (start === null) return null;
    above = over === undefined ? start : start + "/" + over;
  }
  return { above, name, open: -1 };
};
const isFolderAt = (given, at) => {
  const place = pathAt(given, at);
  const open = place ? openIn(view, place.above) : -1;
  return open < 0 || Boolean(lstat("/proc/self/fd/" + open + "/" + place.name)?.isFolder);
};
const mountOf = (open) => /^mnt_id:.*/m.exec(readText("/proc/self/fdinfo/" + open) ?? "")?.[0];
const entryAt = ({ above, name, open }, isNew) => {
  const real = realAt(above);
  if (real === null) return null;
  const seen = "/proc/self/fd/" + open;
  const [s, r] = [stat(seen), stat(real)];
  if (!s || !r || !isSame(s, r) || !does("faccessat", -100, seen, 2)) return null;
  const [there, realThere] = [lstat(seen + "/" + name), lstat(real + "/" + name)];
  if (!there && !realThere) return isNew ? real + "/" + name : null;
  if (!there || !realThere || !isSame(there, realThere) || !(there.isFile || there.isSocket || there.isLink || (isNew !== 1 && there.isFolder))) return null;
  if (there.isLink) {
    // Not one that stands for a folder that another command has just made.
    const link = readlink(real + "/" + name);
    return link === null || [...known.values()].some(({ commands }) => commands !== undefined && link.startsWith(commands)) ? null : real + "/" + name;
  }
  if (there.isFolder && hasMounts(readlink(seen) + "/" + name, true)) return null;
  // 30: read-only, for something protected.
  return does("faccessat", -100, seen + "/" + name, 2) || error !== 30 ? real + "/" + name : null;
};

const replace = (f, from, to) => {
  if (does("rename", from, to)) return 0;
  if (error !== 18) return error;
  // Another disk. What to take away after a crash is noted first. No other command uses this name, and it is short, as the
  // file's own can be as long as a name can be.
  const [, number, command] = called(f, "").split("/").reverse();
  const noteAt = f.note ?? f.at + ".part";
  const name = ".goodvibes-" + command + "-" + number + ".from-command";
  const [folder] = cut(to);
  const part = folder + "/" + name;
  if (lstat(part)) return 18;
  // A folder can't take the place of a file (20), nor of a folder with something in it (39).
  const there = lstat(from)?.isFolder ? lstat(to) : null;
  if (there && !there.isFolder) return 20;
  if (there && namesIn(to).length > 0) return 39;
  const note = call("open", noteAt, 0o1101, 0o666);
  if (note < 0) return error;
  const noted = (readlink(folder) ?? f.path).slice((host + "/real").length) + "/" + name;
  call("write", note, Buffer.from(noted, "latin1"), noted.length);
  call("close", note);
  const isDone = copyEntry(from, part, part, new Map()) && does("rename", part, to);
  const result = isDone ? 0 : error;
  deleteWhole(isDone ? from : part);
  call("unlink", noteAt);
  return result;
};
// Copies a file, a link, or a folder with all that is in it. "way" is the path of the copy that lasts: while something is done in a
// folder, that is held open, so that no link is followed that the command puts on the way meanwhile. "known": the copies there
// are of files with several names. With all names in one folder, each stays one file.
const copyEntry = (from, to, way, known) => {
  const s = lstat(from);
  if (!s) return false;
  if (s.isLink) return copyLink(readlink(from), from, to);
  if (s.isFolder) return copyFolder(from, to, way, known);
  // The socket or pipe of a program would be another one there.
  if (!s.isFile) { error = 18; return false; }
  const one = s.links > 1 ? folderKey(s) : null;
  if (one !== null && known.has(one) && linkAgain(known.get(one), to)) return true;
  const input = openMade(from);
  const its = input < 0 ? null : stat("/proc/self/fd/" + input);
  if (!its?.isFile) { if (input >= 0) call("close", input); return false; }
  // Nobody can read the attributes of what is closed.
  const isClosed = !(s.permissions & 0o400);
  const again = isClosed ? call("fcntl", input, 1030, 0) : -1;
  if (isClosed) call("fchmod", input, s.permissions | 0o400);
  const isDone = copyFile(input, { ...its, permissions: s.permissions }, to);
  const result = error;
  if (isClosed) { call("fchmod", again, s.permissions); call("close", again); }
  error = result;
  if (!isDone) return false;
  if (one !== null) known.set(one, { way, made: whichFile(to) });
  return true;
};
const whichFile = (path) => { const s = stat(path); return s && folderKey(s); };
const linkAgain = ({ way, made }, to) => {
  const open = call("openat", -100, way, 0x280000 | n.nofollow, 0);
  if (open < 0) return false;
  const place = "/proc/self/fd/" + open;
  const isDone = whichFile(place) === made && does("linkat", -100, place, -100, to, 0x400);
  call("close", open);
  return isDone;
};
const copyFolder = (from, to, way, known) => {
  const { open, mode } = openFolderMade(from);
  if (open < 0) return false;
  const here = "/proc/self/fd/" + open;
  const s = { ...stat(here), permissions: mode };
  const output = does("mkdir", to, 0o700) ? call("open", to, n.nofollow | 0x80000, 0) : -1;
  const there = "/proc/self/fd/" + output;
  const isDone = output >= 0 && stat(there).isFolder && namesIn(here).every((name) => copyEntry(here + "/" + name, there + "/" + name, way + "/" + name, known));
  const result = error;
  if (isDone) {
    giveRest(open, output, s);
    call("futimens", output, s.times);
  }
  call("chmod", here, mode);
  for (const one of [open, output]) if (one >= 0) call("close", one);
  error = result;
  return isDone;
};
// Opens a folder of the command to do something in it, also one that it has closed to itself, and says what permissions it had.
const openFolderMade = (path) => {
  const place = call("openat", -100, path, 0x280000 | n.nofollow, 0);
  if (place < 0) return { open: -1, mode: 0 };
  const at = "/proc/self/fd/" + place;
  const { isFolder, permissions } = stat(at);
  if (isFolder && (permissions & 0o700) !== 0o700) call("chmod", at, permissions | 0o700);
  const open = isFolder ? call("open", at, 0x80000, 0) : -1;
  call("close", place);
  return { open, mode: permissions };
};
const deleteWhole = (path) => {
  if (takeMark(path) || error === 2) return true;
  const { open } = openFolderMade(path);
  if (open < 0) return false;
  const at = "/proc/self/fd/" + open;
  for (const name of namesIn(at)) deleteWhole(at + "/" + name);
  call("close", open);
  return does("rmdir", path);
};
// Opens a file of the command to read it, also one that it has closed to itself. Never through a link: this process gets further
// than the command.
const openMade = (path) => {
  const open = call("open", path, n.nofollow | 0x80800, 0);
  if (open >= 0 || error !== 13) return open;
  const place = call("openat", -100, path, 0x280000 | n.nofollow, 0);
  if (place < 0) return place;
  const at = "/proc/self/fd/" + place;
  const s = stat(at);
  let input = -1;
  if (s?.isFile) {
    call("chmod", at, s.permissions | 0o400);
    input = call("open", at, 0x80800, 0);
    call("chmod", at, s.permissions);
  }
  call("close", place);
  return input;
};

const createFile = (id, folder, at, flags, mode) => {
  if (flags & 0o20000000) return makeNameless(id, folder, at, flags, mode);
  // Openings that make no file come here as well where there are submodules or a copy of the settings.
  const mayMake = Boolean(flags & 0o100);
  // With a slash at its end, a path is that of a folder, which none of them opens.
  if (!mayMake && !(flags & 3) || textAt(at)?.endsWith("/")) return;
  // openat2 is for programs that say which links they follow.
  const found = placeOf(folder, at, false, flags & (0o200 | n.nofollow) || request.readInt32LE(16) === n.openat2 ? 0 : 1);
  if (!found || !(found[0].isProject ? mayMake && shown(found[0], found[1]) === undefined : found[0].isGit && found[0].trees === undefined)) return;
  if (found[2]) return found[0].tree === undefined ? undefined : openInTree(id, found[0], found[1], flags);
  if (isOnlyItsOwn(found[0], found[1])) return;
  // Git opens the settings twice while it has the lock, and takes from the first one what it has found in the second.
  if (found[0].isCopy && mayMake && found[1] === "config.lock" && readlink(view + found[0].seen + "/config") === null) coverSettings([found[0].inside]);
  const path = found[0].real + "/" + found[1];
  const s = lstat(path);
  if (s && !s.isFile) return;
  let [open, result] = [-1, 0];
  // In a folder of the command's own, it is made with this, and opened once more where the command sees it. Nothing is written yet for
  // those who wait for that, so it isn't open for writing until then.
  const toMake = found[0].isProject ? flags & ~0o1003 : flags;
  for (let i = 0; i < 5; i += 1) {
    const was = call("umask", umaskOf());
    open = call("openat", -100, path, toMake | n.nofollow | 0x80000, mode);
    result = error;
    call("umask", was);
    // GoodVibes has the lock itself for a moment, but no longer once it has answered.
    if (open >= 0 || result !== 17 || !found[0].isCopy || found[1] !== "config.lock" || Number(lstat(path)?.size ?? 0) > 1) break;
    askToSave(found[0]);
  }
  // Another program has made it at this moment, and it can only be written to.
  if (open < 0 && result === 13 && toMake !== flags) open = call("openat", -100, path, flags | n.nofollow | 0x80000, mode);
  if (open < 0) return result;
  if (found[0].isProject) {
    renew(found[0], found[1]);
    open = openShown(open, path, view + found[0].seen + "/" + found[1], (flags & ~0o300) | n.nofollow | 0x80000);
    if (open < 0) return error;
  }
  const value = handOver(id, open, flags);
  // The program has ended meanwhile, or asks again. Its lock would stay for good.
  if (value === undefined && flags & 0o200) call("unlink", path);
  return value;
};

// Opens what is open here where the command sees it, so that the program finds that path for it in /proc, and closes it here.
const openShown = (open, path, shown, flags) => {
  const here = "/proc/self/fd/" + open;
  const { permissions, size } = stat(here);
  // Nobody has to hear that nothing was taken out of an empty file.
  const how = size ? flags : flags & ~0o1000;
  let its = call("openat", -100, shown, how, 0);
  if (its < 0 && error === 13) {
    // A program can make a file that nobody can open for writing any more, and still write to it.
    if (does("chmod", here, permissions | 0o600)) { its = call("openat", -100, shown, how, 0); call("chmod", here, permissions); }
  }
  if (its >= 0 && !isSameFile("/proc/self/fd/" + its, here)) { call("close", its); its = -1; }
  if (its < 0) its = call("openat", -100, path, how, 0);
  const result = error;
  call("close", open);
  error = result;
  return its;
};

const makeFolder = (folder, at, mode) => {
  const found = placeOf(folder, at);
  if (isRefused) return 30;
  if (!found || !(found[0].isProject ? shown(found[0], found[1]) === undefined : found[0].isGit)) return;
  const [f, name, isClosed] = found;
  if (f.trees !== undefined) return makeTree(f, name, mode);
  if (f.inTrees && (isClosed || isShut(f))) return;
  const was = call("umask", umaskOf());
  const result = does("mkdir", f.real + "/" + name, mode & 0o7777) ? 0 : error;
  call("umask", was);
  if (result === 0 && f.isProject) renew(f, name);
  // Without the folder for the worktrees, and nothing twice.
  else if (result === 0 && !isClosed && !f.inside) show(f.real + "/" + name, f.seen + "/" + name);
  return result;
};

const changeMode = (folder, at, mode) => change(folder, at, (path) => does("chmod", path, mode & 0o7777));
// When it was last read and changed. Without timesAt, that is now.
const changeTimes = (folder, at, timesAt, flags) => {
  const times = timesAt ? memory(timesAt, 32) : 0;
  if (times === null) return 14;
  // Without a path, it is about something that is open.
  const open = at ? undefined : folder;
  const path = at || pathOfOpen(open);
  return path === undefined ? undefined : change(at ? folder : 0xffffff9cn, path, (one, isOne) => does("utimensat", -100, one, times, isOne ? 0x100 : 0), Boolean(flags & 0x100), open);
};
// "make" gets a path, and whether it is to change a link itself, which isLink says of the call. "had": what the program has open and
// wants to change, which has to be that.
const change = (folder, at, make, isLink, had) => {
  const number = had === undefined ? OPEN_BY_PATH.exec(textAt(at) ?? "")?.[1] : undefined;
  if (number !== undefined) { had = BigInt(number); at = pathOfOpen(had); if (at === undefined) return; }
  const found = placeOf(folder, at, false, isLink || had !== undefined ? 0 : 1);
  if (!found?.[0].isGit || found[2] || found[0].trees !== undefined) return;
  // When a branch is deleted, Git gives a new file in such a worktree the permissions of the old one. A new table gets its own.
  if (found[0].inTrees && !found[1].endsWith(".lock") && !isFreeTable(...found) && isOfAnother(found[0].inside ?? found[0])) return 1;
  const path = found[0].real + "/" + found[1];
  if (isLink && lstat(path)?.isLink) return make(path, true) ? 0 : error;
  const open = openExactlyIn(found[0].real, found[1]);
  if (open < 0) return;
  const isIt = had === undefined || isSameFile("/proc/self/fd/" + open, "/proc/" + asker + "/fd/" + (had & 0xffffffffn));
  const result = !isIt ? undefined : make("/proc/self/fd/" + open, false) ? 0 : error;
  call("close", open);
  return result;
};

// Only a thread that shares the folder it is in with no other one may go to other mounts, and Bun can start one that shares
// it at any time.
const goTo = (space) => { call("unshare", 0x200); return does("setns", space, 0x20000); };

// Mounts something for the command, whose mounts are not the ones of this process: it goes there and back. With isInstead
// it takes the place of what is mounted there, with no moment in between. Needs Linux 6.5. The source is a path or the
// number of something open.
const show = (source, path, isClosed, isInstead) => {
  let tree = typeof source === "number" ? call("open_tree", source, "", 0x89001) : call("open_tree", -100, source, 0x88101);
  if (tree < 0) return false;
  if (isClosed && !does("mount_setattr", tree, "", 0x9000, CLOSED(), 32)) {
    call("close", tree);
    tree = closedTree(source);
    if (tree < 0) return false;
  }
  const to = goTo(space) ? openExactly(path) : -1;
  const isShown = to >= 0 && does("move_mount", tree, "", to, "", isInstead ? 0x244 : 0x44);
  if (to >= 0) {
    // By its number: when another program replaces the file at this moment, the kernel has taken it away already.
    if (isShown && isInstead) call("umount2", "/proc/self/fd/" + to, 2);
    call("close", to);
  }
  if (!goTo(ownSpace)) failed("watching");
  call("close", tree);
  return isShown;
};
// Before Linux 5.12, only what is mounted already can be made read-only. So it is mounted here first, where the command
// doesn't see it.
const closedTree = (source) => {
  const from = typeof source === "number" ? "/proc/self/fd/" + source : source;
  const isFolder = Boolean(stat(from)?.isFolder);
  const at = host + (isFolder ? "/closed" : "/closed-file");
  makeMark(at, isFolder);
  if (!does("mount", from, at, 0, 20480, 0)) return -1;
  const tree = mountsIn(at).every(makeReadOnly) ? call("open_tree", -100, at, 0x88101) : -1;
  call("umount2", at, 2);
  return tree;
};

// Shows the command what is in the real folder under this name now. Its own files stay, unless it has replaced one itself.
const renew = (f, name, isReplaced = false) => {
  if (f.never.has(name)) return;
  const [here, next] = [f.at + "/" + name, f.at + "/.goodvibes-next"];
  let source = f.real + "/" + name;
  // Read once: what the command makes from now on is never taken for what was there.
  const own = lstat(here);
  const isMark = own ? isMarkAt(own) : undefined;
  const put = f.put.get(name);
  const was = f.carried.get(name);
  let s = lstat(source);
  if (was && was.link === null && !isReplaced) {
    if (s && isSame(s, was)) return;
    // Another program has deleted or replaced a file of the command's.
    f.carried.delete(name);
    if (!s) { call("unlink", here); return; }
    isReplaced = true;
  }
  if (isMark === false && !isReplaced && !(put !== undefined && put === readlink(here))) return;
  if (s && closed.has(folderKey(s))) s = null;
  let link = s?.isLink ? readlink(source) : null;
  if (link !== null && link === called(f, name)) return;
  if (link !== null && link.startsWith(f.commands) && link.endsWith("/" + name) && /^\d+-\d+-\d+\/\d+$/.test(link.slice(f.commands.length, -name.length - 1))) {
    // A folder that another command has just made. Any command can make such a link, so its text has to be exactly that. On
    // another disk than GoodVibes' data, one can also change the folders on the way, so none of them may be a link.
    source = openExactly(host + "/real" + link);
    if (source >= 0) opened.push(source);
    s = source >= 0 ? stat("/proc/self/fd/" + source) : null;
    link = null;
  }
  if (!s || link !== null || !(s.isFolder || s.isFile || s.isSocket)) {
    if (link !== null && isMark === false && !isReplaced && put === link) return;
    f.put.delete(name);
    if (isMark) keepNames(f, name);
    if (isMark && own.isFolder) leadAfter(f.seen + "/" + name);
    if (link === null) { if (own) takeMark(here); return; }
    if (own && !own.isFolder) {
      if (!does("symlink", link, next)) return;
      if (putInstead(next, here)) { takeMark(next); return; }
    } else {
      if (own) takeMark(here);
      if (!does("symlink", link, here)) return;
    }
    f.put.set(name, link);
    return;
  }
  const nowShown = isMark ? stat(view + f.seen + "/" + name) : null;
  if (nowShown && isSame(nowShown, s)) return;
  if (isMark) keepNames(f, name);
  if (isMark && own.isFolder) leadAfter(f.seen + "/" + name);
  if (isMark && s.isFolder === !!own?.isFolder) {
    // Refused when the file is replaced once more at this moment, so it is tried again.
    for (let i = 0; i < 5; i += 1) if (show(source, f.seen + "/" + name, false, true)) return;
  }
  putNew(f, name, source, s.isFolder, own);
};
const putNew = (f, name, source, isFolder, own, isClosed = false) => {
  const [here, next] = [f.at + "/" + name, f.at + "/.goodvibes-next"];
  if (!makeMark(next, isFolder)) { takeMark(next); return; }
  // It may be gone again.
  if (!show(source, f.seen + "/.goodvibes-next", isClosed)) { takeMark(next); return; }
  f.put.delete(name);
  let isFree = !own;
  if (own && isFolder !== own.isFolder) { takeMark(here); isFree = true; }
  // The command may be making something of this name at this very moment. That stays, and 22 is a disk that can't tell.
  let result = isFree ? renameWith(next, here, 1) : putInstead(next, here);
  if (result === 22) result = renameWith(next, here, 0);
  if (result) takeMark(next);
};
// In exchange. When one name simply takes the place of another, the kernel takes away what is mounted there a moment before.
const putInstead = (next, here) => {
  if (renameWith(next, here, 2)) return renameWith(next, here, 0);
  takeMark(next);
  return 0;
};
// Something was written to a file of the project. Programs that watch the folder for that hear of it in the one they see,
// because the mark under the file is written to as well: it is made as long as it is.
const tellWritten = (f, name) => {
  const mark = f.never.has(name) ? -1 : f.called === undefined ? openExactly(f.at + "/" + name) : openExactlyIn(f.at, name);
  if (mark < 0) return;
  const path = "/proc/self/fd/" + mark;
  const own = stat(path);
  if (own?.isFile && isMarkAt(own) && does("chmod", path, 0o300)) {
    const open = call("openat", -100, path, 0x80000 | 0o1001, 0);
    call("chmod", path, 0o100);
    if (open >= 0) call("close", open);
  }
  call("close", mark);
};
// The other way round, before Linux 5.9: the command has written to a file that it has made itself in its own folder. Who
// watches the real one hears of it when that gets the owner that it has: the command can change everything else at this moment, such
// as its date. With one of these permissions, which go when the owner is set, nobody hears of it.
const tellCarried = (f, name) => {
  const s = f.carried.has(name) ? lstat(f.real + "/" + name) : null;
  if (s && !(s.permissions & 0o6000)) call("fchownat", -100, f.real + "/" + name, s.owner, -1, 0x100);
};

const renewAll = (f) => {
  // From a moment at which the command had closed the folder.
  takeMark(f.at + "/.goodvibes-next");
  const names = new Set([...namesIn(f.real), ...namesIn(f.at)]);
  names.delete(".goodvibes-next");
  for (const name of names) { carry(f, name); renew(f, name); if (f.hasLocks) noteChange(f, name); }
};
const look = () => { for (const f of known.values()) if (!f.isGit) { follow(f); renewAll(f); } };

const readChanges = () => {
  const events = Buffer.alloc(16384);
  const got = call("read", changes, events, events.length);
  const [which, covers, again] = [new Map(), new Set(), new Set()];
  for (let at = 0; at < got;) {
    const [number, what, length] = [events.readInt32LE(at), events.readUInt32LE(at + 4), events.readUInt32LE(at + 12)];
    const names = guarded.get(number);
    // A folder that a program is in, or one above it, is somewhere else, or it was too many at once.
    if (what & 0x4800) hasMoved = true;
    if (keptBy.has(number)) letGoOf(number);
    if (what & 0x4000) {
      // Too many at once.
      look();
      for (const every of guarded.values()) for (const some of every.values()) for (const cover of some) covers.add(cover);
    } else if (what & 4) {
      if (!length) again.add(number);
    } else if (length) {
      const name = events.toString("latin1", at + 16, events.indexOf(0, at + 16));
      which.set(number + "/" + name, [number, name, Boolean(what & 8) || which.get(number + "/" + name)?.[2]]);
      for (const cover of names?.get(name) ?? []) {
        covers.add(cover);
        // Only what was made there, as nobody but the command does. Another program puts a finished file in its place.
        if (cover.isMissing && what & 0x100 && cover.path.endsWith("/" + name)) cover.isMade = true;
      }
      // Whoever changes the settings renames this file to them. With the link on it by then, the command never sees what it holds.
      if (what & 0x100 && name === "config.lock") {
        for (const { link, path } of names?.get("config") ?? []) if (link && readlink(view + path + ".lock") === null) show(link, path + ".lock");
      }
    }
    at += 16 + length;
  }
  // A whole folder comes before what is in it.
  for (const cover of [...covers].sort((one, other) => one.path.length - other.path.length)) coverAgain(cover, true);
  for (const [number, name, isWritten] of which.values()) {
    const f = madeIn.get(number) ?? watched.get(number);
    if (name === ".goodvibes-next" || !f || !isOpen(f)) continue;
    if (madeIn.has(number)) {
      carry(f, name);
      if (isWritten) tellCarried(f, name);
    } else {
      renew(f, name);
      if (f.hasLocks) noteChange(f, name);
      if (isWritten) tellWritten(f, name);
    }
  }
  // While the command has the folder closed to itself, it is closed to this process too. So what has come and gone
  // meanwhile is looked for each time its permissions change.
  for (const f of [...again].map((number) => madeIn.get(number))) if (f && isOpen(f)) renewAll(f);
  return got > 0;
};
const isOpen = (f) => (stat(f.at)?.permissions & 0o300) === 0o300;
${BUN_MOVED_FOLDERS}

if (watching) beginToWatch();
let listener = readNumber(said[0]) ?? -1;
if (watching && listener >= 0 && !watch()) failed("watching");
call("write", told[1], new Int32Array([1]), 4);
const poll = Buffer.alloc(40);
[call("pidfd_open", command, 0), listener, changes, ends, leftEnds].forEach((number, i) => { poll.writeInt32LE(number, 8 * i); poll.writeInt16LE(1, 8 * i + 4); });
const [status, signals] = [new Int32Array(1), Buffer.alloc(128)];
let [code, isSaid, settleAt] = [-1, false, 0];
for (;;) {
  if (late.length || hasMoved) leadLate();
  if (held.size) leadHeld();
  // Nothing tells that a program has stopped, see "leadOn": the signal for that only comes when one ends. And where nothing tells about
  // changes, or that a process has ended, it is looked for them twice a second.
  const isLeading = led.size || toSetBack.length;
  const count = call("ppoll", poll, 5, isLeading ? within(200_000n) : pending.size || went || held.size ? within(50_000_000n) : mustLook || ends < 0 ? within(500_000_000n) : 0, 0, 0);
  const isQuiet = count === 0 && !isLeading;
  if (toSetBack.length) setBack();
  if (isQuiet && mustLook) look();
  if (isQuiet && pending.size) settleTrees();
  // Not at once: it costs more than such a call itself, and some programs make thousands of them.
  if (went) {
    settleAt ||= performance.now() + 50;
    if (isQuiet || performance.now() > settleAt) { settlePlaces(); settleAt = 0; }
  }
  // Read first, so that one that ends from now on is told of again.
  if (count > 0 && poll.readInt16LE(30)) call("read", ends, signals, 128);
  if (count > 0 && poll.readInt16LE(38)) call("read", leftEnds, signals, 128);
  let who;
  while ((who = call("waitpid", -1, status, 1)) > 0) {
    if (led.has(who) && leadOn(who, status[0])) continue;
    if (who === command) code = status[0] & 127 ? 128 + (status[0] & 127) : status[0] >> 8 & 255;
  }
  if (code >= 0 && (who < 0 || !isSaid)) {
    // The last thing it did may still be waiting here. There are never more than 16384 changes.
    if (mustLook) look();
    else if (listener >= 0) for (let i = 0; i < 64 && readChanges(); i += 1);
    if (!stays || who < 0) {
      if (trees.length) finishTrees();
      // If this ended first, the others would get no answers any more, and say that their calls don't work here.
      if (who >= 0) {
        call("kill", -1, 9);
        while (call("waitpid", -1, status, 0) > 0 || error === 4);
      }
      call("exit", code);
    }
    if (trees.length) { settleTrees(true); closeOpened(); }
    const end = Buffer.from(code + " left\n");
    call("write", 5, end, end.length);
    call("close", 5);
    // Its end isn't waited for any more.
    poll.writeInt32LE(-1, 0);
    isSaid = true;
  }
  if (count <= 0) continue;
  const [asks, changed] = [poll.readInt16LE(14), poll.readInt16LE(22)];
  if (asks & 1) { answer(); closeOpened(); }
  else if (asks) poll.writeInt32LE(-1, 8);
  if (changed) readChanges();
}
`;
