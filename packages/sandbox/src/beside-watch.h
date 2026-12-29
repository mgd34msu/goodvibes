/*
 * The second half of `beside-closed.c`, for programs that don't ask the C library for what they do: those without shared libraries,
 * those written in Go, and on ARM also Bun (`bun-calls.h`). `beside-closed.so <path> <name> <arguments>` becomes the program at this path,
 * and a second process sees its calls (`watching.h`).
 *
 * That makes each of its calls slower, so it is only for programs that start in certain folders (`placesSeenTo`). They stand at the
 * end of the variable: one with `=` in front of it is only for programs that start right there, and one with `+` also for those
 * that start in the folders in it.
 *
 * Where nobody may see the calls of another program, and when a debugger already does, the program starts as it would without this.
 * When a debugger wants to see them later, the second process makes way for it.
 */
#define WATCHER "for-beside"
#define END_WITH_IT 0
#define IS_APART 1
#include "watching.h"

#if defined(__x86_64__)
enum { READ_AT = 17 };
#elif defined(__aarch64__)
enum { READ_AT = 67 };
#endif
enum { FROM_START = 0, NAME_OF_LOCAL = 108 };

/* Whether this link, to the folder that a program works in, leads to one of these folders. */
static int is_in_named(const char *link) {
  char folder[MOST];
  long length = call(READLINKAT, HERE, (long)link, (long)folder, MOST - 1, 0);
  if (length <= 0 || !tops) return 0;
  folder[length] = 0;
  for (const char *line = tops; *line;) {
    const char *at = folder, *top = line + 1;
    int is_named = *line == '=' || *line == '+';
    while (*top && *top != '\n' && *top == *at) { top++; at++; }
    if (is_named && (!*top || *top == '\n') && (!*at || (*line == '+' && *at == '/'))) return 1;
    while (*line && *line != '\n') line++;
    if (*line) line++;
  }
  return 0;
}

/* Go puts a note of its own into every program. */
static int is_by_go(const unsigned char *head, size length) {
  enum { NOTES = 4 };
  size at = *(const size *)(head + 32), each = head[54], count = head[56];
  for (; count && at + each <= length; count--, at += each) {
    if (*(const unsigned *)(head + at) != NOTES) continue;
    size note = *(const size *)(head + at + 8), last = note + *(const size *)(head + at + 32);
    while (note + 16 <= length && note < last) {
      const unsigned *lengths = (const unsigned *)(head + note);
      if (lengths[0] == 4 && after((char *)head + note + 12, "Go")) return 1;
      note += 12 + (((size)lengths[0] + 3) & ~3UL) + (((size)lengths[1] + 3) & ~3UL);
    }
  }
  return 0;
}

