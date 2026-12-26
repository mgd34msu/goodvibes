import { BUN_ANSWERS, BUN_CALLS } from './mount-helper.ts';

/**
 * The first process of a command that `BUN_LANDLOCK` runs. Bun can't fork, and a third one would take too long to start, so
 * a shell waits for the command. The Bun it starts answers the calls and says by its own name in `/proc` what the command
 * is (`to 123`), or with what it has ended (`0`), and then sends USR2.
 *
 * Whoever ends the command sends the signal to its whole group or to this process, so it is passed on. INT and QUIT come
 * from a terminal, which sends them to the command too.
 */
export const SHELL_WAITS = `p=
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
exec 3<&0
BUN_BE_BUN=1 "$@" <&3 3<&- &
p=$!
exec 3<&-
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

let [every, shared, names] = [(1 << 13) - 1];
const [rules, held, outer, pools] = [[], [], [], []];
const env = new Map(environment().map((one) => { const cut = one.indexOf("="); return [one.slice(0, cut), one.slice(cut + 1)]; }));
env.delete("BUN_BE_BUN");
for (const line of rest.slice(0, Number(count)).join("").split("\n")) {
  const cut = line.indexOf(" ");
  if (cut < 0) continue;
  const [kind, value] = [line.slice(0, cut), plain(line.slice(cut + 1))];
  if (kind === "never") held.at(-1).never.set(value, true);
  else if (kind === "later") held.at(-1).never.set(value, "later");
  else if (kind === "unread") held.at(-1).isUnread = true;
  else if (kind === "held") held.push({ path: value, never: new Map() });
  else if (kind === "shared") held.push(shared = { path: value, never: new Map(), own: new Map() });
  else if (kind === "above") outer.push([value, ""]);
  else if (kind === "instead") outer.at(-1)[1] = value;
  else if (kind === "names") names = value;
  else if (kind === "pool" || kind === "brief") pools.push({ path: value, isBrief: kind === "brief" });
  else if (kind === "abi") every |= (value >= 2 ? 1 << 13 : 0) | (value >= 3 ? 1 << 14 : 0);
  else if (kind === "set") env.set(value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1));
  else if (kind === "first") env.set("PATH", env.has("PATH") ? value + ":" + env.get("PATH") : value);
  else if (kind === "tmpdir") { for (const name of ["TMPDIR", "TEMP", "TMP"]) if (/^(\/tmp|\/private\/tmp|\/var\/tmp|)$/.test(env.get(name) ?? "")) env.set(name, value); }
  else rules.push([kind, value]);
}

// Run, write, read, and shorten a file. Make anything in a folder, and so on. For a folder and for a file.
const RIGHTS = { ro: [0b1101, 0b101], rw: [every, 1 << 14 | 0b111], read: [0b100, 0b100], list: [0b1000, 0] };
const give = (set, open, which) => {
  const rule = Buffer.alloc(12);
  rule.writeBigUInt64LE(BigInt(which & every), 0);
  rule.writeInt32LE(open, 8);
  return does("landlock_add_rule", set, 1, rule, 0);
};
const allow = (set, path, which) => {
  const open = call("openat", -100, path, 0x280000 | n.nofollow, 0);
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

// Takes away all rights but the ones on the list, and becomes the command.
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
  const [stores, own] = text ? JSON.parse(text) : [[], []];
  const set = call("landlock_create_ruleset", new BigUint64Array([BigInt(every)]), 8, 0);
  if (set < 0) failed("landlock");
  // What the command can run something from, and the folders that hold a file it can run.
  const has = new Set();
  const holds = new Set();
  for (const [kind, path] of rules) {
    const s = lstat(path);
    if (!s || s.isLink || !allow(set, path, RIGHTS[kind][s.isFolder ? 0 : 1]) || (kind !== "ro" && kind !== "rw")) continue;
    has.add(path);
    if (!s.isFolder) holds.add(path.slice(0, path.lastIndexOf("/")));
  }
  // Another command of the session may just be taking something.
  const taken = stores.flatMap(([path, names]) => names.filter((name) => !allow(set, path + "/" + name, RIGHTS.rw[/^(r\d+-)?d/.test(name) ? 0 : 1])));
  // What other commands have made since the list was. Everything that is closed is there by its name.
  for (const f of sayTo ? held : []) {
    for (const name of f.own ? [] : namesIn(f.path)) {
      const path = f.path + "/" + name;
      const s = f.never.has(name) || has.has(path) ? null : lstat(path);
      if (!s || s.isLink || !allow(set, path, RIGHTS.rw[s.isFolder ? 0 : 1])) continue;
      has.add(path);
      if (!s.isFolder) holds.add(f.path);
    }
  }
  for (const [name, id] of own) {
    const open = call("openat", -100, shared.path + "/" + name, 0x280000 | n.nofollow, 0);
    if (open < 0) continue;
    const now = idOf(open);
    if (now?.id === id && now.kind !== 0o120000 && give(set, open, RIGHTS.rw[now.kind === 0o040000 ? 0 : 1])) has.add(shared.path + "/" + name);
    call("close", open);
  }
  if (env.has("PATH")) env.set("PATH", env.get("PATH").split(":").filter((folder) => isOfUse(folder, has, holds)).join(":"));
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
  return { id: about.readBigUInt64LE(32) + "." + about.readBigInt64LE(80) + "." + about.readUInt32LE(88), kind: about.readUInt16LE(28) & 0o170000 };
};

if (n.say) {
  call("prctl", 1, 9, 0, 0, 0);
  // Whoever has started it is gone already.
  if (call("getppid") !== n.above) call("exit", 126);
  become(n.say);
}
// The command ends with GoodVibes, as it does with bubblewrap.
if (!held.length) { call("prctl", 1, 9, 0, 0, 0); become(0); }

// What the command starts belongs to this process when the one above it has ended.
call("prctl", 36, 1, 0, 0, 0);
const above = call("pidfd_open", call("getppid"), 0);
const goodvibes = call("pidfd_open", Number(/^PPid:\s*(\d+)/m.exec(readText("/proc/" + call("getppid") + "/status") ?? "")?.[1] ?? 0), 0);
const pair = new Int32Array(2);
if (!does("socketpair", 1, 1, 0, pair)) failed("socketpair");
const command = startOther(all.with(START + 1, numbers + ",say=" + pair[1] + ",above=" + process.pid));
const said = pair[0];
call("close", pair[1]);
call("prctl", 15, "to " + command, 0, 0, 0);

// Makes what is missing in a store. Each thing in it has a name that is never used again.
const empty = (path) => {
  for (const name of namesIn(path)) if (/^[fdpr]\d/.test(name)) drop(path + "/" + name);
  call("rmdir", path);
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
  call("mkdir", path, 0o700);
  const s = lstat(path);
  // Anybody can make one in /tmp.
  if (!s?.isFolder || s.owner !== process.geteuid() || s.permissions & 0o77) return;
  let time = Math.floor(Date.now() / 1000);
  if (pool.isBrief) {
    // One for this command alone, beside those of others that still run.
    for (const name of namesIn(path)) {
      const [, pid] = /^(\d+)-\d+$/.exec(name) ?? [];
      if (pid && isOver(pid)) empty(path + "/" + name);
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
  const age = new Map();
  for (const name of namesIn(path)) {
    const [, by, kind, at, number] = /^(?:r(\d+)-)?([fdp])(\d+)-(\d+)/.exec(name) ?? [];
    if (!kind) continue;
    if (by && isOver(by)) { drop(path + "/" + name); continue; }
    pool[by ? "r" : kind].push(name);
    age.set(name, Number(at) * 1000 + Number(number));
    time = Math.max(time, Number(at) + 1);
  }
  for (const [kind, most] of [["f", 128], ["d", 32], ["p", 4]]) {
    pool[kind].sort((a, b) => age.get(a) - age.get(b));
    const isEnough = pool[kind].length + pool.r.filter((name) => name.includes("-" + kind)).length > most / 2;
    while (!isEnough && pool[kind].length < most) {
      made += 1;
      const name = kind + time + "-" + made + "-" + process.pid;
      if (!(kind === "d" ? does("mkdir", path + "/" + name, 0o700) : does("mknodat", -100, path + "/" + name, kind === "f" ? 0o100600 : 0o010600, 0))) break;
      pool[kind].push(name);
    }
  }
  call("close", lock);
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
const splitLine = (line) => { const cut = line.indexOf(" "); return [line.slice(0, cut), plain(line.slice(cut + 1))]; };
const shortenNames = () => {
  if ((stat(names)?.size ?? 0) < 1 << 16) return;
  const list = openNames();
  if (list < 0) return;
  const lines = (readText(names) ?? "").split("\n").slice(0, -1);
  // What another command is just about to make isn't there yet.
  const right = lines.filter((line, i) => { const [id, name] = splitLine(line); return i >= lines.length - 100 || idOf(shared.path + "/" + name)?.id === id; });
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
  for (const line of text.slice(namesRead, end).split("\n").slice(0, -1)) { const [id, name] = splitLine(line); shared.own.set(name, id); }
  namesRead = end;
};
const claim = (f, name, id) => {
  if (!f.own) return true;
  const list = openNames();
  if (list < 0) return false;
  const line = Buffer.from(id + " " + written(name) + "\n", "latin1");
  const isWritten = call("write", list, line, line.length) === line.length;
  call("close", list);
  if (isWritten) f.own.set(name, id);
  return isWritten;
};

for (const pool of pools) fill(pool);
if (names !== undefined) { shortenNames(); readNames(); }
{
  const stores = pools.map((pool) => [pool.path, namesOf(pool)]);
  const text = Buffer.from(JSON.stringify([stores, [...(shared?.own ?? [])]]) + "\n", "latin1");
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

let [listener, asker, request, writable] = [-1];
let opened = [];
const [known, folders, untold] = [new Map(), new Map(), new Map()];
const lookAfter = (open, f) => {
  const s = open < 0 ? null : stat("/proc/self/fd/" + open);
  if (!s) return;
  f.open = open;
  known.set(folderKey(s), f);
};
${BUN_ANSWERS}
// The path to the folder something lies in, as this process can follow it, and the name.
const cutPath = (folder, whole) => {
  const path = whole.replace(/\/+$/, "");
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  if (name === "" || name === "." || name === "..") return null;
  return [asSeen(folder, path.slice(0, cut + 1)), name];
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
  const s = above === undefined ? null : stat(above);
  const f = s ? known.get(folderKey(s)) : undefined;
  const dir = f ? openFolder(above) : null;
  const now = dir ? stat(dir) : null;
  return now && known.get(folderKey(now)) === f ? { f, name, dir, closed: f.never.get(name) } : null;
};
const placeOf = (folder, at) => { const path = textAt(at); return path === null ? null : placeIn(folder, path); };
const allowed = (folder, at) => { const found = placeOf(folder, at); return found && !found.closed ? found : null; };

// The same for a folder that the command has all rights to: one on the list, or anywhere in one.
const mayWrite = (dir) => {
  writable ??= new Set(rules.flatMap(([kind, path]) => { const s = kind === "rw" ? lstat(path) : null; return s?.isFolder ? [folderKey(s)] : []; }));
  let last = "";
  for (let s; (s = stat(dir)); dir += "/..") {
    const key = folderKey(s);
    if (writable.has(key)) return true;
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

// Gives something from the store its name. 17 if there is one of that name, and undefined if there is nothing to take.
const take = (kind, mode, { f, name, dir }, use) => {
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
      const used = use ? use(path) : 0;
      if (used === 2) continue;
      if (used) return used;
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
  // One that can't be listed is left to the kernel.
  if (!s || !(s.permissions & 0o400)) return;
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

// A folder that Landlock can't let be listed alone.
const openTheFolder = (id, folder, at, flags) => {
  const text = textAt(at);
  if (!text) return;
  const path = asSeen(folder, text);
  if (insteadOf(path) === undefined) return;
  const open = call("openat", -100, path, 0x280000 | flags & n.nofollow, 0);
  if (open < 0) return;
  opened.push(open);
  const instead = insteadOf("/proc/self/fd/" + open);
  if (instead === undefined) return;
  const shown = call("openat", -100, instead || "/proc/self/fd/" + open, flags & ~n.nofollow | 0x80000, 0);
  return shown < 0 ? error : handOver(id, shown, flags);
};
const insteadOf = (path) => {
  const s = stat(path);
  const which = s ? folderKey(s) : "";
  return folders.get(which) ?? (known.get(which)?.isUnread ? "" : undefined);
};

const createFile = (id, folder, at, flags, mode) => {
  if (flags & 0o10000000) return;
  if (!(flags & 0o20000103)) return flags & n.directory ? openTheFolder(id, folder, at, flags) : undefined;
  if (flags & 0o20000000) {
    // A file without a name can't be made here. Told that the disk can't do that, programs make one with a name.
    const path = textAt(at);
    return path !== null && placeIn(folder, path + "/name") ? 95 : undefined;
  }
  const found = allowed(folder, at);
  if (!found) return;
  const { f, name, dir } = found;
  const path = dir + "/" + name;
  for (let i = 0; i < 5; i += 1) {
    let [open, result, isNew] = [-1, 0, false];
    const s = lstat(path);
    if (s) {
      if ((flags & 0o300) === 0o300) return 17;
      if (!s.isFile || !isOwn(found)) return;
      open = call("openat", -100, path, flags & ~0o100 | n.nofollow | 0x80000, 0);
      result = open < 0 ? error : 0;
    } else if (!(flags & 0o100)) {
      return 2;
    } else {
      const umask = umaskOf();
      isNew = true;
      // Where everything can be read, the command needs no more than what it gets here.
      result = f.own || f.isUnread ? take("f", mode & 0o7777 & ~umask, found, (from) => {
        if (open >= 0) call("close", open);
        open = call("openat", -100, from, flags & ~0o300 | n.nofollow | 0x80000, 0);
        return open < 0 ? error : 0;
      }) : undefined;
      if (result === undefined) {
        open = withUmask(umask, () => call("openat", -100, path, flags | 0o200 | n.nofollow | 0x80000, mode));
        result = open < 0 ? error : 0;
        if (!result && f.own) claim(f, name, idOf(open).id);
      } else if (result && open >= 0) {
        call("close", open);
        open = -1;
      }
      if (result === 17) continue;
    }
    if (open < 0) return result;
    const value = handOver(id, open, flags);
    // The program has ended meanwhile, or asks again. Its lock would stay for good.
    if (value === undefined && isNew) call("unlink", path);
    return value;
  }
  return 17;
};

const makeFolder = (folder, at, mode) => {
  const found = placeOf(folder, at);
  if (!found || found.closed === true) return;
  const { f, name, dir, closed } = found;
  const [path, umask] = [dir + "/" + name, umaskOf()];
  if (lstat(path)) return 17;
  const next = closed ? held.find((one) => one.path === f.path + "/" + name) : undefined;
  if (closed && !next) return;
  const taken = closed ? undefined : take("d", mode & 0o7777 & ~umask, found);
  if (taken !== undefined) return taken;
  if (!withUmask(umask, () => does("mkdir", path, mode & 0o7777))) return error;
  // The command has no rights there, so what it makes in it is made here too.
  const open = call("openat2", Number(dir.slice(14)), name, new BigUint64Array([BigInt(0x280000 | n.nofollow), 0n, 4n]), 24);
  if (open < 0) return 0;
  if (f.own) claim(f, name, idOf(open).id);
  lookAfter(open, next ?? { never: new Map(), isUnread: f.isUnread || Boolean(f.own) });
  return 0;
};

const remove = (folder, at, flags) => {
  const found = allowed(folder, at);
  if (!found) return;
  const isIts = isOwn(found);
  if (isIts === undefined) return 2;
  if (!isIts) return;
  const path = found.dir + "/" + found.name;
  if (!(flags & 0x200)) {
    const aside = putAside(path);
    return after(does("unlink", path) ? 0 : error, aside);
  }
  const s = lstat(path);
  const result = removeFolder(path) ?? (does("rmdir", path) ? 0 : error);
  if (result) return result;
  const gone = s ? known.get(folderKey(s)) : undefined;
  if (gone) { known.delete(folderKey(s)); call("close", gone.open); }
  return 0;
};

const move = (folder, at, toFolder, toAt, flags) => {
  let [from, to] = [placeOf(folder, at), placeOf(toFolder, toAt)];
  if (from?.closed || to?.closed || !from && !to) return;
  if (!from || !to) {
    // The rights of a folder stay behind when something leaves it. Told that it is another disk, programs copy.
    if ((from ?? to).f.own || flags & 2 || to?.f.isUnread) return 18;
    if (from) to = inWritable(toFolder, toAt);
    else {
      from = inWritable(folder, at);
      if (from && lstat(from.dir + "/" + from.name)?.isFolder) return 18;
    }
    if (!from || !to) return 18;
  }
  const [isIts, isItsTo] = [isOwn(from), isOwn(to)];
  if (isIts === undefined) return 2;
  if (!isIts || isItsTo === false) return;
  const [path, pathTo] = [from.dir + "/" + from.name, to.dir + "/" + to.name];
  if (to.f.own && !claim(to.f, to.name, idOf(path)?.id)) return 5;
  if (from.f.own && flags & 2 && isItsTo && !claim(from.f, from.name, idOf(pathTo)?.id)) return 5;
  const aside = isItsTo && !flags ? putAside(pathTo) : null;
  return after(renameWith(path, pathTo, flags), aside);
};

const actMore = (number, given, how) => {
  const here = 0xffffff9cn;
  switch (number) {
    case n.linkat: return makeLink(given[0], given[1], given[2], given[3], how(4));
    case n.link: return makeLink(here, given[0], here, given[1], 0);
    case n.symlinkat: return makePointer(given[0], given[1], given[2]);
    case n.symlink: return makePointer(given[0], here, given[1]);
    case n.mknodat: return makeNode(given[0], given[1], how(2));
    case n.mknod: return makeNode(here, given[0], how(1));
    case n.bind:
    case n.connect: return atSocket(number === n.bind, how(0), given[1], how(2));
  }
};

const makeLink = (folder, at, toFolder, toAt, flags) => {
  const [from, to] = [placeOf(folder, at), placeOf(toFolder, toAt)];
  if (from?.closed || to?.closed || !from && !to) return;
  if (!from || !to) return 18;
  const [path, pathTo] = [from.dir + "/" + from.name, to.dir + "/" + to.name];
  const isIts = isOwn(from);
  if (isIts === undefined) return 2;
  if (!isIts || flags & 0x400 && lstat(path)?.isLink) return;
  if (lstat(pathTo)) return 17;
  if (!claim(to.f, to.name, idOf(path)?.id)) return 5;
  return does("link", path, pathTo) ? 0 : error;
};

const makePointer = (textIsAt, folder, at) => {
  const found = allowed(folder, at);
  const text = found ? textAt(textIsAt) : null;
  if (text === null) return;
  const path = found.dir + "/" + found.name;
  if (!does("symlink", text, path)) return error;
  if (found.f.own) claim(found.f, found.name, idOf(path)?.id);
  return 0;
};

const makeNode = (folder, at, whole) => {
  const kind = whole & 0o170000;
  const letter = kind === 0o010000 ? "p" : kind === 0 || kind === 0o100000 ? "f" : null;
  const found = letter ? allowed(folder, at) : null;
  if (!found) return;
  const path = found.dir + "/" + found.name;
  if (lstat(path)) return 17;
  const mode = whole & 0o7777 & ~umaskOf();
  const taken = take(letter, mode, found);
  if (taken !== undefined) return taken;
  if (!withUmask(0, () => does("mknodat", -100, path, kind | mode, 0))) return error;
  if (found.f.own) claim(found.f, found.name, idOf(path)?.id);
  return 0;
};

// A socket with a name. Landlock doesn't look at who talks to one, so what others have in a shared folder is closed here.
const atSocket = (isBind, number, at, length) => {
  if (length < 3 || length > 110) return;
  const address = memory(at, length);
  if (!address || address.readUInt16LE(0) !== 1) return;
  const end = address.indexOf(0, 2);
  const path = address.toString("latin1", 2, end < 0 ? length : end);
  if (path === "") return;
  if (!isBind) {
    if (!shared) return;
    const dir = openFolder("/proc/" + asker + (path.startsWith("/") ? "/root" : "/cwd/") + path);
    const real = dir ? readlink(dir) : null;
    if (!real?.startsWith(shared.path + "/")) return;
    const [name] = real.slice(shared.path.length + 1).split("/");
    if (isOwn({ f: shared, name, dir: shared.path })) return;
    // The project of the command can lie in there too.
    return mayWrite(real.slice(0, real.lastIndexOf("/"))) ? undefined : 13;
  }
  const found = placeIn(0xffffff9cn, path);
  if (!found || found.closed) return;
  const { f, name, dir } = found;
  if (lstat(dir + "/" + name)) return 98;
  const seen = readlink(dir) + "/" + name;
  if (seen.length > 107) return;
  const whose = call("pidfd_open", Number(/^Tgid:\s*(\d+)/m.exec(readText("/proc/" + asker + "/status") ?? "")?.[1] ?? 0), 0);
  if (whose < 0) return;
  opened.push(whose);
  const socket = call("pidfd_getfd", whose, number, 0);
  if (socket < 0) return;
  opened.push(socket);
  const text = Buffer.from("\x01\0" + seen + "\0", "latin1");
  const result = withUmask(umaskOf(), () => (does("bind", socket, text, text.length) ? 0 : error));
  if (!result && f.own) claim(f, name, idOf(dir + "/" + name)?.id);
  return result;
};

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
    for (const f of held) lookAfter(openExactly(f.path), f);
    for (const [path, instead] of outer) { const s = stat(path); if (s) folders.set(folderKey(s), instead); }
    call("write", said, "x", 1);
  }
  call("close", said);
}
const poll = Buffer.alloc(32);
[call("pidfd_open", command, 0), listener, above, goodvibes].forEach((number, i) => { poll.writeInt32LE(number, 8 * i); poll.writeInt16LE(1, 8 * i + 4); });
// Bun's other threads take the signal that a process has ended, so it is looked for ended ones twice a second.
const wait = new BigInt64Array([0n, 500_000_000n]);
let [isDone, isAlone] = [false, above < 0];
for (;;) {
  const count = call("ppoll", poll, 4, wait, 0, 0);
  const [ended, asks, gone, isLeft] = count > 0 ? [6, 14, 22, 30].map((at) => poll.readInt16LE(at)) : [0, 0, 0, 0];
  if (asks & 1) { answer(); for (const one of opened) call("close", one); opened = []; }
  else if (asks) poll.writeInt32LE(-1, 8);
  if (gone) {
    isAlone = true;
    poll.writeInt32LE(-1, 16);
  }
  if (isLeft) poll.writeInt32LE(-1, 24);
  // Whoever ended the first process wants the command to end.
  if ((gone || isLeft) && !isDone) call("kill", command, 9);
  if (count > 0 && !ended && !gone) continue;
  const status = new Int32Array(1);
  let who;
  while ((who = call("waitpid", -1, status, 1)) > 0) {
    if (who !== command) continue;
    isDone = true;
    poll.writeInt32LE(-1, 0);
    call("prctl", 15, String(status[0] & 127 ? 128 + (status[0] & 127) : status[0] >> 8 & 255), 0, 0, 0);
    call("pidfd_send_signal", above, 12, 0, 0);
  }
  if (who === 0 || !isAlone) continue;
  for (const { aside } of pools) for (const path of aside.keys()) drop(path);
  for (const { path, above: folder, disk } of pools) if (folder && disk !== undefined) { empty(path); call("rmdir", folder); }
  call("exit", 0);
}
`;
