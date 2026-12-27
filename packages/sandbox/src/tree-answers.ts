/**
 * What the helpers of `mount-helper.ts` and `landlock-helper.ts` do in the `worktrees` of a Git folder: one folder for each
 * worktree of the repository, the session's own and all others.
 *
 * Three files in each say where Git finds what belongs to the worktree: the rest of the repository (`commondir`), the files
 * (`gitdir`), and more settings (`config.worktree`). With another text in them, Git would run what a stranger's settings
 * say as soon as the person uses that worktree, or take another worktree for left over and delete it. So they are closed,
 * and `git worktree add`, `move`, `remove`, `prune` and `repair` work all the same, whoever calls them:
 *
 * - Only folders are made directly in `worktrees`, and each one gets its `commondir` right away.
 * - What the command writes to one of the three goes to another file first (`wish`). It is taken over if it is what Git
 *   itself would write: a `gitdir` that leads to files which lead back here, and to no other worktree's, or settings that
 *   the repository has already. Otherwise it is dropped, and the person and the model are told.
 * - One of the three is deleted only together with the whole folder. Until then it is noted that it should be (`gone`).
 * - The command may not see the files of a worktree: the one of another session, for example. Git takes such a worktree for
 *   left over too, so nothing of it can be deleted.
 *
 * Every other file in there is the command's to change, as in the rest of the Git folder.
 *
 * A folder of these is marked with `in_trees`: `worktrees` itself has `trees` (the name of the session's own worktree, or
 * nothing), the folder of a worktree has `tree` (its name), and one in it has `inside` (that worktree).
 *
 * The program around it has `tree_at` (a path to such a folder that this process can use), `tree_path` (its real one),
 * `begin_tree`, `real_at` (the way to any real path), `may_change`, `make_scratch` and `tell_kept`. Perl reads this part only
 * when a command does something there (`PERL_TREES_WHEN_NEEDED`), as it would hold up the start of every command.
 */
