/**
 * Files and folders on another computer, for the agent's tool for reading: the lines of a text are looked for there, and
 * everything else is fetched in pieces and shown by the same functions as a file on this computer.
 */
import { fileSizeText, unrefTimer } from '@goodvibes/contracts';
import {
  fromColumn,
  HEAD_BYTES,
  MAX_READ_OUTPUT_CHARS,
  NO_TEMPORARY_FILE,
  paceProgress,
  rangeOf,
  realPathOf,
  showFile,
  showFolder,
  shownPlace,
  whyNotBehindLinks,
  wholeSize,
  type BehindLinks,
  type ReadInput,
  type ToolExecutionContext,
  type ToolRunOutput,
} from '@goodvibes/tools-core';

const NOT_THERE = 'Use `glob` to locate the exact path in the workspace.';

/** The part that runs on the other computer. Texts are decoded, cut and counted as `file-text.ts` and `large-file-reader.ts` of the tools do it. */
export const PYTHON_SSH_FILES = String.raw`
PIECE = 1024 * 1024
CONTROLS = re.compile(rb"[\x01-\x08\x0e-\x1a\x1c-\x1f]")
UTF_16 = {b"\xff\xfe": "utf-16-le", b"\xfe\xff": "utf-16-be"}
# The requests that read just now, and whether each of them was stopped
READS = {}
THIS_READ = threading.local()

class NotRead(Exception):
  pass

def go_on_reading():
  if READS.get(getattr(THIS_READ, "rid", None)):
    raise NotRead("Stopped.")

class Behind(Exception):
  """Where a path leads that goes through a link, and what else the file is called. Nothing was done there yet."""

# By the number of the disk: when all folders were looked through, and the names of each file with several, by its number
WALKS = {}

def looked_at(path):
  try:
    return os.lstat(path)
  except (OSError, ValueError):
    return None

def look_through(disk):
  walk = {"since": time.time(), "begun": time.monotonic(), "names": {}}
  folders = [ROOT]
  while folders:
    folder = folders.pop()
    there = looked_at(folder)
    if not there or there.st_dev != disk:
      continue
    go_on_reading()
    is_in_git = ".git" in folder.split("/")
    try:
      with os.scandir(folder) as entries:
        for entry in entries:
          if entry.is_dir(follow_symlinks=False):
            if entry.name != "node_modules" and not (is_in_git and entry.name == "objects"):
              folders.append(entry.path)
          elif entry.is_file(follow_symlinks=False):
            file = looked_at(entry.path)
            if file and file.st_nlink > 1:
              walk["names"].setdefault(file.st_ino, []).append(entry.path)
    except OSError:
      # Then nothing in it can be used either.
      pass
  WALKS[disk] = walk
  return walk

def other_names(path, file=None, asked_at=None):
  # What else a file is called in the workspace (hard links), as "hard-links.ts" of the sandbox finds it.
  file = file or looked_at(path)
  if not file or not stat.S_ISREG(file.st_mode) or file.st_nlink < 2:
    return []
  asked_at = time.monotonic() if asked_at is None else asked_at
  walk = WALKS.get(file.st_dev) or look_through(file.st_dev)
  while True:
    known = [(name, looked_at(name)) for name in walk["names"].get(file.st_ino, [])]
    names = [name for name, now in known if now and (now.st_ino, now.st_dev) == (file.st_ino, file.st_dev)]
    # One that it got since would have changed its time. Those outside of the workspace aren't found.
    if len(names) == file.st_nlink or file.st_ctime < walk["since"] - 2 or walk["begun"] >= asked_at:
      return [name for name in names if name != path]
    walk = look_through(file.st_dev)

def behind_links(path):
  # Goes along a path as the system does, so that "link/.." is the folder above the one the link leads to.
  is_full = path == ROOT or path.startswith(ROOT.rstrip("/") + "/")
  left = path[len(ROOT):].split("/") if is_full else path.split("/")
  if path.startswith("/") and not is_full:
    return None
  left.reverse()
  at = ROOT
  has_links = False
  while left:
    name = left.pop()
    if name in ("", "."):
      continue
    if name == "..":
      at = os.path.dirname(at)
      continue
    nxt = os.path.join(at, name)
    if not os.path.islink(nxt):
      at = nxt
      continue
    try:
      os.stat(nxt)
    except OSError as err:
      if err.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
        return {"real": nxt, "isDead": True}
    has_links = True
    target = os.readlink(nxt)
    left.extend(reversed(target.split("/")))
    if target.startswith("/"):
      at = "/"
  return {"real": at, "isDead": False} if has_links else None

def look_behind(path):
  # Where the path leads, and in "folders" what it and each folder above it stand for: a rule can be for one of them.
  if not isinstance(path, str) or "\x00" in path:
    return None
  behind = behind_links(path)
  if behind and is_prot_gv(behind["real"]):
    raise PermissionError("Refused symlink escape into .goodvibes/")
  names = [name for name in path.split("/") if name not in ("", ".")]
  if behind and not path.startswith("/") and ".." not in names:
    leads = [(folder, behind_links(folder)) for folder in ("/".join(names[:n + 1]) for n in range(len(names)))]
    behind["folders"] = {folder: there["real"] for folder, there in leads if there}
  return behind

def seen_behind(path):
  behind = look_behind(path)
  if not isinstance(path, str) or (behind and behind["isDead"]):
    return Behind(behind, [])
  names = other_names(os.path.normpath(behind["real"] if behind else os.path.join(ROOT, path)))
  if any(is_prot_gv(name) for name in names):
    raise PermissionError("Refused access to a file that is also in .goodvibes/")
  return Behind(behind, names)

def place_of(params):
  # The file or folder of a tool. For a path with a link in it, and for a file with several names, the computer of the
  # session decides whether the tool goes there, and then asks with the real path and the one it was called with.
  path = params["path"]
  called_as = params.get("calledAs")
  if params.get("asksBehindLinks"):
    there = seen_behind(called_as or path)
    behind, names = there.args
    is_known = (behind and behind["real"]) == (os.path.normpath(os.path.join(ROOT, path)) if called_as else None)
    if not is_known or set(names) != {os.path.join(ROOT, name) for name in params.get("alsoCalled") or []}:
      raise there
  full = check_gv_path(path)
  if called_as and os.path.realpath(full) != full:
    raise PermissionError(called(params) + " leads somewhere else since a moment ago.")
  up = re.match(r"(?:.*/)?\.\.(?=/|$)", path, re.S)
  if up:
    # A folder that isn't there can't be left again.
    os.stat(os.path.join(ROOT, up.group()))
  return full

def called(params):
  return '"' + str(params.get("calledAs") or params.get("path")) + '"'

def why_not_read(params, err):
  # In the words the tool has on the computer of the session.
  path = str(params.get("path"))
  name = called(params)
  if err.errno == errno.ENOENT:
    in_tmp = re.match(r"\$(?:TMPDIR|\{TMPDIR\})/(.+)", path)
    if not in_tmp:
      return "File not found: " + name + ". " + ${JSON.stringify(NOT_THERE)}
    if not os.path.lexists(os.path.join(os.environ.get("TMPDIR") or "/", in_tmp.group(1))):
      return name + ${JSON.stringify(` ${NO_TEMPORARY_FILE}`)}
    return "Path " + name + ' escapes workspace root "' + ROOT + '"'
  if err.errno == errno.ENOTDIR:
    return name + " has a non-directory parent component."
  if err.errno is not None:
    return "Unable to open " + name + ": " + errno.errorcode.get(err.errno, "EIO") + ": " + os.strerror(err.errno).lower()
  if "\x00" not in path and not is_within_root(os.path.abspath(os.path.join(ROOT, path))):
    return "Path " + name + ' escapes workspace root "' + ROOT + '"'
  return str(err)

def decoded(data):
  # A text and its encoding. In a "mixed" one, a byte that is no text is a character of its own.
  try:
    return data.decode("utf-8"), "utf-8"
  except UnicodeDecodeError:
    pass
  text = data.decode("utf-8", "surrogateescape")
  if re.search("[^\x00-\x7f\udc80-\udcff]", text):
    return text, "mixed"
  if re.search("[\udc80-\udc9f]", text):
    return data.decode("cp1252", "surrogateescape").translate({0xdc00 + odd: odd for odd in (0x81, 0x8d, 0x8f, 0x90, 0x9d)}), "cp1252"
  return data.decode("latin-1"), "latin-1"

def text_of(data):
  if len(data) % 2 == 0 and data[:2] in UTF_16:
    return data.decode(UTF_16[data[:2]], "surrogatepass")
  text, encoding = decoded(data)
  return re.sub("[\udc80-\udcff]", "\ufffd", text) if encoding == "mixed" else text

def whole_characters(data):
  # How many bytes of a UTF-8 text there are without the part of a character it ends with.
  lead = len(data) - 1
  while lead > len(data) - 4 and lead > 0 and data[lead] & 0xc0 == 0x80:
    lead -= 1
  first = data[lead] if data else 0
  return lead if lead + (4 if first >= 0xf0 else 3 if first >= 0xe0 else 2 if first >= 0xc0 else 1) > len(data) else len(data)

def holds_text(data):
  if b"\0" not in data or not CONTROLS.search(data) or (len(data) % 2 == 0 and data[:2] in UTF_16):
    return True
  try:
    data.decode("utf-8")
    return True
  except UnicodeDecodeError:
    return False

def begins_as_text(head, is_all):
  # Of a file that is too large to be looked at as a whole.
  if head[:2] in UTF_16:
    return "\0" not in head.decode(UTF_16[head[:2]], "replace")
  if not is_all:
    head = head[:whole_characters(head)]
  if b"\0" in head:
    return False
  try:
    head.decode("utf-8")
    return True
  except UnicodeDecodeError:
    return not CONTROLS.search(head)

def counted_as_there(text):
  # Characters count as in JavaScript, which has two for some.
  return re.sub("[\U00010000-\U0010ffff]", lambda one: chr(0xd7c0 + (ord(one.group()) >> 10)) + chr(0xdc00 + (ord(one.group()) & 0x3ff)), text)

def lines_of_text(text, start, column, end, room):
  total = text.count("\n") + 1
  lines = []
  if start <= total and start <= end:
    for line in text.split("\n", start - 1)[-1].split("\n", end - start + 1)[:end - start + 1]:
      line = counted_as_there(line)
      lines.append((line if lines else line[column - 1:])[:room + 1])
      room -= len(lines[-1]) + 1
      if room < 0:
        break
  return lines, total

def text_pieces(fd):
  # Whole lines, or a part of a line that is longer than a piece: the bytes, the number of the first line, how many line
  # ends there are, and how many bytes of the first line came before.
  line = 1
  before = 0
  rest = b""
  decoder = None
  is_first = True
  while True:
    go_on_reading()
    more = os.read(fd, PIECE if decoder else PIECE - len(rest))
    if not more:
      break
    if is_first and more[:2] in UTF_16:
      decoder = codecs.getincrementaldecoder(UTF_16[more[:2]])("replace")
      more = more[2:]
    is_first = False
    data = rest + (decoder.decode(more).encode("utf-8") if decoder else more)
    size = data.rfind(b"\n") + 1
    if size == 0 and len(data) >= PIECE:
      size = len(data) - 1
      while size > len(data) - 4 and data[size] & 0xc0 == 0x80:
        size -= 1
      if data[size] & 0xc0 == 0x80:
        size = len(data) - 1
    if size > 0:
      piece = data[:size]
      count = piece.count(b"\n")
      yield piece, line, count, before
      before = 0 if count else before + size
      line += count
    rest = data[size:]
  if rest:
    yield rest, line, 0, before

def lines_of_file(fd, start, column, end, room):
  # And how many lines there are, if it was read to its end: it is read no further than to the lines asked for.
  if not begins_as_text(os.pread(fd, 65536, 0), os.fstat(fd).st_size <= 65536):
    return None, None
  lines = []
  chars = 0
  skipped = column - 1
  last = 1
  ends_with_break = False
  is_enough = False
  is_at_end = True
  for data, line, count, before in text_pieces(fd):
    if is_enough:
      is_at_end = False
      break
    last = line + count
    ends_with_break = data.endswith(b"\n")
    if last >= start and line <= end and chars <= room:
      parts = text_of(data).split("\n")
      if ends_with_break:
        parts.pop()
      for i in range(max(0, start - line), min(len(parts), end - line + 1)):
        part = counted_as_there(parts[i])
        if line + i == start:
          rest = part[skipped:]
          skipped -= len(part) - len(rest)
          part = rest
        part = part[:room + 1 - chars]
        if i == 0 and before > 0 and lines:
          lines[-1] += part
        else:
          lines.append(part)
          chars += 1 if len(lines) > 1 else 0
        chars += len(part)
        if chars > room:
          break
    is_enough = last > end or chars > room
  total = last - (1 if ends_with_break and last > 1 else 0) if is_at_end else None
  return [line[:-1] if line.endswith("\r") else line for line in lines], total

def state_of(st):
  return " ".join(str(one) for one in (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns))

def bytes_at(fd, start, length):
  data = bytearray()
  while len(data) < length:
    more = os.pread(fd, length - len(data), start + len(data))
    if not more:
      break
    data += more
  return bytes(data)

def encoded(data):
  return base64.b64encode(data).decode("ascii")

def read_folder(full, params):
  with os.scandir(full) as found:
    names = [os.fsencode(entry.name).decode("utf-8", "replace") + ("/" if entry.is_dir(follow_symlinks=False) else "") for entry in found]
  names.sort(key=lambda name: name.encode("utf-16-be"))
  return {"isFolder": True, "lines": names[int(params["startLine"]) - 1:int(params["endLine"])], "totalLines": len(names)}

def read_path(full, given):
  # A folder, some lines of a text, or a part of any file ("from", "length") as long as it is in the same state.
  params = {"startLine": 1, "startColumn": 1, "endLine": 400, "maxChars": ${MAX_READ_OUTPUT_CHARS}, "wholeSize": ${wholeSize('')}, "length": 65536}
  params.update(given)
  if os.path.islink(full):
    raise PermissionError("Refused symlink read")
  if os.path.isdir(full):
    return read_folder(full, params)
  fd = os.open(full, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
  try:
    st = settled(fd, full)
    if not stat.S_ISREG(st.st_mode):
      raise NotRead(called(params) + " is not a regular file.")
    if params["path"].endswith("/"):
      raise NotRead(called(params) + " has a trailing slash on a non-directory path.")
    if "from" in params:
      data = b"" if state_of(st) != params["state"] else bytes_at(fd, int(params["from"]), int(params["length"]))
      return {"data": encoded(data)} if state_of(os.fstat(fd)) == params["state"] else {"isChanged": True}
    head = os.pread(fd, ${HEAD_BYTES}, 0)
    if not params.get("asText") and (b"%PDF-" in head or (b"\0" in head and head[:2] not in UTF_16)):
      # Most likely a picture, a document or a program, whose lines would be of no use.
      return {"head": encoded(bytes_at(fd, 0, int(params["length"]))), "sizeBytes": st.st_size, "state": state_of(st)}
    wanted = [int(params[name]) for name in ("startLine", "startColumn", "endLine", "maxChars")]
    if st.st_size <= int(params["wholeSize"]):
      data = bytes_at(fd, 0, int(params["wholeSize"]))
      lines, total = lines_of_text(text_of(data), *wanted) if holds_text(data) else (None, None)
    else:
      lines, total = lines_of_file(fd, *wanted)
    found = {"head": encoded(head), "sizeBytes": st.st_size, "state": state_of(st), "lines": lines}
    return found if total is None else dict(found, totalLines=total)
  finally:
    os.close(fd)
`.trim();

