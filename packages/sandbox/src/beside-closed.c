/*
 * Loaded into all programs of a command where Landlock alone decides what the command may change (`beside-closed.ts`). Landlock
 * knows folders and no names. So where a folder has something closed in it, as a project has with the file that KUBECONFIG
 * names, a command can make, rename and delete nothing directly in it, can't open what has come since it began, and sometimes
 * can't list it. When the system refuses one of these, this asks GoodVibes, which goes by the name and does it, or opens it
 * and hands it over. When it says no, or doesn't answer, the program gets the error it would have had.
 *
 * In the environment, GV_BESIDE has the path of this library, the folder for the questions, those with a `git` of the command,
 * and the folders that the questions can be about: a line for each one, and only one for those with a `git`. It stays there, and this library stays in LD_PRELOAD, so
 * that what a program starts has both without this one's help. The other libraries come after it: `git-steps.c` in a Git, and
 * `bun-lists.c` in Bun and shells.
 */
#include "asking.h"

enum { MISSING = 2, IS_THERE = 17, IS_FOLDER = 21, NOT_VALID = 22, NOT_POSSIBLE = 95, NAME_IN_USE = 98 };
enum { WAYS = 3, CUT = 01000, AT_END = 02000, WITHOUT_NAME = 020000000, THROUGH_LINK = 0x400 };
enum { SET_FLAGS = 4, LOWEST = 0, LOWEST_NOT_FOR_OTHERS = 1030 };
/* Of what is open, not of a path. */
enum { ITSELF_OPEN = 0x1000, LINKS_AND_NUMBER = 0x104 };
/* Of a socket. */
enum { LOCAL = 1, IN_PARTS = 2, NOT_WAITING = 0x40, NOT_ON_START = 0x40000000, OF_SOCKETS = 1, OPENED = 1 };
/* No answer, or that GoodVibes doesn't do it. No error of the system is so low. */
#define PASS (-4096L)

/* What `git-steps.c` and `bun-lists.c` do for the same. */
#define AFTER_THIS __attribute__((weak))
extern int gv_next_open(const char *, int, unsigned) AFTER_THIS;
extern int gv_next_openat(int, const char *, int, unsigned) AFTER_THIS;
extern int gv_next_unlink(const char *) AFTER_THIS;
extern int gv_next_rmdir(const char *) AFTER_THIS;
extern int gv_next_mkdir(const char *, unsigned) AFTER_THIS;
extern int gv_next_symlink(const char *, const char *) AFTER_THIS;
extern int gv_next_rename(const char *, const char *) AFTER_THIS;
extern int gv_next_execve(const char *, char *const[], char *const[]) AFTER_THIS;
extern int gv_next_execvp(const char *, char *const[]) AFTER_THIS;

/* What the C library is asked for. */
struct entry { unsigned long number; long place; unsigned short length; unsigned char kind; char name[1]; };
extern void *dlsym(void *, const char *) AFTER_THIS;
extern void *fdopen(int, const char *) AFTER_THIS;
extern void *freopen64(const char *, const char *, void *) AFTER_THIS;
extern int fileno(void *) AFTER_THIS;
extern void *fdopendir(int) AFTER_THIS;
extern struct entry *readdir(void *) AFTER_THIS;
extern int closedir(void *) AFTER_THIS;
extern void *malloc(size) AFTER_THIS;
extern void *realloc(void *, size) AFTER_THIS;
extern void free(void *) AFTER_THIS;
extern void qsort(void *, size, size, int (*)(const void *, const void *)) AFTER_THIS;
extern int execvpe(const char *, char *const[], char *const[]) AFTER_THIS;
extern unsigned long getauxval(unsigned long) AFTER_THIS;
extern const char *gnu_get_libc_version(void) AFTER_THIS;

/* What GV_BESIDE says. A program can write something else over its environment, so this is a copy. */
static char said[MOST];
/*
 * The folders with a `git` that knows how one gets along here (`git-closed-files.ts`, `git-command.ts`), as they come first on
 * PATH. Nothing if there are none.
 */
static const char *own_gits;
static const char *tops;

static char *line_after(char *text) {
  while (*text && *text != '\n') text++;
  if (*text) *text++ = 0;
  return text;
}

static int is_called(const char *name, const char *that) {
  const char *rest = after((char *)name, that);
  return rest && !*rest;
}

/* What the system says about how this program was started: the path that was given for it. */
enum { STARTED_AS = 31 };

/*
 * A Git that was called by its full path has come past the one of the command, so it starts that one, which starts it again.
 * GV_STARTED is there then. What a Git starts itself, from a folder of its own, goes on as it is.
 */
