import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PERL_ACCESS_WHEN_NEEDED } from './access-answers.ts';
import { runBackendSyncProbe } from './backends.ts';
import { removeTreeSync } from './fs-safety.ts';
import { HAS_NO_RIGHT_TO_LINKS } from './git-dir.ts';
import { BUN_LANDLOCK, SHELL_WAITS } from './landlock-bun.ts';
import { ASIDE, BUN_START, HELPER, PERL_ANSWERS, PERL_OPEN, QUESTIONS } from './mount-helper.ts';
import { callsForLandlock, LANDLOCK_HAS_SCOPES, LANDLOCK_HAS_SOCKETS, PERL } from './mounts.ts';
import { LEAVING_BUN_ARGS, SHELL_STARTS } from './own-bun.ts';
import { PERL_PROCESS_FILES, SAID_OF_PROCESS } from './process-files.ts';
import { PERL_SIGNALS_WHEN_NEEDED } from './signal-answers.ts';
import { PERL_TREES_WHEN_NEEDED } from './tree-answers.ts';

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
 *   and the time of birth of each thing, as `names` lists them. Everything else is closed. Names that the command wanted
 *   to use and that are taken are written to `taken`. `memory` is another one: `/dev/shm`, whose names have `shm/` in front in
 *   both lists.
 * - `trees`: the folder with the worktrees of a repository. Of all but the command's own, the command has no rights to
 *   anything, so each change comes here (`tree-answers.ts`).
 * - `git`: a Git folder outside the project. In some folders there, no link can be made (`WITHOUT_LINKS`): the command has
 *   every right but that one, and none is made for it here.
 *
 * It is also asked where a signal may go (`signal-answers.ts`), and whose permissions may be changed (`access-answers.ts`). And
 * it opens what a program says about its own processes (`process-files.ts`).
 *
 * Every other call goes on as if nobody had looked, and Landlock decides. So what a command can read and write doesn't depend
 * on this process. When that has ended, what is asked here is refused.
 *
 * A right belongs to a file or folder, not to its name, and all of them are given before the command starts. What comes there
 * later, from this command or another one, has none, so the second process opens it for the command. For what is quicker or
 * only possible with a right, there is a store (`pool`) of empty folders, pipes and files that the command has the rights to
 * already. A folder and a pipe get their name when the command makes one, and a new program gets a file from there when it is
 * started. That goes only on one disk, so there is another store in `/tmp`, for as long as the command runs (`brief`):
 * nothing deletes it there with the session.
 *
 * Arguments: the numbers of the system calls, the filter, how many parts the list has, these parts, and the command. The
 * list has one line for each thing: its kind, a space, and a path. A filter behind a "!" asks nobody, so no process stays above
 * the command.
 *
 * Three processes: the first waits for the command and ends as it does. The second one answers, for as long as anything the
 * command has started is still running: only a process above another may look into it. The third becomes the command.
 */
