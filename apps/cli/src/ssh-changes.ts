/**
 * Changes of files on another computer by the agent's tools: a file is fetched, changed by the same functions as one of
 * this computer, and only what is new in it is sent. The program there makes the whole file of that beside the old one and
 * puts it in its place, as long as nothing else has written to it.
 */
import { randomUUID } from 'node:crypto';
import { fileSizeText, MAX_ATTACHMENT_BYTES } from '@goodvibes/contracts';
import {
  ChangedMeanwhile,
  changeFile,
  NotChanged,
  paceProgress,
  whyTooLarge,
  type FileChange,
  type FileToChange,
  type ToolExecutionContext,
  type ToolRunOutput,
} from '@goodvibes/tools-core';
import { LostLineError } from './ssh-commands.ts';
import { fetchFile, inPieces, SMALLEST_PIECE, throughLinks, WrittenMeanwhile, type FoundFile, type JudgedCall, type KeptFile } from './ssh-files.ts';

/** The part that runs on the other computer. */
export const PYTHON_SSH_CHANGES = String.raw`
# The changes that are under way, and those that were given up before they had begun here
CHANGES = {}
DROPPED = set()
NO_LINK = getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
HELD_FOLDER = os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_PATH", os.O_RDONLY)
OVER = "The connection was lost meanwhile. Nothing was changed."

class WrittenTo(Exception):
  """Another program was quicker."""

def folder_of(full, make=False):
  # The folder of a file, without going through a link on the way.
  at = os.open(ROOT, HELD_FOLDER)
  try:
    for name in os.path.relpath(os.path.dirname(full), ROOT).split(os.sep):
      if name == ".":
        continue
      try:
        below = os.open(name, HELD_FOLDER, dir_fd=at)
      except FileNotFoundError:
        if not make:
          raise
        try:
          os.mkdir(name, dir_fd=at)
        except FileExistsError:
          pass
        below = os.open(name, HELD_FOLDER, dir_fd=at)
      os.close(at)
      at = below
    return at
  except BaseException:
    os.close(at)
    raise

def write_at(fd, data, at):
  left = memoryview(data)
  while left:
    count = os.pwrite(fd, left, at)
    left = left[count:]
    at += count

def copy_part(source, start, target, at, length):
  while length > 0:
    data = os.pread(source, min(length, PIECE), start)
    if not data:
      raise WrittenTo()
    write_at(target, data, at)
    start += len(data)
    at += len(data)
    length -= len(data)

def put_content(fd, source, size):
  # Into a file that stays the same one. Its room is taken first, so that this doesn't end in the middle for want of it.
  there = os.fstat(fd).st_size
  if size > there and hasattr(os, "posix_fallocate"):
    try:
      os.posix_fallocate(fd, there, size - there)
    except OSError as err:
      if err.errno not in (errno.EINVAL, errno.EOPNOTSUPP, errno.ENOSYS):
        raise
  copy_part(source, 0, fd, 0, size)
  os.ftruncate(fd, size)
  os.fsync(fd)

def attributes_of(fd):
  # Those that are about the content, or that the system looks after by itself, are left out.
  try:
    names = os.listxattr(fd)
  except OSError as err:
    if err.errno in (errno.EOPNOTSUPP, errno.ENOSYS):
      return {}
    raise
  return {name: os.getxattr(fd, name) for name in names if name not in ("security.capability", "security.ima", "security.evm")}

def pass_on(old, new):
  # Owner, group, permissions, access list and attributes of a file. False when the new one can't have all of them.
  st = os.fstat(old)
  now = os.fstat(new)
  try:
    if (now.st_uid, now.st_gid) != (st.st_uid, st.st_gid):
      os.fchown(new, st.st_uid if now.st_uid != st.st_uid else -1, st.st_gid if now.st_gid != st.st_gid else -1)
    if hasattr(os, "listxattr"):
      had = attributes_of(old)
      has = attributes_of(new)
      if "system.posix_acl_access" in has and "system.posix_acl_access" not in had:
        os.removexattr(new, "system.posix_acl_access")
      for name, value in had.items():
        if has.get(name) != value:
          os.setxattr(new, name, value)
    elif sys.platform == "darwin" and not getattr(st, "st_flags", 0) & ~0x60:
      import ctypes
      # Its access list and its attributes
      if ctypes.CDLL(None).fcopyfile(old, new, None, 5) != 0:
        return False
    else:
      return False
    os.fchmod(new, st.st_mode & 0o777)
    return True
  except (OSError, ImportError, AttributeError):
    return False

class Change:
  """A file that gets a new content. That comes into a file of its own until it is whole."""

  def __init__(self, params, full, overwrites):
    self.params = params
    self.full = full
    self.name = os.path.basename(full)
    self.lock = threading.Lock()
    self.is_over = False
    self.folder = self.old = self.st = self.new = self.new_name = self.note = self.aside = None
    try:
      if os.path.isdir(full):
        raise NotRead(called(params) + " is a directory, not a file.")
      if params["path"].endswith("/"):
        raise NotRead(called(params) + " has a trailing slash on a non-directory path.")
      try:
        self.folder = folder_of(full)
        self.old = os.open(self.name, os.O_RDONLY | NO_LINK, dir_fd=self.folder)
      except FileNotFoundError:
        if not overwrites:
          raise
        return
      self.st = os.fstat(self.old)
      if not stat.S_ISREG(self.st.st_mode):
        raise NotRead(called(params) + " is not a regular file.")
    except BaseException:
      self.close()
      raise

  def place_aside(self, kind):
    # If this program is ended in the middle, the next connection finds it there and clears up.
    if not OUTPUTS["folder"]:
      raise NotRead("There is no folder for temporary files.")
    return os.path.join(os.path.dirname(OUTPUTS["folder"]), "%s-%d-%s" % (kind, os.getpid(), os.urandom(6).hex()))

  def put_aside(self, name):
    if self.aside is None:
      self.aside = self.place_aside("change")
      os.mkdir(self.aside, 0o700)
    return os.open(os.path.join(self.aside, name), os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)

  def note_unfinished(self, name):
    try:
      note = self.place_aside("unfinished")
      os.symlink(os.path.join(os.path.dirname(self.full), name), note)
      self.note = note
    except (OSError, NotRead):
      # Then it stays there if this program is ended in the middle.
      pass

  def new_file(self):
    # Beside the old one, whose place it takes. One that has other names too has to stay the same file, and so does one in
    # a folder that nothing new can be made in.
    if self.new is None:
      if self.folder is None:
        self.folder = folder_of(self.full, True)
      if self.st is None or self.st.st_nlink == 1:
        name = "%s.goodvibes.tmp.%d.%s" % (self.name[:20], os.getpid(), os.urandom(6).hex())
        self.note_unfinished(name)
        try:
          self.new = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | NO_LINK, 0o600 if self.st else 0o666, dir_fd=self.folder)
          self.new_name = name
        except OSError as err:
          if self.st is None or err.errno not in (errno.EACCES, errno.EPERM):
            raise
      if self.new is None:
        self.new = self.put_aside("new")
    return self.new

  def save(self, start, length, rest, is_anyway):
    new = self.new_file()
    if start or rest:
      copy_part(self.old, 0, new, 0, start)
      copy_part(self.old, self.st.st_size - rest, new, start + length, rest)
    if os.fstat(new).st_size != start + length + rest:
      raise NotRead("Not all of the new content of " + called(self.params) + " has arrived. Nothing was changed.")
    if self.new_name and (self.st is None or pass_on(self.old, new)):
      os.fsync(new)
      if not is_anyway:
        try:
          now = state_of(os.stat(self.name, dir_fd=self.folder, follow_symlinks=False))
        except FileNotFoundError:
          now = None
        if now != (self.st and state_of(self.st)):
          raise WrittenTo()
      try:
        os.rename(self.new_name, self.name, src_dir_fd=self.folder, dst_dir_fd=self.folder)
      except OSError as err:
        # Something is mounted there, or it belongs to another user in a folder like /tmp
        if self.st is None or err.errno not in (errno.EBUSY, errno.EACCES, errno.EPERM):
          raise
      else:
        self.new_name = None
        try:
          folder = os.open(".", os.O_RDONLY, dir_fd=self.folder)
          try:
            os.fsync(folder)
          finally:
            os.close(folder)
        except OSError:
          pass
        return state_of(os.fstat(new))
    return self.save_in_place(is_anyway)

  def save_in_place(self, is_anyway):
    # The new content is whole on the disk already, and the old one is put there as well before anything is written.
    size = os.fstat(self.new).st_size
    old = None
    try:
      fd = os.open(self.name, os.O_RDWR | NO_LINK, dir_fd=self.folder)
    except FileNotFoundError:
      raise WrittenTo()
    try:
      st = os.fstat(fd)
      if not stat.S_ISREG(st.st_mode) or (not is_anyway and state_of(st) != state_of(self.st)):
        raise WrittenTo()
      old = self.put_aside("old")
      copy_part(fd, 0, old, 0, st.st_size)
      os.fsync(old)
      if self.new_name:
        beside, self.new = self.new, None
        try:
          self.new = self.put_aside("new")
          copy_part(beside, 0, self.new, 0, size)
        finally:
          os.close(beside)
      os.fsync(self.new)
      with open(os.path.join(self.aside, "note"), "w") as note:
        json.dump({"path": self.full, "dev": st.st_dev, "ino": st.st_ino}, note)
        note.flush()
        os.fsync(note.fileno())
      if state_of(os.fstat(fd)) != state_of(st):
        raise WrittenTo()
      try:
        put_content(fd, self.new, size)
      except OSError:
        try:
          put_content(fd, old, st.st_size)
        except OSError as err:
          left = self.place_aside("before")
          os.rename(self.aside, left)
          self.aside = None
          raise NotRead("%s could not be saved: %s. Only a part of it is there now. What it was before is in %s/old." % (called(self.params), os.strerror(err.errno).lower(), left))
        raise
      return state_of(os.fstat(fd))
    finally:
      os.close(fd)
      if old is not None:
        os.close(old)

  def close(self):
    self.is_over = True
    try:
      if self.new_name:
        os.unlink(self.new_name, dir_fd=self.folder)
      if self.note:
        os.unlink(self.note)
    except OSError:
      pass
    if self.aside:
      shutil.rmtree(self.aside, ignore_errors=True)
    held = (self.folder, self.old, self.new)
    self.folder = self.old = self.new = self.new_name = self.note = self.aside = None
    for fd in held:
      if fd is not None:
        os.close(fd)

def is_in_part(fd, old, new):
  # Whether a file has some of the old and some of the new content, and nothing else.
  size, was, will = (os.fstat(one).st_size for one in (fd, old, new))
  if not min(was, will) <= size <= max(was, will):
    return False
  is_old = size == was
  is_new = size == will
  for at in range(0, size, 4096):
    now = os.pread(fd, 4096, at)
    as_old, as_new = (now == os.pread(one, 4096, at)[:len(now)].ljust(len(now), b"\0") for one in (old, new))
    if not as_old and not as_new:
      return False
    is_old = is_old and as_old
    is_new = is_new and as_new
  return not is_old and not is_new

def clear_up(at):
  # A program was ended while it saved a file. What it made beside that goes, and one that was saved in its place is
  # saved to the end if a part of it is still the old one.
  kind, pid, _ = os.path.basename(at).split("-", 2)
  if int(pid) != os.getpid() and is_shim(int(pid)):
    return
  if kind == "unfinished":
    beside = os.readlink(at)
    try:
      if re.search(r"\.goodvibes\.tmp\.[0-9]+\.[0-9a-f]{12}$", beside):
        os.unlink(beside)
    except FileNotFoundError:
      pass
    os.unlink(at)
    return
  mine = at + "." + str(os.getpid())
  os.rename(at, mine)
  held = []
  try:
    with open(os.path.join(mine, "note")) as note:
      file = json.load(note)
    for path, how in ((file["path"], os.O_RDWR), (os.path.join(mine, "old"), os.O_RDONLY), (os.path.join(mine, "new"), os.O_RDONLY)):
      held.append(os.open(path, how | NO_LINK))
    st = os.fstat(held[0])
    if (st.st_dev, st.st_ino) == (file["dev"], file["ino"]) and is_in_part(*held):
      put_content(held[0], held[2], os.fstat(held[2]).st_size)
  except (FileNotFoundError, ValueError):
    # Nothing was written yet, or the file is gone.
    pass
  finally:
    for fd in held:
      os.close(fd)
  shutil.rmtree(mine, ignore_errors=True)

@contextlib.contextmanager
def going_on(params, what):
  change = CHANGES.get(params["change"])
  if change is None:
    raise NotRead(OVER)
  with change.lock:
    if change.is_over:
      raise NotRead(OVER)
    try:
      yield change
    except OSError as err:
      raise NotRead("%s could not be %s: %s. Nothing was changed." % (called(change.params), what, os.strerror(err.errno).lower() if err.errno else err))

def begin_change(params, overwrites=False):
  change = Change(params, place_of(params), overwrites)
  name = params["change"]
  with STATE_LOCK:
    is_over = SHUTDOWN_EVENT.is_set() or name in DROPPED
    if not is_over:
      CHANGES[name] = change
  if is_over:
    change.close()
    raise NotRead(OVER)
  if change.st is None and "data" in params:
    return dict(save_change({"change": name, "start": 0, "rest": 0, "data": params["data"]}), isMade=True)
  if change.st is None:
    return {}
  found = {"sizeBytes": change.st.st_size, "state": state_of(change.st)}
  if overwrites and change.st.st_size > int(params["seenUpTo"]) and is_utf8(change.old):
    return dict(found, isUnseen=True)
  return dict(found, head=encoded(bytes_at(change.old, 0, int(params["length"]))))

def is_utf8(fd):
  # In another encoding, the new content is to be in that one too.
  decoder = codecs.getincrementaldecoder("utf-8")()
  at = 0
  try:
    while True:
      data = os.pread(fd, PIECE, at)
      decoder.decode(data, not data)
      if not data:
        return True
      at += len(data)
  except UnicodeDecodeError:
    return False

def give_piece(params):
  with going_on(params, "read") as change:
    data = bytes_at(change.old, int(params["from"]), int(params["length"]))
    return {"data": encoded(data)} if state_of(os.fstat(change.old)) == state_of(change.st) else {"isChanged": True}

def take_piece(params):
  with going_on(params, "saved") as change:
    write_at(change.new_file(), base64.b64decode(params["data"]), int(params["at"]))
  return {}

def save_change(params):
  try:
    with going_on(params, "saved") as change:
      start, rest = int(params["start"]), int(params["rest"])
      length = params.get("length")
      if "data" in params:
        data = base64.b64decode(params["data"])
        length = len(data)
        write_at(change.new_file(), data, start)
      return {"state": change.save(start, int(length), rest, bool(params.get("isAnyway")))}
  except WrittenTo:
    return {"isChanged": True}
  finally:
    drop_change(params)

def drop_change(params):
  with STATE_LOCK:
    change = CHANGES.pop(params["change"], None)
    if change is None:
      DROPPED.add(params["change"])
  if change:
    with change.lock:
      if not change.is_over:
        change.close()
  return {}

def end_changes():
  # One that is just being saved is saved first.
  with STATE_LOCK:
    left = list(CHANGES)
  for name in left:
    drop_change({"change": name})

CHANGERS = {
  "write": lambda params: begin_change(params, True), "edit": begin_change, "multi_edit": begin_change,
  "change_piece": give_piece, "change_put": take_piece, "change_save": save_change, "change_drop": drop_change,
}
`.trim();

