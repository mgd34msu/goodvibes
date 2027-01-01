import { ASIDE, BUN_ANSWERS, BUN_CALLS, HELPER, QUESTIONS } from './mount-helper.ts';
import { KEEP_FOLDER } from './bun-runtime.ts';
import { BUN_PROCESS_FILES, SAID_OF_PROCESS } from './process-files.ts';
import { BUN_TREES } from './worktree-helper-scripts.ts';

/**
 * The first process of a command that `BUN_LANDLOCK` runs. Bun can't fork, and a third one would take too long to start, so
 * a shell waits for the command. The Bun it starts answers the calls and says by its own name in `/proc` what the command
 * is (`to 123`), or with what it has ended (`0`), and then sends USR2.
 *
 * Whoever ends the command sends the signal to its whole group or to this process, so it is passed on. INT and QUIT come
 * from a terminal, which sends them to the command too.
 */
export const SHELL_WAITS = `# ${HELPER}
p=
early=
pass() {
  if [ -z "$p" ]; then
    early=$1
    return
  fi
  read -r at 2>/dev/null < "/proc/$p/comm" || return
  case $at in
    'to '*) kill -s "$1" "\${at#to }" 2>/dev/null ;;
    [0-9]*) exit "$at" ;;
    *) kill -s "$1" "$p" ;;
  esac
}
trap : INT QUIT
trap 'pass HUP' HUP
trap 'pass TERM' TERM
trap 'pass USR1' USR1
trap 'pass USR2' USR2
${KEEP_FOLDER}
# Not as 3, which the command may have open.
exec 8<&0
BUN_BE_BUN=1 "$@" <&8 8<&- &
p=$!
exec 8<&- 9<&-
[ -z "$early" ] || pass "$early"
while :; do
  wait "$p"
  code=$?
  kill -0 "$p" 2>/dev/null || exit "$code"
done
`;

