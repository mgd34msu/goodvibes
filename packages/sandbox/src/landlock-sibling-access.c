/*
 * Loaded into all programs of a command where Landlock alone decides what the command may change (`landlock-sibling-access.ts`). Landlock
 * knows folders and no names. So where a folder has something closed in it, as a project has with the file that KUBECONFIG
 * names, a command can make, rename and delete nothing directly in it, can't open what has come since it began, and sometimes
 * can't list it. When the system refuses one of these, this asks GoodVibes, which goes by the name and does it, or opens it
 * and hands it over. When it says no, or doesn't answer, the program gets the error it would have had.
 *
 * In the environment, GV_BESIDE has what `starting.h` goes by, then the folder for the questions, and then the folders that these
 * can be about: a line for each one. The other libraries come after this one: `git-steps.c` in a Git, and `bun-lists.c` in Bun and
 * shells.
 */
#define IN_VARIABLE "GV_BESIDE="
#include "asking.h"
#include "starting.h"

enum { IS_THERE = 17, IS_FOLDER = 21, NOT_VALID = 22, NOT_POSSIBLE = 95, NAME_IN_USE = 98 };
enum { WAYS = 3, CUT = 01000, AT_END = 02000, WITHOUT_NAME = 020000000, THROUGH_LINK = 0x400 };
enum { SET_FLAGS = 4, LOWEST = 0, LOWEST_NOT_FOR_OTHERS = 1030 };
/* Of what is open, not of a path. */
enum { ITSELF_OPEN = 0x1000, LINKS_AND_NUMBER = 0x104 };
/* Of a socket. */
enum { LOCAL = 1, IN_PARTS = 2, NOT_WAITING = 0x40, NOT_ON_START = 0x40000000, OF_SOCKETS = 1, OPENED = 1 };
/* No answer, or that GoodVibes doesn't do it. No error of the system is so low. */
#define PASS (-4096L)
/* What was opened comes with this, and the answer comes after it. */
enum { HANDED = 254 };

/* What `git-steps.c` and `bun-lists.c` do for the same. */
extern int gv_next_open(const char *, int, unsigned) MAY_BE_MISSING;
extern int gv_next_openat(int, const char *, int, unsigned) MAY_BE_MISSING;
extern int gv_next_unlink(const char *) MAY_BE_MISSING;
extern int gv_next_rmdir(const char *) MAY_BE_MISSING;
extern int gv_next_mkdir(const char *, unsigned) MAY_BE_MISSING;
extern int gv_next_symlink(const char *, const char *) MAY_BE_MISSING;
extern int gv_next_rename(const char *, const char *) MAY_BE_MISSING;

/* What the C library is asked for. */
struct entry { unsigned long number; long place; unsigned short length; unsigned char kind; char name[1]; };
extern void *fdopen(int, const char *) MAY_BE_MISSING;
extern void *freopen64(const char *, const char *, void *) MAY_BE_MISSING;
extern int fileno(void *) MAY_BE_MISSING;
extern void *fdopendir(int) MAY_BE_MISSING;
extern struct entry *readdir(void *) MAY_BE_MISSING;
extern int closedir(void *) MAY_BE_MISSING;
extern void *malloc(size) MAY_BE_MISSING;
extern void *realloc(void *, size) MAY_BE_MISSING;
extern void free(void *) MAY_BE_MISSING;
extern void qsort(void *, size, size, int (*)(const void *, const void *)) MAY_BE_MISSING;

/* The folders that the questions can be about. */
static const char *tops;

/* See `bun-calls.h`. */
static void begin_for_bun(void);

__attribute__((constructor)) static void begin(int unused, char **arguments, char **given) {
  (void)unused;
  char **variables = environ ? environ : given;
  char *rest = read_said(variables);
  if (!rest) return;
  asks = rest;
  tops = line_after(rest);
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

/* The name of a socket that is a file. */
struct local { unsigned short family; char path[108]; };

static long bind_at(long socket, long folder, unsigned number) {
  struct local name;
  name.family = LOCAL;
  size length = end(name.path, add_name(name.path, add_folder(name.path, folder), number));
  return call(BIND, socket, (long)&name, sizeof name.family + length, 0, 0);
}

static void unlink_at_question(long folder, unsigned number) {
  char name[40];
  end(name, add_name(name, 0, number));
  call(UNLINKAT, folder, (long)name, 0, 0, 0);
}

/* The answer is one byte, and with it can come something opened, or before it with HANDED: until the answer, GoodVibes can have it open too. */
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
    if (byte == HANDED) continue;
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
  /* Once it is here, GoodVibes can end before it says so. */
  if (fd < 0) return answer ? answer : PASS;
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

/*
 * A socket gets a name in the folder for the questions, which GoodVibes then moves to where it was to be. The system goes on
 * saying the first one, by which nobody finds it. So a link stays there, and says the name that the program has given.
 */
static size name_as_given(char *to, const char *name) {
  char link[MOST];
  if (!tops || !after((char *)name, "/proc/") || end(link, add(link, add(link, add(link, 0, asks), "/"), name_of(name))) >= MOST) return 0;
  long got = call(READLINKAT, HERE, (long)link, (long)to, MOST - 1, 0);
  to[got > 0 ? got : 0] = 0;
  return got > 0 ? (size)got : 0;
}

/* `room` is what the program has for it. */
static int say_as_given(long result, struct local *name, unsigned *length, unsigned room) {
  char text[sizeof name->path + 1], given[MOST];
  const size before = sizeof name->family;
  if (result || !tops || *length <= before || room <= before || name->family != LOCAL) return finish(result);
  size n = 0;
  while (n + before < (room < *length ? room : *length) && n < sizeof name->path) { text[n] = name->path[n]; n++; }
  text[n] = 0;
  size to = name_as_given(given, text);
  for (size i = 0; to && i <= to && i + before < room; i++) name->path[i] = given[i];
  if (to) *length = (unsigned)(before + to + 1);
  return finish(result);
}

SHOWN int getsockname(int socket, struct local *name, unsigned *length) {
  unsigned room = length ? *length : 0;
  return say_as_given(call(OWN_NAME, socket, (long)name, (long)length, 0, 0), name, length, room);
}
SHOWN int getpeername(int socket, struct local *name, unsigned *length) {
  unsigned room = length ? *length : 0;
  return say_as_given(call(NAME_OF_OTHER, socket, (long)name, (long)length, 0, 0), name, length, room);
}

SHOWN int bind(int socket, const void *address, unsigned length) {
  const struct local *name = address;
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
    else call(SYMLINKAT, (long)path, folder, (long)own_name, 0, 0);
  }
  call(CLOSE, folder, 0, 0, 0, 0);
  return finish(result);
}

/* A file that has come since the command began can't be started. GoodVibes puts a copy that can in its place. */
static __attribute__((noinline)) int is_made_startable(const char *path) {
  char real[MOST];
  return add_target(real, HERE, path, 0) < MOST && is_beside(real) && ask("start", 0, 0, real, 0, 0) == DONE;
}

#include "beside-watch.h"
#include "bun-calls.h"
