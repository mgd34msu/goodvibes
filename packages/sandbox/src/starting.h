/*
 * What `beside-closed.c` and `called-git.c` have in common. They are loaded into all programs of a command, and see to how these
 * start others:
 *
 * - What a program starts gets the library too, even if it is started without any variables, as `env -i` does it.
 * - A command can have a `git` of its own that comes first on PATH (`git-closed-files.ts`, `git-command.ts`). A Git that is
 *   called by its full path, or lies in a folder before that one, has come past it. So the command's own one is started instead,
 *   which starts the other one again.
 *
 * One variable has all that they go by, a line for each: the path of the library, the folders with a `git` of the command as
 * they come first on PATH, and what the library needs besides. `IN_VARIABLE` is the start of it. It stays there, and the library
 * stays in LD_PRELOAD.
 */
#define MAY_BE_MISSING __attribute__((weak))
extern void *dlsym(void *, const char *) MAY_BE_MISSING;
extern unsigned long getauxval(unsigned long) MAY_BE_MISSING;
extern const char *gnu_get_libc_version(void) MAY_BE_MISSING;
/* What `git-steps.c` and `bun-lists.c` do for the same. */
extern int gv_next_execve(const char *, char *const[], char *const[]) MAY_BE_MISSING;

enum { NOTHING_THERE = 2, NO_PROGRAM = 8, NO_FOLDER = 20 };

/* What the variable says. A program can write something else over its environment, so this is a copy, with an end after each line. */
static char said[MOST];
static size said_length;
static const char *own_gits;

static char *line_after(char *text) {
  while (*text && *text != '\n') text++;
  if (*text) *text++ = 0;
  return text;
}

/* What comes after the first two lines, or null if there is nothing. */
static char *read_said(char *const variables[]) {
  const char *value = value_of(variables, IN_VARIABLE);
  size length = value ? add(said, 0, value) : MOST;
  if (end(said, length) >= MOST) return 0;
  said_length = length;
  own_gits = line_after(said);
  char *rest = line_after((char *)own_gits);
  own = said;
  return rest;
}

static int is_called(const char *name, const char *that) {
  const char *rest = after((char *)name, that);
  return rest && !*rest;
}

/* Of `posix_spawn`: where it puts the number of the new process, and what is to be done there first. Null for `execve`. */
struct spawn { int *who; const void *actions, *how; };
typedef int (*spawning)(int *, const char *, const void *, const void *, char *const[], char *const[]);
SHOWN int posix_spawn(int *, const char *, const void *, const void *, char *const[], char *const[]);

/* A part of a loaded program or library, and what the dynamic linker goes by. */
struct piece { unsigned kind, may; unsigned long offset, at, real, in_file, in_memory, border; };
struct loaded { unsigned long at; const char *name; const struct piece *pieces; unsigned short count; };
struct known { unsigned name; unsigned char kind, other; unsigned short part; unsigned long at, length; };
extern int dl_iterate_phdr(int (*)(struct loaded *, size, void *), void *) MAY_BE_MISSING;

/* The `posix_spawn` of the C library, from its own table of names. */
static int look_for_spawn(struct loaded *one, size unused, void *to) {
  enum { FOR_LINKER = 2, NAMES = 5, SYMBOLS = 6, BY_HASH = 0x6ffffef5, EDITIONS = 0x6ffffff0, OLD = 0x8000 };
  static const char name[] = "posix_spawn";
  const long *line = 0;
  const char *names = 0;
  const struct known *symbols = 0;
  const unsigned *table = 0;
  const unsigned short *editions = 0;
  unsigned hash = 5381;
  (void)unused;
  for (int i = 0; i < one->count; i++) if (one->pieces[i].kind == FOR_LINKER) line = (const long *)(one->at + one->pieces[i].at);
  for (; line && *line; line += 2) {
    /* Some have added where the library lies, and some haven't. */
    const char *value = (const char *)((unsigned long)line[1] < one->at ? one->at + (unsigned long)line[1] : (unsigned long)line[1]);
    if (*line == NAMES) names = value;
    else if (*line == SYMBOLS) symbols = (const struct known *)value;
    else if (*line == BY_HASH) table = (const unsigned *)value;
    else if (*line == EDITIONS) editions = (const unsigned short *)value;
  }
  if (!names || !symbols || !table || !table[0]) return 0;
  for (const char *at = name; *at; at++) hash = hash * 33 + (unsigned char)*at;
  /* How many lists there are, the first name in them, and how long what comes before them is. */
  const unsigned *lists = table + 4 + table[2] * 2, *chain = lists + table[0];
  for (unsigned at = lists[hash % table[0]]; at >= table[1] && at; at++) {
    unsigned its = chain[at - table[1]];
    void *found = (void *)(one->at + symbols[at].at);
    if ((its | 1) == (hash | 1) && is_called(names + symbols[at].name, name) && !(editions && editions[at] & OLD) && found != (void *)posix_spawn) {
      *(void **)to = found;
      return 1;
    }
    if (its & 1) break;
  }
  return 0;
}

