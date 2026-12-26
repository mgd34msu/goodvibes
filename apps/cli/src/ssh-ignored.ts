/**
 * What a search on another computer leaves out as ignored: `ignored-files.ts` and `name-pattern.ts` of the tools in Python.
 * The person's own list is the one on that computer.
 */
export const PYTHON_SSH_IGNORED = String.raw`
class NamePattern:
  # "parts" is what is before, between and after the stars of a name. Each is looked for where it comes first after the one
  # before, so that nothing is tried a second time.
  def __init__(self, parts):
    last = len(parts) - 1
    self.parts = [part if isinstance(part, str) else re.compile(part["like"] + ("\\Z" if i == last else ""), re.S) for i, part in enumerate(parts)]

  def fits(self, name):
    at = 0
    last = len(self.parts) - 1
    for i, part in enumerate(self.parts):
      if isinstance(part, str):
        start = 0 if i == 0 else len(name) - len(part) if i == last else name.find(part, at)
        if start < at or not name.startswith(part, start) or (i == last and start + len(part) != len(name)):
          return False
        at = start + len(part)
      else:
        found = part.match(name) if i == 0 else part.search(name, at)
        if not found:
          return False
        at = found.end()
    return True

def letters_at(text, start):
  # The letters in brackets, from the place after the first one on, or None when there is no end
  is_not = text[start:start + 1] in ("!", "^")
  first = at = start + is_not
  like = before = ""
  # The first one can also be the bracket that ends it otherwise.
  while at == first or text[at:at + 1] != "]":
    is_range = text[at:at + 1] == "-" and before != "" and text[at + 1:at + 2] not in ("", "]")
    at += is_range
    is_plain = text[at:at + 1] == "\\"
    at += is_plain
    letter = text[at:at + 1]
    if not letter:
      return None
    kind = None
    if is_range:
      if before <= letter:
        like += "\\x%02x-\\x%02x" % (ord(before), ord(letter))
      letter = ""
    elif letter == "[" and not is_plain and text[at + 1:at + 2] == ":":
      end = text.find("]", at + 2)
      if end < 0:
        return None
      if end > at + 2 and text[end - 1] == ":":
        kind = RULES["letterClasses"].get(text[at + 2:end - 1])
        if kind is None:
          return None
        at = end
        letter = ""
    like += kind or (letter and "\\x%02x" % ord(letter))
    before = letter
    at += 1
  return "[" + ("^" if is_not else "") + like + "]", at

def step_of(parts):
  # A name, what one has to be like, or None for any number of folders
  if len(parts) == 1 and isinstance(parts[0], str):
    return parts[0]
  return None if len(parts) > 2 and not any(parts) else NamePattern(parts)

def steps_in(rule):
  # The names in a rule, or None when nothing can be like that
  steps = []
  parts = [""]
  is_empty = True
  at = 0
  while at < len(rule):
    is_plain = rule[at] == "\\"
    at += is_plain
    sign = rule[at:at + 1]
    if not sign:
      return None
    if sign == "/":
      if is_empty:
        return None
      steps.append(step_of(parts))
      parts = [""]
    elif sign == "*" and not is_plain:
      parts.append("")
    elif sign in "?[" and not is_plain:
      like = "."
      if sign == "[":
        found = letters_at(rule, at + 1)
        if not found:
          return None
        like, at = found
      led = parts[-1]
      parts[-1] = {"like": (re.escape(led) if isinstance(led, str) else led["like"]) + like}
    elif isinstance(parts[-1], str):
      parts[-1] += sign
    else:
      parts[-1]["like"] += re.escape(sign)
    is_empty = sign == "/"
    at += 1
  return None if is_empty else steps + [step_of(parts)]

def fits_name(step, name):
  return step == name if isinstance(step, str) else step is None or step.fits(name)

def fits_steps(steps, names, at):
  # Whether the names from this one on are like the steps. Only the last "**" ever has to stand for more than it did.
  following = 0
  last_any = None
  while at < len(names):
    if following < len(steps) and steps[following] is None:
      if following == len(steps) - 1:
        return True
      last_any = following
      reached = at
      following += 1
    elif following < len(steps) and fits_name(steps[following], names[at]):
      following += 1
      at += 1
    elif last_any is not None:
      reached += 1
      at = reached
      following = last_any + 1
    else:
      return False
  return following == len(steps)

class IgnoreList:
  # The last rule that something is like decides. A text has one letter for each byte here, as Git compares those.
  def __init__(self, text):
    self.files = {}
    self.folders = {}
    self.others = []
    number = 0
    at = 3 if text.startswith("\xef\xbb\xbf") else 0
    while at < len(text):
      end = text.find("\n", at)
      line = text[at:end if end >= 0 else len(text)]
      at += len(line) + 1
      number += 1
      if number % 1000 == 0:
        go_on_reading()
      if line.startswith("#"):
        continue
      if line.endswith("\r"):
        line = line[:-1]
      if line.endswith(" "):
        # But for a space with a backslash before it
        line = re.match(r"(?:\\.?|[^\\ ]| +(?=[^ ]))*", line, re.S).group()
      is_not = line.startswith("!")
      line = line[is_not:]
      is_for_folders = line.endswith("/")
      if is_for_folders:
        line = line[:-1]
      try:
        steps = steps_in(line[1:] if line.startswith("/") else line)
      except (re.error, OverflowError, RecursionError):
        # Longer than any name
        continue
      if not steps:
        continue
      if "/" in line or not isinstance(steps[0], str):
        self.others.append((number, is_not, is_for_folders, "/" not in line, steps))
      else:
        for known in [self.folders] if is_for_folders else [self.folders, self.files]:
          known[steps[0]] = -number if is_not else number
    self.others.reverse()

  def leaves_out(self, names, start, is_folder):
    # None when it says nothing about it. "names" is the way to it, of which the first ones are not below the list.
    known = (self.folders if is_folder else self.files).get(names[-1], 0)
    for number, is_not, is_for_folders, is_anywhere, steps in self.others:
      if number < abs(known):
        break
      if (is_folder or not is_for_folders) and (fits_name(steps[0], names[-1]) if is_anywhere else fits_steps(steps, names, start)):
        return not is_not
    return known > 0 if known else None

def list_text(name, folder=None):
  # Nothing for one that is not there, may not be read or is no file, such as a link: Git doesn't follow those either.
  try:
    fd = os.open(name, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0), dir_fd=folder)
  except OSError:
    return ""
  try:
    found = os.fstat(fd)
    return bytes_at(fd, 0, found.st_size).decode("latin-1") if stat.S_ISREG(found.st_mode) and found.st_size <= RULES["longestList"] else ""
  except OSError:
    return ""
  finally:
    os.close(fd)

def path_in(text):
  return os.fsdecode(text.encode("latin-1"))

def list_of_repository(fd, path):
  # The list in the Git folder itself. In a worktree and in a submodule, ".git" is a file that says where that is.
  own = os.path.join(path, path_in(re.sub("^gitdir: |\r?\n\\Z", "", list_text(".git", fd))) or ".git")
  common = path_in(list_text(os.path.join(own, "commondir")).strip())
  return list_text(os.path.join(os.path.realpath(os.path.join(own, common)), "info", "exclude"))

SETTING = re.compile(r'[ \t\r]*(?:\[([^\]"\n]*)("(?:\\.|[^"\\\n])*")?[ \t]*\]|([A-Za-z][A-Za-z0-9-]*)[ \t]*(=?)|([#;][^\n]*)|(\n))')
VALUE = re.compile(r'(\\\n)|\\(.)|(")|([#;][^\n]*)|([ \t\r]+)|([^\n])', re.S)

def ignored_by_settings(path, home, above=()):
  # Where the person's own list is, as the settings of Git say last
  named = None
  text = list_text(os.path.realpath(path)) if path not in above and len(above) < 10 else ""
  section = ""
  at = 3 if text.startswith("\xef\xbb\xbf") else 0
  while at < len(text):
    found = SETTING.match(text, at)
    if not found:
      break
    at = found.end()
    if found.group(1) is not None:
      section = "" if found.group(2) else found.group(1).strip().lower()
    if not found.group(4):
      continue
    value = ""
    spaces = ""
    is_quoted = False
    while True:
      found_next = VALUE.match(text, at)
      if not found_next:
        break
      joined, escaped, quote, comment, space, sign = found_next.groups()
      at = found_next.end()
      if quote:
        is_quoted = not is_quoted
      if joined or quote or (comment and not is_quoted):
        continue
      if space and not is_quoted:
        spaces += space if value else ""
        continue
      value += spaces + ({"n": "\n", "t": "\t", "b": "\b"}.get(escaped, escaped) if escaped else comment or space or sign)
      spaces = ""
    wanted = section + "." + found.group(3).lower()
    if wanted not in ("core.excludesfile", "include.path") or re.match(r"~[^/]|%\(", value):
      continue
    value = path_in(value)
    value = os.path.join(home, value[2:]) if value.startswith("~/") else os.path.join(os.path.dirname(path), value)
    named = value if wanted == "core.excludesfile" else ignored_by_settings(value, home, above + (path,)) or named
  return named

def list_of_person():
  home = os.path.expanduser("~")
  own = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config"), "git")
  named = None
  for path in [os.environ["GIT_CONFIG_GLOBAL"]] if os.environ.get("GIT_CONFIG_GLOBAL") else [os.path.join(own, "config"), os.path.join(home, ".gitconfig")]:
    named = ignored_by_settings(path, home) or named
  return IgnoreList(list_text(os.path.realpath(named or os.path.join(own, "ignore"))))

class Ignored:
  # What is left out in one folder, by the lists in it and in those above
  def __init__(self, names, lists, of_repository):
    self.names = names
    self.lists = lists
    self.of_repository = of_repository
    self.in_turn = [
      placed for kind, name in enumerate(RULES["ignoreLists"]) if name != ".gitignore" or of_repository is not None for placed in lists[kind]
    ] + (of_repository or [])

  def inside(self, name, fd, path, there):
    # For a folder in this one. "there" says whether something with a name is in it.
    names = [] if self.names is None else self.names + [os.fsencode(name).decode("latin-1")]
    lists = [([(IgnoreList(list_text(kind, fd)), len(names))] if there(kind) else []) + own for kind, own in zip(RULES["ignoreLists"], self.lists)]
    if not there(".git"):
      return Ignored(names, lists, self.of_repository)
    # What the repository around another one ignores is not said about the files of that one.
    at = RULES["ignoreLists"].index(".gitignore")
    lists[at] = lists[at][:1] if there(".gitignore") else []
    return Ignored(names, lists, [(IgnoreList(list_of_repository(fd, path)), len(names)), (list_of_person(), len(names))])

  def leaves_out(self, name, is_folder):
    # None when no list says anything about it
    if not self.in_turn:
      return None
    names = self.names + [os.fsencode(name).decode("latin-1")]
    for rules, start in self.in_turn:
      said = rules.leaves_out(names, start, is_folder)
      if said is not None:
        return said
    return None

def is_in(path, folder):
  return path == folder or path.startswith(folder.rstrip("/") + "/")

def ignored_above(folder):
  # For what is above a folder: as far up as the workspace goes, or the repository. One that has the home folder in it, as
  # when a person keeps all settings in one, says nothing about the projects there.
  top = folder
  while not os.path.lexists(os.path.join(top, ".git")) and top != os.path.dirname(top):
    top = os.path.dirname(top)
  has_repository = os.path.lexists(os.path.join(top, ".git"))
  is_of_home = has_repository and top != folder and is_in(os.path.realpath(os.path.expanduser("~")), top)
  place = Ignored(None, [[] for _ in RULES["ignoreLists"]], [(list_of_person(), 0)] if is_of_home else None)
  at = min([folder, ROOT] + ([top] if has_repository and not is_of_home else []), key=len)
  for name in os.path.relpath(folder, at).split("/") if folder != at else []:
    try:
      fd = os.open(at, FOLDER)
    except OSError:
      # What is in it may be searched all the same.
      place = place.inside(os.path.basename(at), None, at, lambda _: False)
    else:
      try:
        place = place.inside(os.path.basename(at), fd, at, lambda wanted: os.path.lexists(os.path.join(at, wanted)))
      finally:
        os.close(fd)
    at = os.path.join(at, name)
  return place

def is_to_search(name, path, is_folder, fits, ignored, named):
  # Whether a search goes on in a folder, or in a file that fits. In this order, as ripgrep decides it.
  if name in named["never"]:
    return False
  if (named["isAny"] and fits) or (is_folder and (named["folder"] + "/").startswith(path + "/")):
    return True
  is_ignored = ignored.leaves_out(name, is_folder)
  return named["isHidden"] or not name.startswith(".") if is_ignored is None else not is_ignored
`.trim();