/** The same as `PERL_LANDLOCK`, sub by sub, for computers without Perl. The process that becomes the command is a second Bun. */
export const BUN_LANDLOCK = String.raw`${BUN_CALLS}
const [, numbers, filter, count, ...rest] = all.slice(START);
const argv = rest.slice(Number(count));
const plain = (text) => (text.includes("\\") ? text.replace(/\\(.)/g, (_, char) => (char === "n" ? "\n" : char)) : text);
const written = (text) => text.replace(/[\\\n]/g, (char) => (char === "\n" ? "\\n" : "\\\\"));

let [every, shared, memoryFolder, names, takenAt, tmux, tmuxInUse, startsIn, cover, forBun] = [(1 << 13) - 1];
const covered = new Set();
const [rules, held, outer, pools] = [[], [], [], []];
const OF_PROCESS = new RegExp(${JSON.stringify(SAID_OF_PROCESS)});
const env = new Map(environment().map((one) => { const cut = one.indexOf("="); return [one.slice(0, cut), one.slice(cut + 1)]; }));
env.delete("BUN_BE_BUN");
// Back to the folder that the shell above has kept.
if (!does("chdir", "/proc/self/fd/9") && !does("chdir", env.get("PWD") ?? "")) failed(env.get("PWD") ?? "cwd", true);
const readLines = (text) => text.split("\n").filter((line) => line.includes(" ")).map((line) => {
  const cut = line.indexOf(" ");
  return [line.slice(0, cut), plain(line.slice(cut + 1))];
});
// What the list or GoodVibes says about a folder to look after: a new one, or something about the last one.
const noteHeld = (kind, value) => {
  const f = held.at(-1);
  if (kind === "never") f.never.set(value, true);
  else if (kind === "later") f.never.set(value, "later");
  else if (kind === "unread") f.isUnread = true;
  else if (kind === "settings") f.copy = { path: value, never: new Map(), isCopy: true };
  else if (kind === "trees") Object.assign(f, { inTrees: true, trees: value });
  else if (kind === "asks") f.asks = value;
  else if (kind === "held") held.push({ path: value, never: new Map() });
  else return false;
  return true;
};
for (const [kind, value] of readLines(rest.slice(0, Number(count)).join(""))) {
  if (noteHeld(kind, value)) continue;
  if (kind === "shared") held.push(shared = { path: value, never: new Map(), own: new Map(), mark: "" });
  else if (kind === "memory") held.push(memoryFolder = { path: value, never: new Map(), own: new Map(), mark: "shm/" });
  else if (kind === "above") outer.push([value, ""]);
  else if (kind === "instead") outer.at(-1)[1] = value;
  else if (kind === "names") names = value;
  else if (kind === "taken") takenAt = value;
  else if (kind === "cover") cover = value;
  else if (kind === "covered") covered.add(value);
  else if (kind === "cwd") startsIn = value;
  else if (kind === "tmux") env.set("TMUX_TMPDIR", tmux = value);
  else if (kind === "in-use") tmuxInUse = value;
  else if (kind === "pool" || kind === "brief") pools.push({ path: value, isBrief: kind === "brief" });
  else if (kind === "abi") every |= (value >= 2 ? 1 << 13 : 0) | (value >= 3 ? 1 << 14 : 0);
  else if (kind === "set") env.set(value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1));
  else if (kind === "preload") env.set("LD_PRELOAD", (env.get("LD_PRELOAD") ? env.get("LD_PRELOAD") + ":" : "") + value);
  else if (kind === "for-bun") forBun = value;
  else if (kind === "tmpdir") { for (const name of ["TMPDIR", "TEMP", "TMP"]) if (/^(\/tmp|\/private\/tmp|\/var\/tmp|)$/.test(env.get(name) ?? "")) env.set(name, value); }
  else rules.push([kind, value]);
}

// Run, write, read, and shorten a file. Make anything in a folder, and so on. For a folder and for a file.
const RIGHTS = { ro: [0b1101, 0b101], rw: [every, 1 << 14 | 0b111], pipes: [0b110, 0b110], read: [0b1100, 0b100], list: [0b1000, 0] };
const give = (set, open, which) => {
  const rule = Buffer.alloc(12);
  rule.writeBigUInt64LE(BigInt(which & every), 0);
  rule.writeInt32LE(open, 8);
  return does("landlock_add_rule", set, 1, rule, 0);
};
const allow = (set, path, which) => {
  const open = openInPlace(path);
  if (open < 0) return false;
  const isGiven = give(set, open, which);
  call("close", open);
  return isGiven;
};
// Whether a folder on PATH is of use to the command. A shell gives up at a program that it finds in a closed one, and doesn't
// go on to the next folder.
const isOfUse = (folder, has, holds) => {
  const open = folder.startsWith("/") ? call("openat", -100, folder, 0x280000, 0) : -1;
  if (open < 0) return true;
  let path = readlink("/proc/self/fd/" + open) ?? "";
  call("close", open);
  if (holds.has(path)) return true;
  while (path && !has.has(path)) path = path.slice(0, path.lastIndexOf("/"));
  return path !== "";
};
/** A message with something open. */
const messageWith = (text, control) => {
  const parts = new BigUint64Array([BigInt(ptr(text)), BigInt(text.length)]);
  kept.push(text, parts, control);
  return new BigUint64Array([0n, 0n, BigInt(ptr(parts)), 1n, BigInt(ptr(control)), 24n, 0n]);
};

// The rights on the list, for the command, and nothing else.
const giveRights = (sayTo, stores, own) => {
  const set = call("landlock_create_ruleset", new BigUint64Array([BigInt(every)]), 8, 0);
  if (set < 0) failed("landlock");
  // What the command can run something from, and the folders that hold a file it can run.
  const has = new Set();
  const holds = new Set();
  for (const [kind, path] of rules) {
    const s = lstat(path);
    if (!s) continue;
    if (s.isLink || !allow(set, path, RIGHTS[kind][s.isFolder ? 0 : 1])) {
      if (path === startsIn) leadsElsewhere(path);
      continue;
    }
    if (kind !== "ro" && kind !== "rw") continue;
    has.add(path);
    if (!s.isFolder) holds.add(path.slice(0, path.lastIndexOf("/")));
  }
  // It was started in this folder by its name, which may have led to another one.
  if (startsIn !== undefined && readlink("/proc/self/cwd") !== startsIn) leadsElsewhere(startsIn);
  // Another command of the session may just be taking something.
  const taken = stores.flatMap(([path, names]) => names.filter((name) => !allow(set, path + "/" + name, RIGHTS.rw[/^(r\d+-)?d/.test(name) ? 0 : 1])));
  // What other commands have made since the list was. Everything that is closed is there by its name.
  for (const f of sayTo ? held : []) {
    for (const name of f.own || f.inTrees ? [] : namesIn(f.path)) {
      const path = f.path + "/" + name;
      const s = f.never.has(name) || has.has(path) ? null : lstat(path);
      if (!s || s.isLink || !allow(set, path, RIGHTS.rw[s.isFolder ? 0 : 1])) continue;
      has.add(path);
      if (!s.isFolder) holds.add(f.path);
    }
  }
  for (const [path, id] of own) {
    const open = call("openat", -100, path, 0x280000 | n.nofollow, 0);
    if (open < 0) continue;
    const now = idOf(open);
    if (now?.id === id && now.kind !== 0o120000 && give(set, open, RIGHTS.rw[now.kind === 0o040000 ? 0 : 1])) has.add(path);
    call("close", open);
  }
  if (env.has("PATH")) env.set("PATH", env.get("PATH").split(":").filter((folder) => isOfUse(folder, has, holds)).join(":"));
  // None comes first where there is no Bun.
  if (forBun && env.get("PATH")?.split(":").some((folder) => lstat(folder + "/bun"))) env.set("PATH", forBun + ":" + env.get("PATH"));
  return [set, taken];
};
// Becomes the command. Without a filter, nobody is asked.
const become = (sayTo) => {
  // What is in the stores, and what belongs to the session, comes from the process above.
  let text = "";
  if (sayTo) {
    const part = Buffer.alloc(65536);
    while (!text.endsWith("\n")) {
      const got = call("read", sayTo, part, part.length);
      if (got <= 0) call("exit", 126);
      text += part.toString("latin1", 0, got);
    }
  }
  const [set, taken] = giveRights(sayTo, ...(text ? JSON.parse(text) : [[], []]));
  if (!does("prctl", 38, 1, 0, 0, 0)) failed("prctl");
  const listener = sayTo ? setFilter(filter) : -1;
  if (!does("landlock_restrict_self", set, 0)) failed("landlock");
  if (sayTo) {
    // Hands it over with a message, because a container may not let a process take it.
    const control = Buffer.alloc(24);
    control.writeBigUInt64LE(20n, 0);
    [1, 1, listener].forEach((one, i) => control.writeInt32LE(one, 8 + 4 * i));
    const text = Buffer.from(" " + taken.join(" "), "latin1");
    if (call("sendmsg", sayTo, messageWith(text, control), 0) !== text.length || call("read", sayTo, Buffer.alloc(1), 1) !== 1) failed("watching");
  }
  becomeCommand(argv, [...env].map(([name, value]) => name + "=" + value));
};

// The number of a thing and when it was made, so that nothing made later is taken for it. For a path or something open.
const idOf = (at) => {
  const about = Buffer.alloc(256);
  const isOpen = typeof at === "number";
  if (!does("statx", isOpen ? at : -100, isOpen ? "" : at, 0x1100, 0x901, about)) return null;
  const [second, part] = [about.readBigInt64LE(80), about.readUInt32LE(88)];
  return { id: about.readBigUInt64LE(32) + "." + second + "." + part, second, part, kind: about.readUInt16LE(28) & 0o170000 };
};

if (n.say) {
  call("prctl", 1, 9, 0, 0, 0);
  // Whoever has started it is gone already.
  if (call("getppid") !== n.above) call("exit", 126);
  become(n.say);
}
// The command ends with GoodVibes, as it does with bubblewrap.
if (!filter) { call("prctl", 1, 9, 0, 0, 0); become(0); }

const canHear = openEnds();
// Tells when something comes to a folder that can't be read as a whole, whoever makes it.
const changes = call("inotify_init1", 0x80800);
let hasNew = false;
const toldOf = new Map();
for (const f of held.filter(({ own, isUnread }) => own || isUnread)) {
  const told = call("inotify_add_watch", changes, f.own ? names.slice(0, names.lastIndexOf("/")) : f.path, f.own ? 0x82 : 0x180);
  // A folder that is missing comes to the one above it.
  if (told >= 0) toldOf.set(told, f);
  else if (error !== 2) hasNew = true;
}

// What the command starts belongs to this process when the one above it has ended.
call("prctl", 36, 1, 0, 0, 0);
const above = call("pidfd_open", call("getppid"), 0);
const goodvibes = call("pidfd_open", Number(/^PPid:\s*(\d+)/m.exec(readText("/proc/" + call("getppid") + "/status") ?? "")?.[1] ?? 0), 0);
const pair = new Int32Array(2);
if (!does("socketpair", 1, 1, 0, pair)) failed("socketpair");
const command = startOther(all.with(START + 1, numbers + ",say=" + pair[1] + ",above=" + process.pid));
const [ends, leftEnds] = hearEnds(canHear);
const said = pair[0];
call("close", pair[1]);
call("close", 9);
// What everything that belongs to the command is told isn't meant for this process: HUP, INT, QUIT, USR1, USR2, TERM.
for (const signal of [1, 2, 3, 10, 12, 15]) call("rt_sigaction", signal, new BigUint64Array([1n, 0n, 0n, 0n]), 0, 8);
call("prctl", 15, "to " + command, 0, 0, 0);

// Makes what is missing in a store. Each thing in it has a name that is never used again.
const empty = (path) => {
  for (const name of namesIn(path)) if (/^(?:[fdprt]\d|\.gitignore$)/.test(name)) drop(path + "/" + name);
  call("rmdir", path);
};
const isLeft = (path) => {
  const lock = call("open", path, 0x90000);
  if (lock < 0) return true;
  const isFree = does("flock", lock, 6);
  call("close", lock);
  return isFree;
};
const drop = (path) => { if (!does("rmdir", path)) call("unlink", path); };
const isOver = (pid) => call("kill", Number(pid), 0) < 0 && error === 3;
const namesOf = ({ f, d, p, r }) => [...f, ...d, ...p, ...r];
const fill = (pool) => {
  let path = pool.path;
  let made = 0;
  // Files, folders, pipes, and what is not to be used right now. All that is there when the command starts. And what has been
  // deleted and is not to be used yet.
  Object.assign(pool, { f: [], d: [], p: [], r: [], all: new Set(), aside: new Map() });
  const isNew = does("mkdir", path, 0o700);
  const s = lstat(path);
  // Anybody can make one in /tmp. On some disks, everything can be read by others.
  if (!s?.isFolder || s.owner !== process.geteuid() || s.permissions & 0o22) { if (isNew) call("rmdir", path); return; }
  let time = Math.floor(Date.now() / 1000);
  if (pool.isBrief) {
    // One for this command alone, beside those of others that still run.
    for (const name of namesIn(path)) {
      const [, pid] = /^(\d+)-\d+$/.exec(name) ?? [];
      if (pid && isOver(pid) && isLeft(path + "/" + name)) empty(path + "/" + name);
    }
    pool.above = path;
    pool.path = path + "/" + process.pid + "-" + time;
    // The last one of them may just be taking the folder away.
    if (!does("mkdir", pool.path, 0o700) && !(does("mkdir", path, 0o700) && does("mkdir", pool.path, 0o700))) return;
    path = pool.path;
  }
  pool.disk = s.disk;
  // Commands that start at once have the same things in their lists, and take the oldest first. So each can use what the
  // other one makes.
  const lock = call("open", path, 0x90000);
  call("flock", lock, 2);
  if (pool.isBrief) {
    // The disk can be the one of a project.
    const ignored = call("open", path + "/.gitignore", 0x80241, 0o600);
    call("write", ignored, "*\n", 2);
    call("close", ignored);
  }
  const age = new Map();
  for (const name of namesIn(path)) {
    const [, by, kind, at, number] = /^(?:r(\d+)-)?([fdp])(\d+)-(\d+)/.exec(name) ?? [];
    if (!kind) { if (/^t\d+$/.test(name) && isOver(name.slice(1))) drop(path + "/" + name); continue; }
    if (by && isOver(by)) { drop(path + "/" + name); continue; }
    pool[by ? "r" : kind].push(name);
    age.set(name, Number(at) * 1000 + Number(number));
    time = Math.max(time, Number(at) + 1);
  }
  for (const [kind, most] of [["f", 32], ["d", 32], ["p", 16]]) {
    pool[kind].sort((a, b) => age.get(a) - age.get(b));
    const isEnough = pool[kind].length + pool.r.filter((name) => name.includes("-" + kind)).length > most / 2;
    while (!isEnough && pool[kind].length < most) {
      made += 1;
      const name = kind + time + "-" + made + "-" + process.pid;
      if (!(kind === "d" ? does("mkdir", path + "/" + name, 0o700) : does("mknodat", -100, path + "/" + name, kind === "f" ? 0o100600 : 0o010600, 0))) break;
      pool[kind].push(name);
    }
  }
  // The one of this command stays locked, because the disk can be shared with a container, where processes have other numbers.
  if (!pool.isBrief) call("close", lock);
  pool.all = new Set(namesOf(pool).map((name) => name.replace(/^r\d+-/, "")));
};

// What belongs to the session. Each command adds to the list.
let [namesNumber, namesRead] = [undefined, 0];
const openNames = () => {
  for (;;) {
    const list = call("open", names, 0o2002102, 0o600);
    if (list < 0) return -1;
    call("flock", list, 2);
    // Another command may have written it anew.
    const [is, now] = [stat("/proc/self/fd/" + list), stat(names)];
    if (now && isSame(is, now)) return list;
    call("close", list);
  }
};
// What a thing is known by, the folder it is in, and its name there.
const splitLine = (line) => {
  const cut = line.indexOf(" ");
  const name = plain(line.slice(cut + 1));
  return [line.slice(0, cut), ...(memoryFolder && name.startsWith("shm/") ? [memoryFolder, name.slice(4)] : [shared, name])];
};
const shortenNames = () => {
  if ((stat(names)?.size ?? 0) < 1 << 16) return;
  const list = openNames();
  if (list < 0) return;
  const lines = (readText(names) ?? "").split("\n").slice(0, -1);
  // What another command is just about to make isn't there yet.
  const right = lines.filter((line, i) => { const [id, f, name] = splitLine(line); return i >= lines.length - 100 || idOf(f.path + "/" + name)?.id === id; });
  const next = call("open", names + ".next", 0o2001101, 0o600);
  const text = Buffer.from(right.map((line) => line + "\n").join(""), "latin1");
  if (next >= 0 && call("write", next, text, text.length) === text.length) call("rename", names + ".next", names);
  if (next >= 0) call("close", next);
  call("close", list);
};
const readNames = () => {
  const s = stat(names);
  if (!s) return;
  if (namesNumber !== s.number) [namesNumber, namesRead] = [s.number, 0];
  if (s.size <= namesRead) return;
  const text = readText(names) ?? "";
  const end = text.lastIndexOf("\n") + 1;
  for (const line of text.slice(namesRead, end).split("\n").slice(0, -1)) { const [id, f, name] = splitLine(line); f.own.set(name, id); }
  namesRead = end;
};
const claim = (f, name, id) => {
  if (!f.own) return true;
  const list = openNames();
  if (list < 0) return false;
  const line = Buffer.from(id + " " + f.mark + written(name) + "\n", "latin1");
  const isWritten = call("write", list, line, line.length) === line.length;
  call("close", list);
  if (isWritten) f.own.set(name, id);
  return isWritten;
};

// By the clock that the times of files are from.
const clock = new BigInt64Array(2);
call("clock_gettime", 5, clock);
const began = [clock[0], Number(clock[1])];
for (const pool of pools) fill(pool);
if (names !== undefined) { shortenNames(); readNames(); }
// The folder for the sockets of tmux is there as long as a command of the session runs, or something that it has started. Each
// one keeps the same file locked until then, and the last one takes the folder away.
const beginTmux = () => {
  const lock = call("open", tmuxInUse, 0o2002101, 0o600);
  if (lock < 0 || !does("flock", lock, 1)) return -1;
  call("mkdir", tmux, 0o700);
  const s = lstat(tmux);
  // Anybody can make one in /tmp.
  if (s?.isFolder && s.owner === process.geteuid()) shared.own.set(tmux.slice(shared.path.length + 1), idOf(tmux)?.id);
  return lock;
};
const tmuxLock = tmux === undefined ? -1 : beginTmux();
const endTmux = () => {
  if (!does("flock", tmuxLock, 6) || does("rmdir", tmux)) return;
  // A server of tmux goes on when all of GoodVibes was ended by force.
  if ((readText("/proc/net/unix") ?? tmux + "/").includes(tmux + "/")) return;
  // It leaves its socket behind, and nothing else is deleted before the session is.
  for (const folder of namesIn(tmux).map((name) => tmux + "/" + name)) {
    for (const path of namesIn(folder).map((name) => folder + "/" + name)) if (lstat(path)?.isSocket) call("unlink", path);
    call("rmdir", folder);
  }
  call("rmdir", tmux);
};
{
  const stores = pools.map((pool) => [pool.path, namesOf(pool)]);
  const own = [shared, memoryFolder].flatMap((f) => (f ? [...f.own].map(([name, id]) => [f.path + "/" + name, id]) : []));
  const text = Buffer.from(JSON.stringify([stores, own]) + "\n", "latin1");
  for (let at = 0; at < text.length;) {
    const count = call("write", said, text.subarray(at), text.length - at);
    if (count <= 0) call("exit", 126);
    at += count;
  }
}
// It must not end with the group of the command, and not keep its output or its folder in use.
call("setpgid", 0, 0);
call("chdir", "/");
const nothing = call("open", "/dev/null", 2, 0);
for (const number of [0, 1, 2]) call("dup2", nothing, number);

// Told when somebody opens a file that is just being cleared: SIGIO.
call("rt_sigaction", 29, new BigUint64Array([1n, 0n, 0n, 0n]), 0, 8);

let [listener, asker, request, listed] = [-1];
let opened = [];
const terminals = [];
const [known, folders, untold] = [new Map(), new Map(), new Map()];
let [folderAt, elsewhere, folderName] = [new Map()];
// Whether there is something now that the command has no rights to, and that isn't closed.
const somethingNew = () => {
  const all = Buffer.alloc(4096);
  const got = call("read", changes, all, all.length);
  for (let at = 0; at < got; at += 16 + all.readUInt32LE(at + 12)) {
    const f = toldOf.get(all.readInt32LE(at));
    const name = all.toString("latin1", at + 16, Math.max(all.indexOf(0, at + 16), at + 16));
    if (!f || (f.own ? names.endsWith("/" + name) : f.never.get(name) !== true)) return true;
  }
  return false;
};
const lookAfter = (open, f) => {
  const s = open < 0 ? null : stat("/proc/self/fd/" + open);
  if (!s) return;
  f.open = open;
  known.set(folderKey(s), f);
  folderAt.set(readlink("/proc/self/fd/" + open), f);
};
const beginHeld = (f) => {
  lookAfter(openExactly(f.path), f);
  if (!f.copy) return;
  Object.assign(f.copy, { open: openExactly(f.copy.path), settings: "/proc/self/fd/" + f.open + "/config" });
  if (f.copy.open < 0) f.copy = undefined;
};
// A folder that is looked after may have got another path.
const lookWhere = () => { folderAt = new Map([...known.values()].map((f) => [readlink("/proc/self/fd/" + f.open), f])); };
// Whether something came after the command had begun. Not every disk says when.
const isNew = ({ second, part }) => second === 0n || second > began[0] || second === began[0] && part >= began[1];
// The folders that lay in the ones to look after when the command began, and haven't changed since: these have rights. One that
// comes later can be older than the command, as those from the store of another session are.
const there = new Set();
const noteThere = () => {
  const [names, about] = [Buffer.allocUnsafe(65536), Buffer.alloc(256)];
  for (const f of held.filter((one) => !one.own && !one.inTrees)) {
    const open = call("open", f.path, 0x80000 | n.directory);
    if (open < 0) continue;
    for (let got; (got = call("getdents64", open, names, names.length)) > 0;) {
      for (let at = 0; at < got; at += names.readUInt16LE(at + 16)) {
        // Not every disk says what is a folder.
        if (names[at + 18] !== 4 && names[at + 18] !== 0) continue;
        const path = f.path + "/" + names.toString("latin1", at + 19, names.indexOf(0, at + 19));
        if (!does("statx", -100, path, 0x1100, 0x981, about) || (about.readUInt16LE(28) & 0o170000) !== 0o040000) continue;
        const its = { second: about.readBigInt64LE(96), part: about.readUInt32LE(104) };
        if (!isNew(its)) there.add(about.readBigUInt64LE(32) + "." + about.readBigInt64LE(80) + "." + about.readUInt32LE(88));
      }
    }
    call("close", open);
  }
};
// A folder somewhere in one that is looked after. If it came there after the command had begun, it has no rights of its own,
// and is looked after as well. changed is what the command wants to change in it.
const adopt = (path, changed) => {
  let above = path ?? "";
  for (let cut; (cut = above.lastIndexOf("/")) > 0;) {
    const top = above;
    above = above.slice(0, cut);
    const f = folderAt.get(above);
    if (!f) continue;
    if (f.module && !f.isNew && !isInPlace(f)) { forgetModule(f.module); return adopt(path, changed); }
    if (!f.isNew) {
      const name = top.slice(cut + 1);
      if (f.never.has(name)) return changed && f.asks !== undefined && name === "modules" ? adoptModule(f, path, changed) : undefined;
      const its = idOf(top);
      if (!its) { isGone = true; return; }
      if (given.has(its.id)) return;
      if (!isOwn({ f, name, dir: "/proc/self/fd/" + f.open })) { if (changed) tellTaken(f, name, changed); return; }
      if (f.inTrees) return adoptInTrees(f, path);
      if (!f.module && !isNew(its) && there.has(its.id)) return;
    }
    lookAfter(openExactly(path), { never: new Map(), isUnread: f.isUnread || Boolean(f.own), isNew: true, module: f.module });
    return folderAt.get(path);
  }
};
// The submodules of a repository. There can be thousands of them, so GoodVibes says what is closed in one when the command first
// changes something there. The command has no rights to anything in it, so all of it is looked after from then on.
const adoptModule = (f, path, changed) => {
  const count = held.length;
  for (const line of readLines(ask(f.asks, path))) noteHeld(...line);
  const its = held.slice(count);
  const m = its[0];
  if (!m) return;
  for (const one of its) { Object.assign(one, { module: m, isUnread: f.isUnread }); beginHeld(one); }
  m.asks = f.asks;
  if (m.open === undefined) { forgetModule(m); return; }
  return folderAt.get(path) ?? adopt(path, changed);
};
const isInPlace = (f) => {
  const [is, was] = [lstat(f.path), stat("/proc/self/fd/" + f.open)];
  return Boolean(is && was && isSame(is, was));
};
// Another program has replaced it. What is known about its worktrees still needs the old ones, so they stay open.
const forgetModule = (m) => {
  for (const [key, f] of known) if (f.module === m) known.delete(key);
  held.splice(0, held.length, ...held.filter(({ module }) => module !== m));
  lookWhere();
};
${BUN_TREES}
// A folder somewhere in the one of a worktree, or that one itself.
const adoptInTrees = (f, path) => {
  const t = f.trees === undefined ? f.inside ?? f : treeIn(f, path.slice(1 + treePath(f).length).split("/")[0]);
  const rest = t ? path.slice(treePath(t).length) : "";
  if (rest === "") return t ?? undefined;
  if (isClosedTo(t, rest)) return;
  lookAfter(openExactly(path), { inTrees: true, inside: t, never: new Map(), isTables: rest === "/reftable" });
  return folderAt.get(path);
};
const treeAt = (t) => "/proc/self/fd/" + t.open;
const treePath = (t) => readlink(treeAt(t)) ?? "";
const beginTree = (t) => {
  const open = openExactlyIn(treeAt(t.above), t.tree);
  lookAfter(open, t);
  return open >= 0;
};
const realAt = (path) => (stat(path) ? path : null);
// Whether the command has all rights to what is at this path.
const mayChange = (whole) => {
  if (held.some(({ asks, path }) => asks !== undefined && whole.startsWith(path + "/modules/"))) adopt(whole.slice(0, whole.lastIndexOf("/")), whole);
  for (let [path, cut] = [whole, 0]; (cut = path.lastIndexOf("/")) >= 0; path = path.slice(0, cut)) {
    const [above, name, s] = [path.slice(0, cut), path.slice(cut + 1), stat(path)];
    const kind = s ? onList(s) : undefined;
    if (kind) return kind === "rw";
    const f = folderAt.get(above);
    if (!f) continue;
    if (f.never.has(name)) return false;
    if (f.inTrees) {
      const at = whole.lastIndexOf("/");
      const t = folderAt.get(whole.slice(0, at)) ?? adopt(whole.slice(0, at));
      return Boolean(t && !t.never.has(whole.slice(at + 1)) && !noMoreThere(t));
    }
    return !f.own || Boolean(isOwn({ f, name, dir: above }));
  }
  return false;
};
// What the command writes there, in a file without a name. Here it is only open to be read, to see whether anybody writes.
const makeScratch = (t, name, text) => {
  t.scratch ??= new Map();
  if (!t.scratch.has(name)) {
    const open = call("memfd_create", name, 1);
    const again = open < 0 ? -1 : call("openat", -100, "/proc/self/fd/" + open, 0x80000, 0);
    if (open >= 0) call("close", open);
    if (again < 0) return null;
    t.scratch.set(name, "/proc/self/fd/" + again);
  }
  const path = t.scratch.get(name);
  const out = call("open", path, 0o2001001, 0);
  const all = Buffer.from(text, "latin1");
  const isWritten = out >= 0 && (!all.length || call("write", out, all, all.length) === all.length);
  if (out >= 0) call("close", out);
  return isWritten ? path : null;
};
// With what the command has said, as for the names in /tmp.
const toldKept = new Set();
const tellKept = (text) => {
  if (takenAt === undefined || toldKept.has(text)) return;
  toldKept.add(text);
  const out = call("open", takenAt, 0o2002101, 0o600);
  const line = Buffer.from(written(text) + "\n", "latin1");
  if (out >= 0) { call("write", out, line, line.length); call("close", out); }
};
const closeOpened = () => { for (const one of opened) call("close", one); opened = []; };
const hasWorktrees = held.some(({ trees }) => trees !== undefined);
${BUN_ANSWERS}
// The path to the folder something lies in, as this process can follow it, and the name.
const cutPath = (folder, whole) => {
  const path = whole.replace(/\/+$/, "");
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  if (name === "" || name === "." || name === "..") return null;
  return [asSeen(folder, path.slice(0, cut + 1)), name];
};
const isFolderAt = (folder, at) => {
  const [above, name] = cutPath(folder, textAt(at) ?? "") ?? [];
  return name === undefined || Boolean(lstat(above + name)?.isFolder);
};
const asSeen = (folder, path) => {
  // What it calls itself there is not this process.
  if (path.startsWith("/")) return "/proc/" + asker + "/root" + path.replace(/^\/proc\/(?:thread-)?self(?=\/|$)/, "/proc/" + asker).replace(/^\/dev\/fd(?=\/|$)/, "/proc/" + asker + "/fd");
  const number = Number(BigInt.asIntN(32, folder));
  return "/proc/" + asker + (number === -100 ? "/cwd/" : "/fd/" + number + "/") + path;
};
const openFolder = (path) => {
  const open = call("openat", -100, path, 0x280000, 0);
  if (open < 0) return null;
  opened.push(open);
  return "/proc/self/fd/" + open;
};
// The folder that a path of the command lies in, if it is one to look after, with the name in it and a path to it that
// stays the same whatever is renamed meanwhile. closed says that the name is.
const placeIn = (folder, path) => {
  const [above, name] = cutPath(folder, path) ?? [];
  const dir = above === undefined ? null : openFolder(above);
  const s = dir ? stat(dir) : null;
  const f = s ? known.get(folderKey(s)) ?? adopt(readlink(dir), readlink(dir) + "/" + name) : undefined;
  if (f?.copy && name === "config.lock") return { f: f.copy, name, dir: "/proc/self/fd/" + f.copy.open };
  return f ? { f, name, dir, closed: f.never.get(name) } : null;
};
// The settings of a repository are closed, but not which remote branch belongs to a branch, and Git keeps both in one file.
// So the command changes a copy, as with bubblewrap, and GoodVibes saves from there what it may. Git makes a new file, which
// then takes the place of the old one: that happens beside the copy. Once it begins with that, the command sees the copy.
const useCopy = (copy) => { copy.isUsed = true; seeAll(); };
const copyOf = ({ copy }) => {
  useCopy(copy);
  return { f: copy, name: "config", dir: "/proc/self/fd/" + copy.open };
};
const settingsAt = (open, isChanged) => {
  // The ending says that another program has put a new file in its place just now.
  const real = (readlink("/proc/self/fd/" + open) ?? "").replace(/(?<=\/config) \(deleted\)$/, "");
  if (!isChanged && covered.has(real)) return cover;
  const folder = real.endsWith("/config") ? real.slice(0, -7) : undefined;
  const f = folder && (folderAt.get(folder) ?? (isChanged ? adopt(folder, real) : undefined));
  if (!f?.copy || !isChanged && !f.copy.isUsed) return null;
  const { f: copy, dir } = copyOf(f);
  if (isChanged) {
    writtenTo.add(copy);
    if (copy.lockedBy === asker) letGo(copy);
    return dir + "/config";
  }
  const hasLock = copy.lockedBy === asker && Boolean(lstat(dir + "/config.lock"));
  if (hasLock && copy.read !== undefined) return "/proc/self/fd/" + copy.read;
  const path = followOthers(copy) === "aside" ? copy.path + "${ASIDE}" : dir + "/config";
  const read = hasLock ? call("openat", -100, path, 0x80000 | n.nofollow, 0) : -1;
  if (read < 0) return path;
  copy.read = read;
  return "/proc/self/fd/" + read;
};
// Git opens the settings twice while it has the lock, and takes from the first one what it has found in the second. So the
// program that has the lock gets the same file each time, whatever others change meanwhile. This forgets which one.
const letGo = (copy) => {
  if (copy.read !== undefined) call("close", copy.read);
  copy.read = undefined;
};
// When others have changed the real settings since, has GoodVibes put that into the copy. Returns what it has said.
const followOthers = (copy) => {
  const lengths = () => [copy.settings, "/proc/self/fd/" + copy.open + "/config"].map((path) => stat(path)?.size);
  const [real, own] = lengths();
  // With something that isn't saved, the copy stays longer.
  if (real === own || real + " " + own === copy.lengths) return "";
  writtenTo.add(copy);
  saveSettings();
  const now = lengths();
  // Not if others may have changed the real ones since GoodVibes has looked.
  if (!writtenTo.has(copy) && now[0] === real) copy.lengths = now.join(" ");
  return copy.answer;
};
// Has GoodVibes save what the command has written there. A program that asks how long the settings are is told it of the real
// file, and some read no more than that. So the copy has to be as long before the command goes on.
const writtenTo = new Set();
const saveSettings = () => {
  for (const copy of writtenTo) {
    copy.answer = "again";
    const open = call("openat", -100, "/proc/self/fd/" + copy.open + "/config", 0x80000 | n.nofollow, 0);
    if (open < 0) continue;
    // Refused while a program has it open to write.
    const isReady = does("fcntl", open, 1024, 0) || error !== 11;
    call("close", open);
    // Not while another program changes the real ones: then the next program that starts has it tried again.
    if (isReady) copy.answer = ask(copy.path.replace(/[^/]+$/, "${QUESTIONS}"), copy.path);
    if (copy.answer === "") writtenTo.delete(copy);
  }
};
// The new settings that a program is making. They are beside the copy, and not where the command has made them.
const lockAt = (folder, path) => {
  const found = /(?:^|\/)config\.lock$/.test(path) ? placeIn(folder, path) : null;
  const lock = found?.f.isCopy ? found.dir + "/" + found.name : null;
  return lock && lstat(lock)?.isFile ? lock : null;
};
const placeOf = (folder, at) => { const path = textAt(at); return path === null ? null : placeIn(folder, path); };
const allowed = (folder, at) => { const found = placeOf(folder, at); return found && !found.closed ? found : null; };

// The same for a folder that the command has all rights to: one on the list or from the store, or anywhere in one.
const onList = (s) => {
  listed ??= new Map(rules.flatMap(([kind, path]) => { const s = kind === "rw" || kind === "ro" ? lstat(path) : null; return s ? [[folderKey(s), kind]] : []; }));
  return listed.get(folderKey(s));
};
const mayWrite = (dir) => {
  let last = "";
  for (let s; (s = stat(dir)); dir += "/..") {
    if (onList(s) === "rw" || givenAt(dir + "/.")) return true;
    const key = folderKey(s);
    if (key === last) return false;
    last = key;
  }
  return false;
};
const inWritable = (folder, at) => {
  const path = textAt(at);
  const [above, name] = (path === null ? null : cutPath(folder, path)) ?? [];
  const dir = above === undefined ? null : openFolder(above);
  return dir && mayWrite(dir) ? { f: { never: new Map() }, name, dir } : null;
};

// Whether something may be changed (true) or not (false). undefined, if there is nothing.
const isOwn = ({ f, name, dir }) => {
  if (!f.own) return lstat(dir + "/" + name) ? true : undefined;
  const id = idOf(dir + "/" + name)?.id;
  if (id === undefined) return undefined;
  // Another command of the session may have made it.
  if (f.own.get(name) !== id) readNames();
  return f.own.get(name) === id;
};

// Whether there is something of that name already.
const isThere = (found) => {
  if (!lstat(found.dir + "/" + found.name)) return false;
  if (!isOwn(found)) tellTaken(found.f, found.name);
  return true;
};
// Another session or program has something of that name. The kernel doesn't say more than "Permission denied", so GoodVibes
// says it with what the command has said.
const toldTaken = new Set();
const tellTaken = (f, name, path = f.path + "/" + name) => {
  // Everybody shares the last ones.
  if (!f.own || takenAt === undefined || toldTaken.has(f.mark + name) || toldTaken.size >= 20 || /^\.[\w-]+-unix$/.test(name)) return;
  // The project or another folder of the command can lie in there too.
  const its = [...rules.filter(([kind]) => kind === "ro" || kind === "rw").map(([, path]) => path), ...held.filter(({ own }) => !own).map(({ path }) => path)];
  if (its.some((one) => (path + "/").startsWith(one + "/") || (one + "/").startsWith(path + "/"))) return;
  // Whoever it belongs to: no folder is made where one is, and nothing deleted where nothing is.
  const [number, s] = [request.readInt32LE(16), lstat(path)];
  if ((s ? s.isFolder ? [n.mkdir, n.mkdirat] : [] : [n.unlink, n.unlinkat, n.rmdir]).includes(number)) return;
  toldTaken.add(f.mark + name);
  const out = call("open", takenAt, 0o2002101, 0o600);
  const line = Buffer.from(f.mark + written(name) + "\n", "latin1");
  if (out >= 0) { call("write", out, line, line.length); call("close", out); }
};

// Gives a folder or a pipe from the store its name. 17 if there is one of that name, and undefined if there is nothing to
// take.
const take = (kind, mode, { f, name, dir }) => {
  const s = stat(dir);
  // What is made in such a folder belongs to its group.
  if (!s || s.permissions & 0o2000) return;
  let tries = 0;
  for (const pool of pools) {
    if (pool.disk !== s.disk || f.other?.has(pool)) continue;
    while (pool[kind].length || lookAgain(pool, kind)) {
      const from = pool[kind][0];
      const path = pool.path + "/" + from;
      const id = idOf(path)?.id;
      // Another command of the session has taken it.
      if (id === undefined) { pool[kind].shift(); continue; }
      call("chmod", path, mode);
      call("utimensat", -100, path, 0, 0);
      if (!claim(f, name, id)) return 5;
      const result = renameWith(path, dir + "/" + name, 1);
      // Another disk after all.
      if (result === 18) { (f.other ??= new Set()).add(pool); break; }
      // It is back by now, or the folder is gone.
      if (result === 2 && (!idOf(path) || (tries += 1) < 20)) continue;
      if (!result) { pool[kind].shift(); given.set(id, [pool, from]); }
      return result;
    }
  }
};

// Only what was there before the command started can have rights. So what it deletes goes back to the store. A file gets a
// second name there before it loses its first one, and is used again as soon as nothing has it open.
const given = new Map();
const givenAt = (path) => { const id = given.size ? idOf(path)?.id : undefined; return given.get(id); };
const putAside = (path) => {
  const [pool, was] = givenAt(path) ?? [];
  const s = pool ? lstat(path) : null;
  if (!s?.isFile || s.links !== 1) return null;
  const aside = pool.path + "/r" + process.pid + "-" + was;
  return does("link", path, aside) ? { path: aside, pool, was } : null;
};
const useAgain = ({ path, pool, was }) => {
  pool.aside.delete(path);
  call("chmod", path, 0o600);
  const open = isPlain(path) ? call("open", path, 0x20000 | 2) : -1;
  if (open >= 0) {
    // Refused if it is open anywhere else.
    const isAlone = stat("/proc/self/fd/" + open)?.links === 1;
    const isFree = isAlone && does("fcntl", open, 1024, 1);
    const isUsed = !isFree && (!isAlone || error === 11);
    if (isUsed) pool.aside.set(path, was);
    const isDone = isUsed || isFree && does("ftruncate", open, 0) && does("rename", path, pool.path + "/" + was);
    call("close", open);
    if (isDone) return;
  }
  call("unlink", path);
};
// When a file is gone: also one that was still open before, so that it doesn't take up room for longer than needed.
const after = (result, one) => {
  if (one && result) call("unlink", one.path);
  else if (one) {
    const [path, was] = [...one.pool.aside].find(([, name]) => name.startsWith("f")) ?? [];
    useAgain(one);
    if (path) useAgain({ path, pool: one.pool, was });
  }
  return result;
};
// Rights and notes that a program has given it would stay with it.
const isPlain = (path) => {
  const names = Buffer.alloc(256);
  const length = call("llistxattr", path, names, 256);
  return length <= 0 ? length === 0 || error === 95 : names.toString("latin1", 0, length) === "security.selinux\0";
};
// A folder waits there until the store is empty, and closed: whoever is still in it can't make anything in it, as in a
// deleted one.
const removeFolder = (path) => {
  const [pool, was] = givenAt(path) ?? [];
  const s = pool ? lstat(path) : null;
  // One that can't be listed is left to the kernel, and so is one that is closed for writing: it can't be moved to another folder.
  if (!s || (s.permissions & 0o600) !== 0o600) return;
  if (namesIn(path).length) return 39;
  const aside = pool.path + "/r" + process.pid + "-" + was;
  const result = renameWith(path, aside, 1);
  if (result) return result;
  call("chmod", aside, 0o500);
  if (namesIn(aside).length) {
    call("chmod", aside, s.permissions);
    if (!renameWith(aside, path, 1)) return 39;
  }
  pool.aside.set(aside, was);
  return 0;
};
// When the store is empty: what has come back to it, also from other commands of the session.
const lookAgain = (pool, kind) => {
  if (!pool.all.size) return 0;
  const asides = namesIn(pool.path).filter((name) => /^r\d+-/.test(name) && name.includes("-" + kind) && pool.all.has(name.replace(/^r\d+-/, "")));
  const used = asides.length && kind === "d" ? openFolders(pool.path + "/") : new Set();
  for (const name of asides) {
    const was = name.replace(/^r\d+-/, "");
    const [path, to] = [pool.path + "/r" + process.pid + "-" + was, pool.path + "/" + was];
    // Another command may be doing the same.
    if (!does("rename", pool.path + "/" + name, path)) continue;
    if (kind === "f") useAgain({ path, pool, was });
    else if (used.has(was)) pool.aside.set(path, was);
    else if (!isPlain(path) || !does("chmod", path, 0o700) || !does("rename", path, to)) call("rmdir", path);
  }
  pool[kind] = namesIn(pool.path).filter((name) => name.startsWith(kind) && pool.all.has(name));
  return pool[kind].length;
};
// The closed folders of the store that a program is in or has open.
const openFolders = (path) => {
  const used = new Set();
  for (const pid of namesIn("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    for (const name of ["cwd", ...namesIn("/proc/" + pid + "/fd").map((one) => "fd/" + one)]) {
      const to = readlink("/proc/" + pid + "/" + name);
      if (to?.startsWith(path)) used.add(to.replace(/^.*\/r\d+-/, ""));
    }
  }
  return used;
};
const withUmask = (umask, make) => {
  const was = call("umask", umask);
  const result = make();
  call("umask", was);
  return result;
};

// Opens what a path of the command leads to, only to refer to it.
const refer = (folder, at, flags, text = textAt(at)) => {
  if (!text || elsewhere.test(text) && !text.includes("/../")) return -1;
  const open = call("openat", -100, asSeen(folder, text), 0x280000 | flags & n.nofollow, 0);
  if (open >= 0) opened.push(open);
  return open;
};
// Whether another thing may be in the place of the one just looked up by now, because a program has replaced it meanwhile. Then
// the path is looked up once more. before says what it led to before: a deleted file that is still open leads to itself.
let isGone = false;
const isReplaced = (open, before) => {
  if (!isGone) return false;
  isGone = false;
  const is = (idOf(open)?.id ?? "") + " " + (readlink("/proc/self/fd/" + open) ?? "");
  if (is === before.is) return false;
  before.is = is;
  return true;
};
// The folder that something open lies directly in, if it is one to look after and the command may use it, with its name there.
const placeOfOpen = (open, isChanged) => {
  const real = readlink("/proc/self/fd/" + open) ?? "";
  const cut = real.lastIndexOf("/");
  const above = real.slice(0, Math.max(cut, 0));
  const f = folderAt.get(above) ?? adopt(above, isChanged && real);
  const name = real.slice(cut + 1);
  // Everything in some of them can be read anyway.
  if (!f || f.never.has(name) || !isChanged && !f.isUnread && !f.own || isChanged && isOnlyItsOwn(f, name)) return null;
  // A deleted one has another path than the one it had.
  const found = { f, name, dir: "/proc/self/fd/" + f.open };
  const id = idOf(open)?.id;
  if (id === undefined) return null;
  if (idOf(found.dir + "/" + name)?.id !== id) { isGone = true; return null; }
  if (isOwn(found)) return found;
  if (isChanged) tellTaken(f, name);
  return null;
};

// What the command has made there has no rights of its own, and neither has what another one has made since it began. And
// Landlock can only let a folder be listed together with all that lies in it. So one that holds something closed is opened
// here, and also the ones above it: Bun wants to see all of them.
const openHere = (id, folder, at, flags, before = {}) => {
  const text = textAt(at);
  const lock = text && lockAt(folder, text);
  // As long as nothing has come, only the folders are left.
  if (!text || !lock && !hasNew && !terminals.length && !(flags & (3 | n.directory)) && !folderName.test(text) && !(hasWorktrees && text.endsWith("/.git"))) return;
  const open = lock ? call("openat", -100, lock, 0x280000, 0) : refer(folder, at, flags, text);
  if (lock && open >= 0) opened.push(open);
  let path = "/proc/self/fd/" + open;
  let sandbox;
  const s = open < 0 ? null : stat(path);
  if (!s) return;
  const whose = s.isFile && flags & 3 ? OF_PROCESS.exec(readlink(path) ?? "")?.[1] : undefined;
  if (s.isFolder) {
    if (flags & 0o103) return;
    const which = folderKey(s);
    const f = folders.has(which) ? { isUnread: true } : known.get(which) ?? adopt(readlink(path));
    if (!f && isReplaced(open, before)) return openHere(id, folder, at, flags, before);
    if (!f?.isUnread && !f?.own) return;
    path = folders.get(which) || path;
  } else if (s.device) {
    path = terminal(open, s);
    if (!path) return;
  } else if (whose) {
    if (!isItsProcess(Number(whose))) return;
    sandbox = aboveSandboxOf(whose);
  } else if (!lock) {
    const copy = s.isFile ? settingsAt(open, flags & 3) : null;
    if (!copy && (!s.isFile || !(hasWorktrees && !(flags & 3) && isOfWorktree(readlink(path) ?? "")) && !placeOfOpen(open, Boolean(flags & 3)))) {
      return s.isFile && isReplaced(open, before) ? openHere(id, folder, at, flags, before) : undefined;
    }
    path = copy ?? path;
  }
  const how = flags & ~(n.nofollow | 0o100) | 0x80100;
  const shown = sandbox === undefined ? call("openat", -100, path, how, 0) : openInSandbox(sandbox, path, how);
  if (shown < 0) return error;
  if (path.endsWith("/ptmx")) noteTerminal(path, shown);
  return handOver(id, shown, flags);
};
// Whether this is the .git of a worktree of the repository, which only says where its folder in there is. Landlock lets the
// command see that the file is there. When Git can't read it, git worktree repair takes it for broken and gives up.
const isOfWorktree = (path) => {
  const to = path.endsWith("/.git") ? /^gitdir: ([^\n]+)\n?$/.exec(smallText(path) ?? "")?.[1] : undefined;
  const dir = to === undefined ? null : openFolder(to.startsWith("/") ? to : path.slice(0, -4) + to);
  const [, above, id] = /^(.*)\/([^/]+)$/s.exec(dir ? readlink(dir) ?? "" : "") ?? [];
  const f = above === undefined ? undefined : folderAt.get(above) ?? (/\/modules\/.*\/worktrees$/s.test(above) ? adopt(above, above) : undefined);
  return f?.trees !== undefined && wholePath(f, id, smallText(above + "/" + id + "/gitdir")) === path;
};
// The command can make terminals, as tmux does. It gets no rights to all that there are, so its own ones are opened here.
const terminal = (open, s) => {
  if (s.device === 0x502) return readlink("/proc/self/fd/" + open);
  const own = livingTerminals().find((one) => { const t = stat("/proc/self/fd/" + one); return t && isSame(t, s); });
  return own === undefined ? null : "/proc/self/fd/" + own;
};
// When one has ended, the next one of another program gets its number.
const livingTerminals = () => {
  const isGone = (one) => (readlink("/proc/self/fd/" + one) ?? "").endsWith(" (deleted)");
  for (const one of terminals.filter(isGone)) { terminals.splice(terminals.indexOf(one), 1); call("close", one); }
  return terminals;
};
const noteTerminal = (path, open) => {
  const number = new Int32Array(1);
  if (!does("ioctl", open, 0x80045430, number)) return;
  const other = call("openat", -100, path.replace(/(?:pts\/)?ptmx$/, "pts/" + number[0]), 0x280000 | n.nofollow, 0);
  livingTerminals();
  if (other >= 0) terminals.push(other);
};

// Where a new file is made: when a link leads to nothing yet, that is where it leads.
const endOf = (folder, path) => {
  for (let i = 0; i < 40; i += 1) {
    const here = asSeen(folder, path);
    const to = readlink(here);
    // With a slash at its end, it can only lead to a folder.
    if (!to || to.endsWith("/") || stat(here) || placeIn(folder, path)?.closed) break;
    path = to.startsWith("/") ? to : path.replace(/[^/]*$/, () => to);
  }
  return path;
};
const createFile = (id, folder, at, flags, mode) => {
  if (flags & 0o10000000) return;
  if (flags & 0o20000000) {
    // A file without a name can't be made here. Told that the disk can't do that, programs make one with a name.
    const path = textAt(at);
    return path !== null && placeIn(folder, path + "/name") ? 95 : undefined;
  }
  for (let i = flags & 0o100 ? 0 : 5; i < 5; i += 1) {
    const asked = textAt(at);
    // With a slash at its end, a path is that of a folder.
    if (asked?.endsWith("/")) break;
    // openat2 is for programs that say which links they follow.
    const isExact = flags & (0o200 | n.nofollow) || request.readInt32LE(16) === n.openat2;
    const found = asked === null ? null : placeIn(folder, isExact ? asked : endOf(folder, asked));
    if (!found || found.closed && found.f.copy && found.name === "config" && !(flags & 0o200)) break;
    if (found.closed) return found.f.tree === undefined ? undefined : openInTree(id, found.f, found.name, flags);
    if (found.f.trees !== undefined || isOnlyItsOwn(found.f, found.name)) return;
    // From now on others can't change what the program reads, so it has to begin with what is there now.
    if (found.f.isCopy) { useCopy(found.f); followOthers(found.f); }
    const path = found.dir + "/" + found.name;
    // GoodVibes has the lock itself for a moment, but no longer once it has answered.
    if (found.f.isCopy && found.name === "config.lock" && Number(lstat(path)?.size ?? 2) < 2) ask(found.f.path.replace(/[^/]+$/, "${QUESTIONS}"), found.f.path);
    if (flags & 0o200 ? isThere(found) : lstat(path)) {
      if (flags & 0o200) return 17;
      break;
    }
    const open = withUmask(umaskOf(), () => call("openat", -100, path, flags | 0o200 | n.nofollow | 0x80000, mode));
    if (open < 0 && error === 17) continue;
    if (open < 0) return error;
    if (found.f.own) claim(found.f, found.name, idOf(open)?.id);
    if (found.f.isCopy && found.name === "config.lock") { letGo(found.f); found.f.lockedBy = asker; }
    const value = handOver(id, open, flags);
    // The program has ended meanwhile, or asks again. Its lock would stay for good.
    if (value === undefined) call("unlink", path);
    return value;
  }
  return flags & 0o200 ? undefined : openHere(id, folder, at, flags);
};

const shorten = (at, length) => {
  const text = textAt(at);
  let path = text && lockAt(0xffffff9cn, text);
  for (const before = {}; !path;) {
    const open = refer(0xffffff9cn, at, 0, text);
    if (open < 0 || !stat("/proc/self/fd/" + open)?.isFile) return;
    path = settingsAt(open, true) ?? (placeOfOpen(open, true) ? "/proc/self/fd/" + open : null);
    if (!path && !isReplaced(open, before)) return;
  }
  return does("truncate", path, length) ? 0 : error;
};

// The kernel asks the file itself whether it may be started. So a program that the command has made is replaced with the
// same one in a file from the store.
const startProgram = (folder, at, flags) => {
  if (writtenTo.size) saveSettings();
  if (!hasNew) return;
  let [which, found] = [-1, null];
  for (const before = {}; !found;) {
    which = refer(folder, at, flags & 0x100 ? n.nofollow : 0);
    found = which < 0 ? null : placeOfOpen(which, true);
    if (!found && (which < 0 || !isReplaced(which, before))) return;
  }
  const { f, name, dir } = found;
  const about = aboutOpen(which);
  if (!about) return;
  const mode = about.readUInt16LE(28);
  if ((mode & 0o170000) !== 0o100000 || !(mode & 0o111) || about.readUInt32LE(16) !== 1) return;
  // What was there when the command started has its rights. Something older that was put there since has changed too.
  if (given.has(idOf(which)?.id) || !isNew({ second: about.readBigInt64LE(96), part: about.readUInt32LE(104) })) return;
  const open = call("openat", -100, "/proc/self/fd/" + which, 0x80000, 0);
  if (open < 0) return;
  opened.push(open);
  // As long as somebody writes to it, it can't be started either.
  if (!does("fcntl", open, 1024, 0) && error === 11) return;
  call("fcntl", open, 1024, 2);
  const disk = stat(dir)?.disk;
  for (const pool of pools) {
    while (pool.disk === disk && !f.other?.has(pool) && (pool.f.length || lookAgain(pool, "f") || takeBack(pool))) {
      const was = pool.f.shift();
      const next = pool.path + "/t" + process.pid;
      // Another command of the session may have taken it.
      if (!does("rename", pool.path + "/" + was, next)) continue;
      const id = idOf(next)?.id;
      const result = copy(open, next, about) || (claim(f, name, id) ? renameWith(next, dir + "/" + name, 0) : 5);
      if (!result) {
        given.set(id, [pool, was, f, name]);
        return;
      }
      // Another disk after all.
      if (result === 18) (f.other ??= new Set()).add(pool);
      call("unlink", next);
      break;
    }
  }
};
// All that the kernel says about something open.
const aboutOpen = (open) => { const about = Buffer.alloc(256); return does("statx", open, "", 0x1000, 0x7ff, about) ? about : null; };
// Puts what is in a file into another one, with its rights, its group, and when it was read and changed.
const copy = (from, path, about) => {
  const to = call("openat", -100, path, 0x80041 | n.nofollow, 0o600);
  if (to < 0) return error;
  const at = new BigInt64Array(1);
  let got;
  while ((got = call("copy_file_range", from, at, to, 0, 1 << 30, 0)) > 0);
  const result = got < 0 ? error : 0;
  giveFacts(to, about);
  return result;
};
const giveFacts = (open, about) => {
  call("fchown", open, -1, about.readUInt32LE(24));
  call("fchmod", open, about.readUInt16LE(28) & 0o7777);
  // Seconds and their parts.
  call("futimens", open, new BigInt64Array([64, 112].flatMap((one) => [about.readBigInt64LE(one), BigInt(about.readUInt32LE(one + 8))])));
  call("close", open);
};
// When there is nothing left in the store: a program that isn't running gets a file of its own again.
const takeBack = (pool) => {
  for (const [id, [from, , f, name]] of given) {
    if (from !== pool || !f) continue;
    const [path, next] = ["/proc/self/fd/" + f.open + "/" + name, pool.path + "/t" + process.pid];
    const open = idOf(path)?.id === id ? call("openat", -100, path, 0x80000 | n.nofollow, 0) : -1;
    if (open < 0) continue;
    // Refused if it is open anywhere else.
    const isMade = does("fcntl", open, 1024, 1) && !copy(open, next, aboutOpen(open));
    call("close", open);
    const aside = isMade && claim(f, name, idOf(next)?.id) ? putAside(path) : null;
    if (aside && !after(renameWith(next, path, 0), aside) && lookAgain(pool, "f")) return true;
    call("unlink", next);
  }
  return false;
};

const makeFolder = (folder, at, mode) => {
  const found = placeOf(folder, at);
  if (!found || found.closed === true) return;
  const { f, name, dir, closed } = found;
  if (f.trees !== undefined) return makeTree(f, name, mode);
  if (noMoreThere(f)) return 1;
  const [path, umask] = [dir + "/" + name, umaskOf()];
  if (isThere(found)) return 17;
  const next = closed ? held.find((one) => one.path === f.path + "/" + name) : undefined;
  if (closed && !next) return;
  const taken = closed ? undefined : take("d", mode & 0o7777 & ~umask, found);
  if (taken !== undefined) return taken;
  if (!withUmask(umask, () => does("mkdir", path, mode & 0o7777))) return error;
  // The command has no rights there, so what it makes in it is made here too.
  const open = openExactlyIn(dir, name);
  if (open < 0) return 0;
  if (f.own) claim(f, name, idOf(open).id);
  lookAfter(open, next ?? { never: new Map(), isUnread: f.isUnread || Boolean(f.own), isNew: true });
  return 0;
};

const remove = (folder, at, flags) => {
  const found = placeOf(folder, at);
  if (!found || found.closed && found.f.tree === undefined) return;
  const isIts = isOwn(found);
  if (isIts === undefined) return 2;
  if (!isIts) return tellTaken(found.f, found.name);
  const path = found.dir + "/" + found.name;
  const s = lstat(path);
  let result = found.f.inTrees ? removeInTree(found.f, found.name, Boolean(flags & 0x200)) : undefined;
  if (result || result === 0 && (found.closed || !(flags & 0x200))) return result;
  if (!(flags & 0x200)) {
    const aside = putAside(path);
    result = after(does("unlink", path) ? 0 : error, aside);
    // Some programs write to the settings themselves, and have this file only for as long as that takes.
    if (found.f.isCopy && writtenTo.size) saveSettings();
    return result;
  }
  result ??= removeFolder(path) ?? (does("rmdir", path) ? 0 : error);
  if (result) return result;
  const gone = s ? known.get(folderKey(s)) : undefined;
  if (gone) { known.delete(folderKey(s)); lookWhere(); call("close", gone.open); }
  return 0;
};

const move = (folder, at, toFolder, toAt, flags) => {
  let [from, to] = [placeOf(folder, at), placeOf(toFolder, toAt)];
  if (to?.closed && to.f.copy && to.name === "config" && !flags) to = copyOf(to.f);
  if (from?.f.inTrees || to?.f.inTrees) {
    if (from?.f !== to?.f) { if ([from, to].some((one) => one && noMoreThere(one.f))) return 1; }
    else { const result = moveInTree(from.f, from.name, to.name, flags); if (result !== undefined) return result; }
  }
  if (from?.closed || to?.closed || !from && !to) return;
  if (!from || !to) {
    // The rights of a folder stay behind when something leaves it. A file is opened here then.
    if (flags & 2) return 18;
    if (from) to = inWritable(toFolder, toAt);
    else {
      from = inWritable(folder, at);
      if (from && lstat(from.dir + "/" + from.name)?.isFolder) return moveFolder(from.dir + "/" + from.name, to, flags);
    }
    if (!from || !to) return 18;
  }
  const [isIts, isItsTo] = [isOwn(from), isOwn(to)];
  if (isIts === undefined) return 2;
  if (isItsTo === false) tellTaken(to.f, to.name);
  if (!isIts || isItsTo === false) return;
  const [path, pathTo] = [from.dir + "/" + from.name, to.dir + "/" + to.name];
  if (to.f.isCopy && !lstat(path)?.isFile) return;
  if (to.f.own && !claim(to.f, to.name, idOf(path)?.id)) return 5;
  if (from.f.own && flags & 2 && isItsTo && !claim(from.f, from.name, idOf(pathTo)?.id)) return 5;
  const aside = isItsTo && !flags ? putAside(pathTo) : null;
  const result = after(to.f.isCopy && !flags ? renameToCopy(path, pathTo) : renameWith(path, pathTo, flags), aside);
  if (to.f.isCopy && to.name === "config" && !result) { writtenTo.add(to.f); saveSettings(); }
  if (!result && stat(pathTo)?.isFolder) lookWhere();
  return result;
};

const moveFolder = (path, to, flags) => {
  const pathTo = to.dir + "/" + to.name;
  if (to.f.inTrees || to.f.isCopy) return 18;
  const old = lstat(pathTo);
  if (old) {
    if (flags & 1) return 17;
    if (!old.isFolder) return 20;
    if (!isOwn(to)) return tellTaken(to.f, to.name);
    if (namesIn(pathTo).length) return 39;
  }
  if (isFilled(path, to, old)) return 0;
  // Then it is looked after with all that is in it, as a new one is when there is nothing left in the store.
  if (to.f.own && !claim(to.f, to.name, idOf(path)?.id)) return 5;
  const result = renameWith(path, pathTo, flags);
  if (!result) lookWhere();
  return result;
};
// A folder from the store takes the name, or an empty one there that has rights, and gets all that is in the other one.
const isFilled = (path, to, old) => {
  const [pathTo, s] = [to.dir + "/" + to.name, lstat(path)];
  const id = old ? idOf(pathTo)?.id : undefined;
  if (old && (!given.has(id) && !there.has(id) || !isPlain(pathTo))) return false;
  const open = call("openat", -100, path, 0x280000 | n.nofollow, 0);
  if (open < 0) return false;
  opened.push(open);
  const about = aboutOpen(open);
  if (!s || !about || (s.permissions & 0o700) !== 0o700 || s.disk !== stat(to.dir)?.disk || !isPlain(path)) return false;
  if (!old && take("d", 0o700, to) !== 0) return false;
  const moved = [];
  while (!does("rmdir", path)) {
    let isStuck = error !== 39;
    for (const name of isStuck ? [] : namesIn(path)) {
      const result = renameWith(path + "/" + name, pathTo + "/" + name, 1);
      if (!result) moved.push(name);
      else if ((isStuck = result !== 2)) break;
    }
    if (!isStuck) continue;
    for (const name of moved) renameWith(pathTo + "/" + name, path + "/" + name, 1);
    if (!old && removeFolder(pathTo) === undefined) call("rmdir", pathTo);
    return false;
  }
  const made = call("open", pathTo, 0x80000 | n.nofollow, 0);
  if (made >= 0) giveFacts(made, about);
  return true;
};

// Everything is done in the folders themselves here, and nothing can be said of a call before its folder is open.
const openProject = () => false;
const isElsewhere = () => false;
const actMore = (number, given, how) => {
  const here = 0xffffff9cn;
  switch (number) {
    case n.linkat: return makeLink(given[0], given[1], given[2], given[3], how(4));
    case n.link: return makeLink(here, given[0], here, given[1], 0);
    case n.symlinkat: return makePointer(given[0], given[1], given[2]);
    case n.symlink: return makePointer(given[0], here, given[1]);
    case n.mknodat: return makeNode(given[0], given[1], how(2));
    case n.mknod: return makeNode(here, given[0], how(1));
    case n.bind: return nameSocket(how(0), given[1], how(2));
    case n.execve: return startProgram(here, given[0], 0);
    case n.execveat: return startProgram(given[0], given[1], how(4));
    case n.truncate: return shorten(given[0], given[1]);
    case n.fchmodat:
    case n.fchmodat2: return changeMode(given[0], given[1], how(2));
    case n.chmod: return changeMode(here, given[0], how(1));
  }
  return aboutSignal(number, how(0), how(1));
};
// Git writes new settings beside the copy of them that it has here.
const changeMode = (folder, at, mode) => {
  const text = textAt(at);
  const found = text !== null && /(?:^|\/)config\.lock$/.test(text) ? placeIn(folder, text) : null;
  if (found?.f.isCopy) return does("chmod", found.dir + "/" + found.name, mode & 0o7777) ? 0 : error;
};
// This process and the one above it aren't there for the command, whose text is among their arguments: pkill finds them by that.
const aboutSignal = (number, given, signal) => {
  const who = number === n.pidfd_send_signal ? Number(/^Pid:\s*(\d+)/m.exec(readText("/proc/" + asker + "/fdinfo/" + given) ?? "")?.[1]) : given;
  if (!signal || who !== process.pid && who !== first) return;
  // One in a sandbox of its own has other process numbers.
  return /^NSpid:\s*\d+\s+\d/m.test(readText("/proc/" + asker + "/status") ?? "") ? undefined : 3;
};
${BUN_PROCESS_FILES}
// In a worktree that belongs to another session, there is nothing but files to be made.
const noMoreThere = (f) => Boolean(f.inTrees) && isShut(f);

// For a second name of the file that a link leads to, and not of the link: where that is, for the program. undefined when the kernel
// has to follow it.
const ledTo = (folder, at) => {
  let path = textAt(at);
  for (let i = 0; path !== null && i < 40; i += 1) {
    const here = asSeen(folder, path);
    const to = readlink(here);
    if (to === null) return path;
    if (stat(here.replace(/[^/]*$/, ""))?.disk === stat("/proc/" + asker + "/root/proc")?.disk) {
      // The link of a process can say something else than where it leads.
      const [s, its] = [stat(here), to.startsWith("/") ? lstat(asSeen(folder, to)) : null];
      return s && its && folderKey(s) === folderKey(its) ? to : undefined;
    }
    if (to === "" || to.endsWith("/")) return;
    path = to.startsWith("/") ? to : path.replace(/[^/]*$/, () => to);
  }
};
const makeLink = (folder, given, toFolder, toAt, flags) => {
  const at = flags & 0x400 ? ledTo(folder, given) : given;
  if (at === undefined) return;
  let [from, to] = [placeOf(folder, at), placeOf(toFolder, toAt)];
  if (from?.closed || to?.closed || !from && !to || to && noMoreThere(to.f)) return;
  if (!from || !to) {
    // The other one is a folder that the command has all rights to, as with a file that is moved.
    if ((from ?? to).f.isCopy) return 18;
    if (from) {
      if (noMoreThere(from.f)) return;
      to = inWritable(toFolder, toAt);
    } else from = inWritable(folder, at);
    if (!from || !to) return 18;
  }
  const [path, pathTo] = [from.dir + "/" + from.name, to.dir + "/" + to.name];
  const isIts = isOwn(from);
  if (isIts === undefined) return 2;
  if (!isIts || flags & 0x400 && lstat(path)?.isLink) return;
  if (isThere(to)) return 17;
  if (!claim(to.f, to.name, idOf(path)?.id)) return 5;
  return does("link", path, pathTo) ? 0 : error;
};

const makePointer = (textIsAt, folder, at) => {
  const found = allowed(folder, at);
  const text = found ? textAt(textIsAt) : null;
  if (text === null || noMoreThere(found.f)) return;
  if (isThere(found)) return 17;
  const path = found.dir + "/" + found.name;
  if (!does("symlink", text, path)) return error;
  if (found.f.own) claim(found.f, found.name, idOf(path)?.id);
  return 0;
};

const makeNode = (folder, at, whole) => {
  const kind = whole & 0o170000;
  const letter = kind === 0o010000 ? "p" : kind === 0 || kind === 0o100000 ? "f" : null;
  const found = letter ? allowed(folder, at) : null;
  if (!found || noMoreThere(found.f)) return;
  const path = found.dir + "/" + found.name;
  if (isThere(found)) return 17;
  const mode = whole & 0o7777 & ~umaskOf();
  const taken = letter === "p" ? take(letter, mode, found) : undefined;
  if (taken !== undefined) return taken;
  if (!withUmask(0, () => does("mknodat", -100, path, kind | mode, 0))) return error;
  if (found.f.own) claim(found.f, found.name, idOf(path)?.id);
  return 0;
};

// Gives a socket of the command its name.
const nameSocket = (number, at, length) => {
  const address = length < 2 || length > 110 ? null : memory(at, length);
  if (address?.readUInt16LE(0) !== 1) return;
  const end = address.indexOf(0, 2);
  const path = address.toString("latin1", 2, end < 0 ? length : end);
  // A name that isn't in any folder, or that of a folder.
  if (path === "" || path.endsWith("/")) return;
  const found = placeIn(0xffffff9cn, path);
  if (!found || found.closed || noMoreThere(found.f)) return;
  const { f, name, dir } = found;
  if (isThere(found)) return 98;
  const seen = readlink(dir) + "/" + name;
  const socket = sameOpen(number);
  if (socket < 0) return;
  const text = Buffer.from("\x01\0" + (seen.length > 107 ? dir + "/" + name : seen) + "\0", "latin1");
  const result = withUmask(umaskOf(), () => (does("bind", socket, text, text.length) ? 0 : error));
  if (!result && f.own) claim(f, name, idOf(dir + "/" + name)?.id);
  return result;
};
// The process that a thread is of. Not every kernel opens any but the first one.
const openProcess = (thread) => {
  let whose = call("pidfd_open", thread, 0);
  if (whose < 0) whose = call("pidfd_open", Number(/^Tgid:\s*(\d+)/m.exec(readText("/proc/" + thread + "/status") ?? "")?.[1] ?? 0), 0);
  if (whose >= 0) opened.push(whose);
  return whose;
};
// The same socket or file that the command has open. A thread can have its own ones, and only newer kernels can tell.
const sameOpen = (number) => {
  let whose = call("pidfd_open", asker, 0x80);
  if (whose >= 0) opened.push(whose);
  else whose = openProcess(asker);
  if (whose < 0) return -1;
  const open = call("pidfd_getfd", whose, number, 0);
  if (open >= 0) opened.push(open);
  return open;
};

// Meanwhile the command is given its rights.
noteThere();
{
  const [control, text] = [Buffer.alloc(24), Buffer.alloc(65536)];
  const got = call("recvmsg", said, messageWith(text, control), 0x40000000);
  if (got > 0 && control.readBigUInt64LE(0) === 20n) listener = control.readInt32LE(16);
  for (const name of text.toString("latin1", 0, Math.max(got, 0)).split(" ")) for (const pool of pools) pool.all?.delete(name.replace(/^r\d+-/, ""));
  for (const pool of pools) {
    // Other commands of the session delete what this one has made from it, and the other way round.
    for (const name of namesOf(pool)) {
      const id = idOf(pool.path + "/" + name)?.id;
      if (id !== undefined && !name.includes("p")) given.set(id, [pool, name.replace(/^r\d+-/, "")]);
    }
    for (const kind of ["f", "d", "p"]) pool[kind] = pool[kind].filter((name) => pool.all.has(name));
  }
  if (listener >= 0) {
    // Answers without a detour over another processor. Newer kernels only.
    call("ioctl", listener, 0x40082104, 1);
    // A folder that is looked after stays open, so that no other one gets its number.
    const most = new BigUint64Array(2);
    call("prlimit64", 0, 7, 0, most);
    most[0] = most[1];
    call("prlimit64", 0, 7, most, 0);
    held.forEach((f) => beginHeld(f));
    for (const [path, instead] of outer) { const s = stat(path); if (s) folders.set(folderKey(s), instead); }
    // Where nothing is looked after, a path needs no second look.
    const seen = [...held.map(({ path }) => path), ...outer.map(([path]) => path)];
    const plainOnes = ["usr", "etc", "lib", "lib64", "bin", "sbin", "opt", "nix", "sys"].filter((name) => !seen.some((path) => (path + "/").startsWith("/" + name + "/")));
    elsewhere = new RegExp("^/(?:dev/(?:null|u?random|zero|tty)$|(?:" + plainOnes.join("|") + ")/)");
    // And what Git calls the settings of the person.
    const settings = covered.size > 0 ? "|\\.gitconfig|git/config" : "";
    folderName = new RegExp("(?:^|/)(?:\\.|\\.\\.|" + seen.map((path) => path.slice(path.lastIndexOf("/") + 1).replace(/[^\w]/g, "\\$&")).join("|") + settings + ")/*$");
    call("write", said, "x", 1);
  }
  call("close", said);
}
const poll = Buffer.alloc(56);
// From now on, every file that is opened is looked at.
const seeAll = () => {
  if (hasNew) return;
  hasNew = true;
  poll.writeInt32LE(-1, 32);
  call("close", changes);
};
[call("pidfd_open", command, 0), listener, above, goodvibes, hasNew ? -1 : changes, ends, leftEnds].forEach((number, i) => { poll.writeInt32LE(number, 8 * i); poll.writeInt16LE(1, 8 * i + 4); });
// Where nothing tells that a process has ended, it is looked for ended ones twice a second, and each time the command asks something.
// The time is a new one each time: what is left of it is written into it.
const within = (time) => new BigInt64Array([0n, time]);
const [status, signals] = [new Int32Array(1), Buffer.alloc(128)];
let [isDone, isAlone] = [false, above < 0];
for (;;) {
  const count = call("ppoll", poll, 7, pending.size ? within(50_000_000n) : ends < 0 ? within(500_000_000n) : 0, 0, 0);
  if (count === 0 && pending.size) settleTrees();
  const [ended, asks, gone, isLeft, tells, others, left] = count > 0 ? [6, 14, 22, 30, 38, 46, 54].map((at) => poll.readInt16LE(at)) : [0, 0, 0, 0, 0, 0, 0];
  // Read first, so that one that ends from now on is told of again.
  if (others) call("read", ends, signals, 128);
  if (left) call("read", leftEnds, signals, 128);
  if (tells && !hasNew && somethingNew()) seeAll();
  if (asks & 1) { answer(); closeOpened(); }
  else if (asks) poll.writeInt32LE(-1, 8);
  if (gone) {
    isAlone = true;
    poll.writeInt32LE(-1, 16);
  }
  if (isLeft) poll.writeInt32LE(-1, 24);
  // Whoever ended the first process wants the command to end.
  if ((gone || isLeft) && !isDone) call("kill", command, 9);
  if (count > 0 && !ended && !gone && !others && !left && ends >= 0) continue;
  let who;
  while ((who = call("waitpid", -1, status, 1)) > 0) {
    if (who !== command) continue;
    isDone = true;
    poll.writeInt32LE(-1, 0);
    if (trees.length) finishTrees();
    call("prctl", 15, String(status[0] & 127 ? 128 + (status[0] & 127) : status[0] >> 8 & 255), 0, 0, 0);
    call("pidfd_send_signal", above, 12, 0, 0);
  }
  if (who === 0 || !isAlone) continue;
  if (trees.length) finishTrees();
  for (const { aside } of pools) for (const path of aside.keys()) drop(path);
  for (const { path, above: folder, disk } of pools) if (folder && disk !== undefined) { empty(path); call("rmdir", folder); }
  if (tmuxLock >= 0) endTmux();
  call("exit", 0);
}
`;