static void begin_git(char **arguments, char **variables) {
  const char *started_as = *own_gits && getauxval ? (const char *)getauxval(STARTED_AS) : 0;
  char git[MOST], first[MOST];
  if (!started_as || !is_called(name_of(started_as), "git")) return;
  size start = add(git, 0, "GV_GIT="), n = 0, to = 0, length = 0;
  long got = call(READLINKAT, HERE, (long)"/proc/self/exe", (long)(git + start), MOST - start - 1, 0);
  git[start + (got > 0 ? got : 0)] = 0;
  /* A script with this name is run by another program. */
  if (!is_called(name_of(git + start), "git")) return;
  int is_started = 0;
  for (char **from = variables; *from; from++) {
    if (after(*from, "GV_STARTED=")) is_started = 1;
    else variables[n++] = *from;
  }
  variables[n] = 0;
  if (is_started || contains(started_as, "/git-core/")) return;
  /* Not every C library gives them, but the system puts them before the variables, with their number at the start. */
  if (!gnu_get_libc_version) {
    long count = 0;
    while (((long *)variables)[-2 - count] != count) count++;
    arguments = variables - 1 - count;
  }
  /* The program that has called it can have another PATH, or none. The second one of these is found by it. */
  const char *before = value_of(variables, "PATH=");
  if (!before || !*before) before = "/usr/local/bin:/usr/bin:/bin";
  while (before[length]) length++;
  char path[MOST + length + 2], *all[n + 4];
  size at = add(path, 0, "PATH=");
  if (!after((char *)before, own_gits)) at = add(path, add(path, at, own_gits), ":");
  for (size i = 0; i <= length; i++) path[at + i] = before[i];
  for (at = 0; own_gits[at] && own_gits[at] != ':'; at++) first[at] = own_gits[at];
  end(first, add(first, at, "/git"));
  for (size i = 0; i < n; i++) if (!after(variables[i], "GV_GIT=") && !after(variables[i], "PATH=")) all[to++] = variables[i];
  all[to++] = git;
  all[to++] = path;
  all[to++] = "GV_STARTED=1";
  all[to] = 0;
  call(EXECVE, (long)first, (long)arguments, (long)all, 0, 0);
}

/* See `bun-calls.h`. */
static void begin_for_bun(void);

__attribute__((constructor)) static void begin(int unused, char **arguments, char **given) {
  (void)unused;
  char **variables = environ ? environ : given;
  const char *value = value_of(variables, "GV_BESIDE=");
  if (!value || end(said, add(said, 0, value)) >= MOST) return;
  own = said;
  asks = line_after(said);
  own_gits = line_after((char *)asks);
  tops = line_after((char *)own_gits);
  begin_git(arguments, variables);
  begin_for_bun();
}

/* Whether a path lies in one of the folders that this is about, or is one. */
static int is_beside(const char *path) {
  const char *top = tops;
  while (*top) {
    const char *at = path;
    while (*top && *top != '\n' && *top == *at) { top++; at++; }
    if ((!*top || *top == '\n') && (!*at || *at == '/')) return 1;
    while (*top && *top != '\n') top++;
    if (*top) top++;
  }
  return 0;
}

/* Whether this is one of the folders of which the command may only see what lies in them. They have a slash at the end. */
static int is_above(const char *path) {
  const char *top = tops;
  while (*top) {
    const char *at = path;
    while (*top && *top != '\n' && *top == *at) { top++; at++; }
    if (!*at && (*top == '/' ? !top[1] || top[1] == '\n' : (!*top || *top == '\n') && at == path + 1)) return 1;
    while (*top && *top != '\n') top++;
    if (*top) top++;
  }
  return 0;
}

/* `/proc/self/fd/<folder>/`: no longer than the path of a socket can be. */
static size add_folder(char *to, long folder) { return add(to, add_number(to, add(to, 0, "/proc/self/fd/"), folder), "/"); }

static long bind_at(long socket, long folder, unsigned number) {
  struct { unsigned short family; char path[108]; } name;
  name.family = LOCAL;
  size length = end(name.path, add_name(name.path, add_folder(name.path, folder), number));
  return call(BIND, socket, (long)&name, sizeof name.family + length, 0, 0);
}

static void unlink_at_question(long folder, unsigned number) {
  char name[40];
  end(name, add_name(name, 0, number));
  call(UNLINKAT, folder, (long)name, 0, 0, 0);
}