export const PERL_LANDLOCK = String.raw`# ${HELPER}
my ($numbers, $filter, $parts) = splice @ARGV, 0, 3;
my %n;
{ my @all = split /[=,]/, $numbers; while (@all) { my $name = shift @all; $n{$name} = 0 + shift @all } }
my ($itself, $rights, @rules, @held, @above, @pools, $shared, $memory, $names, $names_read, $names_number, $taken, $tmux, $databases, $cover, %covered, $scope, $has_right, $start, @gits, $session, $has_launcher, $for_bun) = ('', (1 << 13) - 1);
my $without_links = qr{${HAS_NO_RIGHT_TO_LINKS}};
my $of_process = qr{${SAID_OF_PROCESS}};
for (split /\n/, join '', splice @ARGV, 0, $parts) {
  my ($kind, $value) = read_line($_);
  next if note_held($kind, $value);
  if ($kind eq 'shared') { push @held, $shared = { path => $value, never => {}, own => {}, mark => '' } }
  elsif ($kind eq 'memory') { push @held, $memory = { path => $value, never => {}, own => {}, mark => 'shm/' } }
  elsif ($kind eq 'above') { push @above, [$value, ''] }
  elsif ($kind eq 'instead') { $above[-1][1] = $value }
  elsif ($kind eq 'names') { $names = $value }
  elsif ($kind eq 'taken') { $taken = $value }
  elsif ($kind eq 'databases') { $databases = $value }
  elsif ($kind eq 'cover') { $cover = $value }
  elsif ($kind eq 'covered') { $covered{$value} = 1 }
  elsif ($kind eq 'cwd') { $start = $value }
  elsif ($kind eq 'git') { push @gits, $value }
  elsif ($kind eq 'tmux') { $ENV{TMUX_TMPDIR} = $tmux = $value }
  elsif ($kind eq 'pool' || $kind eq 'brief') { push @pools, { path => $value, brief => $kind eq 'brief' } }
  elsif ($kind eq 'abi') {
    $rights |= 1 << 13 if $value >= 2;
    $rights |= 1 << 14 if $value >= 3;
    # The sockets of others: the ones without a folder, and all. And no signals to others.
    $scope = 3 if $value >= ${LANDLOCK_HAS_SCOPES};
    $rights |= $has_right = 1 << 16 if $value >= ${LANDLOCK_HAS_SOCKETS};
  }
  elsif ($kind eq 'session') { $session = $value }
  elsif ($kind eq 'launcher') { $has_launcher = 1 }
  elsif ($kind eq 'set') { my ($name, $text) = split /=/, $value, 2; $ENV{$name} = $text }
  elsif ($kind eq 'preload') { $ENV{LD_PRELOAD} = join ':', grep { $_ ne '' } $ENV{LD_PRELOAD} // '', $value }
  elsif ($kind eq 'for-bun') { $for_bun = $value }
  elsif ($kind eq 'tmpdir') { for ('TMPDIR', 'TEMP', 'TMP') { $ENV{$_} = $value if ($ENV{$_} // '') =~ m{\A(?:/tmp|/private/tmp|/var/tmp|)\z} } }
  else { push @rules, [$kind, $value] }
}
delete $ENV{BUN_BE_BUN};
delete $ENV{PERL_BADLANG};
# The command ends with GoodVibes, as it does with bubblewrap.
syscall($n{prctl}, 1, 9, 0, 0, 0);
if ($filter =~ s/\A!//) { $filter =~ s/f{8}/unpack 'H8', pack 'L', $$/ge; become(-1) }

# By the clock that the times of files are from.
my $clock = "\0" x 16;
syscall($n{clock_gettime}, 5, $clock);
my @began = unpack 'q2', $clock;
# Tells when something comes to a folder that can't be read as a whole, whoever makes it.
my ($changes, $has_new, %told_of) = (syscall($n{inotify_init1}, 0x80800), 0);
for (@held) {
  my ($path, $what) = $_->{own} ? ($names =~ s{/[^/]*\z}{}r, 0x82) : $_->{unread} ? ($_->{path}, 0x180) : next;
  my $told = $changes < 0 ? -1 : syscall($n{inotify_add_watch}, $changes, $path, $what);
  # A folder that is missing comes to the one above it.
  if ($told >= 0) { $told_of{$told} = $_ } elsif ($! != 2) { $has_new = 1 }
}
fill($_) for @pools;
if (defined $names) { shorten_names(); read_names() }
if (defined $tmux && mkdir $tmux, 0700) { claim($shared, substr($tmux, 1 + length $shared->{path}), id_of($tmux)) }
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
my ($listener, $calls, $asker, $request, $elsewhere, $folder_name, $has_worktrees, %untold, %known, %folder_at, %above, %given, %written, @terminals, @waiting, @opened) = (-1);
my $sockets = '';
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
    begin_held($_) for @held;
    $has_worktrees = grep { defined $_->{trees} } @held;
    for (@above) { my @s = stat $_->[0]; $above{"$s[0] $s[1]"} = $_->[1] if @s }
    # Where nothing is looked after, a path needs no second look.
    my $all = join "\n", '', (map { $_->{path} } @held), (map { $_->[0] } @above), '';
    $elsewhere = join '|', 'dev/(?:null|u?random|zero|tty)\z', map { "$_/" } grep { $all !~ m{\n/(?:$_)(?:/|\n)} } qw(usr etc lib lib64 bin sbin opt nix sys);
    $elsewhere = qr{\A/(?:$elsewhere)};
    $all = join '|', map { quotemeta((split m{/}, $_)[-1] // '') } split /\n/, $all;
    # And what Git calls the settings of the person.
    $all .= '|\.gitconfig|git/config' if %covered;
    $folder_name = qr{(?:\A|/)(?:\.|\.\.|$all)/*\z};
    syswrite $said, 'x';
  }
  close $said;
}
my ($ended, $junk) = (syscall($n{signalfd4}, -1, $signals, 8, 0x80000), "\0" x 128);
my $poll = pack 'l s s l s s l s s', $ended, 1, 0, $listener, 1, 0, $has_new ? -1 : $changes, 1, 0;
while (1) {
  my $all = join '', $poll, map { pack 'l s s', $_->{socket}, $_->{again} ? 0 : 4, 0 } @waiting;
  my $until = @waiting ? until_then() : @pending ? pack 'q2', 0, 50_000_000 : 0;
  my $count = syscall($n{ppoll}, $all, 3 + @waiting, $until, 0, 0);
  go_on() if @waiting;
  settle_trees() if !$count && @pending;
  next if $count <= 0;
  my (undef, undef, $signal, undef, undef, $asks, undef, undef, $tells) = unpack 'l s s l s s l s s', $all;
  see_all() if $tells && !$has_new && something_new();
  if ($asks & 1) { answer(); syscall($n{close}, $_) for splice @opened }
  elsif ($asks) { substr($poll, 8, 4) = pack 'l', -1 }
  next unless $signal;
  syscall($n{read}, $ended, $junk, 128);
  # The first process is gone: whoever ended it wants the command to end.
  kill 9, $command if unpack('L', $junk) == 10 && $command;
  my $who;
  while (($who = waitpid -1, 1) > 0) {
    next if $who != $command;
    my $code = $? & 127 ? 128 + ($? & 127) : $? >> 8;
    finish_trees() if @trees;
    syswrite $tell_done, pack 'l', $code;
    close $tell_done;
    $command = 0;
  }
  next if $who >= 0;
  finish_trees() if @trees;
  for (@pools) {
    rmdir $_ or unlink $_ for keys %{$_->{aside} || {}};
    if ($_->{brief} && defined $_->{disk}) { empty($_->{path}); rmdir $_->{brief} }
  }
  syscall($n{exit_group}, 0);
}

sub failed { print STDERR "goodvibes: the sandbox could not be set up: $_[0]: $!\n"; exit 126 }

sub read_line {
  my ($kind, $value) = split / /, $_[0], 2;
  $value =~ s/\\(.)/$1 eq 'n' ? "\n" : $1/ge if index($value, '\\') >= 0;
  return ($kind, $value);
}
# What the list or GoodVibes says about a folder to look after: a new one, or something about the last one.
sub note_held {
  my ($kind, $value) = @_;
  if ($kind eq 'never') { $held[-1]{never}{$value} = 1 }
  elsif ($kind eq 'later') { $held[-1]{never}{$value} = 2 }
  elsif ($kind eq 'unread' || $kind eq 'project') { $held[-1]{$kind} = 1 }
  elsif ($kind eq 'settings') { $held[-1]{copy} = { path => $value, never => {}, is_copy => 1 } }
  elsif ($kind eq 'trees') { @{$held[-1]}{'in_trees', 'trees'} = (1, $value) }
  elsif ($kind eq 'asks') { $held[-1]{asks} = $value }
  elsif ($kind eq 'held') { push @held, { path => $value, never => {} } }
  else { return 0 }
  return 1;
}

# Whether there is something now that the command has no rights to, and that isn't closed.
sub something_new {
  my $all = "\0" x 4096;
  my $got = syscall($n{read}, $changes, $all, 4096);
  for (my $at = 0; $at < $got;) {
    my ($told, undef, undef, $length, $name) = unpack "x$at l L3 Z*", $all;
    $at += 16 + $length;
    my $f = $told_of{$told} or return 1;
    return 1 if $f->{own} ? $names =~ m{/\Q$name\E\z} : ($f->{never}{$name} // 0) != 1;
  }
  return 0;
}
# From now on, every file that is opened is looked at.
sub see_all {
  return if $has_new;
  $has_new = 1;
  substr($poll, 16, 4) = pack 'l', -1;
  syscall($n{close}, $changes);
}

sub wait_for_command {
  close $tell_done;
  syscall($n{close}, $changes);
  my ($ended, $which, $number) = (syscall($n{signalfd4}, -1, $signals, 8, 0x80000), "\0" x 128);
  my ($poll, $command, $early) = (pack('l s s l s s', $ended, 1, 0, fileno $done, 1, 0), 0, 0);
  while (1) {
    next if syscall($n{ppoll}, $poll, 2, 0, 0, 0) <= 0;
    my (undef, undef, $signal, undef, undef, $has_said) = unpack 'l s s l s s', $poll;
    # First, since it can have come before the command was there.
    if ($signal && syscall($n{read}, $ended, $which, 128) == 128) {
      # What the terminal or GoodVibes sends to the whole group, the command gets by itself, once it is there.
      my ($kind, undef, $from, $sender) = unpack 'L l l L', $which;
      if ($kind == 17) {}
      elsif (!$command) { $early = $kind }
      elsif ($from <= 0 && $sender != getppid) { kill $kind, $command }
    }
    if ($has_said) {
      (sysread($done, $number, 4) || 0) == 4 or syscall($n{exit_group}, 126);
      syscall($n{exit_group}, unpack 'l', $number) if $command;
      $command = unpack 'l', $number;
      kill $early, $command if $early;
    }
  }
}

# The rights on the list, for the command, and nothing else.
sub rules {
  my ($say) = @_;
  my $which = pack 'Q3', $rights, 0, $scope || 0;
  my $set = syscall($n{landlock_create_ruleset}, $which, $scope ? 24 : 8, 0);
  $set >= 0 or failed('landlock');
  # Run, write, read, and shorten a file, and connect to a socket. Make anything in a folder, and so on.
  my %of = (ro => [1 << 16 | 0b1101, 1 << 16 | 0b101], rw => [0, 1 << 16 | 1 << 14 | 0b111], pipes => [0b110, 0b110], read => [0b1100, 0b100], list => [0b1000, 0]);
  # What the command can run something from, and the folders that hold a file it can run.
  my (%has, %holds);
  for (@rules) {
    my ($kind, $path) = @$_;
    lstat $path or next;
    my ($is_link, $is_folder) = (-l _, -d _);
    if ($is_link || !allow($set, $path, $is_folder && $kind eq 'rw' ? all_in($path) : $of{$kind}[$is_folder ? 0 : 1])) {
      leads_elsewhere($path) if defined $start && $path eq $start;
      next;
    }
    $kind =~ /\Ar[ow]\z/ or next;
    $has{$path} = 1;
    $holds{$1} = 1 if !$is_folder && $path =~ m{\A(.*)/};
  }
  # It was started in this folder by its name, which may have led to another one.
  leads_elsewhere($start) if defined $start && (readlink('/proc/self/cwd') // '') ne $start;
  # Another command of the session may just be taking something.
  my @taken;
  for my $pool (@pools) {
    for (map { @$_ } @$pool{'f', 'd', 'p', 'r'}) { allow($set, "$pool->{path}/$_", /\A(?:r\d+-)?d/ ? all_in('') : $of{rw}[1]) or push @taken, s/\Ar\d+-//r }
  }
  # What other commands have made since the list was. Everything that is closed is there by its name.
  for my $f ($say >= 0 ? @held : ()) {
    next if $f->{own} || $f->{in_trees};
    opendir my $all, $f->{path} or next;
    for (readdir $all) {
      my $path = "$f->{path}/$_";
      next if $f->{never}{$_} || $has{$path} || $_ eq '.' || $_ eq '..' || -l $path;
      my $is_folder = -d _;
      allow($set, $path, $is_folder ? all_in($path) : $of{rw}[1]) or next;
      $has{$path} = 1;
      $holds{$f->{path}} = 1 if !$is_folder;
    }
  }
  read_names() if $shared;
  for my $f (grep { $_ } $shared, $memory) {
    my $own = $f->{own};
    for (keys %$own) {
      my ($path, $was) = ("$f->{path}/$_", $own->{$_});
      my $open = syscall($n{openat}, -100, $path, 0x280000 | $n{nofollow}, 0);
      next if $open < 0;
      my ($id, $mode) = id_of($open);
      my $kind = $mode & 0170000;
      $has{$path} = give($set, $open, $kind == 0040000 ? all_in('') : $of{rw}[1]) if $id eq $was && $kind != 0120000;
      syscall($n{close}, $open);
    }
  }
  $ENV{PATH} = join ':', grep { is_of_use($_, \%has, \%holds) } split /:/, $ENV{PATH}, -1 if defined $ENV{PATH};
  # None comes first where there is no Bun.
  $ENV{PATH} = "$for_bun:$ENV{PATH}" if defined $for_bun && grep { -f "$_/bun" } split /:/, $ENV{PATH} // '';
  return ($set, @taken);
}
# Becomes the command. A launcher takes away all rights itself.
sub become {
  my ($say) = @_;
  my ($set, @taken) = $has_launcher ? -1 : rules($say);
  syscall($n{prctl}, 38, 1, 0, 0, 0) == 0 or failed('prctl');
  # Before the ninth version of Landlock, the filter leaves out io_uring as a whole.
  !$has_right || $say < 0 || without_ring_changes() or failed('io_uring');
  my $listener = -1;
  if ($filter ne '') {
    my $code = pack 'H*', $filter;
    my $program = pack 'S x6 P', length($code) / 8, $code;
    for ($say >= 0 ? (44, 12, 8) : 0) { $listener = syscall($n{seccomp}, 1, $_, $program); last if $listener >= 0 }
    $listener >= 0 or failed('seccomp');
  }
  $set < 0 || syscall($n{landlock_restrict_self}, $set, 0) == 0 or failed('landlock');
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
${PERL_OPEN}
# Every right to a folder, or in some of Git's every one but to make links. The others go without the one to make disks,
# which is of no use to a command: so each kind has a right that the other one lacks, and the kernel lets no folder be moved
# from one to the other. It could have links in it.
sub all_in { my ($path) = @_; return $rights & ~(1 << ((in_git($path) // '') =~ /$without_links/ ? 12 : 11)) }
# What follows the Git folder in a path, or in there the folder of a worktree. Nothing if it isn't in one.
sub in_git {
  my ($path) = @_;
  # The one of a submodule lies in another one.
  my ($length) = sort { $b <=> $a } map { index($path, "$_/") == 0 ? length($_) : () } @gits or return;
  return substr($path, $length) =~ s{\A/worktrees/[^/]+(?=/)}{}r;
}
sub allow {
  my ($set, $path, $which) = @_;
  my $open = open_exactly($path);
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
    if (/\At(\d+)\z/ && is_over($1)) { unlink "$path/$_"; next }
    my ($closed, $by, $kind, $time, $number) = /\A(r(\d+)-)?([fdp])(\d+)-(\d+)/ or next;
    if ($closed && is_over($by)) { rmdir "$path/$_" or unlink "$path/$_"; next }
    if ($closed) { push @{$pool->{r}}, $_ } else { push @{$pool->{$kind}}, $_ }
    $age{$_} = $time * 1000 + $number;
    $new = $time + 1 if $time >= $new;
  }
  for (['f', 32], ['d', 32], ['p', 16]) {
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
  for (readdir $all) { rmdir "$path/$_" or unlink "$path/$_" if /\A[fdprt]\d/ }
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
  my $id = "$number.$second.$part";
  return wantarray ? ($id, $mode) : $id;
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
    my $f = shared_with($name);
    print $out "$_\n" if $sure-- <= 0 || (id_of("$f->{path}/$name") // '') eq $id;
  }
  close $out and rename "$names.next", $names;
}
# Which folder a name on the list is in. The name is the one there from then on.
sub shared_with { return $memory && $_[0] =~ s{\Ashm/}{} ? $memory : $shared }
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
    my $f = shared_with($name);
    $f->{own}{$name} = $id;
  }
}
sub claim {
  my ($f, $name, $id) = @_;
  return 1 unless $f->{own};
  (my $text = "$f->{mark}$name") =~ s/([\\\n])/$1 eq "\n" ? '\\n' : '\\\\'/ge;
  my $list = open_names();
  $list && syswrite $list, "$id $text\n" or return 0;
  $f->{own}{$name} = $id;
  return 1;
}

sub look_after {
  my ($open, $f) = @_;
  return if $open < 0;
  my @s = stat "/proc/self/fd/$open";
  $f->{open} = $open;
  $known{"$s[0] $s[1]"} = $f;
  $folder_at{readlink "/proc/self/fd/$open"} = $f;
}
sub begin_held {
  my ($f) = @_;
  look_after(open_exactly($f->{path}), $f);
  return unless $f->{copy};
  @{$f->{copy}}{'open', 'settings'} = (open_exactly($f->{copy}{path}), "/proc/self/fd/$f->{open}/config");
  delete $f->{copy} if $f->{copy}{open} < 0;
}
# A folder that is looked after may have got another path.
sub look_where { %folder_at = map { (readlink "/proc/self/fd/$_->{open}" => $_) } values %known }
# Whether something came after the command had begun. Not every disk says when.
sub is_new {
  my (undef, $second, $part) = split /\./, $_[0];
  return !$second || $second > $began[0] || $second == $began[0] && $part >= $began[1];
}
# A folder somewhere in one that is looked after. If it came there after the command had begun, it has no rights of its own,
# and is looked after as well. $changed is what the command wants to change in it.
sub adopt {
  my ($path, $changed) = @_;
  my $above = $path;
  while ((my $cut = rindex $above, '/') > 0) {
    my $top = $above;
    substr($above, $cut) = '';
    my $f = $folder_at{$above} or next;
    if ($f->{module} && !$f->{new} && !is_in_place($f)) { forget_module($f->{module}); return adopt($path, $changed) }
    if (!$f->{new}) {
      my $name = substr $top, $cut + 1;
      if ($f->{never}{$name}) { return $changed && $f->{asks} && $name eq 'modules' ? adopt_module($f, $path, $changed) : undef }
      my $id = id_of($top) // return;
      return if $given{$id};
      if (!is_own($f, $name, "/proc/self/fd/$f->{open}")) { tell_taken($f, $name, $changed) if $changed; return }
      return adopt_in_trees($f, $path) if $f->{in_trees};
      return unless $f->{module} || is_new($id);
    }
    look_after(open_exactly($path), { never => {}, unread => $f->{unread} || $f->{own}, new => 1, module => $f->{module} });
    return $folder_at{$path};
  }
  return;
}
# The submodules of a repository. There can be thousands of them, so GoodVibes says what is closed in one when the command first
# changes something there. The command has no rights to anything in it, so all of it is looked after from then on.
sub adopt_module {
  my ($f, $path, $changed) = @_;
  my $count = @held;
  note_held(read_line($_)) for split /\n/, ask($f->{asks}, $path);
  my @its = @held[$count .. $#held] or return;
  my $m = $its[0];
  push @gits, $m->{path} unless grep { $_ eq $m->{path} } @gits;
  for (@its) { @$_{'module', 'unread'} = ($m, $f->{unread}); begin_held($_) }
  $m->{asks} = $f->{asks};
  if (!defined $m->{open}) { forget_module($m); return }
  return $folder_at{$path} || adopt($path, $changed);
}
sub is_in_place {
  my ($f) = @_;
  my ($is, $was) = map { my @s = lstat $_; "@s[0, 1]" } $f->{path}, "/proc/self/fd/$f->{open}/.";
  return $is eq $was;
}
# Another program has replaced it. What is known about its worktrees still needs the old ones, so they stay open.
sub forget_module {
  my ($m) = @_;
  for (keys %known) { delete $known{$_} if ($known{$_}{module} // 0) == $m }
  @held = grep { ($_->{module} // 0) != $m } @held;
  look_where();
}

${PERL_TREES_WHEN_NEEDED}
# A folder somewhere in the one of a worktree, or that one itself.
sub adopt_in_trees {
  my ($f, $path) = @_;
  read_trees();
  my $t = $f->{inside} || $f;
  if (defined $f->{trees}) { $t = tree_in($f, (split m{/}, substr $path, 1 + length tree_path($f))[0]) || return }
  my $rest = substr $path, length tree_path($t);
  return $t if $rest eq '';
  return if is_closed_to($t, $rest);
  look_after(open_exactly($path), { in_trees => 1, inside => $t, never => {} });
  return $folder_at{$path};
}
sub tree_at { return "/proc/self/fd/$_[0]{open}" }
sub tree_path { return readlink tree_at($_[0]) }
sub begin_tree {
  my ($t) = @_;
  my $open = open_exactly_in(tree_at($t->{above}), $t->{tree});
  return 0 if $open < 0;
  look_after($open, $t);
  return 1;
}
sub real_at { return -e $_[0] ? $_[0] : undef }
sub may_change { return may_use($_[0], 2) }
# What the command writes there, in a file without a name. Here it is only open to be read, to see whether anybody writes.
sub make_scratch {
  my ($t, $name, $text) = @_;
  if (!$t->{scratch}{$name}) {
    my $open = syscall($n{memfd_create}, $name, 1);
    return if $open < 0;
    my $path = "/proc/self/fd/$open";
    my $again = syscall($n{openat}, -100, $path, 0x80000, 0);
    syscall($n{close}, $open);
    return if $again < 0;
    $t->{scratch}{$name} = "/proc/self/fd/$again";
  }
  my $path = $t->{scratch}{$name};
  open my $out, '>', $path or return;
  return (syswrite($out, $text) // -1) == length $text && close $out ? $path : undef;
}
# With what the command has said, as for the names in /tmp.
my %told_kept;
sub tell_kept {
  my ($text) = @_;
  return if !defined $taken || $told_kept{$text}++;
  $text =~ s/([\\\n])/$1 eq "\n" ? '\\n' : '\\\\'/ge;
  open my $out, '>>', $taken or return;
  print $out "$text\n";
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
  my $dir = syscall($n{openat}, -100, $above, 0x280000, 0);
  return if $dir < 0;
  push @opened, $dir;
  $dir = "/proc/self/fd/$dir";
  my @s = stat $dir or return;
  my $f = $known{"$s[0] $s[1]"};
  if (!$f) {
    my $path = readlink($dir) // return;
    $f = adopt($path, "$path/$name") && $known{"$s[0] $s[1]"} or return;
  }
  return ($f->{copy}, $name, "/proc/self/fd/$f->{copy}{open}") if $f->{copy} && $name eq 'config.lock';
  return ($f, $name, $dir, $f->{never}{$name});
}
# The settings of a repository are closed, but not which remote branch belongs to a branch, and Git keeps both in one file.
# So the command changes a copy, as with bubblewrap, and GoodVibes saves from there what it may. Git makes a new file, which
# then takes the place of the old one: that happens beside the copy. Once it begins with that, the command sees the copy.
sub use_copy { $_[0]{is_used} = 1; see_all() }
sub copy_of {
  my ($f) = @_;
  use_copy($f->{copy});
  return ($f->{copy}, "/proc/self/fd/$f->{copy}{open}");
}
sub settings_at {
  my ($open, $changes) = @_;
  my $real = readlink("/proc/self/fd/$open") // return;
  # Another program has put a new file in its place just now.
  $real =~ s{/config\K \(deleted\)\z}{};
  return $cover if !$changes && $covered{$real};
  my $f = $real =~ s{/config\z}{} && ($folder_at{$real} || $changes && adopt($real, "$real/config"));
  return unless $f && $f->{copy} && ($changes || $f->{copy}{is_used});
  my ($copy, $dir) = copy_of($f);
  if ($changes) {
    $written{$copy->{path}} = $copy;
    let_go($copy) if ($copy->{locked_by} // 0) == $asker;
    return "$dir/config";
  }
  my $has_lock = ($copy->{locked_by} // 0) == $asker && lstat "$dir/config.lock";
  return "/proc/self/fd/$copy->{read}" if $has_lock && defined $copy->{read};
  my $path = follow_others($copy) eq 'aside' ? "$copy->{path}${ASIDE}" : "$dir/config";
  my $read = $has_lock ? syscall($n{openat}, -100, $path, 0x80000 | $n{nofollow}, 0) : -1;
  return $path if $read < 0;
  $copy->{read} = $read;
  return "/proc/self/fd/$read";
}
# Git opens the settings twice while it has the lock, and takes from the first one what it has found in the second. So the
# program that has the lock gets the same file each time, whatever others change meanwhile. This forgets which one.
sub let_go { my $read = delete $_[0]{read}; syscall($n{close}, $read) if defined $read }
# When others have changed the real settings since, has GoodVibes put that into the copy. Returns what it has said.
sub follow_others {
  my ($copy) = @_;
  my $lengths = sub { return map { (stat $_)[7] // -1 } $copy->{settings}, "/proc/self/fd/$copy->{open}/config" };
  my ($real, $own) = $lengths->();
  # With something that isn't saved, the copy stays longer.
  return '' if $real == $own || "$real $own" eq ($copy->{lengths} // '');
  $written{$copy->{path}} = $copy;
  save_settings();
  my ($real_now, $own_now) = $lengths->();
  # Not if others may have changed the real ones since GoodVibes has looked.
  $copy->{lengths} = "$real_now $own_now" if !$written{$copy->{path}} && $real_now == $real;
  return $copy->{answer};
}
# Has GoodVibes save what the command has written there. A program that asks how long the settings are is told it of the real
# file, and some read no more than that. So the copy has to be as long before the command goes on.
sub save_settings {
  for my $path (keys %written) {
    my $copy = $written{$path};
    $copy->{answer} = 'again';
    my $open = syscall($n{openat}, -100, "/proc/self/fd/$copy->{open}/config", 0x80000 | $n{nofollow}, 0);
    next if $open < 0;
    # Refused while a program has it open to write.
    my $is_ready = syscall($n{fcntl}, $open, 1024, 0) == 0 || $! != 11;
    syscall($n{close}, $open);
    # Not while another program changes the real ones: then the next program that starts has it tried again.
    $copy->{answer} = ask($path =~ s{[^/]+\z}{${QUESTIONS}}r, $path) if $is_ready;
    delete $written{$path} if $copy->{answer} eq '';
  }
}
# The new settings that a program is making. They are beside the copy, and not where the command has made them.
sub lock_at {
  my ($folder, $path) = @_;
  my ($f, $name, $dir) = $path =~ m{(?:\A|/)config\.lock\z} ? place_in($folder, $path) : ();
  return unless $f && $f->{is_copy} && lstat "$dir/$name";
  return -f _ ? "$dir/$name" : undef;
}
sub allowed { my ($f, $name, $dir, $is_closed) = place_of(@_); return $f && !$is_closed ? ($f, $name, $dir) : () }

# The same for a folder that the command has all rights to: one on the list, or anywhere in one.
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
  my $last = '';
  while (my @s = stat $dir) {
    return 1 if (is_on_list(@s) // '') eq 'rw';
    return 0 if "$s[0] $s[1]" eq $last;
    ($dir, $last) = ("$dir/..", "$s[0] $s[1]");
  }
  return 0;
}
my %on_list;
sub is_on_list {
  if (!%on_list) { for (@rules) { my @s = $_->[0] =~ /\Ar[ow]\z/ ? lstat $_->[1] : (); $on_list{"$s[0] $s[1]"} = $_->[0] if @s } }
  return $on_list{"$_[0] $_[1]"};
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

# Whether there is something of that name already.
sub is_there {
  my ($f, $name, $dir) = @_;
  lstat "$dir/$name" or return 0;
  tell_taken($f, $name) unless is_own($f, $name, $dir);
  return 1;
}
# Another session or program has something of that name. The kernel doesn't say more than "Permission denied", so GoodVibes
# says it with what the command has said.
my %told_taken;
sub tell_taken {
  my ($f, $name, $path) = @_;
  # Everybody shares the last ones.
  return if !$f->{own} || !defined $taken || $told_taken{"$f->{mark}$name"} || keys %told_taken >= 20 || $name =~ /\A\.[\w-]+-unix\z/;
  $path //= "$f->{path}/$name";
  $name = "$f->{mark}$name";
  # The project or another folder of the command can lie in there too.
  my @its = ((map { $_->[0] =~ /\Ar[ow]\z/ ? $_->[1] : () } @rules), (map { $_->{own} ? () : $_->{path} } @held));
  return if grep { index("$path/", "$_/") == 0 || index("$_/", "$path/") == 0 } @its;
  # Whoever it belongs to: no folder is made where one is, and nothing deleted where nothing is.
  my ($number, $is_there) = (unpack('x16 l', $request), scalar lstat $path);
  my @normal = !$is_there ? ('unlink', 'unlinkat', 'rmdir') : -d _ ? ('mkdir', 'mkdirat') : ();
  return if grep { $number == ($n{$_} // -1) } @normal;
  $told_taken{$name} = 1;
  $name =~ s/([\\\n])/$1 eq "\n" ? '\\n' : '\\\\'/ge;
  open my $out, '>>', $taken or return;
  print $out "$name\n";
}

# Gives a folder or a pipe from the store its name. 17 if there is one of that name, and nothing if there is nothing to take.
sub take {
  my ($kind, $mode, $f, $name, $dir) = @_;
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
  # One that is closed for writing can't be moved to another folder, so it is deleted.
  return unless $mode & 0200;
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

# Opens what a path of the command leads to, only to refer to it.
sub refer {
  my ($folder, $at, $flags, $path) = @_;
  $path //= path_at($at);
  return if !defined $path || $path eq '' || $path =~ /$elsewhere/o && index($path, '/../') < 0;
  $path = as_seen($folder, $path);
  my $open = syscall($n{openat}, -100, $path, 0x280000 | $flags & $n{nofollow}, 0);
  return if $open < 0;
  push @opened, $open;
  return $open;
}
# The folder that something open lies directly in, if it is one to look after and the command may use it, with its name there.
sub place_of_open {
  my ($open, $changes) = @_;
  my $real = readlink("/proc/self/fd/$open") // return;
  my $cut = rindex $real, '/';
  my $above = substr $real, 0, $cut;
  my $f = $folder_at{$above} || adopt($above, $changes && $real) or return;
  my $name = substr $real, $cut + 1;
  # Everything in some of them can be read anyway.
  return if $f->{never}{$name} || !$changes && !$f->{unread} && !$f->{own} || $changes && is_only_its_own($f, $name);
  # A deleted one has another path than the one it had.
  my $dir = "/proc/self/fd/$f->{open}";
  my $is = id_of($open) // return;
  return if $is ne (id_of("$dir/$name") // '');
  return ($f, $name, $dir) if is_own($f, $name, $dir);
  tell_taken($f, $name) if $changes;
  return;
}

# What the command has made there has no rights of its own, and neither has what another one has made since it began. And
# Landlock can only let a folder be listed together with all that lies in it. So one that holds something closed is opened
# here, and also the ones above it: Bun wants to see all of them.
sub open_here {
  my ($id, $folder, $at, $flags) = @_;
  my $text = path_at($at) // return;
  my ($path, $sandbox) = (scalar lock_at($folder, $text));
  if (!defined $path) {
    # As long as nothing has come, only the folders are left.
    return unless $has_new || @terminals || $flags & (3 | $n{directory}) || $text =~ $folder_name || $has_worktrees && $text =~ m{/\.git\z};
    my $which = refer($folder, $at, $flags, $text) // return;
    $path = "/proc/self/fd/$which";
    my @s = stat $path or return;
    if (-d _) {
      my $id = "$s[0] $s[1]";
      return if $flags & 0103;
      if (defined $above{$id}) { $path = $above{$id} if $above{$id} ne '' }
      else {
        my $f = $known{$id} || adopt(readlink($path) // '');
        return unless $f && ($f->{unread} || $f->{own});
      }
    } elsif (-c _) { $path = terminal($which, @s) // return }
    elsif (!-f _) { return }
    elsif ($flags & 3 && (readlink($path) // '') =~ $of_process) { my $who = $1; return unless is_its_process($who); $sandbox = above_sandbox_of($who) }
    elsif (defined(my $copy = settings_at($which, $flags & 3))) { $path = $copy }
    elsif ($has_worktrees && !($flags & 3) && is_of_worktree(readlink($path) // '')) {}
    else { return unless () = place_of_open($which, $flags & 3) }
  }
  my $how = $flags & ~($n{nofollow} | 0100) | 0x80100;
  my $open = defined $sandbox ? open_in_sandbox($sandbox, $path, $how) : syscall($n{openat}, -100, $path, $how, 0);
  return $! + 0 if $open < 0;
  note_terminal($path, $open) if $path =~ m{/ptmx\z};
  my $value = hand_over($id, $open, $flags);
  return defined $value ? (0, $value) : ();
}
# Whether this is the .git of a worktree of the repository, which only says where its folder in there is. Landlock lets the
# command see that the file is there. When Git can't read it, git worktree repair takes it for broken and gives up.
sub is_of_worktree {
  my ($path) = @_;
  return 0 unless $path =~ m{/\.git\z};
  read_trees();
  my ($to) = (small_text($path) // '') =~ /\Agitdir: ([^\n]+)\n?\z/ or return 0;
  $to = $path =~ s{[^/]*\z}{$to}r if ord $to != 47;
  my $open = syscall($n{openat}, -100, $to, 0x280000, 0);
  return 0 if $open < 0;
  push @opened, $open;
  my ($above, $id) = readlink("/proc/self/fd/$open") =~ m{\A(.*)/([^/]+)\z}s or return 0;
  my $f = $folder_at{$above} || $above =~ m{/modules/.*/worktrees\z}s && adopt($above, $above);
  return $f && defined $f->{trees} && (whole_path($f, $id, small_text("$above/$id/gitdir") // '') // '') eq $path;
}
# The command can make terminals, as tmux does. It gets no rights to all that there are, so its own ones are opened here.
sub terminal {
  my ($open, @s) = @_;
  my $path = "/proc/self/fd/$open";
  return readlink $path if $s[6] == 0x502;
  my @own = grep { my @t = stat "/proc/self/fd/$_"; $t[0] == $s[0] && $t[1] == $s[1] } living_terminals();
  return @own ? "/proc/self/fd/$own[0]" : undef;
}
# When one has ended, the next one of another program gets its number.
sub living_terminals {
  my (@living, @gone);
  push @{(readlink("/proc/self/fd/$_") // '') =~ / \(deleted\)\z/ ? \@gone : \@living}, $_ for @terminals;
  syscall($n{close}, $_) for @gone;
  return @terminals = @living;
}
sub note_terminal {
  my ($path, $open) = @_;
  my $number = pack 'l', -1;
  return if syscall($n{ioctl}, $open, 0x80045430, $number) != 0;
  $path =~ s{(?:pts/)?ptmx\z}{'pts/' . unpack 'l', $number}e;
  my $other = syscall($n{openat}, -100, $path, 0x280000 | $n{nofollow}, 0);
  living_terminals();
  push @terminals, $other if $other >= 0;
}

sub make_file {
  my ($id, $folder, $at, $flags, $mode) = @_;
  return if $flags & 010000000;
  if ($flags & 020000000) {
    # A file without a name can't be made here. Told that the disk can't do that, programs make one with a name.
    my $path = path_at($at);
    my ($f) = defined $path ? place_in($folder, "$path/name") : ();
    return $f ? 95 : undef;
  }
  for ($flags & 0100 ? 1 .. 5 : ()) {
    my ($f, $name, $dir, $is_closed) = place_of($folder, $at) or last;
    last if $is_closed && $f->{copy} && $name eq 'config' && !($flags & 0200);
    return defined $f->{tree} ? open_in_tree($id, $f, $name, $flags) : () if $is_closed;
    return if defined $f->{trees} || is_only_its_own($f, $name);
    # From now on others can't change what the program reads, so it has to begin with what is there now.
    if ($f->{is_copy}) { use_copy($f); follow_others($f) }
    my $path = "$dir/$name";
    # GoodVibes has the lock itself for a moment, but no longer once it has answered.
    ask($f->{path} =~ s{[^/]+\z}{${QUESTIONS}}r, $f->{path}) if $f->{is_copy} && $name eq 'config.lock' && ((lstat $path)[7] // 2) < 2;
    if ($flags & 0200 ? is_there($f, $name, $dir) : lstat $path) { return 17 if $flags & 0200; last }
    my $was = umask umask_of();
    my $open = syscall($n{openat}, -100, $path, $flags | 0200 | $n{nofollow} | 0x80000, ($mode || 0) + 0);
    my $error = $open < 0 ? $! + 0 : 0;
    umask $was;
    next if $error == 17;
    return $error if $error;
    claim($f, $name, id_of($open)) if $f->{own};
    if ($f->{is_copy} && $name eq 'config.lock') { let_go($f); $f->{locked_by} = $asker }
    my $value = hand_over($id, $open, $flags);
    return (0, $value) if defined $value;
    # The program has ended meanwhile, or asks again. Its lock would stay for good.
    unlink $path;
    return;
  }
  return $flags & 0200 ? () : open_here($id, $folder, $at, $flags);
}

sub shorten {
  my ($at, $length) = @_;
  my $text = path_at($at) // return;
  my $path = lock_at(0xffffff9c, $text);
  if (!defined $path) {
    my $open = refer(0xffffff9c, $at, 0, $text) // return;
    $path = "/proc/self/fd/$open";
    stat $path;
    return unless -f _;
    $path = settings_at($open, 1) // (place_of_open($open, 1) ? $path : return);
  }
  return syscall($n{truncate}, $path, $length + 0) == 0 ? 0 : $! + 0;
}

# The kernel asks the file itself whether it may be started. So a program that the command has made is replaced with the
# same one in a file from the store.
sub start_program {
  my ($folder, $at, $flags) = @_;
  save_settings() if %written;
  return unless $has_new;
  my $open = refer($folder, $at, $flags & 0x100 ? $n{nofollow} : 0) // return;
  my ($f, $name, $dir) = place_of_open($open, 1) or return;
  my $about = about($open) // return;
  my ($links, $mode, $second, $part) = unpack 'x16 L x8 S x66 q L', $about;
  return if ($mode & 0170000) != 0100000 || !($mode & 0111) || $links != 1;
  # What was there when the command started has its rights. Something older that was put there since has changed too.
  return if $given{id_of($open) // ''} || !is_new("0.$second.$part");
  my $path = "/proc/self/fd/$open";
  $open = syscall($n{openat}, -100, $path, 0x80000, 0);
  return if $open < 0;
  push @opened, $open;
  # As long as somebody writes to it, it can't be started either.
  return if syscall($n{fcntl}, $open, 1024, 0) != 0 && $! == 11;
  syscall($n{fcntl}, $open, 1024, 2);
  my $disk = (stat $dir)[0];
  for my $pool (grep { defined $_->{disk} && $_->{disk} == $disk } @pools) {
    while (@{$pool->{f}} || look_again($pool, 'f') || take_back($pool)) {
      my $was = shift @{$pool->{f}};
      my $next = "$pool->{path}/t$$";
      # Another command of the session may have taken it.
      rename "$pool->{path}/$was", $next or next;
      my ($id) = id_of($next);
      if (!copy($open, $next, $about) && claim($f, $name, $id) && !rename_with($next, "$dir/$name", 0)) {
        $given{$id} = [$pool, $was, $f, $name];
        return;
      }
      unlink $next;
      last;
    }
  }
  return;
}
# All that the kernel says about something open.
sub about {
  my $all = "\0" x 256;
  return syscall($n{statx}, $_[0], $itself, 0x1000, 0x7ff, $all) == 0 ? $all : undef;
}
# Puts what is in a file into another one, with its rights, its group, and when it was read and changed.
sub copy {
  my ($from, $path, $about) = @_;
  my $to = syscall($n{openat}, -100, $path, 0x80041 | $n{nofollow}, 0600);
  return $! + 0 if $to < 0;
  my ($at, $got) = (pack 'q', 0);
  1 while ($got = syscall($n{copy_file_range}, $from, $at, $to, 0, 1 << 30, 0)) > 0;
  my $error = $got < 0 ? $! + 0 : 0;
  my ($group, $mode) = unpack 'x24 L S', $about;
  chown -1, $group, $path;
  chmod $mode & 07777, $path;
  # Seconds and their parts.
  my $times = pack 'q4', map { unpack "x$_ q L", $about } 64, 112;
  syscall($n{utimensat}, $to, 0, $times, 0);
  syscall($n{close}, $to);
  return $error;
}
# When there is nothing left in the store: a program that isn't running gets a file of its own again.
sub take_back {
  my ($pool) = @_;
  for my $id (keys %given) {
    my ($from, undef, $f, $name) = @{$given{$id}};
    next if $from != $pool || !$f;
    my ($path, $next) = ("/proc/self/fd/$f->{open}/$name", "$pool->{path}/t$$");
    next if (id_of($path) // '') ne $id;
    my $open = syscall($n{openat}, -100, $path, 0x80000 | $n{nofollow}, 0);
    next if $open < 0;
    # Refused if it is open anywhere else.
    my $error = syscall($n{fcntl}, $open, 1024, 1) != 0 || copy($open, $next, about($open));
    syscall($n{close}, $open);
    if (!$error && claim($f, $name, id_of($next)) && (my $aside = put_aside($path))) {
      $error = rename_with($next, $path, 0);
      after($error, @$aside);
      return 1 if !$error && look_again($pool, 'f');
    }
    unlink $next;
  }
  return 0;
}

sub make_folder {
  my ($folder, $at, $mode) = @_;
  my ($f, $name, $dir, $is_closed) = place_of($folder, $at) or return;
  return if ($is_closed || 0) == 1;
  if ($f->{in_trees}) { read_trees(); return make_tree($f, $name, $mode) if defined $f->{trees}; return 1 if is_shut($f) }
  my ($path, $umask, $error, $next) = ("$dir/$name", umask_of());
  return 17 if is_there($f, $name, $dir);
  if ($is_closed) { ($next) = grep { $_->{path} eq "$f->{path}/$name" } @held; return unless $next }
  # The ones in the store have the right to links.
  elsif ((git_place($dir, $name) // '') !~ /$without_links/) { $error = take('d', $mode & 07777 & ~$umask, $f, $name, $dir) }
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
  look_after($open, $next || { never => {}, unread => $f->{unread} || $f->{own}, new => 1 });
  return 0;
}

sub remove {
  my ($folder, $at, $flags) = @_;
  my ($f, $name, $dir, $is_closed) = place_of($folder, $at) or return;
  return if $is_closed && !defined $f->{tree};
  my $is_own = is_own($f, $name, $dir);
  return 2 unless defined $is_own;
  if (!$is_own) { tell_taken($f, $name); return }
  my $path = "$dir/$name";
  my @s = lstat $path;
  my $error;
  if ($f->{in_trees}) { read_trees(); $error = remove_in_tree($f, $name, $flags & 0x200) }
  if ($error) { return $error }
  elsif (defined $error) { return 0 if $is_closed || !($flags & 0x200) }
  elsif ($flags & 0x200) {
    my $error = remove_folder($path);
    return $error if defined $error;
    rmdir $path or return $! + 0;
  } else {
    my $aside = put_aside($path);
    my $error = unlink($path) ? 0 : $! + 0;
    after($error, @{$aside || []});
    # Some programs write to the settings themselves, and have this file only for as long as that takes.
    save_settings() if $f->{is_copy} && %written;
    return $error;
  }
  my $gone = @s ? delete $known{"$s[0] $s[1]"} : undef;
  if ($gone) { look_where(); syscall($n{close}, $gone->{open}) }
  return 0;
}

sub move {
  my ($folder, $at, $to_folder, $to_at, $flags) = @_;
  my ($f, $from, $dir, $is_closed) = place_of($folder, $at);
  my ($g, $to, $to_dir, $is_closed_to) = place_of($to_folder, $to_at);
  if ($is_closed_to && $g->{copy} && $to eq 'config' && !$flags) { ($g, $to_dir) = copy_of($g); $is_closed_to = 0 }
  if ($f && $f->{in_trees} || $g && $g->{in_trees}) {
    read_trees();
    my $error = $f && $g && $f == $g ? move_in_tree($f, $from, $to, $flags) : grep({ $_ && $_->{in_trees} && is_shut($_) } $f, $g) ? 1 : undef;
    return $error if defined $error;
  }
  return if $is_closed || $is_closed_to || !$f && !$g;
  if (!$f || !$g) {
    # The rights of a folder stay behind when something leaves it. A file is opened here then, but another folder can't be
    # looked after with all that is in it. Told that it is another disk, programs copy.
    return 18 if $flags & 2;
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
  tell_taken($g, $to) if defined $is_own_to && !$is_own_to;
  return if !$is_own || defined $is_own_to && !$is_own_to;
  return if stays($dir, $from, $to_dir, $to) || $flags & 2 && stays($to_dir, $to, $dir, $from);
  my ($path, $path_to) = ("$dir/$from", "$to_dir/$to");
  if ($g->{is_copy}) { lstat $path; return unless -f _ }
  claim($g, $to, id_of($path)) or return 5 if $g->{own};
  claim($f, $from, id_of($path_to)) or return 5 if $f->{own} && $flags & 2 && $is_own_to;
  my $aside = $is_own_to && !$flags ? put_aside($path_to) : undef;
  my $error = $g->{is_copy} && !$flags ? rename_to_copy($path, $path_to) : rename_with($path, $path_to, $flags & 0xffffffff);
  after($error, @{$aside || []});
  if ($g->{is_copy} && $to eq 'config' && !$error) { $written{$g->{path}} = $g; save_settings() }
  look_where() if !$error && -d $path_to;
  return $error;
}

# Everything is done in the folders themselves here.
sub open_project { return 0 }
sub act_more {
  my ($number, @given) = @_;
  my $here = 0xffffff9c;
  my $is_older = !(unpack('x20 L', $request) & 0x80000000);
  my $error = about_access($number, $is_older, @given);
  return $error if defined $error;
  if ($is_older) {
    # A 32-bit program, which has other numbers. It can also put what it gives for a socket behind the second one.
    if ($number == 102) { my $all = memory($given[1], 12) // return 14; @given = unpack 'L3', $all }
    elsif ($number != $n{old_connect}) { return about_signal($number, 1, @given) }
    return connect_socket(@given);
  }
  return make_link(@given) if $number == $n{linkat};
  return make_link($here, $given[0], $here, $given[1], 0) if defined $n{link} && $number == $n{link};
  return make_pointer(@given) if $number == $n{symlinkat};
  return make_pointer($given[0], $here, $given[1]) if defined $n{symlink} && $number == $n{symlink};
  return make_node(@given) if $number == $n{mknodat};
  return make_node($here, @given) if defined $n{mknod} && $number == $n{mknod};
  return name_socket(@given) if $number == $n{bind};
  return connect_socket(@given) if $number == $n{connect};
  return start_program($here, $given[0], 0) if $number == $n{execve};
  return start_program($given[0], $given[1], $given[4]) if $number == $n{execveat};
  return shorten(@given) if $number == $n{truncate};
  return about_signal($number, 0, @given);
}
${PERL_SIGNALS_WHEN_NEEDED}${PERL_PROCESS_FILES}
${PERL_ACCESS_WHEN_NEEDED}
# Where a name in a folder lies in a Git folder.
sub git_place { my ($dir, $name) = @_; return @gits ? in_git((readlink($dir) // '') . "/$name") : undef }
# Whether Git would write through a link of this name. All that it has directly in its folder are files.
sub takes_no_link { my $place = git_place(@_) // return 0; return $place =~ /$without_links/ || $place !~ m{\A/[^/]+/}s }
# Whether something can't be renamed: a link that would come there, or a folder that could bring one along.
sub stays {
  my ($dir, $from, $to_dir, $to) = @_;
  return 0 if !@gits || !lstat "$dir/$from";
  return takes_no_link($to_dir, $to) if -l _;
  return -d _ && 1 == grep { (git_place(@$_) // '') =~ /$without_links/ } [$dir, $from], [$to_dir, $to];
}
# In a worktree that belongs to another session, there is nothing but files to be made.
sub no_more_there { my ($f) = @_; return 0 unless $f->{in_trees}; read_trees(); return is_shut($f) }

sub make_link {
  my ($folder, $at, $to_folder, $to_at, $flags) = @_;
  my ($f, $from, $dir, $is_closed) = place_of($folder, $at);
  my ($g, $to, $to_dir, $is_closed_to) = place_of($to_folder, $to_at);
  return if $is_closed || $is_closed_to || !$f && !$g || $g && no_more_there($g);
  return 18 unless $f && $g;
  my ($path, $path_to) = ("$dir/$from", "$to_dir/$to");
  my $is_own = is_own($f, $from, $dir);
  return 2 unless defined $is_own;
  return if !$is_own || -l $path && ($flags & 0x400 || takes_no_link($to_dir, $to));
  return 17 if is_there($g, $to, $to_dir);
  claim($g, $to, id_of($path)) or return 5;
  return link($path, $path_to) ? 0 : $! + 0;
}

sub make_pointer {
  my ($text_at, $folder, $at) = @_;
  my ($f, $name, $dir) = allowed($folder, $at) or return;
  my $text = path_at($text_at);
  return if !defined $text || no_more_there($f);
  return 17 if is_there($f, $name, $dir);
  return if takes_no_link($dir, $name);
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
  return if no_more_there($f);
  my $path = "$dir/$name";
  return 17 if is_there($f, $name, $dir);
  $mode &= 07777 & ~umask_of();
  my $error = $letter eq 'p' ? take($letter, $mode, $f, $name, $dir) : undef;
  return $error if defined $error;
  $error = syscall($n{mknodat}, -100, $path, $kind | $mode, 0) == 0 ? 0 : $! + 0;
  claim($f, $name, id_of($path)) if !$error && $f->{own};
  return $error;
}

# Gives a socket of the command its name.
sub name_socket {
  my ($number, $at, $length) = @_;
  $length &= 0xffffffff;
  return if $length < 2 || $length > 110;
  my $address = memory($at, $length);
  return unless defined $address && unpack('S', $address) == 1;
  my $path = unpack 'Z*', substr $address, 2;
  if ($path eq '') {
    # A name that isn't in any folder. Only the commands of the session may talk to it, so it is written down.
    my $socket = same_open($number);
    return if $socket < 0;
    return $! + 0 if syscall($n{bind}, $socket, $address, $length) != 0;
    my ($name, $size) = ("\0" x 128, pack 'L', 128);
    return 0 if syscall($n{getsockname}, $socket, $name, $size) != 0;
    my $line = (stat "/proc/self/fd/$socket")[1] . ' ' . unpack('H*', substr $name, 2, unpack('L', $size) - 2) . "\n";
    $sockets .= $line;
    if (defined $names && open my $list, '>>', "$names.sockets") { syswrite $list, $line }
    return 0;
  }
  my ($f, $name, $dir) = place_in(0xffffff9c, $path) or return;
  return if $f->{never}{$name} || no_more_there($f);
  return 98 if is_there($f, $name, $dir);
  my $seen = readlink($dir) . "/$name";
  $seen = "$dir/$name" if length $seen > 107;
  my $socket = same_open($number);
  return if $socket < 0;
  my $was = umask umask_of();
  $address = pack 'S Z*', 1, $seen;
  my $error = syscall($n{bind}, $socket, $address, length $address) == 0 ? 0 : $! + 0;
  umask $was;
  claim($f, $name, id_of("$dir/$name")) if !$error && $f->{own};
  return $error;
}
# The process that a thread is of. Not every kernel opens any but the first one.
sub open_process {
  my ($thread) = @_;
  my $process = syscall($n{pidfd_open}, $thread + 0, 0);
  if ($process < 0) {
    open my $status, '<', "/proc/$thread/status" or return -1;
    my ($who) = map { /^Tgid:\s*(\d+)/ } <$status>;
    $process = syscall($n{pidfd_open}, $who + 0, 0);
  }
  push @opened, $process if $process >= 0;
  return $process;
}
# The same socket or file that the command has open. A thread can have its own ones, and only newer kernels can tell.
sub same_open {
  my ($number) = @_;
  my $process = syscall($n{pidfd_open}, $asker, 0x80);
  if ($process >= 0) { push @opened, $process } else { $process = open_process($asker) }
  return -1 if $process < 0;
  my $open = syscall($n{pidfd_getfd}, $process, ($number & 0xffffffff) + 0, 0);
  push @opened, $open if $open >= 0;
  return $open;
}

# A socket of another program is a way out: the one of the person's session starts programs for whoever asks. Landlock has
# rights for that since its ninth version. Before that, no connection is left to the command: what it gives could be another
# address by the time the kernel looks, and another socket. So each one is made here, to exactly what was looked at.
sub connect_socket {
  my ($number, $at, $length) = @_;
  $length &= 0xffffffff;
  return $has_right ? undef : 22 if $length < 2 || $length > 128;
  # A program that nobody may look into can't have it done.
  my $address = memory($at, $length) // return $has_right ? undef : $! == 1 ? 13 : 14;
  if (unpack('S', $address) == 1) {
    (my $error, $address) = socket_at($address);
    return $has_right ? undef : $error if $error;
  } elsif ($has_right) { return }
  my $socket = same_open($number);
  return $has_right ? undef : $! == 1 ? 13 : 9 if $socket < 0;
  my ($error, $waits) = connect_once($socket, $address);
  # On its way, or too many are waiting for the other program already. The command waits, but others may ask meanwhile.
  return $error unless $waits && ($error == 115 || $error == 114 || $error == 11);
  my ($limit, $size) = ("\0" x 16, pack 'L', 16);
  syscall($n{getsockopt}, $socket, 1, 21, $limit, $size);
  my ($second, $part) = unpack 'q2', $limit;
  push @waiting, {
    who => $asker, key => $asker . substr($request, 8, 72), id => substr($request, 0, 8), socket => $socket, open => [splice @opened],
    again => $error == 11 ? $address : undef, until => $second || $part ? now() + $second + $part / 1e6 : undef,
  };
  return (0, -1);
}
# What a name for a socket leads to, if the command may use it: an error, or 0 and an address that stays the same.
sub socket_at {
  my ($address) = @_;
  my $name = substr $address, 2;
  return (0, $address) if $name eq '';
  # Programs with windows talk to the screen this way, also with bubblewrap.
  if (ord $name == 0) { return $name =~ m{\A\0/tmp/\.X11-unix/X\d+\z} || has_name($name) ? (0, $address) : 1 }
  $name =~ s/\0.*//s;
  my $path = as_seen(0xffffff9c, $name);
  my $open = syscall($n{openat}, -100, $path, 0x280000, 0);
  return $! + 0 if $open < 0;
  push @opened, $open;
  $path = "/proc/self/fd/$open";
  my $real = readlink($path) // '';
  return 13 unless defined $databases && $real =~ /\A$databases\z/ || ($has_right ? (() = place_of_open($open, 1)) : may_use($real));
  return (0, pack 'S Z*', 1, $path);
}
# Whether a socket of the session still has this name, and not one of another program by now.
sub has_name {
  my ($name) = @_;
  my ($text, $of_session, $all) = (unpack('H*', $name), $sockets, '');
  local $/;
  if (defined $names && open my $in, '<', "$names.sockets") { $of_session .= <$in> // '' }
  if (open my $in, '<', "/proc/$asker/net/unix") { $all = <$in> }
  $name =~ s/\0/@/g;
  while ($of_session =~ /^(\d+) $text$/mg) { return 1 if index($all, " $1 $name\n") >= 0 }
  return 0;
}
# Whether the command has all rights to what is at this path, or, without $changes, may read it. With 2, nobody has asked.
sub may_use {
  my ($path, $changes) = @_;
  my ($folder, $last) = $path =~ m{\A(.*)/([^/]+)\z}s or return 0;
  adopt($folder, $path) if $changes && grep { $_->{asks} && index($path, "$_->{path}/modules/") == 0 } @held;
  while ($path =~ m{\A(.*)/([^/]+)\z}s) {
    my ($above, $name) = ($1, $2);
    my @s = stat $path;
    my $kind = @s ? is_on_list(@s) : undef;
    return !$changes || $kind eq 'rw' if $kind;
    if (my $f = $folder_at{$above}) {
      return 0 if $f->{never}{$name};
      if ($f->{in_trees}) { $f = $folder_at{$folder} || adopt($folder, 0) or return 0; return !$f->{never}{$last} && !no_more_there($f) }
      return 1 if !$f->{own} || is_own($f, $name, $above);
      tell_taken($f, $name) if ($changes || 0) != 2;
      return 0;
    }
    $path = $above;
  }
  return 0;
}
sub connect_once {
  my ($socket, $address) = @_;
  my $flags = syscall($n{fcntl}, $socket, 3, 0);
  my $waits = !($flags & 04000);
  syscall($n{fcntl}, $socket, 4, $flags | 04000) if $waits;
  my $error = syscall($n{connect}, $socket, $address, length $address) == 0 ? 0 : $! + 0;
  syscall($n{fcntl}, $socket, 4, $flags) if $waits;
  return ($error, $waits);
}
# Looks after the connections that are on their way.
sub go_on {
  my @still;
  for my $it (@waiting) {
    my $is_late = defined $it->{until} && now() >= $it->{until};
    my $error = $it->{again} ? 11 : 115;
    if ($it->{again}) { ($error) = connect_once($it->{socket}, $it->{again}) }
    else {
      my ($one, $at_once, $said, $size) = (pack('l s s', $it->{socket}, 4, 0), pack('q2', 0, 0), pack('l', 0), pack 'L', 4);
      if (syscall($n{ppoll}, $one, 1, $at_once, 0, 0) > 0) { syscall($n{getsockopt}, $it->{socket}, 1, 4, $said, $size); $error = unpack 'l', $said }
    }
    if (!$is_late && ($error == 11 || $error == 115)) {
      # Perl makes what it is given here longer.
      my $is_there = ioctl $calls, 0x40082102, my $id = $it->{id};
      if ($is_there && !has_signal($it->{who})) { push @still, $it; next }
      # The kernel lets the program take its signal, and makes the call once more if the program wants that.
      $error = defined $it->{until} ? 4 : 512;
    }
    my $reply = $it->{id} . pack 'q l L', 0, -$error, 0;
    ioctl $calls, 0xC0182101, $reply or $error == 512 || $error == 4 or $untold{$it->{key}} = $error;
    syscall($n{close}, $_) for @{$it->{open}};
  }
  @waiting = @still;
}
# Whether a signal waits for this thread.
sub has_signal {
  my ($who) = @_;
  open my $in, '<', "/proc/$who/status" or return 1;
  my %all = map { /^(SigPnd|ShdPnd|SigBlk):\s*(\w+)/ ? ($1 => hex $2) : () } <$in>;
  return ($all{SigPnd} | $all{ShdPnd}) & ~$all{SigBlk};
}
# When to look at them again, at the latest. Nothing tells when the other program has taken one, or when a signal comes.
sub until_then {
  my ($least) = sort { $a <=> $b } map { ($_->{again} ? 0.02 : 0.1, defined $_->{until} ? $_->{until} - now() : ()) } @waiting;
  $least = 0 if $least < 0;
  return pack 'q2', int $least, ($least - int $least) * 1e9;
}
sub now { syscall($n{clock_gettime}, 1, $clock); my ($second, $part) = unpack 'q2', $clock; return $second + $part / 1e9 }
`;