/** So much is fetched or sent at once, more the quicker it goes. The first piece of a file comes with the answer that says what it is. */
export const SMALLEST_PIECE = 64 * 1024;
const LARGEST_PIECE = 1024 * 1024;
const PIECES_AT_ONCE = 4;
/** What was fetched last stays this long, as a document is often read in parts. */
const KEPT_MS = 5 * 60_000;
const MOST_TRIES = 3;

export interface FoundFile {
  readonly isFolder?: false | undefined;
  /** The first bytes in base64. */
  readonly head: string;
  readonly sizeBytes: number;
  /** Another one as soon as the file is written to. */
  readonly state: string;
  /** Missing when they were not looked for, `null` when it holds no text. */
  readonly lines?: readonly string[] | null | undefined;
  /** Missing when the file was read no further than to the lines asked for. */
  readonly totalLines?: number | undefined;
}

interface FoundFolder {
  readonly isFolder: true;
  readonly lines: readonly string[];
  readonly totalLines: number;
}

interface FileParams extends Record<string, unknown> {
  readonly path: string;
}

/** Where a path leads that goes through a link on the other computer, or that a file there has with others. */
export interface PlaceThere {
  /** In the words of the user: from the workspace on where it is in there. Nothing for its own place. */
  readonly place: string | undefined;
  /** What else the file is called (hard links). A rule for one of its names is a rule for the file. */
  readonly names: readonly string[];
  /** The place for the path itself, and one for each folder above it that stands for another one. */
  readonly placesThere: ReadonlyMap<string, string> | undefined;
  /** Why the tools don't go there. */
  readonly why: string | undefined;
}