export const PERL_TREES = String.raw`
my $closed_in_tree = { map { $_ => 1 } 'commondir', 'gitdir', 'config.worktree' };

# What is known about one of them, by its number: another one could get the same name.
sub tree_in {
  my ($f, $id) = @_;
  return if $id eq $f->{trees};
  my $path = tree_at($f) . "/$id";
  my @s = lstat $path;
  return unless @s && -d _;
  my $t = $f->{all}{$id};
  return $t if $t && $t->{number} eq "$s[0] $s[1]";
  $t = { in_trees => 1, tree => $id, above => $f, number => "$s[0] $s[1]", never => $closed_in_tree, gone => {}, wish => {} };
  begin_tree($t, $path) or return;
  push @trees, $t;
  return $f->{all}{$id} = $t;
}

# Nothing if it is longer than that.
sub small_text {
  my ($path, $most) = @_;
  my $in;
  for my $is_open (0, 1) {
    $! = 0;
    last if -f $path && sysopen $in, $path, 04000;
    return if $is_open || $! != 13 || !open_to_read($path);
  }
  my ($text, $size) = ('', -s $in || 0);
  return if $size > ($most // 1 << 20);
  1 while sysread $in, $text, $size - length $text, length $text;
  return $text;
}
# What was there before is as long as it is.
sub whole_text { return small_text($_[0], 9 ** 9 ** 9) }
# A command can take the rights on what it may read away from everybody. Then nobody could say whose worktree that is. Only
# for what has been changed since this command began.
sub open_to_read {
  my ($path) = @_;
  my $done = 0;
  for ($path =~ s{/[^/]*\z}{}r, $path) {
    my $open = syscall($n{openat}, -100, $_, 0x280000 | $n{nofollow}, 0);
    return $done if $open < 0;
    my @s = stat "/proc/self/fd/$open";
    my $more = @s ? (-d _ ? 0500 : -f _ ? 0400 : 0) & ~$s[2] : 0;
    $done += chmod(($s[2] | $more) & 07777, "/proc/self/fd/$open") if $more && $s[10] >= $^T - 1;
    syscall($n{close}, $open);
  }
  return $done;
}
# Where the files of a worktree are, as its folder says: the path of their .git.
sub place_in_text {
  my ($t, $text) = @_;
  $text //= small_text(tree_at($t) . '/gitdir') // return;
  return whole_path($t->{above}, $t->{tree}, $text);
}
sub whole_path {
  my ($f, $id, $text) = @_;
  my ($path) = $text =~ m{\A([^\n]*/\.git)\n?\z} or return;
  # Git writes it without detours. A folder on the way could be a link, and what is behind it not above it here.
  return $path =~ m{/\.{0,2}/} ? undef : $path if ord $path == 47;
  my $from = tree_path($f) . "/$id";
  while ($path =~ s{\A\.\./}{}) { $from =~ s{/[^/]*\z}{} }
  return "/$path" =~ m{/\.{0,2}/} ? undef : "$from/$path";
}
# The number of the folder that a .git is or leads to.
sub leads_to {
  my ($path) = @_;
  my $at = real_at($path) // return '';
  if (-f $at) {
    my ($to) = (small_text($at) // '') =~ /\Agitdir: ([^\n]+)\n?\z/ or return '';
    $at = real_at(ord $to == 47 ? $to : $path =~ s{[^/]*\z}{$to}r) // return '';
  }
  my @s = stat $at;
  return @s ? "$s[0] $s[1]" : '';
}
sub is_same_place {
  my ($path, $other) = @_;
  return 1 if $path eq $other;
  my $at = real_at($path) // return 0;
  my $other_at = real_at($other) // return 0;
  my @s = stat $at;
  my @o = stat $other_at;
  return @s && @o && $s[0] == $o[0] && $s[1] == $o[1];
}
# Whether its files are where it says, and the command can't change them.
sub is_of_another {
  my ($t) = @_;
  # What it says could be in its own folder.
  return 0 if $t->{made} || $t->{is_asked};
  local $t->{is_asked} = 1;
  my $path = place_in_text($t) // return 0;
  return leads_to($path) eq $t->{number} && !may_change($path);
}
sub is_kept {
  my ($t) = @_;
  is_of_another($t) or return 0;
  tell_kept(tree_path($t) . ' was not deleted: it belongs to a worktree that this command can\'t change.') unless $t->{told}++;
  return 1;
}
# Whether nothing but a file is made there. Git would take a rebase for begun by such a folder, and run what is in it.
sub is_shut { my ($f) = @_; return defined $f->{trees} || is_of_another($f->{inside} || $f) }
# Git changes two of the folders in such a worktree from another one: when a branch gets another name, for example.
sub is_closed_to { my ($t, $rest) = @_; return $rest !~ m{\A/(?:logs|refs)(?:/|\z)} && is_of_another($t) }

# Git takes one of two worktrees at the same place for left over.
sub is_taken_place {
  my ($t, $path) = @_;
  my $f = $t->{above};
  opendir my $all, tree_at($f) or return 1;
  for my $id (readdir $all) {
    next if $id eq '.' || $id eq '..' || $id eq $t->{tree};
    my $its = whole_path($f, $id, small_text(tree_at($f) . "/$id/gitdir") // next) // next;
    return 1 if is_same_place($its, $path);
  }
  return 0;
}

# The settings in a file, each with the section it stands in.
sub settings_in {
  my ($text) = @_;
  my ($section, @all) = ('');
  for (split /\n/, $text) {
    s/\A\s+|\s+\z//g;
    next if $_ eq '';
    $section = $_ if ord == 91;
    push @all, [$section, $_];
  }
  return @all;
}
# The settings of the repository and of the worktrees the command has not made.
sub settings_files {
  my ($f) = @_;
  my $trees = tree_at($f);
  opendir my $all, $trees or return;
  return "$trees/../config.worktree", map { $f->{all}{$_} && $f->{all}{$_}{made} ? () : "$trees/$_/config.worktree" } readdir $all;
}
# What the command wants to have in one of the three files, unless it is longer than everything Git could write there.
sub wished_text {
  my ($t, $name, $path) = @_;
  my $most = 0;
  if ($name eq 'config.worktree' && (-s $path || 0) > 1 << 20) {
    for (settings_files($t->{above})) { my $size = -s $_ || 0; $most = $size if $size > $most }
  }
  return small_text($path, $most + (1 << 20));
}
# Whether settings for a new worktree are among those of the repository or its other worktrees. Git takes them along. And
# it notes there that only some of the files are to be there.
sub are_known_settings {
  my ($t, $text) = @_;
  my %known;
  for my $path (settings_files($t->{above})) {
    my $its = whole_text($path) // next;
    return 1 if $its eq $text;
    $known{"$_->[0]\n$_->[1]"} = 1 for settings_in($its);
  }
  for (settings_in($text)) {
    my ($section, $line) = @$_;
    next if $line =~ /\A\[(?:core|index)\]\z/;
    return 0 if $line =~ /\\\z/;
    next if $known{"$section\n$line"} || $section =~ /\A\[(?:core|index)\]\z/ && $line =~ /\Asparse(?:checkout(?:cone)?)?\s*=\s*(?:true|false)\z/i;
    return 0;
  }
  return 1;
}

# Puts a text in the place of what is there, with one step.
sub put_in_tree {
  my ($t, $name, $text) = @_;
  my $path = tree_at($t) . "/$name";
  my $next = "$path.goodvibes";
  unlink $next;
  my $done = write_new($next, $text) && rename $next, $path;
  unlink $next if !$done;
  return $done;
}
sub write_new {
  my ($path, $text) = @_;
  sysopen my $out, $path, 0301, 0666 or return 0;
  return (syswrite($out, $text) // -1) == length $text && close $out;
}
# Takes over what the command wants to have in one of the three files, if it may.
sub take_over {
  my ($t, $name, $text) = @_;
  if ($name eq 'commondir') { return $text =~ m{\A\.\./\.\.\n?\z} }
  if ($name eq 'gitdir') {
    my $path = place_in_text($t, $text) // return 0;
    if ($t->{made}) { return 0 if is_taken_place($t, $path) }
    else {
      return 0 if leads_to($path) ne $t->{number};
      my $was = place_in_text($t);
      return 0 if defined $was && leads_to($was) eq $t->{number} && !is_same_place($path, $was);
    }
  } elsif (!are_known_settings($t, $text)) { return 0 }
  return put_in_tree($t, $name, $text);
}
sub is_written_to {
  my ($path) = @_;
  sysopen my $in, $path, 04000 or return 0;
  # A lease to read is refused as long as somebody can write.
  return $! == 11 if syscall($n{fcntl}, fileno $in, 1024, 0) != 0;
  syscall($n{fcntl}, fileno $in, 1024, 2);
  return 0;
}
# Before each thing the command does there, and every now and then. The last time, what can't be taken over is dropped.
sub settle_trees {
  my ($is_last) = @_;
  my @left;
  for my $t (splice @pending) {
    for my $name (sort keys %{$t->{wish}}) {
      my $wish = $t->{wish}{$name};
      next if !$is_last && is_written_to($wish);
      my $text = wished_text($t, $name, $wish) // '';
      my $done = $text ne '' && take_over($t, $name, $text);
      next unless $done || $is_last;
      tell_kept(tree_path($t) . "/$name was not changed: only what git worktree writes there is saved.") if !$done && -s $wish;
      delete $t->{wish}{$name};
    }
    push @left, $t if %{$t->{wish}};
  }
  push @pending, @left;
  syscall($n{close}, $_) for splice @opened;
}
sub finish_trees {
  settle_trees(1);
  for my $t (@trees) {
    my ($at, $path) = (tree_at($t), tree_path($t));
    my @s = lstat(tree_at($t->{above}) . "/$t->{tree}") or next;
    next if "$s[0] $s[1]" ne $t->{number};
    for (sort keys %{$t->{gone}}) { tell_kept("$path/$_ is still there: it is only deleted together with its folder.") if lstat "$at/$_" }
    next unless $t->{made} && defined(my $text = whole_text("$at/config.worktree"));
    # Where another worktree has its files is no setting for this one. Git leaves that out as well.
    my ($section, $rest) = ('', '');
    for (split /(?<=\n)/, $text) { $section = $_ if /\A\s*\[/; $rest .= $_ unless $section =~ /\A\s*\[core\]/i && /\A\s*(?:\[core\]\s*)?(?:bare|worktree)\s*(?:=|\n)/i }
    put_in_tree($t, 'config.worktree', $rest) if $rest ne $text;
  }
}

sub make_tree {
  my ($f, $id, $mode) = @_;
  my $path = tree_at($f) . "/$id";
  my $was = umask umask_of();
  my $made = mkdir $path, $mode & 07777;
  my $error = $made ? 0 : $! + 0;
  # Another command can put a link in its place right away.
  my $open = $made ? open_exactly_in(tree_at($f), $id) : -1;
  if ($made && ($open < 0 || !write_new("/proc/self/fd/$open/commondir", "../..\n"))) {
    $error = $! + 0;
    unlink "/proc/self/fd/$open/commondir" if $open >= 0;
    rmdir $path;
  }
  syscall($n{close}, $open) if $open >= 0;
  umask $was;
  return $error if $error;
  my $t = tree_in($f, $id);
  $t->{made} = 1 if $t;
  return 0;
}

# These three return nothing if the name is like any other.
sub remove_in_tree {
  my ($f, $name, $is_folder) = @_;
  if (defined $f->{trees}) {
    return 1 if $name eq $f->{trees};
    my $path = tree_at($f) . "/$name";
    my $t = tree_in($f, $name);
    if (!$t) { lstat $path or return 2; return 20 if $is_folder; return unlink($path) ? 0 : $! + 0 }
    return 21 unless $is_folder;
    return 1 if is_kept($t);
    opendir my $all, tree_at($t) or return $! + 0;
    my @names = grep { $_ ne '.' && $_ ne '..' } readdir $all;
    return 39 if grep { !$t->{gone}{$_} } @names;
    unlink tree_at($t) . "/$_" for @names;
    return rmdir($path) ? 0 : $! + 0;
  }
  my $t = $f->{inside} || $f;
  return 1 if !($name =~ /\.lock\z/ || $name eq 'locked') && is_kept($t);
  return unless $f->{never}{$name};
  lstat(tree_at($f) . "/$name") or return 2;
  return 20 if $is_folder;
  return 2 if $f->{gone}{$name}++;
  return 0;
}
sub move_in_tree {
  my ($f, $from, $to, $flags) = @_;
  my $path = tree_at($f) . "/$from";
  my $is_there = lstat $path;
  return 1 if defined $f->{trees} || $f->{never}{$from}
    || ($from !~ /\.lock\z/ || $is_there && !-f _ || !defined $f->{inside} && $to ne 'HEAD') && is_kept($f->{inside} || $f);
  return unless $f->{never}{$to};
  lstat $path or return 2;
  return 1 if !-f _ || $flags || !may_wish($f, $to);
  my $text = wished_text($f, $to, $path) // return 1;
  take_over($f, $to, $text) or return 1;
  delete $f->{gone}{$to};
  unlink $path;
  return 0;
}
sub may_wish { my ($t, $name) = @_; return $t->{made} || $name eq 'gitdir' && !is_of_another($t) }
sub open_in_tree {
  my ($id, $t, $name, $flags) = @_;
  return unless $flags & 3 && may_wish($t, $name);
  my $path = tree_at($t) . "/$name";
  my $is_there = $t->{made} ? $t->{asked}{$name} : lstat $path;
  return 17 if $is_there && $flags & 0200;
  return 2 if !$is_there && !($flags & 0100);
  $t->{asked}{$name} = 1;
  $t->{wish}{$name} //= make_scratch($t, $name, whole_text($path) // '') // return 5;
  my $scratch = $t->{wish}{$name};
  my $open = syscall($n{openat}, -100, $scratch, $flags & ~(0300 | $n{nofollow}) | 0x80000, 0);
  return $! + 0 if $open < 0;
  delete $t->{gone}{$name};
  push @pending, $t unless grep { $_ == $t } @pending;
  my $value = hand_over($id, $open, $flags);
  return defined $value ? (0, $value) : ();
}
`;