/**
 * One line of the list. Paths are real ones: where there is a link on the way, no right is given. `cwd`: the folder that the
 * command has to be started in. `ro`, `rw`: a file or a folder with everything in it. `pipes`: a folder with pipes to write to, where
 * nothing can be made or taken away. `read`: only to read files in it. `list`: only to list it and the folders in it. `above`: a
 * folder that can be listed, but not what is in it. `instead`: which one is shown in its place. `settings`: after a Git folder that is `held`, the folder with the copy of its settings that the
 * command changes instead. `trees`: the folder that is `held` is the one with the worktrees of a repository, and this is the
 * name of the command's own, or nothing. `asks`: the Git folder that is `held` has submodules, and this is where to ask about
 * them (see `helper-questions.ts`). `project`: the one that is `held` lies in the project, so that the command can change
 * its permissions. `set`: a variable for the command. `preload`: a library that is loaded into it, after the person's. `for-bun`:
 * a folder that comes first on `PATH` if there is a Bun. `tmpdir`: where the command's temporary files go. `tmux`: a
 * folder in `/tmp` to be made, for the sockets of tmux. `databases`: a regular expression for the sockets of other programs
 * that can be connected to all the same, also when they come later. `covered`: a closed file with the person's settings for
 * Git. A program that reads it gets `cover` instead. `session`: what the ids of its session's commands begin with (see
 * "started-program.ts"). `shared`: `/tmp`, where a command has only what its session made. `memory`: the same for the folder
 * of shared memory. `launcher`: what is started takes away the rights itself.
 */