/* Starts it. The error, or none for a new process. */
static int start_as_it_is(const char *path, char *const arguments[], char *const variables[], const struct spawn *as) {
  static spawning known;
  if (!as) {
    if (!gv_next_execve) return (int)-call(EXECVE, (long)path, (long)arguments, (long)variables, 0, 0);
    gv_next_execve(path, arguments, variables);
    return *__errno_location();
  }
  /* An old C library gives `dlsym` only to programs that ask for it. */
  if (!known && dlsym) known = (spawning)dlsym((void *)-1L, "posix_spawn");
  if (!known && dl_iterate_phdr) dl_iterate_phdr(look_for_spawn, &known);
  return known ? known(as->who, path, as->actions, as->how, arguments, variables) : NOT_ALLOWED;
}

/*
 * It couldn't load this library if it is for another kind of processor, and would say so each time. The one of GCC that looks
 * for faults in the use of memory gives up where it isn't the first library, unless it is told not to look.
 */
static const char sanitizer[] = "verify_asan_link_order";

/* With this library in the environment, or without it. `without` is the start of a variable that is left out. */
static __attribute__((noinline)) int start_with(
  const char *path, char *const arguments[], char *const variables[], const struct spawn *as, int is_other, const char *without
) {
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
  size said_at = add(for_this, 0, IN_VARIABLE);
  for (size i = 0; i < said_length && said_at < MOST; i++) for_this[said_at++] = said[i] ? said[i] : '\n';
  said_at = end(for_this, said_at);
  size set_length = add(options, 0, "ASAN_OPTIONS=");
  if (set && *set) set_length = add(options, add(options, set_length, set), ":");
  set_length = end(options, add(options, add(options, set_length, sanitizer), "=0"));
  int has_option = is_other || (set && contains(set, sanitizer));
  while (variables[n]) n++;
  const char *all[n + 4];
  if (length >= MOST || said_at >= MOST || set_length >= MOST) return start_as_it_is(path, arguments, variables, as);
  for (size i = 0; i < n; i++) {
    char *one = variables[i];
    if (after(one, "LD_PRELOAD=") || (!is_other && after(one, IN_VARIABLE)) || (!has_option && after(one, "ASAN_OPTIONS=")) || (without && after(one, without))) continue;
    all[to++] = one;
  }
  if (!is_empty) all[to++] = preload;
  if (!is_other) all[to++] = for_this;
  if (!has_option) all[to++] = options;
  all[to] = 0;
  return start_as_it_is(path, arguments, (char *const *)all, as);
}

/* That a Git was started by the command's own one, and goes on as it is. */
static const char is_started[] = "GV_STARTED=";