/* Whether a program makes its calls itself. A Git that does is seen to by `git-steps.c`. */
static int makes_own_calls(const char *path) {
  size words[MOST / sizeof(size)];
  const char *name = name_of(path);
  int kind = kind_of_program(path);
  if (!kind || kind & OF_OTHER_KIND || is_called(name, "git") || after((char *)name, "git-steps")) return 0;
  if (kind & WITHOUT_LIBRARIES) return 1;
#if defined(__aarch64__)
  char real[MOST];
  if (add_target(real, HERE, path, 0) < MOST && is_called(name_of(real), "bun")) return 1;
#endif
  long fd = call(OPENAT, HERE, (long)path, NO_WAIT | NOT_FOR_OTHERS, 0, 0);
  long length = call(READ_AT, fd, (long)words, sizeof words, FROM_START, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  return length >= 64 && is_by_go((const unsigned char *)words, (size)length);
}

/* Who sees the calls of this program, or 0. */
static long seen_by(long who) {
  char text[MOST], *at = said_of(who, "\nTracerPid:\t", text);
  long number = 0;
  if (at) for (; *at >= '0' && *at <= '9'; at++) number = number * 10 + *at - '0';
  return number;
}

static int is_to_be_seen(const char *path) {
  return tops && is_in_named("/proc/self/cwd") && makes_own_calls(path) && !seen_by(call(GETPID, 0, 0, 0, 0, 0))
    && call(FACCESSAT, HERE, (long)path, 1, 0, 0) == 0;
}

/* Only one program can see the calls of another one. So the second process ends when a debugger wants to, and may. */
static void make_way(long who) {
  char name[32];
  long by = seen_by(who), memory = by ? open_of(who, "/mem") : -1;
  if (memory < 0) return;
  call(CLOSE, memory, 0, 0, 0, 0);
  long fd = open_of(by, "/comm"), got = call(READ, fd, (long)name, sizeof name - 1, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  name[got > 0 ? got - 1 : 0] = 0;
  if (!is_called(name, WATCHER) || by == call(GETPID, 0, 0, 0, 0, 0)) return;
  long process = call(PIDFD_OPEN, by, 0, 0, 0, 0);
  call(KILL, by, KILLED, 0, 0, 0);
  if (process < 0) return;
  wait_for(process, 1);
  call(CLOSE, process, 0, 0, 0, 0);
}

SHOWN long ptrace(long what, long who, long at, long data) {
  static long (*known)(long, long, long, long);
  size word;
  /* The first three after it ask for a word, and get it as their answer. */
  int is_question = what > TO_BE_SEEN && what <= PEEK + 1;
  if (!known) known = (long (*)(long, long, long, long))next_one("ptrace");
  if (what == ATTACH || what == SEIZE) make_way(who);
  if (known) return known(what, who, at, data);
  long result = call(PTRACE, what, who, at, is_question ? (long)&word : data, 0);
  if (result >= 0) return is_question ? (long)word : result;
  return finish(result);
}

static int is_followed(struct step *step) {
  switch (step->number) {
    case PTRACE:
      if (step->given[0] == ATTACH || step->given[0] == SEIZE) make_way((long)step->given[1]);
      return 0;
    case OWN_NAME: case NAME_OF_OTHER:
      /* How much room there is for it. The system writes over that. */
      return word_at(step->who, step->given[2], &step->given[3]);
    case OPEN: case CREAT: case OPENAT: case OPENAT2: case MKDIR: case MKDIRAT: case UNLINK: case RMDIR: case UNLINKAT: case SYMLINK: case SYMLINKAT:
    case LINK: case LINKAT: case RENAME: case RENAMEAT: case RENAMEAT2: case MKNOD: case MKNODAT: case TRUNCATE: case BIND: case EXECVE:
      return 1;
    default:
      return 0;
  }
}

/* Gives the other program what is open here, as the answer to its call. It has the lowest number that is free, as with the system. */
static void hand_to(long who, size stack, long fd, unsigned flags) {
  struct held_up one;
  call(PRCTL, MAY_BE_SEEN_BY, who, 0, 0, 0);
  if (hold_up(&one, who, stack)) {
    long process = make_call(&one, PIDFD_OPEN, (size)call(GETPID, 0, 0, 0, 0, 0), 0, 0, 0);
    long got = process < 0 ? process : make_call(&one, PIDFD_GETFD, (size)process, (size)fd, 0, 0), result = got;
    if (process >= 0) make_call(&one, CLOSE, (size)process, 0, 0, 0);
    if (got >= 0) {
      result = make_call(&one, FCNTL, (size)got, flags & NOT_FOR_OTHERS ? LOWEST_NOT_FOR_OTHERS : LOWEST, 0, 0);
      make_call(&one, CLOSE, (size)got, 0, 0, 0);
    }
    /* The other program may start the file at once, and the system starts none that somebody still has open for writing. */
    call(CLOSE, fd, 0, 0, 0, 0);
    let_on(&one, result < 0 ? -NO_ACCESS : result);
  } else call(CLOSE, fd, 0, 0, 0, 0);
}

static void open_for(const struct step *step, size stack, size at, size path, size flags, size mode) {
  char from_here[MOST];
  if (!path_of(from_here, step->who, (int)at, path)) return;
  long fd = open_beside(HERE, from_here, (int)flags, (unsigned)mode);
  if (fd >= 0) hand_to(step->who, stack, fd, (unsigned)flags);
  else if (fd != PASS) answer_with(step->who, fd);
}

/* Writes into the memory of the other program. */
static void put_into(long who, size address, const char *from, size length) {
  for (size at = 0, word; at < length && word_at(who, address + at, &word); at += sizeof word) {
    for (size i = 0; i < sizeof word && at + i < length; i++) ((char *)&word)[i] = from[at + i];
    call(PTRACE, POKE, who, (long)(address + at), (long)word, 0);
  }
}

/* See `say_as_given` in `beside-closed.c`. */
static void name_for(const struct step *step) {
  char text[MOST], given[MOST];
  size word, length, room = (unsigned)step->given[3];
  if (room <= 2 || !word_at(step->who, step->given[2], &length) || (length = (unsigned)length) <= 2) return;
  if (!word_at(step->who, step->given[1], &word) || (word & 0xffff) != LOCAL || add_text_of(text, 0, step->who, step->given[1] + 2) >= MOST) return;
  if (length - 2 < MOST) text[length - 2] = 0;
  length = name_as_given(given, text) + 1;
  if (length == 1) return;
  put_into(step->who, step->given[1] + 2, given, length < room - 2 ? length : room - 2);
  length += 2;
  put_into(step->who, step->given[2], (const char *)&length, sizeof(unsigned));
}

/* See `bind` in `beside-closed.c`. The other program gives its socket the name in the folder for the questions. */
static void bind_for(const struct step *step, size stack) {
  char text[MOST], from_here[MOST], real[MOST], own_name[40];
  /* Its kind is a number in the first two bytes, and behind them comes the path. */
  size name[WORDS] = { LOCAL }, word, length = step->given[2];
  char *path = (char *)name + 2;
  struct held_up one;
  if (length <= 2 || length > NAME_OF_LOCAL + 2 || !word_at(step->who, step->given[1], &word) || (word & 0xffff) != LOCAL) return;
  if (add_text_of(text, 0, step->who, step->given[1] + 2) >= MOST) return;
  text[length - 2] = 0;
  if (!*text || !path_from(from_here, step->who, HERE, text) || add_path(real, 0, HERE, from_here) >= MOST || !is_beside(real)) return;
  long folder = call(OPENAT, HERE, (long)asks, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0), result = PASS;
  if (folder < 0) return;
  unsigned number = next();
  end(own_name, add_name(own_name, 0, number));
  size at = add_process(path, call(GETPID, 0, 0, 0, 0, 0), "/fd/");
  at = end(path, add(path, add(path, add_number(path, at, (unsigned long)folder), "/"), own_name));
  if (hold_up(&one, step->who, stack)) {
    put_words(&one, name);
    if (make_call(&one, BIND, step->given[0], stack, at + 2, 0) == 0) {
      result = ask("socket", 0, 0, real, own_name, 0);
      if (result) unlink_at_question(folder, number);
      else call(SYMLINKAT, (long)text, folder, (long)own_name, 0, 0);
    }
    let_on(&one, result == PASS ? -NO_ACCESS : result == -IS_THERE ? -NAME_IN_USE : result);
  }
  call(CLOSE, folder, 0, 0, 0, 0);
}

static void help_with(const struct step *step, long result, size stack) {
  const size here = (size)HERE, *given = step->given;
  long who = step->who, number = step->number, done = result;
  char one[MOST], two[MOST];
  size how[3];
  if (!result && (number == OWN_NAME || number == NAME_OF_OTHER)) return name_for(step);
  if (result == -OTHER_DRIVE && number != LINK && number != LINKAT && number != RENAME && number != RENAMEAT && number != RENAMEAT2) return;
  if (result != -OTHER_DRIVE && result != -NO_ACCESS) return;
  take_mask_of(who);
  switch (number) {
    case OPEN: return open_for(step, stack, here, given[0], given[1], given[2]);
    case CREAT: return open_for(step, stack, here, given[0], MAKE | ONLY_WRITE | CUT, given[1]);
    case OPENAT: return open_for(step, stack, given[0], given[1], given[2], given[3]);
    case OPENAT2:
      for (int i = 0; i < 3; i++) if (!word_at(who, given[2] + (size)i * 8, &how[i])) return;
      /* Where the path must not lead isn't looked after here. */
      if (!how[2]) open_for(step, stack, given[0], given[1], how[0], how[1]);
      return;
    case BIND: return bind_for(step, stack);
    case EXECVE:
      /* GoodVibes puts a file in its place that can be started. */
      if (!step->is_again && path_of(one, who, HERE, given[0]) && is_made_startable(one)) have_again(step);
      return;
#define ONE(at, path) if (!path_of(one, who, (int)(at), path)) return
#define TWO(at, path) if (!path_of(two, who, (int)(at), path)) return
#define TEXT(text) if (add_text_of(two, 0, who, text) >= MOST) return
    case MKDIR: ONE(here, given[0]); done = change(result, "folder", 0, (unsigned)given[1], HERE, one, 0, 0, 0); break;
    case MKDIRAT: ONE(given[0], given[1]); done = change(result, "folder", 0, (unsigned)given[2], HERE, one, 0, 0, 0); break;
    case UNLINK: ONE(here, given[0]); done = change(result, "unlink", 0, 0, HERE, one, 0, 0, 0); break;
    case RMDIR: ONE(here, given[0]); done = change(result, "rmdir", 0, 0, HERE, one, 0, 0, 0); break;
    case UNLINKAT: ONE(given[0], given[1]); done = change(result, given[2] & A_FOLDER ? "rmdir" : "unlink", 0, 0, HERE, one, 0, 0, 0); break;
    case SYMLINK: ONE(here, given[1]); TEXT(given[0]); done = change(result, "symlink", 0, 0, HERE, one, 0, two, 1); break;
    case SYMLINKAT: ONE(given[1], given[2]); TEXT(given[0]); done = change(result, "symlink", 0, 0, HERE, one, 0, two, 1); break;
    case LINK: ONE(here, given[0]); TWO(here, given[1]); done = change(result, "link", 0, 0, HERE, one, HERE, two, 0); break;
    case LINKAT:
      if (given[4] & ~(size)THROUGH_LINK) return;
      ONE(given[0], given[1]);
      TWO(given[2], given[3]);
      if (given[4]) {
        char real[MOST];
        done = change(result, "link", 0, 0, HERE, add_target(real, HERE, one, 0) < MOST ? real : one, HERE, two, 0);
      } else done = change(result, "link", 0, 0, HERE, one, HERE, two, 0);
      break;
    case RENAME: ONE(here, given[0]); TWO(here, given[1]); done = change(result, "rename", 0, 0, HERE, one, HERE, two, 0); break;
    case RENAMEAT: ONE(given[0], given[1]); TWO(given[2], given[3]); done = change(result, "rename", 0, 0, HERE, one, HERE, two, 0); break;
    case RENAMEAT2: ONE(given[0], given[1]); TWO(given[2], given[3]); done = change(result, "rename", (int)given[4], 0, HERE, one, HERE, two, 0); break;
    case MKNOD: ONE(here, given[0]); done = change(result, "node", 0, (unsigned)given[1], HERE, one, 0, 0, 0); break;
    case MKNODAT: ONE(given[0], given[1]); done = change(result, "node", 0, (unsigned)given[2], HERE, one, 0, 0, 0); break;
    case TRUNCATE: ONE(here, given[0]); done = cut_at(one, (long)given[1]); break;
  }
  if (done != result) answer_with(who, done);
}

static int is_still_seen(long who) {
  char link[64], path[MOST];
  end(link, add_process(link, who, "/cwd"));
  if (!is_in_named(link)) return 0;
  end(link, add_process(link, who, "/exe"));
  long length = call(READLINKAT, HERE, (long)link, (long)path, MOST - 1, 0);
  path[length > 0 ? length : 0] = 0;
  return length > 0 && makes_own_calls(path);
}

static void run(char **given) {
  long count = (long)given[0], result;
  char **arguments = given + 3, **variables = given + count + 2;
  /* Without a program, this only says whether the calls of one could be seen: it ends with 0 then. */
  if (count < 3) leave(!is_watched());
  char *rest = read_said(variables);
  if (rest) {
    asks = rest;
    tops = line_after(rest);
    is_watched();
  }
  for (int is_second = 0;; is_second = 1) {
    result = call(EXECVE, (long)given[2], (long)arguments, (long)variables, 0, 0);
    if (is_second || result != -NO_ACCESS || !tops || !is_made_startable(given[2])) could_not_start(given[2], result);
  }
}
