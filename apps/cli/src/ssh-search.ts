/**
 * Finding files and texts on another computer. The program there goes through the same steps as the search on this one,
 * which `serialized-search.ts` of the tools hands to it, so that both find the same and show it the same way.
 */
import {
  globAsData,
  globFiles,
  grepAsData,
  grepFiles,
  paceProgress,
  SEARCH_RULES,
  type FoundFiles,
  type FoundMatches,
  type GlobInput,
  type GrepInput,
  type ToolExecutionContext,
  type ToolRunOutput,
} from '@goodvibes/tools-core';
import { throughLinks, type JudgedCall } from './ssh-files.ts';
import { PYTHON_SSH_IGNORED } from './ssh-ignore-rules.ts';

/** The part that runs on the other computer: `file-walk.ts`, `search-in-file.ts`, `text-search.ts` and `pattern-scan.ts` in Python. */
export const PYTHON_SSH_SEARCH = String.raw`
RULES = json.loads(${JSON.stringify(JSON.stringify(SEARCH_RULES))})
IGNORED = frozenset(RULES["ignoredFolders"])
SECRET = RULES["sensitive"]
FOLDER = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
NOTHING_THERE = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP)
ONE_BYTE_EACH = ("cp1252", "latin-1")
SPACES = "\t\n\x0b\x0c\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"

def is_secret(path):
  names = [name for name in path.lower().split("/") if name]
  name = names.pop()
  if any(folder in SECRET["folders"] for folder in names):
    return True
  if name in SECRET["templates"]:
    return False
  return (
    name in SECRET["files"]
    or any(name.startswith(beginning) and name.endswith(end) for beginning, end in SECRET["between"])
    or any(len(name) > len(end) and name.endswith(end) for end in SECRET["endings"])
  )

${PYTHON_SSH_IGNORED}

def steps_of(alternatives):
  return [[
    (step["isAny"], step.get("name"), NamePattern(step["like"]) if step.get("like") else None, step["isHidden"]) for step in steps
  ] for steps in alternatives or []]

def fitting(alternatives, steps, name, kind):
  # Whether a file with this name fits, or else what a folder with this name has to be searched for. "any" is for a name
  # that need not be named when it is hidden.
  is_hidden = kind != "any" and name.startswith(".")
  is_made = kind == "folder" and name in IGNORED
  fits = False
  is_unnamed = False
  below = []
  for n, first in steps:
    for at in range(first, len(alternatives[n])):
      is_any, wanted, like, names_hidden = alternatives[n][at]
      if name == wanted if wanted is not None else like is None or like.fits(name):
        is_last = at + 1 == len(alternatives[n])
        rest = (n, at if is_any else at + 1)
        if not (name == wanted if is_made else not is_hidden or names_hidden):
          is_unnamed = True
        else:
          if (is_any or not is_last) and rest not in below:
            below.append(rest)
          fits = fits or is_last
      if not is_any:
        break
  return fits, below, is_unnamed

def fits_pattern(alternatives, path):
  fits = False
  steps = [(n, 0) for n in range(len(alternatives))]
  for name in path.split("/"):
    fits, steps, _ = fitting(alternatives, steps, name, "any")
  return fits

def entries_of(fd):
  # The names of the files and folders in a folder, and which of them are folders. Everything else is left out, links too.
  if os.scandir in os.supports_fd:
    with os.scandir(fd) as entries:
      for entry in entries:
        try:
          is_folder = entry.is_dir(follow_symlinks=False)
          if is_folder or entry.is_file(follow_symlinks=False):
            yield entry.name, is_folder
        except OSError:
          pass
    return
  for name in os.listdir(fd):
    try:
      mode = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode
    except OSError:
      continue
    if stat.S_ISDIR(mode) or stat.S_ISREG(mode):
      yield name, stat.S_ISDIR(mode)

def walk_files(top, below, wanted, is_left_out, unreadable, unnamed, named=None):
  # The files in and below a folder that fit, in the order of their paths, each with the open folder it is in. Every folder
  # is opened in the one before, so that a link that takes the place of one meanwhile leads nowhere else. With "named", what
  # is ignored is left out, and otherwise what is made or installed.
  open_folders = []
  def enter(fd, own, path, steps, above):
    left = []
    open_folders.append((fd, left, None))
    entries = [entry for entry in entries_of(fd) if entry[0].lower() != ".goodvibes"]
    ignored = None
    if above:
      there = {name for name, _ in entries if name == ".git" or name.endswith("ignore")}
      ignored = above.inside(own, fd, os.path.join(ROOT, below, path), there.__contains__)
      open_folders[-1] = fd, left, ignored
    for name, is_folder in entries:
      shown = os.fsencode(name).decode("utf-8", "replace")
      fits, inside, is_unnamed = fitting(wanted, steps, shown, "any" if ignored else "folder" if is_folder else "file")
      if inside if is_folder else fits:
        full = path + shown + ("/" if is_folder else "")
        if (not ignored or is_to_search(name, path + shown, is_folder, fits, ignored, named)) and not is_left_out(full):
          left.append((shown + "/" if is_folder else shown, name, full, inside if is_folder else None))
      elif is_unnamed and len(unnamed) < RULES["mostUnnamed"]:
        unnamed.append(below + path + shown)
    left.sort(key=lambda entry: entry[0].encode("utf-16-be"), reverse=True)
  try:
    if top is not None:
      folder = os.path.join(ROOT, below).rstrip("/") or "/"
      enter(top, os.path.basename(folder), "", [(n, 0) for n in range(len(wanted))], ignored_above(folder) if named else None)
    while open_folders:
      fd, left, ignored = open_folders[-1]
      if not left:
        open_folders.pop()
        if fd != top:
          os.close(fd)
        continue
      _, name, path, inside = left.pop()
      if inside is None:
        yield path, name, fd
        continue
      go_on_reading()
      try:
        enter(os.open(name, FOLDER, dir_fd=fd), name, path, inside, ignored)
      except OSError as err:
        if err.errno not in NOTHING_THERE:
          unreadable.append(below + path[:-1])
  finally:
    for fd, _, _ in open_folders:
      if fd != top:
        os.close(fd)

class Enough:
  # When there is enough, the others are only counted, for as long again as it took.
  def __init__(self):
    self.began = time.monotonic()
    self.since = None

  def is_over(self, is_full):
    if not is_full:
      return False
    now = time.monotonic()
    self.since = self.since or now
    return now - self.since > max(RULES["countedOnMs"] / 1000, self.since - self.began)

@contextlib.contextmanager
def searched(params, unreadable):
  # The open folder that is searched, where it is from the workspace on, and the name of the file when only that one is
  # meant. There is no open folder when it is closed to the user.
  below = ""
  names = []
  fd = None
  try:
    try:
      names = [name for name in os.path.relpath(os.path.realpath(place_of(params)), ROOT).split("/") if name != "."]
      fd = os.open(ROOT, FOLDER)
      file = None
      for name in names:
        if below + name == "/".join(names) and stat.S_ISREG(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
          file = name
          break
        inner = os.open(name, FOLDER, dir_fd=fd)
        os.close(fd)
        fd = inner
        below += name + "/"
      found = fd, below, file
    except OSError as err:
      if err.errno in NOTHING_THERE:
        raise NotRead("There is no folder " + called(params) + " in the workspace.")
      if err.errno not in (errno.EACCES, errno.EPERM):
        raise
      unreadable.append("/".join(names) or ".")
      found = None, "".join(name + "/" for name in names), None
    yield found
  finally:
    if fd is not None:
      os.close(fd)

def find_files(params):
  files = []
  unreadable = []
  unnamed = []
  total = 0
  is_at_least = False
  enough = Enough()
  excluded = steps_of(params.get("notFiles"))
  with searched(params, unreadable) as (top, below, file):
    if file:
      raise NotRead(called(params) + " is a file, not a folder.")
    is_left_out = lambda path: not path.endswith("/") and fits_pattern(excluded, path)
    for path, _, _ in walk_files(top, below, steps_of(params["files"]), is_left_out, unreadable, unnamed):
      if enough.is_over(len(files) == params["most"]):
        is_at_least = True
        break
      total += 1
      if total > params["offset"] and len(files) < params["most"]:
        files.append(below + path)
  return {
    "files": files, "total": total, "isAtLeast": is_at_least, "next": min(total, params["offset"] + len(files)),
    "unreadable": unreadable, "unnamed": [] if total else unnamed,
  }

class Content:
  # Bytes from anywhere in a text file without the mark at its beginning; of UTF-16 those it would have as UTF-8.
  def __init__(self, fd):
    self.fd = fd
    self.size = os.fstat(fd).st_size
    head = os.pread(fd, 3, 0)
    self.wide = UTF_16.get(head[:2])
    self.mark = 3 if head == b"\xef\xbb\xbf" else 0
    self.start = 0
    self.held = b""
    self.decoder = None

  def read(self, at, length):
    if at < self.start or at + length > self.start + len(self.held):
      if self.wide:
        self.decode_to(at, at + length)
      else:
        self.start = at
        self.held = bytes_at(self.fd, self.mark + at, min(max(length, 65536), self.size - self.mark - at))
    return self.held[max(0, at - self.start):max(0, at - self.start + length)]

  def decode_to(self, at, end):
    # It can only be counted from its beginning on.
    if at < self.start or self.decoder is None:
      self.start, self.held, self.decoded = 0, b"", 2
      self.decoder = codecs.getincrementaldecoder(self.wide)("replace")
    while end > self.start + len(self.held):
      data = bytes_at(self.fd, self.decoded, min(PIECE, self.size - self.decoded))
      if not data:
        break
      self.decoded += len(data)
      passed = max(0, min(len(self.held), at - 65536 - self.start))
      self.held = self.held[passed:] + self.decoder.decode(data).encode("utf-8", "replace")
      self.start += passed

def character_start(data, at):
  # The place before "at" where no character is cut in two.
  start = at
  while start > 0 and at - start < 3 and data[start] & 0xc0 == 0x80:
    start -= 1
  return at if data[start] & 0xc0 == 0x80 else start

class FoundEnough(Exception):
  pass

class Found:
  # What a search finds, in the order of the files. Of what one answer has no room for, only the number is kept.
  def __init__(self, params):
    self.enough = Enough()
    self.is_at_least = False
    self.offset = params["offset"]
    self.most = params["most"]
    self.name = params.get("search")
    self.began = self.said_at = time.monotonic()
    self.lines = []
    self.others = []
    self.unreadable = []
    self.total = 0
    self.files = 0
    self.other_files = 0
    self.next = None

  def search(self, wanted, path, name, folder):
    try:
      fd = os.open(name, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0), dir_fd=folder)
    except OSError as err:
      if err.errno in (errno.EACCES, errno.EPERM):
        self.unreadable.append(path)
      return
    first = self.total
    is_cut = False
    try:
      file = os.fstat(fd)
      if not stat.S_ISREG(file.st_mode):
        return
      if any(is_secret(os.path.relpath(other, ROOT)) for other in other_names(os.path.join(ROOT, path), file, self.began)):
        return
      content = Content(fd)
      if b"\0" in content.read(0, PIECE)[:RULES["toldByBytes"]]:
        return
      self.path = path
      self.around = Content(fd)
      self.shown = (0, 0)
      self.counted = (0, 0, 0)
      wanted.search(content, self)
    except FoundEnough:
      self.is_at_least = is_cut = True
    finally:
      os.close(fd)
    if self.total > first:
      self.files += 1
      if self.next is not None:
        self.other_files += 1
        if len(self.others) < RULES["mostOthers"]:
          self.others.append({"path": path, "count": self.total - max(first, self.next), "isCut": is_cut})
    self.say()

  def is_over(self):
    return self.enough.is_over(self.next is not None)

  def say(self):
    go_on_reading()
    now = time.monotonic()
    if self.name is not None and now - self.said_at > RULES["saidAfterMs"] / 1000:
      self.said_at = now
      send({"jsonrpc": "2.0", "method": "search/found", "params": {"search": self.name, "count": self.total}})

  def go_on(self):
    # In one file after some time
    self.say()
    if self.is_over():
      raise FoundEnough()

  def add(self):
    # Counts one more, and says whether it is of use where it is.
    self.total += 1
    return self.next is None and self.total > self.offset

  def keep(self, line, at, before, size):
    if line == self.shown[0] and at + (size if size <= RULES["mostFoundBytes"] else 0) <= self.shown[1]:
      return
    if len(self.lines) < self.most:
      self.show(line, at, before)
    else:
      self.next = self.total - 1

  def show(self, line, at, before):
    # The line, or what is around the place in a long one.
    short = RULES["shortLine"]
    start = at - before
    begun = self.around.read(start, short * 4 + 2)
    feed = begun.find(b"\n")
    if feed >= 0 or len(begun) < short * 4 + 2:
      text = line_text(begun if feed < 0 else begun[:feed])
      if len(text) <= short:
        self.lines.append({"path": self.path, "line": line, "text": text})
        self.shown = (line, math.inf)
        return
    _, to, characters = self.counted if self.counted[0] == line else (line, start, 0)
    while to < at:
      data = self.around.read(to, min(at - to, PIECE))
      end = len(data) if to + len(data) >= at else character_start(data, len(data) - 1) if data else 0
      if end <= 0:
        break
      to += end
      characters += len(counted_as_there(text_of(data[:end])))
    self.counted = (line, to, characters)
    ahead = self.around.read(max(start, at - RULES["shownBefore"] * 4), min(before, RULES["shownBefore"] * 4))
    if len(ahead) < before and len(ahead) > 3:
      ahead = ahead[character_start(ahead, 3):]
    led = re.sub("^[\udc00-\udfff]", "", counted_as_there(text_of(ahead))[-RULES["shownBefore"]:])
    after = self.around.read(at, short * 4)
    end = after.find(b"\n")
    rest = after[:end if end >= 0 else whole_characters(after)]
    text = line_text(rest)
    shown = text if len(text) <= short - len(led) else re.sub("[\ud800-\udbff]$", "", text[:short - len(led)])
    is_end = shown == text and (end >= 0 or len(after) < short * 4)
    self.lines.append({
      "path": self.path, "line": line, "character": characters + 1,
      "text": ("…" if len(led) < characters else "") + led + shown + ("" if is_end else "…"),
    })
    self.shown = (line, at + (len(rest) if is_end else len(shown.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace").encode("utf-8"))))

def line_text(data):
  text = counted_as_there(text_of(data))
  return text[:-1] if text.endswith("\r") else text

class WantedText:
  def __init__(self, text):
    self.bytes = base64.b64decode(text["inUtf8"])
    self.old = base64.b64decode(text["inOneByteEach"]) if text.get("inOneByteEach") else None

  def search(self, content, found):
    line = 1
    line_start = 0
    at = 0
    # The end of the piece before, when the text can begin in it
    led = b""
    while True:
      more = content.read(at, PIECE)
      is_end = len(more) < PIECE
      piece = more if is_end else more[:character_start(more, len(more) - 1)]
      needle = self.old if self.old and decoded(piece)[1] in ONE_BYTE_EACH else self.bytes
      data = led + piece
      start = at - len(led)
      passed = 0
      ended = 0
      place = data.find(needle)
      while place >= 0:
        ended = place + len(needle)
        if found.add():
          line_start = max(line_start, start + data.rfind(b"\n", passed, place) + 1) if data.find(b"\n", passed, place) >= 0 else line_start
          line += data.count(b"\n", passed, place)
          passed = place
          found.keep(line, start + place, start + place - line_start, len(needle))
        place = data.find(needle, ended)
      if is_end:
        return
      ended = max(ended, len(data) - len(self.bytes) + 1)
      feed = data.rfind(b"\n", passed, ended)
      if feed >= 0:
        line_start = start + feed + 1
        line += data.count(b"\n", passed, ended)
      led = data[ended:]
      at += len(piece)
      found.go_on()

def is_of_kind(kind, char):
  if kind[0] == "!":
    return not is_of_kind(kind[1:], char)
  category = unicodedata.category(char)
  if kind == "w":
    return category[0] in "LM" or category in ("Nd", "Nl", "Pc")
  if kind == "s":
    return char in SPACES
  return category == "Nd" if kind == "d" else category.startswith(kind)

def is_in_set(wanted, char):
  ranges = wanted["ranges"]
  is_in = any(ranges[i] <= ord(char) <= ranges[i + 1] for i in range(0, len(ranges), 2)) or any(is_of_kind(kind, char) for kind in wanted["kinds"])
  return is_in != wanted["isNot"]

class ScanState:
  def __init__(self, ways, begins, before):
    # Where the pattern goes on, for each way through it that is still open, and whether it can also begin
    self.ways = ways
    self.begins = begins
    self.before = before
    self.is_over = not begins and not ways
    # What each character leads to: another state, or for "moves" also what becomes of the ways
    self.plain = {}
    self.moves = {}

class PatternScan:
  # Each character is looked at once, however the pattern is made: what a character does in a state is worked out when it
  # first comes up there, and looked up from then on.
  def __init__(self, steps):
    self.steps = steps
    self.has_assertions = any(step[0] == "assert" for step in steps)
    self.states = {}
    self.held = 0
    self.first = {before: self.state_for((), True, before) for before in ("start", "word", "other")}

  def begin(self, before):
    self.state = self.first[before]
    self.starts = ()
    self.start = -1
    self.end = -1

  def run(self, text, start, end, at):
    # False once what was found is all of it. A slice is a copy, so none is much longer than what is found.
    state = self.state
    size = 64
    while start < end:
      for i, char in enumerate(text[start:min(end, start + size)], at + start):
        following = state.plain.get(char)
        if following is None:
          move = state.moves.get(char) or self.work(state, char)
          self.follow(move, i)
          following = move[0]
          if following.is_over:
            self.state = following
            return False
        state = following
      start += size
      size = min(size * 2, 65536)
    self.state = state
    return True

  def finish(self, at):
    self.follow(self.state.moves.get("") or self.work(self.state, ""), at)

  def follow(self, move, at):
    _, origins, ended = move
    if ended is not None:
      self.start = at if ended < 0 else self.starts[ended]
      self.end = at
    self.starts = tuple(at if way < 0 else self.starts[way] for way in origins)

  def state_for(self, ways, begins, before):
    key = (ways, begins, before if self.has_assertions else "")
    state = self.states.get(key)
    if state is None:
      state = self.states[key] = ScanState(ways, begins, before)
      self.held += len(ways) + 150
    return state

  def work(self, state, char):
    if self.held > 1000000:
      self.held = 0
      self.states = {}
      # These stay, and all others could still be reached from them.
      for first in self.first.values():
        first.plain.clear()
        first.moves.clear()
    is_word_next = char != "" and is_of_kind("w", char)
    holds = {
      "start": state.before == "start", "end": char == "",
      "word": (state.before == "word") != is_word_next, "non-word": (state.before == "word") == is_word_next,
    }
    seen = set()
    ways = []
    origins = []
    ended = None
    for origin, first in list(enumerate(state.ways)) + ([(-1, 0)] if state.begins else []):
      left = [first]
      while left and ended is None:
        at = left.pop()
        if at in seen:
          continue
        seen.add(at)
        step = self.steps[at]
        if step[0] == "match":
          ended = origin
        elif step[0] == "char":
          if char != "" and is_in_set(step[1], char):
            ways.append(at + 1)
            origins.append(origin)
        elif step[0] == "split":
          left += [step[2], step[1]]
        elif step[0] == "jmp":
          left.append(step[1])
        elif holds[step[1]]:
          left.append(at + 1)
      if ended is not None:
        break
    to = self.state_for(tuple(ways), state.begins and ended is None, "word" if is_word_next else "other")
    move = (to, tuple(origins), ended)
    self.held += len(ways) + 10
    if char != "" and ended is None and not to.is_over and origins == list(range(len(origins))):
      state.plain[char] = to
    else:
      state.moves[char] = move
    return move

def looked_for(needed):
  # Finds a text that has to be in each place, and gives its bytes when it can be looked for in those.
  if len(needed) == 1 and all(len(forms) == 1 for forms in needed[0]):
    text = "".join(forms[0] for forms in needed[0])
    return lambda every, start: every.find(text, start), text.encode("utf-8") if max(text) < "\x80" else None
  like = re.compile("|".join("".join("[" + re.escape("".join(forms)) + "]" for forms in text) for text in needed))
  def following(every, start):
    place = like.search(every, start)
    return place.start() if place else -1
  return following, None

def bytes_in(text, codec, at):
  # The byte of a character in a text from a file, counted on from the last one that was asked for.
  known = [0, at]
  def byte_of(character):
    first, last = sorted((known[0], character))
    size = last - first if codec in ONE_BYTE_EACH else len(text[first:last].encode("utf-8", "surrogateescape"))
    known[1] += size if character > known[0] else -size
    known[0] = character
    return known[1]
  return byte_of

class LongLine:
  # The present one of the pieces of a line that is longer than what is searched at once.
  def __init__(self, content, at):
    self.content = content
    # Where each of them begins, and how many characters of the line come before it
    self.pieces = [(at, 0)]
    self.load(0)

  def load(self, index):
    at, self.passed = self.pieces[index]
    data = self.content.read(at, PIECE)
    feed = data.find(b"\n")
    self.is_last = feed >= 0 or len(data) < PIECE
    own = data[:feed] if feed >= 0 else data if self.is_last else data[:character_start(data, len(data) - 1)]
    self.next = at + len(own) + (1 if feed >= 0 else 0)
    if own.endswith(b"\r"):
      own = own[:-1]
    self.index = index
    self.text, codec = decoded(own)
    self.byte_of = bytes_in(self.text, codec, at)
    if not self.is_last and index + 1 == len(self.pieces):
      self.pieces.append((at + len(own), self.passed + len(self.text)))

  def go_to(self, character):
    index = self.index
    while index > 0 and self.pieces[index][1] > character:
      index -= 1
    while index + 1 < len(self.pieces) and self.pieces[index + 1][1] <= character:
      index += 1
    if index != self.index:
      self.load(index)

def before_in(text, at):
  return "word" if is_of_kind("w", text[at - 1]) else "other"

class WantedPattern:
  def __init__(self, pattern):
    self.scan = PatternScan(pattern["steps"])
    self.following, self.bytes = looked_for(pattern["needed"]) if pattern.get("needed") else (None, None)

  def search(self, content, found):
    at = 0
    line = 1
    while True:
      data = content.read(at, PIECE)
      if not data:
        return
      is_end = len(data) < PIECE
      lines = data if is_end else data[:data.rfind(b"\n") + 1]
      if lines:
        self.in_lines(lines, at, line, found)
        if is_end:
          return
        at += len(lines)
        line += lines.count(b"\n")
      else:
        at = self.in_long_line(content, at, line, found)
        line += 1
      found.go_on()

  def in_lines(self, data, at, line, found):
    if self.bytes and self.bytes not in data:
      return
    scan = self.scan
    text, codec = decoded(data)
    byte_of = bytes_in(text, codec, at)
    start = 0
    counted = 0
    passed = 0
    while start < len(text):
      if self.following:
        place = self.following(text, start)
        if place < 0:
          return
        start = text.rfind("\n", start, place) + 1 or start
      end = text.find("\n", start)
      end = len(text) if end < 0 else end
      last = end - 1 if end > start and text[end - 1] == "\r" else end
      line_start = None
      ended = -1
      where = start
      while where <= last:
        scan.begin("start" if where == start else before_in(text, where))
        if scan.run(text, where, last, 0):
          scan.finish(last)
        if scan.start < 0:
          break
        # Nothing at all doesn't count where something has just ended.
        if (scan.end > scan.start or scan.start != ended) and found.add():
          line += text.count("\n", counted, start)
          counted = start
          line_start = byte_of(start) if line_start is None else line_start
          place = byte_of(scan.start)
          found.keep(line, place, place - line_start, byte_of(scan.end) - place)
        ended = scan.end
        where = scan.end if scan.end > scan.start else scan.end + 1
      if end - passed > 65536:
        passed = end
        found.go_on()
      start = end + 1

  def in_long_line(self, content, at, line, found):
    # Returns where the next line begins.
    scan = self.scan
    piece = LongLine(content, at)
    where = 0
    ended = -1
    while True:
      # The character before says what can begin here.
      piece.go_to(max(0, where - 1))
      scan.begin("start" if where == 0 else before_in(piece.text, where - piece.passed))
      goes_on = scan.run(piece.text, where - piece.passed, len(piece.text), piece.passed)
      while goes_on and not piece.is_last:
        piece.load(piece.index + 1)
        goes_on = scan.run(piece.text, 0, len(piece.text), piece.passed)
        found.go_on()
      line_end = piece.passed + len(piece.text)
      following = piece.next
      if goes_on:
        scan.finish(line_end)
      start, end = scan.start, scan.end
      if start < 0:
        return following
      if (end > start or start != ended) and found.add():
        piece.go_to(end)
        after = piece.byte_of(end - piece.passed)
        piece.go_to(start)
        place = piece.byte_of(start - piece.passed)
        found.keep(line, place, place - at, after - place)
      ended = end
      if start == end and goes_on and end >= line_end:
        return following
      where = end if end > start else end + 1
      found.go_on()

def is_folder_in(fd, path):
  try:
    return stat.S_ISDIR(os.stat(path, dir_fd=fd, follow_symlinks=False).st_mode)
  except (OSError, ValueError):
    return False

def find_text(params):
  found = Found(params)
  excluded = steps_of(params.get("notFiles"))
  wanted = WantedPattern(params["pattern"]) if params.get("pattern") else WantedText(params["text"])
  with searched(params, found.unreadable) as (top, below, file):
    def is_left_out(path):
      return is_secret(below + path + ("_" if path.endswith("/") else "")) or fits_pattern(excluded, path.rstrip("/"))
    if file:
      if not is_secret(below + file):
        found.search(wanted, below + file, file, top)
    elif below and is_secret(below + "_"):
      found.unreadable.clear()
    else:
      # It can also be the name of a folder, and then all that is in it is meant.
      files = params["inFolder"] if top is not None and params.get("inFolder") and is_folder_in(top, params["inFolder"]["named"]["folder"]) else params
      for path, name, folder in walk_files(top, below, steps_of(files["files"]), is_left_out, found.unreadable, [], files["named"]):
        found.is_at_least = found.is_at_least or found.is_over()
        if found.is_at_least:
          break
        found.search(wanted, below + path, name, folder)
  return {
    "lines": found.lines, "total": found.total, "isAtLeast": found.is_at_least, "fileCount": found.files, "next": found.total if found.next is None else found.next,
    "others": found.others, "otherFileCount": found.other_files, "changed": [], "partlySearched": [], "unreadable": found.unreadable,
  }
`.trim();