export type LandlockEntry = readonly [
  kind: 'abi' | 'databases' | 'cwd' | 'cover' | 'covered' | 'ro' | 'rw' | 'pipes' | 'read' | 'list' | 'above' | 'instead' | 'held' | 'unread' | 'project' | 'settings' | 'trees' | 'asks' | 'never' | 'later' | 'shared' | 'names' | 'taken' | 'pool' | 'brief' | 'set' | 'preload' | 'for-bun' | 'tmpdir' | 'tmux' | 'git' | 'session' | 'memory' | 'launcher',
  value: string,
];

export interface LandlockHelper {
  readonly before: readonly string[];
  /** The same for a command that only searches: it is not asked about files that are only read. */
  readonly reading: readonly string[];
  /** The same where there is no folder to look after: it is asked about sockets, signals and permissions only. */
  readonly alone: readonly string[];
  /** The same for a program of GoodVibes itself, where Landlock has rights for all sockets too: nothing is asked. */
  readonly quick?: readonly string[];
}

/** What starts a helper that is only asked about signals, for where the other one doesn't work. What it starts sets the rules. */
export type SignalHelper = readonly string[];

const SEARCHES = /^\s*(?:(?:cat|cd|cut|echo|egrep|fd|fgrep|find|grep|head|ls|nl|rg|sort(?!.*\s-(?:\w*o|-o))|tail|tr|wc)|git\s+(?:blame|diff|grep|log|ls-files|show|status))(?:\s|$)/;
const MAKES_SOMETHING = /[<>`(){}]|\s(?:-exec|-ok|-fprint|-fls|--exec|--output|--pre|-x|-X)/;

/**
 * Whether a command only searches, as far as its text tells: such a one can open many thousand files, and each time it is
 * asked takes a hundredth of a millisecond. One that makes a file all the same could only read it with the next command.
 */
export function onlySearches(argv: readonly string[]): boolean {
  const [program = '', option, text = ''] = argv;
  if (!/(?:^|\/)(?:ba|da|z)?sh$/.test(program)) return SEARCHES.test(program.slice(program.lastIndexOf('/') + 1)) && !MAKES_SOMETHING.test(argv.join(' '));
  if (option !== '-c' || argv.length !== 3 || text.includes('$(')) return false;
  const plain = text.replace(/\\.|'[^']*'|"[^"`]*"/gs, '_').replace(/\d?>\s*\/dev\/null|\d>&\d/g, ' ');
  return !MAKES_SOMETHING.test(plain) && plain.split(/\|\|?|&&?|[;\n]/).every((part) => part.trim() === '' || SEARCHES.test(part));
}