/** What the program there says of a path it hasn't done anything with. */
interface LookedBehind {
  readonly behind: BehindLinks & { readonly folders?: Readonly<Record<string, string>> | undefined } | null;
  readonly names: readonly string[];
  readonly root: string;
}

/** `undefined`: the path leads to its own place, and what is there has no other name. */
export function placeThere(path: string, answer: unknown): PlaceThere | undefined {
  const { behind, root, names: found } = answer as LookedBehind;
  if (behind?.isDead) return { place: undefined, names: [], placesThere: undefined, why: whyNotBehindLinks(path, behind, [root]) };
  if (!behind && found.length === 0) return undefined;
  const names = found.map((name) => shownPlace(name, root));
  if (!behind) return { place: undefined, names, placesThere: undefined, why: undefined };
  const place = shownPlace(behind.real, root);
  const folders = Object.entries(behind.folders ?? {}).map(([folder, real]) => [folder, shownPlace(real, root)] as const);
  return { place, names, placesThere: new Map([...folders, [path.trim(), place]]), why: whyNotBehindLinks(path, behind, [root]) };
}

/** What the service has judged about a call whose path goes through a link on the other computer, or whose file has several names. */
export interface JudgedCall {
  /** Where the path led the last time, when the call was judged for that too. */
  readonly known: PlaceThere | undefined;
  /** The path leads to this place now, or to none but its own. Has the call judged for it, and throws when it may not go on. */
  readonly found: (place: PlaceThere | undefined) => Promise<void>;
}