/** What a search is judged by. `pattern` is the one for names, or what `grep` is to find. */
interface SearchParams extends Record<string, unknown> {
  readonly path: string;
  readonly pattern: string;
  readonly regex?: boolean | undefined;
  readonly glob?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

/** The same for the program there, which can't read patterns itself. Throws with what is wrong with one. */
export function readySearch(tool: 'find' | 'grep', params: Record<string, unknown>): Record<string, unknown> {
  const { pattern, regex, glob, limit, offset, ...rest } = params as SearchParams;
  return {
    ...rest,
    ...(tool === 'find' ? globAsData({ pattern, maxResults: limit, offset }) : grepAsData({ query: pattern, regex, glob, maxMatches: limit, offset })),
  };
}

type Ask = (tool: 'find' | 'grep', params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
type Listen = (listener: (note: { readonly method: string; readonly params: Readonly<Record<string, unknown>> }) => void) => () => void;
type SearchContext = Pick<ToolExecutionContext, 'signal' | 'onProgress'>;

export interface RemoteSearch {
  glob(input: GlobInput, ctx: SearchContext, judged: JudgedCall): Promise<ToolRunOutput>;
  grep(input: GrepInput, ctx: SearchContext, judged: JudgedCall): Promise<ToolRunOutput>;
}

/** `ask` asks the program on the other computer, and `listen` hears what it says without being asked. */
export function createRemoteSearch(ask: Ask, listen: Listen): RemoteSearch {
  let searches = 0;
  const search = async (tool: 'find' | 'grep', params: SearchParams, { signal, onProgress }: SearchContext, judged: JudgedCall): Promise<unknown> => {
    searches += 1;
    const number = searches;
    const progress = onProgress && paceProgress(onProgress);
    const stop = progress && listen(({ method, params: said }) => {
      if (method === 'search/found' && said['search'] === number) progress.said(`${String(said['count'])} found so far`);
    });
    try {
      return (await throughLinks((asked) => ask(tool, { ...asked, search: number }, signal), params, judged)).answer;
    } finally {
      stop?.();
      progress?.end();
    }
  };
  return {
    glob: (input, ctx, judged) => globFiles(input, async () => {
      const { pattern, dir = '.', maxResults: limit, offset } = input;
      return await search('find', { path: dir, pattern, limit, offset }, ctx, judged) as FoundFiles;
    }),
    grep: (input, ctx, judged) => grepFiles(input, async (glob) => {
      const { query: pattern, dir = '.', regex, maxMatches: limit, offset } = input;
      return await search('grep', { path: dir, pattern, regex, glob, limit, offset }, ctx, judged) as FoundMatches;
    }),
  };
}