/** Linux takes no single argument of 128 KiB or more. */
const PART_BYTES = 100 * 1024;

const lineOf = ([kind, value]: LandlockEntry): string =>
  `${kind} ${/[\\\n]/.test(value) ? value.replace(/[\\\n]/g, (char) => (char === '\n' ? '\\n' : '\\\\')) : value}\n`;
/** Entries as the helper reads them, for what it asks while the command runs. */
export const landlockText = (list: readonly LandlockEntry[]): string => list.map(lineOf).join('');

/** The whole command. `isOwnProgram`: it is a Git or a search of GoodVibes itself that starts no other program. */
export function landlockArgs({ before, reading, alone, quick }: LandlockHelper, list: readonly LandlockEntry[], argv: readonly string[], isOwnProgram = false): string[] {
  const parts: string[] = [];
  let part = '';
  let size = 0;
  for (const entry of list) {
    const line = lineOf(entry);
    const length = Buffer.byteLength(line);
    if (size + length > PART_BYTES) {
      parts.push(part);
      [part, size] = ['', 0];
    }
    part += line;
    size += length;
  }
  if (part) parts.push(part);
  const isAsked = list.some(([kind]) => kind === 'held' || kind === 'shared');
  return [...(!isAsked ? (isOwnProgram && quick) || alone : onlySearches(argv) ? reading : before), String(parts.length), ...parts, ...argv];
}