/* Starts the command's own `git`, which starts the one at `path` again. */
static int start_own_git(const char *path, char *const arguments[], char *const variables[], const struct spawn *as) {
  char git[MOST], first[MOST];
  /* The program that has called it can have another PATH, or none. The second one of these is found by it. */
  const char *before = value_of(variables, "PATH=");
  size n = 0, to = 0, length = 0, at = 0;
  if (!before || !*before) before = "/usr/local/bin:/usr/bin:/bin";
  while (before[length]) length++;
  while (variables[n]) n++;
  char search[MOST + length + 2], *all[n + 4];
  size start = add(search, 0, "PATH=");
  if (!after((char *)before, own_gits)) start = add(search, add(search, start, own_gits), ":");
  for (size i = 0; i <= length; i++) search[start + i] = before[i];
  for (; own_gits[at] && own_gits[at] != ':'; at++) first[at] = own_gits[at];
  end(first, add(first, at, "/git"));
  if (end(git, add(git, add(git, 0, "GV_GIT="), path)) >= MOST) return NOT_ALLOWED;
  for (size i = 0; i < n; i++) if (!after(variables[i], "GV_GIT=") && !after(variables[i], "PATH=")) all[to++] = variables[i];
  all[to++] = git;
  all[to++] = search;
  all[to++] = "GV_STARTED=1";
  all[to] = 0;
  return start_with(first, arguments, all, as, 0, 0);
}