/**
 * Asks the program on the other computer to do something with a file. Of a path with a link in it that program only says
 * where it leads, and of a file with several names what the others are. It is asked again for the real path if the tools and
 * the user's rules go there. `params`: what was asked in the end.
 */
export async function throughLinks<Params extends FileParams>(ask: (params: FileParams) => Promise<unknown>, params: Params, judged: JudgedCall): Promise<{ readonly answer: unknown; readonly params: FileParams & Params }> {
  const { path } = params;
  let there = judged.known;
  for (let tries = 0; tries < MOST_TRIES; tries += 1) {
    const wanted = there?.place === undefined ? params : { ...params, path: realPathOf(path, there.place), calledAs: path };
    const answer = await ask({ ...wanted, asksBehindLinks: true, alsoCalled: there?.names });
    const { behind, root } = answer as Partial<LookedBehind>;
    if (behind === undefined || root === undefined) return { answer, params: wanted };
    there = placeThere(path, answer);
    if (there?.why !== undefined) throw new Error(there.why);
    await judged.found(there);
  }
  throw new Error(`"${path}" ${there && there.place === undefined ? 'has other names' : 'leads somewhere else'} each time it is looked at.`);
}

type ReadThere = (params: FileParams, signal: AbortSignal | undefined) => Promise<unknown>;