/** How many processes of a helper stand above a command, one below the other. When nothing is asked, it becomes the command. */
export const processesOfHelper = ({ quick }: LandlockHelper, argv: readonly string[]): number => (quick?.every((one, i) => one === argv[i]) ? 0 : 2);

let found: LandlockHelper | null | undefined;
let foundForSignals: SignalHelper | null | undefined;

/** The two programs, each by what starts it with processes above the command, and without any. */
function programs(numbers: string): ReadonlyArray<{ readonly above: readonly string[]; readonly alone: readonly string[] }> {
  const perl = [PERL, '-e', PERL_LANDLOCK, '--', numbers];
  const bun = [process.execPath, ...LEAVING_BUN_ARGS, '-e', BUN_START, '--', BUN_LANDLOCK, numbers];
  return [
    ...(existsSync(PERL) ? [{ above: perl, alone: perl }] : []),
    { above: ['/bin/sh', '-c', SHELL_WAITS, 'sh', ...bun], alone: ['/bin/sh', '-c', SHELL_STARTS, 'sh', ...bun] },
  ];
}

/** The helper that works on this computer, or null. Tried once. */
export function detectLandlockHelper(abiVersion: number): LandlockHelper | null {
  if (found !== undefined) return found;
  found = null;
  const calls = callsForLandlock(abiVersion);
  if (!calls) return found;
  const isFree = abiVersion >= LANDLOCK_HAS_SOCKETS;
  for (const { above, alone } of programs(calls.numbers)) {
    const helper: LandlockHelper = {
      before: [...above, calls.filter], reading: [...above, calls.reading], alone: [...above, calls.sockets],
      ...(isFree ? { quick: [...alone, `!${calls.unanswered}`] } : {}),
    };
    if (works(helper, abiVersion)) return (found = helper);
  }
  return found;
}