/* Whether this is a Git, and not another program with a link of that name. What a Git starts itself lies in a folder of its own. */
static int is_git_at(const char *path, char *real) {
  char shown[40];
  if (contains(path, "/git-core/")) return 0;
  long fd = call(OPENAT, HERE, (long)path, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0);
  if (fd < 0) return 0;
  end(shown, add_number(shown, add(shown, 0, "/proc/self/fd/"), (unsigned long)fd));
  long got = call(READLINKAT, HERE, (long)shown, (long)real, MOST - 1, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  real[got > 0 ? got : 0] = 0;
  return is_called(name_of(real), "git");
}

/* What a library does so that the system no longer refuses to start this. Whether it is worth another try. */
static int is_made_startable(const char *path);
/* Whether the library starts this program, as one itself, and sees its calls from then on (`beside-watch.h`). */
static int is_to_be_seen(const char *path);

static int start(const char *path, char *const arguments[], char *const variables[], const struct spawn *as) {
  char git[MOST];
  if (!own || !path || !variables) return start_as_it_is(path, arguments, variables, as);
  int kind = kind_of_program(path), is_other = kind & OF_OTHER_KIND;
  const char *without = 0;
  if (*own_gits && kind && !is_other && is_called(name_of(path), "git")) {
    /* A Git that loads this takes the variable out by itself. */
    if (value_of(variables, is_started)) without = kind & WITHOUT_LIBRARIES ? is_started : 0;
    else if (is_git_at(path, git) && !start_own_git(git, arguments, variables, as)) return 0;
  }
  const char *preload = value_of(variables, "LD_PRELOAD="), *set = value_of(variables, "ASAN_OPTIONS=");
  int has_this = preload && contains(preload, own);
  int is_right = !without && (is_other ? !has_this : has_this && value_of(variables, IN_VARIABLE) && set && contains(set, sanitizer));
  if (kind && is_to_be_seen(path)) {
    size n = 0;
    while (arguments[n]) n++;
    char *all[n + 3];
    all[0] = (char *)own;
    all[1] = (char *)path;
    for (size i = 0; i <= n; i++) all[i + 2] = arguments[i];
    if (!(is_right ? start_as_it_is(own, all, variables, as) : start_with(own, all, variables, as, 0, without))) return 0;
  }
  for (int is_second = 0;; is_second = 1) {
    int error = is_right ? start_as_it_is(path, arguments, variables, as) : start_with(path, arguments, variables, as, is_other, without);
    if (is_second || error != NO_ACCESS || !is_made_startable(path)) return error;
  }
}

/* A script without a first line that says what runs it is one for the shell. */
static int start_or_script(const char *path, char *const arguments[], char *const variables[]) {
  int error = start(path, arguments, variables, 0);
  size n = 0;
  if (error != NO_PROGRAM) return error;
  while (arguments[n]) n++;
  char *all[n + 2];
  all[0] = "/bin/sh";
  all[1] = (char *)path;
  for (size i = 1; i <= n; i++) all[i + 1] = arguments[i];
  if (!n) all[2] = 0;
  return start(all[0], all, variables, 0);
}

/* Looks for a program on PATH as the C library does. */
static int start_by_name(const char *file, char *const arguments[], char *const variables[], const struct spawn *as) {
  char path[MOST];
  const char *search = value_of(environ, "PATH=");
  int error = NOTHING_THERE;
  if (!*file) return error;
  if (contains(file, "/")) return as ? start(file, arguments, variables, as) : start_or_script(file, arguments, variables);
  for (const char *at = search ? search : "/bin:/usr/bin";; at++) {
    size length = 0;
    for (; *at && *at != ':'; at++) if (length < MOST) path[length++] = *at;
    if (!length) length = add(path, 0, ".");
    if (end(path, add(path, add(path, length, "/"), file)) < MOST) {
      long result = call(FACCESSAT, HERE, (long)path, 1, 0, 0);
      int its = result < 0 ? (int)-result : as ? start(path, arguments, variables, as) : start_or_script(path, arguments, variables);
      if (its == NO_ACCESS) error = its;
      else if (its != NOTHING_THERE && its != NO_FOLDER) return its;
    }
    if (!*at) return error;
  }
}

static int with_error(int error) {
  *__errno_location() = error;
  return -1;
}

SHOWN int execve(const char *path, char *const arguments[], char *const variables[]) { return with_error(start(path, arguments, variables, 0)); }
SHOWN int execv(const char *path, char *const arguments[]) { return execve(path, arguments, environ); }
SHOWN int execvpe(const char *file, char *const arguments[], char *const variables[]) { return with_error(start_by_name(file, arguments, variables, 0)); }
SHOWN int execvp(const char *file, char *const arguments[]) { return execvpe(file, arguments, environ); }

/* These have the arguments one by one, and a null behind the last one. */
#define EACH_ARGUMENT(first, then) \
  __builtin_va_list more; \
  size n = 1, at = 1; \
  __builtin_va_start(more, first); \
  while (first && __builtin_va_arg(more, char *)) n++; \
  __builtin_va_end(more); \
  char *all[n + 1]; \
  all[0] = (char *)first; \
  __builtin_va_start(more, first); \
  for (; at <= n && first; at++) all[at] = __builtin_va_arg(more, char *); \
  then \
  __builtin_va_end(more);

SHOWN int execl(const char *path, const char *first, ...) {
  EACH_ARGUMENT(first, )
  return execv(path, all);
}
SHOWN int execlp(const char *file, const char *first, ...) {
  EACH_ARGUMENT(first, )
  return execvp(file, all);
}
SHOWN int execle(const char *path, const char *first, ...) {
  EACH_ARGUMENT(first, char *const *variables = __builtin_va_arg(more, char *const *);)
  return execve(path, all, variables);
}

SHOWN int posix_spawn(int *who, const char *path, const void *actions, const void *how, char *const arguments[], char *const variables[]) {
  const struct spawn as = { who, actions, how };
  return start(path, arguments, variables ? variables : environ, &as);
}
SHOWN int posix_spawnp(int *who, const char *file, const void *actions, const void *how, char *const arguments[], char *const variables[]) {
  const struct spawn as = { who, actions, how };
  return start_by_name(file, arguments, variables ? variables : environ, &as);
}

/*
 * What the system says about how this program was started: the path that was given for it. A program that has gone by another
 * library when it started this Git, or by none, has not looked for the command's own one.
 */
static void begin_git(char **arguments, char **variables) {
  enum { STARTED_AS = 31 };
  const char *started_as = *own_gits && getauxval ? (const char *)getauxval(STARTED_AS) : 0;
  char git[MOST];
  size n = 0;
  int is_by_own = 0;
  if (!started_as || !is_called(name_of(started_as), "git")) return;
  long got = call(READLINKAT, HERE, (long)"/proc/self/exe", (long)git, MOST - 1, 0);
  git[got > 0 ? got : 0] = 0;
  /* A script with this name is run by another program. */
  if (!is_called(name_of(git), "git")) return;
  for (char **from = variables; *from; from++) {
    if (after(*from, is_started)) is_by_own = 1;
    else variables[n++] = *from;
  }
  variables[n] = 0;
  if (is_by_own || contains(started_as, "/git-core/")) return;
  /* Not every C library gives them, but the system puts them before the variables, with their number at the start. */
  if (!gnu_get_libc_version) {
    long count = 0;
    while (((long *)variables)[-2 - count] != count) count++;
    arguments = variables - 1 - count;
  }
  start_own_git(git, arguments, variables, 0);
}