/** Has all from `start` on carried over in pieces, some of them at once. `onDone` hears how much is there. */
export async function inPieces(start: number, sizeBytes: number, carry: (from: number, length: number) => Promise<void>, onDone: (count: number) => void): Promise<void> {
  let next = start;
  let done = start;
  let size = SMALLEST_PIECE;
  const carryPieces = async (): Promise<void> => {
    while (next < sizeBytes) {
      const from = next;
      const length = Math.min(size, sizeBytes - from);
      next += length;
      const startedAt = performance.now();
      await carry(from, length);
      const tookMs = performance.now() - startedAt;
      size = tookMs < 200 ? Math.min(size * 2, LARGEST_PIECE) : tookMs > 500 ? Math.max(size / 2, SMALLEST_PIECE) : size;
      done += length;
      if (done < sizeBytes) onDone(done);
    }
  };
  try {
    await Promise.all(Array.from({ length: PIECES_AT_ONCE }, carryPieces));
  } finally {
    // When one piece failed, the others need not go.
    next = sizeBytes;
  }
}

export class WrittenMeanwhile extends Error {}

/** All of a file, or a `WrittenMeanwhile` when that happens to it. */
export async function fetchFile(ask: (part: { readonly from: number; readonly length: number }) => Promise<unknown>, { head, sizeBytes }: Pick<FoundFile, 'head' | 'sizeBytes'>, onFetched: (count: number) => void): Promise<Buffer<ArrayBuffer>> {
  const bytes = Buffer.allocUnsafe(sizeBytes);
  await inPieces(Math.min(bytes.write(head, 'base64'), sizeBytes), sizeBytes, async (from, length) => {
    const { data } = await ask({ from, length }) as { readonly data?: string | undefined };
    if (data === undefined || Buffer.byteLength(data, 'base64') !== length) throw new WrittenMeanwhile();
    bytes.write(data, from, 'base64');
  }, onFetched);
  return bytes;
}