/* The answer is one byte, and with it can come something opened. */
static long wait_for_answer(long socket, const char *entrance, int *opened) {
  for (;;) {
    unsigned char byte = NO;
    struct { size length; int level, kind, fd, unused; } more;
    struct { void *at; size length; } part = { &byte, 1 };
    struct { void *name; unsigned name_length; void *parts; size count; void *more; size room; int flags; } message;
    message.name = 0;
    message.name_length = 0;
    message.parts = &part;
    message.count = 1;
    message.more = &more;
    message.room = sizeof more;
    message.flags = 0;
    if (wait_for(socket, 1) <= 0) {
      if (is_heard(entrance)) continue;
      return PASS;
    }
    long got = call(RECVMSG, socket, (long)&message, NOT_WAITING | NOT_ON_START, 0, 0);
    if (got == -INTERRUPTED) continue;
    if (got != 1) return PASS;
    int has_one = message.room >= sizeof more - sizeof more.unused && more.level == OF_SOCKETS && more.kind == OPENED;
    if (has_one && opened) *opened = more.fd;
    else if (has_one) call(CLOSE, more.fd, 0, 0, 0, 0);
    return byte == NO ? PASS : -(long)byte;
  }
}

/* Has GoodVibes do it. Returns DONE, an error as the system gives it, or PASS. */
static long ask(const char *what, int flags, unsigned mode, const char *first, const char *second, int *opened) {
  char text[MOST], entrance[40];
  unsigned number = next();
  /* \0 \0 name \0 what \0 flags \0 mode \0 umask \0 first \0 [second \0] \0: two zeros are only between two of them. */
  size at = end(text, add_name(text, end(text, end(text, 0)), number));
  at = end(text, add(text, at, what));
  at = end(text, add_number(text, at, (unsigned)flags));
  at = end(text, add_number(text, at, mode));
  at = end(text, add_number(text, at, mode ? mask_of() : 0));
  at = end(text, add(text, at, first));
  if (second) at = end(text, add(text, at, second));
  at = end(text, at);
  if (at >= MOST) return PASS;
  long folder = call(OPENAT, HERE, (long)asks, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0), answer = PASS;
  if (folder < 0) return PASS;
  long socket = call(SOCKET, LOCAL, IN_PARTS | NOT_FOR_OTHERS, 0, 0, 0);
  if (socket >= 0 && bind_at(socket, folder, number) == 0) {
    end(entrance, add(entrance, add_folder(entrance, folder), "ask"));
    if (put_question(entrance, text, at)) answer = wait_for_answer(socket, entrance, opened);
    unlink_at_question(folder, number);
  }
  if (socket >= 0) call(CLOSE, socket, 0, 0, 0, 0);
  call(CLOSE, folder, 0, 0, 0, 0);
  return answer;
}

/* The number of something open that has no name any more, or 0. */
static unsigned long number_of_lost(long fd) {
  struct { unsigned mask, size; unsigned long attributes; unsigned links, user, group, mode; unsigned long number, more[27]; } all;
  return call(STATX, fd, (long)"", ITSELF_OPEN, LINKS_AND_NUMBER, (long)&all) < 0 || all.links ? 0 : all.number;
}

/*
 * The real path of what a path leads to. MOST if there is nothing. Another program can have put a file in the place of this one
 * just now, so the path is looked up again as often as that has happened.
 */
static size add_target(char *to, int from, const char *path, int flags) {
  for (unsigned long before = 0;;) {
    long fd = call(OPENAT, from, (long)path, ONLY_PLACE | NOT_FOR_OTHERS | flags, 0, 0);
    if (fd < 0) return MOST;
    size at = add_real(to, 0, fd);
    unsigned long lost = at < MOST && contains(to, " (deleted)") ? number_of_lost(fd) : 0;
    call(CLOSE, fd, 0, 0, 0, 0);
    /* A path can lead to a deleted file that is still open. */
    if (!lost || lost == before) return at;
    before = lost;
  }
}

/* The path of a file that isn't there yet: where a link leads to nothing, the system makes the file that it names. */
static size add_new(char *to, int from, const char *path, int flags) {
  char link[MOST], next[MOST];
  size at = add_path(to, 0, from, path);
  /* The system follows as many. */
  for (int i = 0; i < 40 && at < MOST && !(flags & (IF_NEW | NO_LINK)); i++) {
    long got = call(READLINKAT, HERE, (long)to, (long)link, MOST - 1, 0);
    if (got <= 0) return at;
    link[got] = 0;
    size folder = 0;
    if (*link != '/') for (size n = 0; to[n]; n++) if (to[n] == '/') folder = n + 1;
    for (size n = 0; n < folder; n++) next[n] = to[n];
    next[folder] = 0;
    at = end(next, add(next, folder, link)) < MOST ? add_path(to, 0, HERE, next) : MOST;
  }
  return at;
}