/** What goes on with a change once the program there has begun it. */
export type ChangeMethod = 'change_piece' | 'change_put' | 'change_save' | 'change_drop';

/** What the program there needs to begin a change: not what it is, except for a small file, which it can make at once if it isn't there. */
export function readyChange({ path, calledAs, asksBehindLinks, change, content }: Record<string, unknown>): Record<string, unknown> {
  const opened = { path, calledAs, asksBehindLinks, change, length: SMALLEST_PIECE };
  if (typeof content !== 'string') return opened;
  return {
    ...opened,
    // No character has more than three bytes, and when so many more characters go than come, that isn't shown.
    seenUpTo: 3 * (MAX_ATTACHMENT_BYTES + content.length),
    ...(content.length <= SMALLEST_PIECE ? { data: Buffer.from(content).toString('base64') } : {}),
  };
}

export interface ChangesThere {
  /** Begins a change, which is judged first. */
  readonly begin: (tool: FileChange['tool'], params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  readonly goOn: (method: ChangeMethod, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  readonly destination: string;
  readonly kept: KeptFile;
}

/** What the program there says of a file it has opened, or has made already. */
interface OpenedThere extends Partial<Pick<FoundFile, 'head' | 'sizeBytes' | 'state'>> {
  /** There was none, and now there is one with all that it is to hold, unless another program was quicker. */
  readonly isMade?: boolean | undefined;
  readonly isChanged?: boolean | undefined;
  /** It is only replaced, and too much of it goes for that to be shown. */
  readonly isUnseen?: boolean | undefined;
}

type RemoteChanger = (change: FileChange, ctx: Pick<ToolExecutionContext, 'signal' | 'onProgress' | 'judgmentPort'>, judged: JudgedCall) => Promise<ToolRunOutput>;

export function createRemoteChanger({ begin, goOn, destination, kept }: ChangesThere): RemoteChanger {
  return async (change, ctx, judged) => {
    const { signal, onProgress } = ctx;
    const { path } = change.input;
    const isOverwriting = change.tool === 'write';
    const progress = onProgress && paceProgress(onProgress);
    /** `mayBeDone`: when the answer is missing, it may have been saved nevertheless. */
    const answerOf = async (answer: Promise<unknown>, mayBeDone: boolean): Promise<unknown> => {
      try {
        return await answer;
      } catch (err) {
        const how = signal.aborted ? 'Stopped' : err instanceof LostLineError ? `The connection to ${destination} was lost` : undefined;
        if (how === undefined) throw err;
        throw new NotChanged(mayBeDone ? `${how} while "${path}" was saved. It was saved as a whole or not at all: read it to see which.` : `${how}. "${path}" was not changed.`);
      }
    };

    const open = async (isLastTry: boolean): Promise<FileToChange> => {
      const id = randomUUID();
      const goOnWith = (method: ChangeMethod, params: Record<string, unknown>): Promise<unknown> =>
        answerOf(goOn(method, { ...params, change: id }, signal), method === 'change_save');
      const leave = async (): Promise<void> => {
        // Nobody waits for it, and with the connection it is gone anyway.
        void goOn('change_drop', { change: id }).catch(() => {});
      };
      const contentOf = async ({ head = '', sizeBytes, state = '', isUnseen }: OpenedThere): Promise<FileToChange['bytes']> => {
        if (sizeBytes === undefined) return new Uint8Array();
        if (isUnseen) return undefined;
        const problem = whyTooLarge(path, sizeBytes);
        if (problem !== undefined) {
          if (isOverwriting) return undefined;
          throw new NotChanged(problem);
        }
        const known = kept.get(path, state);
        if (known) return new Uint8Array(known);
        return fetchFile((part) => goOnWith('change_piece', part), { head, sizeBytes }, (count) => {
          progress?.said(`Fetched ${fileSizeText(count)} of ${fileSizeText(sizeBytes)} from ${destination}`);
        });
      };
      const save: FileToChange['save'] = async ({ bytes, place }) => {
        // After the last try the file is no longer looked at, so that nothing of it can be part of the new one.
        const isAnyway = isLastTry && isOverwriting;
        const { start, rest } = isAnyway ? { start: 0, rest: 0 } : place;
        const part = Buffer.from(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start - rest);
        const isSmall = part.length <= SMALLEST_PIECE;
        if (!isSmall) {
          await inPieces(0, part.length, async (from, length) => {
            await goOnWith('change_put', { at: start + from, data: part.toString('base64', from, from + length) });
          }, (count) => progress?.said(`Sent ${fileSizeText(count)} of ${fileSizeText(part.length)} to ${destination}`));
        }
        const saved = await goOnWith('change_save', {
          start, rest, isAnyway, ...(isSmall ? { data: part.toString('base64') } : { length: part.length }),
        }) as { readonly state: string; readonly isChanged?: boolean | undefined };
        if (saved.isChanged) throw new ChangedMeanwhile(path);
        if (bytes.byteLength > SMALLEST_PIECE) kept.keep(path, saved.state, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        return undefined;
      };
      try {
        const { answer } = await throughLinks(
          (params) => answerOf(begin(change.tool, { ...change.input, ...params, change: id }, signal), isOverwriting && change.input.content.length <= SMALLEST_PIECE),
          { path }, judged,
        );
        const opened = answer as OpenedThere;
        if (opened.isChanged) throw new ChangedMeanwhile(path);
        return opened.isMade ? { bytes: new Uint8Array(), save: async () => undefined } : { bytes: await contentOf(opened), save, leave };
      } catch (err) {
        await leave();
        throw err instanceof WrittenMeanwhile ? new ChangedMeanwhile(path) : err;
      }
    };
    try {
      return await changeFile(change, { open }, ctx);
    } catch (err) {
      if (signal.aborted) throw err;
      return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
    } finally {
      progress?.end();
    }
  };
}