/** The content of the file that was fetched or saved last. */
export interface KeptFile {
  /** `state`: what the other computer calls the state it has the file in. */
  readonly get: (path: string, state: string) => Buffer<ArrayBuffer> | undefined;
  readonly keep: (path: string, state: string, bytes: Buffer<ArrayBuffer>) => void;
}

export function keepFile(): KeptFile {
  let kept: { readonly key: string; readonly bytes: Buffer<ArrayBuffer>; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  const forget = (): void => {
    clearTimeout(kept?.timer);
    kept = undefined;
  };
  return {
    get: (path, state) => (kept?.key === `${state} ${path}` ? kept.bytes : undefined),
    keep: (path, state, bytes) => {
      forget();
      const timer = setTimeout(forget, KEPT_MS);
      unrefTimer(timer);
      kept = { key: `${state} ${path}`, bytes, timer };
    },
  };
}

type RemoteReader = (input: ReadInput, ctx: Pick<ToolExecutionContext, 'signal' | 'onProgress'>, judged: JudgedCall) => Promise<ToolRunOutput>;

/** `readThere` asks the program on the other computer, which `destination` names. */
export function createRemoteReader(readThere: ReadThere, destination: string, kept: KeptFile): RemoteReader {
  const read: RemoteReader = async (input, { signal, onProgress }, judged) => {
    const { path } = input;
    const range = rangeOf(input);
    for (let tries = 1; ; tries += 1) {
      const { answer, params } = await throughLinks((wanted) => readThere(wanted, signal), {
        path, startLine: range.start, startColumn: range.column, endLine: range.end, maxChars: MAX_READ_OUTPUT_CHARS, wholeSize: wholeSize(path), length: SMALLEST_PIECE,
      }, judged);
      const found = answer as FoundFile | FoundFolder;
      if (found.isFolder) return showFolder(input, { lines: fromColumn(found.lines, range.column), total: found.totalLines });
      const { sizeBytes, state } = found;
      let isChanged = false;
      const whole = async (): Promise<Buffer> => {
        const known = kept.get(path, state);
        if (known) return known;
        const progress = onProgress && paceProgress(onProgress);
        const say = (count: number): void => progress?.said(`Fetched ${fileSizeText(count)} of ${fileSizeText(sizeBytes)} from ${destination}`);
        try {
          const bytes = await fetchFile((part) => readThere({ ...params, ...part, state }, signal), found, say);
          kept.keep(path, state, bytes);
          return bytes;
        } catch (err) {
          isChanged = err instanceof WrittenMeanwhile;
          throw isChanged ? new Error(`It was written to on ${destination} each time it was fetched. Read it again when nothing writes to it any more.`) : err;
        } finally {
          progress?.end();
        }
      };
      const shown = await showFile(input, {
        head: Buffer.from(found.head, 'base64').subarray(0, HEAD_BYTES),
        sizeBytes,
        fitsWhole: sizeBytes <= wholeSize(path),
        whole,
        lines: async () => {
          const { lines, totalLines: total } = found.lines === undefined ? await readThere({ ...params, asText: true }, signal) as FoundFile : found;
          return lines ? { lines, total, sizeBytes } : undefined;
        },
      }, signal);
      if (!isChanged || tries === MOST_TRIES) return shown;
    }
  };
  return async (input, ctx, judged) => {
    try {
      return await read(input, ctx, judged);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
    }
  };
}