export const PERL_TREES_WHEN_NEEDED = String.raw`
my $has_trees;
sub read_trees {
  return if $has_trees++;
  # What it uses has to be named here.
  my @in_use = (\%n, \@opened);
  eval <<'END_OF_TREES' . '; 1' or print STDERR $@;
${PERL_TREES}
END_OF_TREES
}
# Whether this is a file directly in the folder of a worktree that the command can't change. From another worktree, Git writes to
# none that is there, and makes only locks, or a file that says why the worktree stays.
sub is_only_its_own {
  my ($f, $name) = @_;
  return 0 if !$f->{in_trees} || defined $f->{trees} || defined $f->{inside} || $name =~ /(?:\.lock|\Alocked)\z/;
  read_trees();
  return is_of_another($f);
}
`;

/** The same for the helpers in JavaScript, sub by sub. */
export const BUN_TREES = String.raw`
const closedInTree = new Map([["commondir", true], ["gitdir", true], ["config.worktree", true]]);
const [trees, pending] = [[], new Set()];

const treeIn = (f, id) => {
  if (id === f.trees) return null;
  const path = treeAt(f) + "/" + id;
  const s = lstat(path);
  if (!s?.isFolder) return null;
  f.all ??= new Map();
  const known = f.all.get(id);
  if (known?.key === folderKey(s)) return known;
  const t = { inTrees: true, tree: id, above: f, key: folderKey(s), never: closedInTree, gone: new Set(), wish: new Map(), asked: new Set() };
  if (!beginTree(t, path)) return null;
  trees.push(t);
  f.all.set(id, t);
  return t;
};

const smallText = (path, most = 1 << 20, isOpen = false) => {
  error = 0;
  const s = stat(path);
  const text = s?.isFile && s.size <= most ? readText(path) : null;
  return text === null && error === 13 && !isOpen && openToRead(path) ? smallText(path, most, true) : text;
};
const wholeText = (path) => smallText(path, Infinity);
// A command can take the rights on what it may read away from everybody. Then nobody could say whose worktree that is. Only
// for what has been changed since this command began.
const helperBegan = Math.floor(Date.now() / 1000);
const openToRead = (path) => {
  let isDone = false;
  for (const at of [path.slice(0, path.lastIndexOf("/")), path]) {
    const open = call("openat", -100, at, 0x280000 | n.nofollow, 0);
    if (open < 0) break;
    const s = stat("/proc/self/fd/" + open);
    const more = (s?.isFolder ? 0o500 : s?.isFile ? 0o400 : 0) & ~(s?.permissions ?? 0);
    if (more && s.touched >= helperBegan - 1) isDone = does("chmod", "/proc/self/fd/" + open, s.permissions | more) || isDone;
    call("close", open);
  }
  return isDone;
};
const placeInText = (t, text = smallText(treeAt(t) + "/gitdir")) => wholePath(t.above, t.tree, text);
const wholePath = (f, id, text) => {
  let path = /^([^\n]*\/\.git)\n?$/.exec(text ?? "")?.[1];
  if (path === undefined) return null;
  // Git writes it without detours. A folder on the way could be a link, and what is behind it not above it here.
  if (path.startsWith("/")) return /\/\.{0,2}\//.test(path) ? null : path;
  let from = treePath(f) + "/" + id;
  for (; path.startsWith("../"); path = path.slice(3)) from = from.replace(/\/[^/]*$/, "");
  return /\/\.{0,2}\//.test("/" + path) ? null : from + "/" + path;
};
const leadsTo = (path) => {
  let at = realAt(path);
  if (at !== null && stat(at)?.isFile) {
    const to = /^gitdir: ([^\n]+)\n?$/.exec(smallText(at) ?? "")?.[1];
    at = to === undefined ? null : realAt(to.startsWith("/") ? to : path.slice(0, path.lastIndexOf("/") + 1) + to);
  }
  const s = at === null ? null : stat(at);
  return s ? folderKey(s) : "";
};
const isSamePlace = (path, other) => {
  if (path === other) return true;
  const [at, otherAt] = [realAt(path), realAt(other)];
  const [s, o] = [at && stat(at), otherAt && stat(otherAt)];
  return Boolean(s && o && isSame(s, o));
};
const isOfAnother = (t) => {
  // What it says could be in its own folder.
  if (t.made || t.isAsked) return false;
  t.isAsked = true;
  try {
    const path = placeInText(t);
    return path !== null && leadsTo(path) === t.key && !mayChange(path);
  } finally {
    t.isAsked = false;
  }
};
const isKept = (t) => {
  if (!isOfAnother(t)) return false;
  if (!t.isTold) tellKept(treePath(t) + " was not deleted: it belongs to a worktree that this command can't change.");
  t.isTold = true;
  return true;
};
// Whether nothing but a file is made there. Git would take a rebase for begun by such a folder, and run what is in it.
const isShut = (f) => f.trees !== undefined || isOfAnother(f.inside ?? f);
// Whether this is a file directly in the folder of a worktree that the command can't change. From another worktree, Git writes to
// none that is there, and makes only locks, or a file that says why the worktree stays.
const isOnlyItsOwn = (f, name) => Boolean(f.inTrees) && f.trees === undefined && !f.inside && !(name.endsWith(".lock") || name === "locked") && isOfAnother(f);
// Git changes two of the folders in such a worktree from another one: when a branch gets another name, for example.
const isClosedTo = (t, rest) => !/^\/(?:logs|refs)(?:\/|$)/.test(rest) && isOfAnother(t);
const isTakenPlace = (t, path) => namesIn(treeAt(t.above)).some((id) => {
  if (id === t.tree) return false;
  const its = wholePath(t.above, id, smallText(treeAt(t.above) + "/" + id + "/gitdir"));
  return its !== null && isSamePlace(its, path);
});

const settingsIn = (text) => {
  let section = "";
  return text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
    if (line.startsWith("[")) section = line;
    return [section, line];
  });
};
const settingsFiles = (f) => {
  const at = treeAt(f);
  return [at + "/../config.worktree", ...namesIn(at).filter((id) => !f.all.get(id)?.made).map((id) => at + "/" + id + "/config.worktree")];
};
const wishedText = (t, name, path) => {
  const isLong = name === "config.worktree" && (stat(path)?.size ?? 0) > 1 << 20;
  return smallText(path, (1 << 20) + (isLong ? Math.max(...settingsFiles(t.above).map((file) => stat(file)?.size ?? 0)) : 0));
};
const areKnownSettings = (t, text) => {
  const known = new Set();
  for (const path of settingsFiles(t.above)) {
    const its = wholeText(path);
    if (its === null) continue;
    if (its === text) return true;
    for (const [section, line] of settingsIn(its)) known.add(section + "\n" + line);
  }
  const isPlain = /^\[(?:core|index)\]$/;
  return settingsIn(text).every(([section, line]) => isPlain.test(line)
    || (!line.endsWith("\\") && (known.has(section + "\n" + line) || (isPlain.test(section) && /^sparse(?:checkout(?:cone)?)?\s*=\s*(?:true|false)$/i.test(line)))));
};

const putInTree = (t, name, text) => {
  const path = treeAt(t) + "/" + name;
  const next = path + ".goodvibes";
  call("unlink", next);
  const open = call("open", next, 0o301, 0o666);
  if (open < 0) return false;
  const all = Buffer.from(text, "latin1");
  const isWritten = !all.length || call("write", open, all, all.length) === all.length;
  const isDone = does("close", open) && isWritten && does("rename", next, path);
  if (!isDone) call("unlink", next);
  return isDone;
};
const takeOver = (t, name, text) => {
  if (name === "commondir") return /^\.\.\/\.\.\n?$/.test(text);
  if (name === "gitdir") {
    const path = placeInText(t, text);
    if (path === null) return false;
    if (t.made) { if (isTakenPlace(t, path)) return false; }
    else {
      if (leadsTo(path) !== t.key) return false;
      const was = placeInText(t);
      if (was !== null && leadsTo(was) === t.key && !isSamePlace(path, was)) return false;
    }
  } else if (!areKnownSettings(t, text)) return false;
  return putInTree(t, name, text);
};
const isWrittenTo = (path) => {
  const open = call("open", path, 0x80800, 0);
  if (open < 0) return false;
  // A lease to read is refused as long as somebody can write.
  const isRefused = !does("fcntl", open, 1024, 0) && error === 11;
  call("fcntl", open, 1024, 2);
  call("close", open);
  return isRefused;
};
const settleTrees = (isLast = false) => {
  for (const t of [...pending]) {
    for (const [name, wish] of [...t.wish]) {
      if (!isLast && isWrittenTo(wish)) continue;
      const text = wishedText(t, name, wish) ?? "";
      const isDone = text !== "" && takeOver(t, name, text);
      if (!isDone && !isLast) continue;
      if (!isDone && stat(wish)?.size) tellKept(treePath(t) + "/" + name + " was not changed: only what git worktree writes there is saved.");
      t.wish.delete(name);
    }
    if (!t.wish.size) pending.delete(t);
  }
  closeOpened();
};
const finishTrees = () => {
  settleTrees(true);
  for (const t of trees) {
    const [at, path] = [treeAt(t), treePath(t)];
    const s = lstat(treeAt(t.above) + "/" + t.tree);
    if (!s || folderKey(s) !== t.key) continue;
    for (const name of t.gone) if (lstat(at + "/" + name)) tellKept(path + "/" + name + " is still there: it is only deleted together with its folder.");
    const text = t.made ? wholeText(at + "/config.worktree") : null;
    if (text === null) continue;
    // Where another worktree has its files is no setting for this one. Git leaves that out as well.
    let section = "";
    const rest = text.split(/(?<=\n)/).filter((line) => {
      if (/^\s*\[/.test(line)) section = line;
      return !(/^\s*\[core\]/i.test(section) && /^\s*(?:\[core\]\s*)?(?:bare|worktree)\s*(?:=|\n)/i.test(line));
    }).join("");
    if (rest !== text) putInTree(t, "config.worktree", rest);
  }
  closeOpened();
};

const makeTree = (f, id, mode) => {
  const path = treeAt(f) + "/" + id;
  const was = call("umask", umaskOf());
  let result = does("mkdir", path, mode & 0o7777) ? 0 : error;
  if (!result) {
    // Another command can put a link in its place right away.
    const own = openExactlyIn(treeAt(f), id);
    const file = "/proc/self/fd/" + own + "/commondir";
    const open = own < 0 ? -1 : call("open", file, 0o301, 0o666);
    if (open < 0 || call("write", open, Buffer.from("../..\n"), 6) !== 6) result = error;
    if (open >= 0) call("close", open);
    if (result) { if (own >= 0) call("unlink", file); call("rmdir", path); }
    if (own >= 0) call("close", own);
  }
  call("umask", was);
  const t = result ? null : treeIn(f, id);
  if (t) t.made = true;
  return result;
};

const removeInTree = (f, name, isFolder) => {
  if (f.trees !== undefined) {
    if (name === f.trees) return 1;
    const path = treeAt(f) + "/" + name;
    const t = treeIn(f, name);
    if (!t) return lstat(path) ? (isFolder ? 20 : does("unlink", path) ? 0 : error) : 2;
    if (!isFolder) return 21;
    if (isKept(t)) return 1;
    const names = namesIn(treeAt(t));
    if (!names.every((one) => t.gone.has(one))) return 39;
    for (const one of names) call("unlink", treeAt(t) + "/" + one);
    return does("rmdir", path) ? 0 : error;
  }
  if (!(name.endsWith(".lock") || name === "locked") && isKept(f.inside ?? f)) return 1;
  if (!f.never.has(name)) return;
  if (!lstat(treeAt(f) + "/" + name)) return 2;
  if (isFolder) return 20;
  if (f.gone.has(name)) return 2;
  f.gone.add(name);
  return 0;
};
const moveInTree = (f, from, to, flags) => {
  const path = treeAt(f) + "/" + from;
  const s = lstat(path);
  if (f.trees !== undefined || f.never.has(from)) return 1;
  if ((!from.endsWith(".lock") || (s && !s.isFile) || (!f.inside && to !== "HEAD")) && isKept(f.inside ?? f)) return 1;
  if (!f.never.has(to)) return;
  if (!s) return 2;
  if (!s.isFile || flags || !mayWish(f, to) || !takeOver(f, to, wishedText(f, to, path) ?? "")) return 1;
  f.gone.delete(to);
  call("unlink", path);
  return 0;
};
const mayWish = (t, name) => t.made || (name === "gitdir" && !isOfAnother(t));
const openInTree = (id, t, name, flags) => {
  if (!(flags & 3) || !mayWish(t, name)) return;
  const path = treeAt(t) + "/" + name;
  const isThere = t.made ? t.asked.has(name) : lstat(path) !== null;
  if (isThere && flags & 0o200) return 17;
  if (!isThere && !(flags & 0o100)) return 2;
  t.asked.add(name);
  const wish = t.wish.get(name) ?? makeScratch(t, name, wholeText(path) ?? "");
  if (wish === null) return 5;
  t.wish.set(name, wish);
  const open = call("openat", -100, wish, flags & ~(0o300 | n.nofollow) | 0x80000, 0);
  if (open < 0) return error;
  t.gone.delete(name);
  pending.add(t);
  return handOver(id, open, flags);
};
`;
