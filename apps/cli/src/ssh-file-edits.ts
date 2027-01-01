/**
 * Changes of files on another computer by the agent's tools: a file is fetched, changed by the same functions as one of
 * this computer, and only what is new in it is sent. The program there makes the whole file of that beside the old one and
 * puts it in its place, as long as nothing else has written to it. A file with several names has to stay the same one: when
 * the old and the new content are whole on the disk there, it is written into, and whoever looks at a file next finishes
 * that when the program was ended in the middle. If it isn't found any more, the session says so, and both contents stay there.
 */
import { randomUUID } from 'node:crypto';
import { fileSizeText, MAX_ATTACHMENT_BYTES, type CallAhead } from '@goodvibes/contracts';
import {
  ChangedMeanwhile,
  changeFile,
  lookAtChange,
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
# What is put aside for files that were not found to finish them, by their number: whoever opens one under another name finds it
LOST = {}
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

def why_not_saved(err, folder, needed=None):
  # In the words of the computer of the session, within a sentence.
  if err.errno == errno.EDQUOT:
    return "your share of the disk with " + folder + " is used up"
  if err.errno != errno.ENOSPC:
    return os.strerror(err.errno).lower() if err.errno else str(err)
  try:
    st = os.statvfs(folder)
  except OSError:
    st = None
  if st is None or not st.f_blocks:
    return "the disk with " + folder + " is full"
  free = st.f_bavail * st.f_frsize
  text = "%d MB" % (free // 10 ** 6) if free < 10 ** 9 else "%.1f GB" % (free // 10 ** 8 / 10)
  if needed is not None and free <= needed:
    return "there is not enough space on the disk: it needs %d MB in %s, and %s are free" % (-(-needed // 10 ** 6), folder, text)
  if st.f_files and not st.f_favail:
    return "the disk with %s takes no more files, although %s are free, because its list of files is full. Deleting files makes room" % (folder, text)
  return "there is not enough space on the disk: %s are free in %s" % (text, folder)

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
  # Into a file that stays the same one. Its room is given back or taken first, so that this doesn't end in the middle for want of it.
  there = os.fstat(fd).st_size
  if size < there:
    os.ftruncate(fd, size)
  elif size > there and hasattr(os, "posix_fallocate"):
    try:
      os.posix_fallocate(fd, there, size - there)
    except OSError as err:
      if err.errno not in (errno.EINVAL, errno.EOPNOTSUPP, errno.ENOSYS):
        raise
  copy_part(source, 0, fd, 0, size)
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

def is_held(fd):
  # Whether another program holds it. If not, this one does from now on, until it closes it or ends.
  try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
  except BlockingIOError:
    return True
  except OSError:
    # Some drives don't know that.
    pass
  return False

def taken(at):
  # Holds a folder with what is put aside for a change. None when another program has it, or it is gone.
  try:
    fd = os.open(at, os.O_RDONLY | os.O_DIRECTORY | NO_LINK)
  except FileNotFoundError:
    return None
  try:
    if not is_held(fd) and os.path.samestat(os.fstat(fd), os.lstat(at)):
      return fd
  except FileNotFoundError:
    pass
  os.close(fd)
  return None

def folder_aside():
  # Where all programs of this user put aside what belongs to a change
  if not OUTPUTS["folder"]:
    raise NotRead("There is no folder for temporary files.")
  folder = os.path.dirname(OUTPUTS["folder"])
  os.makedirs(folder, mode=0o700, exist_ok=True)
  return folder

@contextlib.contextmanager
def writing_alone():
  # Two programs that write into the same file at the same moment would mix it up.
  fd = os.open(folder_aside(), os.O_RDONLY | os.O_DIRECTORY)
  try:
    fcntl.flock(fd, fcntl.LOCK_EX)
    yield
  finally:
    os.close(fd)

def settled(fd, path):
  # What the file opened from this path is like when no other session is just writing into it. Only one with several names is written into.
  st = os.fstat(fd)
  aside = LOST.pop(st.st_ino, None)
  if aside:
    try:
      clear_up(aside, path)
    except (OSError, ValueError):
      # There is no room for it yet.
      pass
    st = os.fstat(fd)
  if st.st_nlink > 1 and OUTPUTS["folder"]:
    with writing_alone():
      st = os.fstat(fd)
  return st

def open_closed(path, folder, aside):
  # A file of this user's that is for reading only. It is so again as soon as it is open, or when somebody clears up.
  fd = os.open(path, os.O_RDONLY | NO_LINK, dir_fd=folder)
  try:
    mode = stat.S_IMODE(os.fstat(fd).st_mode)
    mark = os.path.join(aside, "closed-%o" % mode)
    os.mkdir(mark)
    os.fchmod(fd, mode | stat.S_IWUSR)
    try:
      return os.open(path, os.O_RDWR | NO_LINK, dir_fd=folder)
    finally:
      os.fchmod(fd, mode)
      os.rmdir(mark)
  finally:
    os.close(fd)

class Change:
  """A file that gets a new content. That comes into a file of its own until it is whole."""

  def __init__(self, params, full, overwrites):
    self.params = params
    self.full = full
    self.name = os.path.basename(full)
    self.lock = threading.Lock()
    self.is_over = False
    self.is_writing = False
    self.folder = self.old = self.st = self.new = self.new_name = self.note = self.aside = self.mark = None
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
      self.st = settled(self.old, full)
      if not stat.S_ISREG(self.st.st_mode):
        raise NotRead(called(params) + " is not a regular file.")
    except BaseException:
      self.close()
      raise

  def place_aside(self, kind):
    # If this program is ended in the middle, whoever looks at a file next finds it there and clears up.
    return os.path.join(folder_aside(), "%s-%d-%s" % (kind, os.getpid(), os.urandom(6).hex()))

  def put_aside(self, name):
    while self.aside is None:
      aside = self.place_aside("change")
      os.mkdir(aside, 0o700)
      self.mark = taken(aside)
      if self.mark is not None:
        self.aside = aside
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
        else:
          is_held(self.new)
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
      try:
        now = os.stat(self.name, dir_fd=self.folder, follow_symlinks=False)
      except FileNotFoundError:
        now = None
      if not is_anyway and (now and state_of(now)) != (self.st and state_of(self.st)):
        raise WrittenTo()
      try:
        has_moved = now is None or now.st_nlink == 1 or not stat.S_ISREG(now.st_mode)
        if has_moved:
          os.rename(self.new_name, self.name, src_dir_fd=self.folder, dst_dir_fd=self.folder)
      except OSError as err:
        # Something is mounted there, or it belongs to another user in a folder like /tmp
        if self.st is None or err.errno not in (errno.EBUSY, errno.EACCES, errno.EPERM):
          raise
        has_moved = False
      if has_moved:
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
    fd = old = None
    try:
      there = os.open(self.name, os.O_RDONLY | NO_LINK, dir_fd=self.folder)
    except FileNotFoundError:
      raise WrittenTo()
    try:
      st = settled(there, self.full)
      if not stat.S_ISREG(st.st_mode) or (not is_anyway and state_of(st) != state_of(self.st)):
        raise WrittenTo()
      try:
        fd = os.open(self.name, os.O_RDWR | NO_LINK, dir_fd=self.folder)
      except PermissionError:
        if st.st_uid != os.geteuid() or st.st_mode & stat.S_IWUSR:
          raise
      old = self.put_aside("old")
      copy_part(there, 0, old, 0, st.st_size)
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
        # The number of its disk can be another one when the computer was started again.
        json.dump({"path": self.full, "ino": st.st_ino}, note)
        note.flush()
        os.fsync(note.fileno())
      os.fsync(self.mark)
      with writing_alone():
        try:
          now = os.stat(self.name, dir_fd=self.folder, follow_symlinks=False)
        except FileNotFoundError:
          raise WrittenTo()
        if (now.st_size, now.st_mtime_ns) != (st.st_size, st.st_mtime_ns) or not os.path.samestat(now, st):
          if not is_anyway or not os.path.samestat(now, st):
            raise WrittenTo()
          # It is written into whatever has come of it. What can be put back is what it holds now.
          os.ftruncate(old, 0)
          copy_part(there, 0, old, 0, now.st_size)
          os.fsync(old)
        if fd is None:
          fd = open_closed(self.name, self.folder, self.aside)
        self.is_writing = True
        try:
          put_content(fd, self.new, size)
        except OSError as err:
          if not self.put_back(fd, old, why_not_saved(err, os.path.dirname(self.full))):
            raise
        return state_of(os.fstat(fd))
    finally:
      for one in (there, fd, old):
        if one is not None:
          os.close(one)

  def put_back(self, fd, old, why):
    # True when it has the new content nevertheless
    os.rename(os.path.join(self.aside, "new"), os.path.join(self.aside, "refused"))
    try:
      put_content(fd, old, os.fstat(old).st_size)
    except OSError:
      has = what_is_in(fd, old, self.new)
      # It was only cut off, and nothing else had to be written.
      if has in ("old", "new"):
        return has == "new"
      # It stays aside, and whoever looks at a file next puts it back if there is room again.
      left, self.aside = self.aside, None
      raise NotRead("%s could not be saved: %s. Only a part of it is there now. It is put back as soon as that can be done; until then, what it was before is in %s/old." % (called(self.params), why, left))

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
    held = (self.folder, self.old, self.new, self.mark)
    self.folder = self.old = self.new = self.new_name = self.note = self.aside = self.mark = None
    for fd in held:
      if fd is not None:
        os.close(fd)

def what_is_in(fd, old, new):
  # Whether a file has the "old" or the "new" content, "some" of both and nothing else, or something "other".
  size, was, will = (os.fstat(one).st_size for one in (fd, old, new))
  if not min(was, will) <= size <= max(was, will):
    return "other"
  is_old = size == was
  is_new = size == will
  for start in range(0, size, PIECE):
    now = bytes_at(fd, start, PIECE)
    as_old, as_new = (bytes_at(one, start, len(now)).ljust(len(now), b"\0") for one in (old, new))
    at = 0
    while at < len(now):
      # A disk takes a sector of 512 bytes as a whole. Where the shorter content ends, the longer one goes on in it, or nothing yet.
      end = at + 512 - at % 512
      if start + at < min(was, will):
        end = min(end, min(was, will) - start)
      part = now[at:end]
      has_old = part == as_old[at:end]
      has_new = part == as_new[at:end]
      if not has_old and not has_new:
        return "other"
      is_old = is_old and has_old
      is_new = is_new and has_new
      at = end
  return "new" if is_new else "old" if is_old else "some"

def place_of_number(path, number):
  # Where the file with this number is: there, or under another name in the same folder.
  try:
    if os.lstat(path).st_ino == number:
      return path
  except (FileNotFoundError, NotADirectoryError):
    pass
  try:
    with os.scandir(os.path.dirname(path)) as entries:
      return next((entry.path for entry in entries if entry.inode() == number), None)
  except (FileNotFoundError, NotADirectoryError):
    return None

def finish(at, path=None):
  # Saves a file to the end of which a part is still the old one, or puts it back if the new one could not be saved. False
  # when it isn't found where it was, or at this path, or when something else has changed it since: the session says that, and
  # what is put aside stays.
  held = []
  try:
    with open(os.path.join(at, "note")) as note:
      file = json.load(note)
    is_refused = os.path.exists(os.path.join(at, "refused"))
    for name in ("old", "refused" if is_refused else "new"):
      held.append(os.open(os.path.join(at, name), os.O_RDONLY | NO_LINK))
  except (FileNotFoundError, ValueError):
    # Nothing was written yet, or all of it was.
    for fd in held:
      os.close(fd)
    return True
  old, new = held
  how = "gone"
  try:
    place = place_of_number(path or file["path"], file["ino"])
    if place is not None:
      there = os.open(place, os.O_RDONLY | NO_LINK)
      held.append(there)
      st = os.fstat(there)
      if st.st_ino == file["ino"]:
        for name in os.listdir(at):
          if name.startswith("closed-"):
            mode = int(name[7:], 8)
            if stat.S_IMODE(st.st_mode) == mode | stat.S_IWUSR:
              os.fchmod(there, mode)
            os.rmdir(os.path.join(at, name))
        has = what_is_in(there, old, new)
        how = "changed" if has == "other" else "whole"
        if has == "some":
          try:
            fd = os.open(place, os.O_RDWR | NO_LINK)
          except PermissionError:
            fd = open_closed(place, None, at)
          held.append(fd)
          if os.path.samestat(os.fstat(fd), st):
            whole = old if is_refused else new
            put_content(fd, whole, os.fstat(whole).st_size)
          else:
            how = "gone"
  except FileNotFoundError:
    # It has just gone.
    how = "gone"
  finally:
    for fd in held:
      os.close(fd)
  if how == "whole" and not os.path.exists(os.path.join(at, "said")):
    return True
  # Said once, and once more when it is whole again
  try:
    if how != "whole":
      os.mkdir(os.path.join(at, "said"))
    send({"jsonrpc": "2.0", "method": "file/unfinished", "params": {
      "path": place if how == "whole" else file["path"], "how": how, "isRefused": is_refused,
      "old": os.path.join(at, "old"), "next": os.path.join(at, "refused" if is_refused else "new"),
    }})
  except FileExistsError:
    pass
  if how != "whole":
    LOST[file["ino"]] = at
  return how == "whole"

def clear_up(at, path=None):
  # When a program was ended while it saved a file, what it made beside that goes, and one that is saved in its place is made whole.
  kind, pid, _ = os.path.basename(at).split("-", 2)
  if kind == "unfinished":
    if int(pid) == os.getpid() or is_shim(int(pid)):
      return
    beside = os.readlink(at)
    try:
      if re.search(r"\.goodvibes\.tmp\.[0-9]+\.[0-9a-f]{12}$", beside):
        fd = os.open(beside, os.O_RDONLY | NO_LINK)
        try:
          # Without /proc and ps nothing else tells that somebody is still at it
          if is_held(fd):
            return
          os.unlink(beside)
        finally:
          os.close(fd)
    except FileNotFoundError:
      pass
    os.unlink(at)
    return
  mark = taken(at)
  if mark is None:
    return
  try:
    with writing_alone():
      is_whole = finish(at, path)
    if is_whole:
      shutil.rmtree(at, ignore_errors=True)
  finally:
    os.close(mark)

def finish_left():
  # What programs have left that were ended in the middle of a change, so that nobody reads or changes a half file
  if not OUTPUTS["folder"]:
    return
  folder = os.path.dirname(OUTPUTS["folder"])
  try:
    names = os.listdir(folder)
  except OSError:
    return
  known = {os.path.basename(at) for at in list(LOST.values())}
  for name in names:
    if name.startswith(("change-", "unfinished-")) and name not in known:
      try:
        clear_up(os.path.join(folder, name))
      except (OSError, ValueError):
        # Another one was quicker, or there is no room for it yet.
        pass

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
      name = called(change.params)
      if err.errno in (errno.ENOSPC, errno.EDQUOT) and change.aside and not change.is_writing:
        # It has several names, or nothing else may take its place.
        why = "It can only be written into, so GoodVibes first keeps a copy of it, and there is no room for that: " + why_not_saved(err, os.path.dirname(change.aside))
        raise NotRead("%s could not be saved. %s. Nothing was changed." % (name, why))
      raise NotRead("%s could not be %s: %s. Nothing was changed." % (name, what, why_not_saved(err, os.path.dirname(change.full))))

def begin_change(params, overwrites=False):
  finish_left()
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
export function readyChange({ path, calledAs, asksBehindLinks, alsoCalled, change, content, isOnlyLooking }: Record<string, unknown>): Record<string, unknown> {
  const opened = { path, calledAs, asksBehindLinks, alsoCalled, change, length: SMALLEST_PIECE };
  if (typeof content !== 'string') return opened;
  return {
    ...opened,
    // No character has more than three bytes, and when so many more characters go than come, that isn't shown.
    seenUpTo: 3 * (MAX_ATTACHMENT_BYTES + content.length),
    ...(!isOnlyLooking && content.length <= SMALLEST_PIECE ? { data: Buffer.from(content).toString('base64') } : {}),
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

export type LookingContext = Pick<ToolExecutionContext, 'signal' | 'judgmentPort'>;

interface RemoteChanger {
  readonly make: (change: FileChange, ctx: LookingContext & Pick<ToolExecutionContext, 'onProgress'>, judged: JudgedCall) => Promise<ToolRunOutput>;
  /** What a change would make of the file there. Nothing is saved. */
  readonly lookAt: (change: FileChange, ctx: LookingContext, judged: JudgedCall) => Promise<CallAhead>;
}

export function createRemoteChanger({ begin, goOn, destination, kept }: ChangesThere): RemoteChanger {
  const opener = (change: FileChange, signal: AbortSignal, judged: JudgedCall, progress: ReturnType<typeof paceProgress> | undefined, isOnlyLooking = false) => {
    const { path } = change.input;
    const isOverwriting = change.tool === 'write';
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

    return async (isLastTry: boolean): Promise<FileToChange> => {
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
          (params) => answerOf(
            begin(change.tool, { ...change.input, ...params, change: id, isOnlyLooking }, signal),
            !isOnlyLooking && isOverwriting && change.input.content.length <= SMALLEST_PIECE,
          ),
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
  };
  return {
    make: async (change, ctx, judged) => {
      const { signal, onProgress } = ctx;
      const progress = onProgress && paceProgress(onProgress);
      try {
        return await changeFile(change, { open: opener(change, signal, judged, progress) }, ctx);
      } catch (err) {
        if (signal.aborted) throw err;
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      } finally {
        progress?.end();
      }
    },
    lookAt: async (change, ctx, judged) => {
      try {
        return await lookAtChange(change, () => opener(change, ctx.signal, judged, undefined, true)(false), ctx);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return { whyNot: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