/* Something that the system has refused to open, opened by GoodVibes. */
static __attribute__((noinline)) long open_beside(int from, const char *path, int flags, unsigned mode) {
  char real[MOST];
  int fd = -1;
  if (!tops) return PASS;
  if (add_target(real, from, path, flags & NO_LINK) >= MOST && (!(flags & MAKE) || add_new(real, from, path, flags) >= MOST)) return PASS;
  if (!is_beside(real) && !is_above(real)) return PASS;
  /* Told that the drive can't do that, programs make one with a name. */
  if (flags & WITHOUT_NAME) return -NOT_POSSIBLE;
  long answer = ask("open", flags, flags & MAKE ? mode : 0, real, 0, &fd);
  if (answer) return answer;
  if (fd < 0) return PASS;
  /* It has the lowest number that is free, as with the system. */
  long lowest = call(FCNTL, fd, flags & NOT_FOR_OTHERS ? LOWEST_NOT_FOR_OTHERS : LOWEST, 0, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  /* GoodVibes opens nothing that it would have to wait for. */
  if (lowest >= 0 && !(flags & NO_WAIT)) call(FCNTL, lowest, SET_FLAGS, flags, 0, 0);
  return lowest;
}

static long open_at(int from, const char *path, int flags, unsigned mode) {
  long result = call(OPENAT, from, (long)path, flags, mode, 0);
  if (result != -NO_ACCESS) return result;
  long opened = open_beside(from, path, flags, mode);
  return opened == PASS ? result : opened;
}

SHOWN int open(const char *path, int flags, unsigned mode) {
  long result = open_at(HERE, path, flags, mode);
  return is_refused(result) && gv_next_open ? gv_next_open(path, flags, mode) : finish(result);
}
ALSO(open64, open);

/* Bun is only to find the way to its files in the folders above them, because it stops at a name there that it can't open. */
static int is_for_bun(int from, const char *path, int flags) {
  char real[MOST];
  return gv_next_openat && tops && (flags & ONLY_FOLDER) && add_target(real, from, path, 0) < MOST && is_above(real);
}

SHOWN int openat(int from, const char *path, int flags, unsigned mode) {
  long result = call(OPENAT, from, (long)path, flags, mode, 0);
  long opened = result == -NO_ACCESS && !is_for_bun(from, path, flags) ? open_beside(from, path, flags, mode) : PASS;
  if (opened != PASS) result = opened;
  return is_refused(result) && gv_next_openat ? gv_next_openat(from, path, flags, mode) : finish(result);
}
ALSO(openat64, openat);

SHOWN int __open_2(const char *path, int flags) { return open(path, flags, 0); }
ALSO(__open64_2, __open_2);
SHOWN int __openat_2(int from, const char *path, int flags) { return openat(from, path, flags, 0); }
ALSO(__openat64_2, __openat_2);
SHOWN int creat(const char *path, unsigned mode) { return open(path, MAKE | ONLY_WRITE | CUT, mode); }
ALSO(creat64, creat);

/* The one of the C library, for what does more than one call. An old one says it only to programs that ask for it: then null. */
static void *next_one(const char *name) {
  void *found = dlsym ? dlsym((void *)-1L, name) : 0;
  /* It goes by where it is called from, so this may not be the last thing here. */
  __asm__ volatile("" : : : "memory");
  return found;
}

static int is_no_access(void) { return *__errno_location() == NO_ACCESS && tops; }

SHOWN void *opendir(const char *path) {
  static void *(*known)(const char *);
  if (!known) known = (void *(*)(const char *))next_one("opendir");
  void *list = known ? known(path) : 0;
  if (list || (known && !is_no_access())) return list;
  int flags = ONLY_FOLDER | NO_WAIT | NOT_FOR_OTHERS;
  long fd = known ? open_beside(HERE, path, flags, 0) : open_at(HERE, path, flags, 0);
  if (finish(fd == PASS ? -NO_ACCESS : fd) < 0) return 0;
  list = fdopendir ? fdopendir((int)fd) : 0;
  if (!list) call(CLOSE, fd, 0, 0, 0, 0);
  return list;
}

typedef int (*wanted)(const struct entry *);
typedef int (*sorted)(const struct entry **, const struct entry **);

SHOWN int scandir(const char *path, struct entry ***to, wanted is_wanted, sorted order) {
  static int (*known)(const char *, struct entry ***, wanted, sorted);
  if (!known) known = (int (*)(const char *, struct entry ***, wanted, sorted))next_one("scandir");
  int count = known ? known(path, to, is_wanted, order) : -1;
  if (count >= 0 || (known && !is_no_access()) || !readdir || !closedir || !malloc || !realloc || !free || !qsort) return count;
  void *list = opendir(path);
  size room = 32;
  struct entry **all = list ? malloc(room * sizeof *all) : 0, *one;
  int is_whole = all != 0;
  count = 0;
  while (is_whole && (one = readdir(list))) {
    if (is_wanted && !is_wanted(one)) continue;
    if ((size)count == room) {
      struct entry **more = realloc(all, (room *= 2) * sizeof *all);
      if (more) all = more;
      else { is_whole = 0; break; }
    }
    char *copy = malloc(one->length);
    if (!copy) { is_whole = 0; break; }
    for (size i = 0; i < one->length; i++) copy[i] = ((const char *)one)[i];
    all[count++] = (struct entry *)copy;
  }
  if (list) closedir(list);
  if (!is_whole) {
    while (count) free(all[--count]);
    if (all) free(all);
    return -1;
  }
  if (order && count) qsort(all, count, sizeof *all, (int (*)(const void *, const void *))order);
  *to = all;
  return count;
}
ALSO(scandir64, scandir);

/* How `fopen` opens it. */
static int flags_of(const char *how) {
  int flags = *how == 'r' ? 0 : MAKE | ONLY_WRITE | (*how == 'w' ? CUT : AT_END);
  for (; *how && *how != ','; how++) {
    if (*how == '+') flags = (flags & ~WAYS) | BOTH;
    if (*how == 'x') flags |= IF_NEW;
    if (*how == 'e') flags |= NOT_FOR_OTHERS;
  }
  return flags;
}

SHOWN void *fopen(const char *path, const char *how) {
  static void *(*known)(const char *, const char *);
  if (!known) known = (void *(*)(const char *, const char *))next_one("fopen");
  void *file = known ? known(path, how) : 0;
  if (file || (known && !is_no_access())) return file;
  long fd = known ? open_beside(HERE, path, flags_of(how), 0666) : open_at(HERE, path, flags_of(how), 0666);
  if (finish(fd == PASS ? -NO_ACCESS : fd) < 0) return 0;
  file = fdopen ? fdopen((int)fd, how) : 0;
  if (!file) call(CLOSE, fd, 0, 0, 0, 0);
  return file;
}
ALSO(fopen64, fopen);

/* When it can't be opened, the old file is closed all the same. So it is opened before, and then takes the place of an empty one. */
SHOWN void *freopen(const char *path, const char *how, void *file) {
  static void *(*known)(const char *, const char *, void *);
  if (!known) known = (void *(*)(const char *, const char *, void *))next_one("freopen");
  /* Only GNU's can be without an answer, and it has the same one by this name. */
  if (!known) known = freopen64;
  long fd = path && tops ? call(OPENAT, HERE, (long)path, flags_of(how), 0666, 0) : PASS;
  if (fd == -NO_ACCESS) fd = open_beside(HERE, path, flags_of(how), 0666);
  if (fd < 0 || !fileno) return known(path, how, file);
  char plain[3] = { *how, flags_of(how) & BOTH ? '+' : 0, 0 };
  file = known("/dev/null", plain, file);
  if (file) call(DUP3, fd, fileno(file), flags_of(how) & NOT_FOR_OTHERS, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  return file;
}

/* The six letters at the end of a name for something temporary. Null if they aren't there. */
static char *letters_in(char *path, int behind) {
  size length = 0;
  while (path[length]) length++;
  if (behind < 0 || length < 6 + (size)behind) return 0;
  char *at = path + length - behind - 6;
  return after(at, "XXXXXX") ? at : 0;
}

static void choose_letters(char *at) {
  static const char all[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  unsigned long some = 0;
  if (call(GETRANDOM, (long)&some, sizeof some, 0, 0, 0) != sizeof some) some = (next() * 2654435761UL) ^ ((unsigned long)call(GETPID, 0, 0, 0, 0, 0) << 32);
  for (int i = 0; i < 6; i++, some /= 62) at[i] = all[some % 62];
}

/* As often as the C library tries it. */
enum { TRIES = 62 * 62 * 62 };

SHOWN int mkostemps(char *path, int behind, int flags) {
  char *at = letters_in(path, behind);
  int fd = finish(at ? -IS_THERE : -NOT_VALID);
  for (int i = 0; at && i < TRIES && fd < 0 && *__errno_location() == IS_THERE; i++) {
    choose_letters(at);
    fd = finish(open_at(HERE, path, (flags & ~WAYS) | BOTH | MAKE | IF_NEW, 0600));
  }
  return fd;
}
ALSO(mkostemps64, mkostemps);
SHOWN int mkostemp(char *path, int flags) { return mkostemps(path, 0, flags); }
ALSO(mkostemp64, mkostemp);
SHOWN int mkstemps(char *path, int behind) { return mkostemps(path, behind, 0); }
ALSO(mkstemps64, mkstemps);
SHOWN int mkstemp(char *path) { return mkostemps(path, 0, 0); }
ALSO(mkstemp64, mkstemp);

/*
 * What the system has refused to do with one name or two, done by GoodVibes. `is_text`: the second one is what a link says.
 * Otherwise what the system has said.
 */
static __attribute__((noinline)) long change(
  long refused, const char *what, int flags, unsigned mode, int from, const char *first, int other, const char *second, int is_text
) {
  char one[MOST], two[MOST];
  if (!tops || add_path(one, 0, from, first) >= MOST) return refused;
  if (second && !is_text && add_path(two, 0, other, second) >= MOST) return refused;
  if (!is_beside(one) && !(second && !is_text && is_beside(two))) return refused;
  long done = ask(what, flags, mode, one, !second ? 0 : is_text ? second : two, 0);
  return done == PASS ? refused : done;
}

static long remove_at(int from, const char *path, int flags) {
  long result = call(UNLINKAT, from, (long)path, flags, 0, 0);
  return result != -NO_ACCESS ? result : change(result, flags & A_FOLDER ? "rmdir" : "unlink", 0, 0, from, path, 0, 0, 0);
}

SHOWN int unlink(const char *path) {
  long result = remove_at(HERE, path, 0);
  return is_refused(result) && gv_next_unlink ? gv_next_unlink(path) : finish(result);
}

SHOWN int rmdir(const char *path) {
  long result = remove_at(HERE, path, A_FOLDER);
  return is_refused(result) && gv_next_rmdir ? gv_next_rmdir(path) : finish(result);
}

SHOWN int unlinkat(int from, const char *path, int flags) { return finish(remove_at(from, path, flags)); }

SHOWN int remove(const char *path) {
  long result = remove_at(HERE, path, 0);
  return finish(result == -IS_FOLDER ? remove_at(HERE, path, A_FOLDER) : result);
}

static long make_folder(int from, const char *path, unsigned mode) {
  long result = call(MKDIRAT, from, (long)path, mode, 0, 0);
  return result != -NO_ACCESS ? result : change(result, "folder", 0, mode, from, path, 0, 0, 0);
}

SHOWN int mkdir(const char *path, unsigned mode) {
  long result = make_folder(HERE, path, mode);
  return result < 0 && gv_next_mkdir ? gv_next_mkdir(path, mode) : finish(result);
}

SHOWN int mkdirat(int from, const char *path, unsigned mode) { return finish(make_folder(from, path, mode)); }

SHOWN char *mkdtemp(char *path) {
  char *at = letters_in(path, 0);
  int done = finish(at ? -IS_THERE : -NOT_VALID);
  for (int i = 0; at && i < TRIES && done < 0 && *__errno_location() == IS_THERE; i++) {
    choose_letters(at);
    done = finish(make_folder(HERE, path, 0700));
  }
  return done < 0 ? 0 : path;
}

static long make_symlink(const char *to, int from, const char *path) {
  long result = call(SYMLINKAT, (long)to, from, (long)path, 0, 0);
  return result != -NO_ACCESS ? result : change(result, "symlink", 0, 0, from, path, 0, to, 1);
}

SHOWN int symlink(const char *to, const char *path) {
  long result = make_symlink(to, HERE, path);
  return result < 0 && gv_next_symlink ? gv_next_symlink(to, path) : finish(result);
}

SHOWN int symlinkat(const char *to, int from, const char *path) { return finish(make_symlink(to, from, path)); }

/* Landlock says that it is another drive when a name goes from one folder to another one with fewer rights. */
static int is_kept_out(long result) { return result == -NO_ACCESS || result == -OTHER_DRIVE; }

static long make_link(int from, const char *path, int other, const char *to, int flags) {
  char real[MOST];
  long result = call(LINKAT, from, (long)path, other, (long)to, flags);
  if (!is_kept_out(result) || !tops || (flags & ~THROUGH_LINK)) return result;
  if (flags && add_target(real, from, path, 0) < MOST) path = real;
  return change(result, "link", 0, 0, from, path, other, to, 0);
}

SHOWN int linkat(int from, const char *path, int other, const char *to, int flags) { return finish(make_link(from, path, other, to, flags)); }

SHOWN int link(const char *path, const char *to) { return linkat(HERE, path, HERE, to, 0); }

/* With flags, the system has a newer call for it. */
static long move(int from, const char *path, int other, const char *to, unsigned flags) {
  long result = flags ? call(RENAMEAT2, from, (long)path, other, (long)to, flags) : call(RENAMEAT, from, (long)path, other, (long)to, 0);
  return is_kept_out(result) ? change(result, "rename", (int)flags, 0, from, path, other, to, 0) : result;
}

SHOWN int rename(const char *path, const char *to) {
  long result = move(HERE, path, HERE, to, 0);
  return (is_refused(result) || result == -OTHER_DRIVE) && gv_next_rename ? gv_next_rename(path, to) : finish(result);
}

SHOWN int renameat(int from, const char *path, int other, const char *to) { return finish(move(from, path, other, to, 0)); }
SHOWN int renameat2(int from, const char *path, int other, const char *to, unsigned flags) { return finish(move(from, path, other, to, flags)); }

static long make_node(int from, const char *path, unsigned mode, unsigned long device) {
  long result = call(MKNODAT, from, (long)path, mode, (long)device, 0);
  return result != -NO_ACCESS ? result : change(result, "node", 0, mode, from, path, 0, 0, 0);
}

SHOWN int mknodat(int from, const char *path, unsigned mode, unsigned long device) { return finish(make_node(from, path, mode, device)); }
SHOWN int mknod(const char *path, unsigned mode, unsigned long device) { return mknodat(HERE, path, mode, device); }
SHOWN int mkfifoat(int from, const char *path, unsigned mode) { return mknodat(from, path, mode | A_PIPE, 0); }
SHOWN int mkfifo(const char *path, unsigned mode) { return mkfifoat(HERE, path, mode); }

static long cut_at(const char *path, long length) {
  long result = call(TRUNCATE, (long)path, length, 0, 0, 0);
  if (result != -NO_ACCESS) return result;
  long fd = open_beside(HERE, path, ONLY_WRITE, 0);
  if (fd < 0) return fd == PASS ? result : fd;
  result = call(FTRUNCATE, fd, length, 0, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  return result;
}

SHOWN int truncate(const char *path, long length) { return finish(cut_at(path, length)); }
ALSO(truncate64, truncate);

/* A socket gets a name in the folder for the questions, which GoodVibes then moves to where it was to be. */
SHOWN int bind(int socket, const void *address, unsigned length) {
  const struct { unsigned short family; char path[108]; } *name = address;
  char path[sizeof name->path + 1], own_name[40];
  long result = call(BIND, socket, (long)address, length, 0, 0);
  if (result != -NO_ACCESS || !tops || !address || length <= sizeof name->family || length > sizeof *name || name->family != LOCAL || !*name->path) return finish(result);
  size at = 0;
  while (at < length - sizeof name->family && name->path[at]) { path[at] = name->path[at]; at++; }
  path[at] = 0;
  char real[MOST];
  if (add_path(real, 0, HERE, path) >= MOST || !is_beside(real)) return finish(result);
  long folder = call(OPENAT, HERE, (long)asks, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0);
  if (folder < 0) return finish(result);
  unsigned number = next();
  if (bind_at(socket, folder, number) == 0) {
    end(own_name, add_name(own_name, 0, number));
    long done = ask("socket", 0, 0, real, own_name, 0);
    if (done != PASS) result = done == -IS_THERE ? -NAME_IN_USE : done;
    if (done) unlink_at_question(folder, number);
  }
  call(CLOSE, folder, 0, 0, 0, 0);
  return finish(result);
}

#if defined(__x86_64__)
enum { THIS_KIND = 62 };
#else
enum { THIS_KIND = 183 };
#endif

/* Whether a program is for another kind of processor. It couldn't load this library, and would say so each time. */
static int is_of_other_kind(const char *path) {
  unsigned char head[20];
  long fd = call(OPENAT, HERE, (long)path, NO_WAIT | NOT_FOR_OTHERS, 0, 0);
  if (fd < 0) return 0;
  long length = call(READ, fd, (long)head, sizeof head, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  /* For Linux, with 64 bits. */
  return length == sizeof head && head[0] == 0x7f && head[1] == 'E' && head[2] == 'L' && head[3] == 'F'
    && !(head[4] == 2 && head[18] == THIS_KIND && head[19] == 0);
}

static const char sanitizer[] = "verify_asan_link_order";

static int start_as_it_is(const char *path, char *const arguments[], char *const variables[]) {
  return gv_next_execve ? gv_next_execve(path, arguments, variables) : finish(call(EXECVE, (long)path, (long)arguments, (long)variables, 0, 0));
}

/* With this library in the environment, or without it. */
static __attribute__((noinline)) int start_with(const char *path, char *const arguments[], char *const variables[], int is_other) {
  char for_this[MOST], preload[MOST], options[MOST];
  const char *before = value_of(variables, "LD_PRELOAD="), *set = value_of(variables, "ASAN_OPTIONS=");
  size n = 0, to = 0, length = add(preload, 0, "LD_PRELOAD="), nothing = length;
  int has_this = before && contains(before, own);
  if (!is_other && !has_this) length = add(preload, length, own);
  for (const char *at = before; at && *at;) {
    char *rest = is_other ? after((char *)at, own) : 0;
    int is_left_out = rest && (!*rest || *rest == ':' || *rest == ' ');
    if (!is_left_out && length > nothing && length < MOST) preload[length++] = ':';
    for (; *at && *at != ':' && *at != ' '; at++) if (!is_left_out && length < MOST) preload[length++] = *at;
    if (*at) at++;
  }
  int is_empty = length == nothing;
  length = end(preload, length);
  size said_length = add(for_this, add(for_this, add(for_this, add(for_this, 0, "GV_BESIDE="), own), "\n"), asks);
  said_length = add(for_this, add(for_this, add(for_this, said_length, "\n"), own_gits), "\n");
  said_length = end(for_this, add(for_this, said_length, tops));
  size set_length = add(options, 0, "ASAN_OPTIONS=");
  if (set && *set) set_length = add(options, add(options, set_length, set), ":");
  /* The one of GCC gives up where it isn't the first library, unless it is told not to look. */
  set_length = end(options, add(options, add(options, set_length, sanitizer), "=0"));
  int has_option = is_other || (set && contains(set, sanitizer));
  while (variables[n]) n++;
  const char *all[n + 4];
  if (length >= MOST || said_length >= MOST || set_length >= MOST) return start_as_it_is(path, arguments, variables);
  for (size i = 0; i < n; i++) {
    if (after(variables[i], "LD_PRELOAD=") || (!is_other && after(variables[i], "GV_BESIDE=")) || (!has_option && after(variables[i], "ASAN_OPTIONS="))) continue;
    all[to++] = variables[i];
  }
  if (!is_empty) all[to++] = preload;
  if (!is_other) all[to++] = for_this;
  if (!has_option) all[to++] = options;
  all[to] = 0;
  return start_as_it_is(path, arguments, (char *const *)all);
}

/* A file that has come since the command began can't be started. GoodVibes puts a copy that can in its place. */
static __attribute__((noinline)) int is_made_startable(const char *path) {
  char real[MOST];
  return add_target(real, HERE, path, 0) < MOST && is_beside(real) && ask("start", 0, 0, real, 0, 0) == DONE;
}

SHOWN int execve(const char *path, char *const arguments[], char *const variables[]) {
  if (!tops || !path || !variables) return start_as_it_is(path, arguments, variables);
  const char *preload = value_of(variables, "LD_PRELOAD="), *set = value_of(variables, "ASAN_OPTIONS=");
  int is_other = is_of_other_kind(path), has_this = preload && contains(preload, own);
  int is_right = is_other ? !has_this : has_this && value_of(variables, "GV_BESIDE=") && set && contains(set, sanitizer);
  for (int is_second = 0;; is_second = 1) {
    int result = is_right ? start_as_it_is(path, arguments, variables) : start_with(path, arguments, variables, is_other);
    if (is_second || *__errno_location() != NO_ACCESS || !is_made_startable(path)) return result;
  }
}

SHOWN int execvp(const char *file, char *const arguments[]) {
  char path[MOST];
  const char *search = value_of(environ, "PATH=");
  if (tops && contains(file, "/")) execve(file, arguments, environ);
  else if (tops && is_on(search ? search : "/bin:/usr/bin", file, path, 0)) execve(path, arguments, environ);
  /* It goes on to the next one, or takes it for the script of a shell. */
  if (gv_next_execvp) return gv_next_execvp(file, arguments);
  return execvpe ? execvpe(file, arguments, environ) : finish(-MISSING);
}

#include "bun-calls.h"