/**
 * The one for signals. It can work where a program may not look into what it has started, as with some hardened kernels. Tried
 * once.
 */
export function detectSignalHelper(abiVersion: number): SignalHelper | null {
  if (foundForSignals !== undefined) return foundForSignals;
  foundForSignals = null;
  const calls = callsForLandlock(abiVersion);
  for (const { above } of calls ? programs(calls.numbers) : []) {
    const helper = [...above, calls?.signals ?? ''];
    try {
      // Only the helper says so of a program that the command can't reach.
      const argv = withSignalHelper(helper, { abiVersion }, ['/bin/sh', '-c', 'kill -0 "$PPID"']);
      if (runBackendSyncProbe(argv, { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0) return (foundForSignals = helper);
    } catch {
      // Not this one.
    }
  }
  return foundForSignals;
}

/** A command with this helper above it. */
export function withSignalHelper(
  helper: SignalHelper,
  { abiVersion, session, taken }: { readonly abiVersion: number; readonly session?: string | undefined; readonly taken?: string | undefined },
  argv: readonly string[],
): string[] {
  const list: readonly LandlockEntry[] = [
    ['abi', String(abiVersion)], ['launcher', ''],
    ...(session === undefined ? [] : [['session', session] as const]),
    ...(taken === undefined ? [] : [['taken', taken] as const]),
  ];
  return [...helper, '1', landlockText(list), ...argv];
}

/** Makes a file with it in a folder that holds something closed. */
function works(helper: LandlockHelper, abiVersion: number): boolean {
  let folder = '';
  try {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'gv-landlock-')));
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
    if (folder) removeTreeSync(folder);
  }
}
