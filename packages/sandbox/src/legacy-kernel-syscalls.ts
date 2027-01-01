/**
 * What the helper in Perl does before Linux 5.5 with a call of the command that is none of its business (`make_call`). It is
 * only read there, and when the first of these calls comes.
 */
export const PERL_OLDER_CALLS = String.raw`
# A call that has come here can't go on, so it is made here. This process sees other mounts than the command,
# and gets further by some paths. Where it can't be sure to end up where the asker would, one more process makes the call,
# which sees what the asker sees and has no more rights. There is one for each kind of asker, as a program in a sandbox of its
# own sees other mounts again.
sub make_call {
  my ($id, $same, $number, @given) = @_;
  my $here = 0xffffff9c;
  my ($what, $flags, @paths) = $number == $n{unlinkat} ? ('unlinkat', $given[2], @given[0, 1])
    : $number == $n{unlink} ? ('unlinkat', 0, $here, $given[0])
    : $number == $n{rmdir} ? ('unlinkat', 0x200, $here, $given[0])
    : $number == $n{renameat2} ? ('renameat2', $given[4], @given[0 .. 3])
    : $number == $n{renameat} ? ('renameat2', 0, @given[0 .. 3])
    : $number == $n{rename} ? ('renameat2', 0, $here, $given[0], $here, $given[1])
    : $number == $n{linkat} ? ('linkat', $given[4], @given[0 .. 3])
    : $number == $n{link} ? ('linkat', 0, $here, $given[0], $here, $given[1])
    : $number == $n{mkdirat} ? ('mkdirat', $given[2], @given[0, 1])
    : $number == $n{mkdir} ? ('mkdirat', $given[1], $here, $given[0]) : ();
  my $one = { id => $id, same => $same, asker => $asker, open => [], tries => 0 };
  # 38: nobody can make this one.
  return answer_call($one, 38) unless defined $what;
  my ($has, @ways) = (0);
  for my $which (1, 2) {
    my ($folder, $at) = splice @paths, 0, 2 or last;
    my ($error, $open, $path) = start_of($folder, $at);
    return answer_call($one, $error) if $error;
    push @ways, [$open, $path];
    if ($open >= 0) { push @{$one->{open}}, $open; $has |= $which }
    # Such a link of /proc itself. Only something that has no name yet can get one by it.
    return answer_call($one, 1) if $path eq '' && $what ne 'linkat';
  }
  return let_go($one) unless is_waiting();
  my $umask = $what eq 'mkdirat' ? umask_of() : 0;
  $flags &= 0xffffffff;
  my $error = make_here($what, $flags, $umask, @ways);
  return answer_call($one, $error) if defined $error;
  $one->{text} = pack 'l L3 (N/a*)2', $n{$what}, $flags, $umask, $has, map { $_->[1] } @ways, @ways < 2 ? [0, ''] : ();
  give_call($one);
}
# Returns the error, or nothing if the other process has to make it. Here, no path may lead through a link: this process may
# follow more of them. The last name is never followed.
sub make_here {
  my ($what, $flags, $umask, @ways) = @_;
  my @space = stat "/proc/$asker/ns/mnt";
  my @its_top = stat "/proc/$asker/root";
  my @users = stat "/proc/$asker/ns/user";
  return unless @space && @its_top && @users && $space[1] == (stat $space)[1] && $its_top[0] == $top[0] && $its_top[1] == $top[1] && $users[1] == own_users();
  my @at;
  for (@ways) {
    my ($open, $path) = @$_;
    my ($above, $name) = $path =~ m{\A(?:(.*[^/])?/)?([^/]+/*)\z}s or return;
    return if $name =~ m{\A\.\.?(?:/|\z)};
    if ($open < 0) { $open = open_exactly_in($view, defined $above ? substr $above, 1 : '.') }
    elsif (defined $above) { $open = open_exactly_in("/proc/self/fd/$open", $above) }
    return if $open < 0;
    push @opened, $open if $open != $_->[0];
    push @at, $open, $name;
  }
  return if $what eq 'linkat' && $flags;
  # Its mounts are the ones that count for what can't be deleted.
  syscall($n{setns}, fileno $space, 0x20000) == 0 or return;
  my $was = umask $umask;
  my $error = syscall($n{$what}, @at, $flags) == 0 ? 0 : $! + 0;
  umask $was;
  syscall($n{setns}, fileno $own_space, 0x20000) == 0 or exit 126;
  return $error;
}
# Where a path begins for the asker, open here, and the rest of it. Or the error: for a path that can't be read, is too long
# or is empty, and for a number with nothing open. What a process calls itself is another one for each.
sub start_of {
  my ($folder, $at) = @_;
  my $path = memory($at, 4096) // return 14;
  my $length = index $path, "\0";
  return $length < 0 ? 36 : 2 if $length <= 0;
  $path = substr $path, 0, $length;
  $folder = unpack 'l', pack 'L', $folder & 0xffffffff;
  my $its_own = $path =~ s{\A/+(?:proc/+(?:thread-)?self/+(cwd|root|fd/+\d+)|dev/+(fd/+\d+))(?:/+|\z)}{} ? $1 // $2 : undef;
  return (0, -1, $path) if !defined $its_own && ord $path == 47;
  my $start = "/proc/$asker/" . ($its_own // ($folder == -100 ? 'cwd' : "fd/$folder"));
  my $open = syscall($n{openat}, -100, $start, 0x280000, 0);
  return $open < 0 ? (defined $its_own ? 2 : 9) : (0, $open, $path);
}
sub give_call {
  my ($one) = @_;
  my $m = maker() or return answer_call($one, 1);
  $untold{$one->{same}} = $one;
  push @{$m->{calls}}, $one;
  send_call($m) if @{$m->{calls}} == 1;
}
sub send_call { my ($m) = @_; my $one = $m->{calls}[0] or return; send_open($m->{socket}, $one->{text}, @{$one->{open}}) }
sub let_go { my ($one) = @_; syscall($n{close}, $_) for @{$one->{open}}; delete $untold{$one->{same}} }
sub answer_call {
  my ($one, $error) = @_;
  let_go($one);
  my $reply = pack 'Q q l L', $one->{id}, 0, -$error, 0;
  ioctl $calls, 0xC0182101, $reply or $untold{$one->{same}} = $error;
}
my $own_users;
sub own_users { return $own_users //= (stat '/proc/self/ns/user')[1] }
# The process that makes the calls of the asker, and of all others that see and may do the same.
sub maker {
  my @places = map { (stat "/proc/$asker/$_")[0, 1] } 'ns/mnt', 'ns/user', 'root';
  return if @places < 6;
  my ($is_inside, $rights) = ($places[3] != own_users(), 0);
  if ($is_inside) {
    open my $status, '<', "/proc/$asker/status" or return;
    ($rights) = map { /^CapEff:\s*(\w+)/ ? hex $1 : () } <$status>;
  }
  my $key = "@places $rights";
  for (@makers) { return $_ if $_->{key} eq $key }
  my @open = map { my ($path, $how) = ("/proc/$asker/$_->[0]", $_->[1]); syscall($n{openat}, -100, $path, $how, 0) } ['ns/mnt', 0x80000], ['root', 0x280000], ['ns/user', 0x80000];
  my ($socket, $its, $number);
  $number = fork if is_waiting() && !(grep { $_ < 0 } @open) && socketpair $socket, $its, 1, 5, 0;
  be_maker($its, $rights, @open[0, 1], $is_inside ? $open[2] : ()) if defined $number && !$number;
  for (@open) { syscall($n{close}, $_) if $_ >= 0 }
  return unless $number;
  push @makers, { key => $key, socket => $socket, open => fileno $socket, number => $number, calls => [] };
  return $makers[-1];
}
# From here on, this is the other process. Nothing of what the first one has open stays, nor any of its rights.
sub be_maker {
  my ($socket, $rights, $mounts, $top, $users) = @_;
  my $path = '/proc';
  my $proc = syscall($n{openat}, -100, $path, 0x280000, 0);
  my %stays = map { $_ => 1 } fileno $socket, $mounts, $top, $users // (), $proc;
  opendir my $all, '/proc/self/fd';
  for (readdir $all) { syscall($n{close}, $_ + 0) if /\A\d+\z/ && !$stays{$_} }
  my $is_done = syscall($n{setns}, $mounts, 0x20000) == 0 && syscall($n{fchdir}, $top) == 0 && chroot '.';
  $is_done &&= syscall($n{setns}, $users, 0x10000000) == 0 if defined $users;
  $is_done && rights($rights) or syscall($n{exit_group}, 1);
  for ($mounts, $top, $users // ()) { syscall($n{close}, $_) }
  while (my ($text, @open) = receive_open($socket, 9000)) {
    my ($what, $flags, $umask, $has, $from_path, $to_path) = unpack 'l L3 (N/a*)2', $text;
    my @given = @open;
    my ($from, $to) = map { $has & $_ ? shift @given : -100 } 1, 2;
    umask $umask;
    my $result;
    if ($what == $n{unlinkat} || $what == $n{mkdirat}) { $result = syscall($what, $from, $from_path, $flags) }
    # Something that is open and has no name yet.
    elsif ($from_path eq '') { my $it = "self/fd/$from"; $result = syscall($what, $proc, $it, $to, $to_path, $flags) }
    else { $result = syscall($what, $from, $from_path, $to, $to_path, $flags) }
    my $said = pack 'l', $result == 0 ? 0 : $! + 0;
    syscall($n{write}, fileno $socket, $said, 4);
    syscall($n{close}, $_) for @open;
  }
  syscall($n{exit_group}, 0);
}
sub hear_maker {
  my ($m) = @_;
  my $said = "\0" x 4;
  if (syscall($n{read}, $m->{open}, $said, 4) == 4) {
    answer_call(shift @{$m->{calls}}, unpack 'l', $said);
    send_call($m);
    end_makers() if $waits;
    return;
  }
  # Somebody has ended it, such as the command with a signal to all it can reach.
  @makers = grep { $_ != $m } @makers;
  close $m->{socket};
  for my $one (@{$m->{calls}}) {
    if ($one->{tries}++ > 2) { answer_call($one, 1); next }
    ($asker, $request) = ($one->{asker}, pack 'Q x72', $one->{id});
    give_call($one);
  }
}
# When GoodVibes ends, this waits for everything in the sandbox to end. These never do, so they only stay while they are needed.
sub end_makers { kill 9, map { @{$_->{calls}} ? () : $_->{number} } @makers }
`;
