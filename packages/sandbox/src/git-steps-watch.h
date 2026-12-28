/*
 * The second half of `git-steps.c`: the same file as a program. A Git without shared libraries doesn't load any, and one that
 * makes its calls by other names goes past the ones above. So `git-steps.so <git> <arguments>` becomes that Git, after it has
 * started a second process that sees every call (ptrace) of this Git and of the Gits it starts. When the system refuses one
 * of those above, that process asks GoodVibes in the same way, and gives Git the answer instead. Everything else that Git
 * starts goes on without being seen. The second process ends with the last of these Gits, and none of them goes on without it.
 *
 * Where nobody may see the calls of another program, the Git starts with the variables it was given. Without a Git, the
 * program only says whether it may: it ends with 0 then.
 *
 * There is no C library here, so nothing may be used that is taken from one, and no address that a loader would have to fill in.
 */
#if defined(__x86_64__)
enum {
  BRK = 12, SIGNAL_MASK = 14, CLONE = 56, WAIT4 = 61, CHDIR = 80, PTRACE = 101, PRCTL = 157, EXIT_GROUP = 231, PIPE2 = 293, CLOSE_RANGE = 436, OPENAT2 = 437,
  /* Those that take no open folder. */
  OPEN = 2, RENAME = 82, MKDIR = 83, RMDIR = 84, CREAT = 85, UNLINK = 87, SYMLINK = 88,
};
/* Which register is which, and how long the instruction for a call is. */
enum { REGISTERS = 27, RESULT = 10, NUMBER = 10, FIRST = 14, SECOND = 13, THIRD = 12, FOURTH = 7, NEXT = 16, CALL_LENGTH = 2 };
#define THIS_PROCESSOR 0xc000003eu
#elif defined(__aarch64__)
enum {
  BRK = 214, SIGNAL_MASK = 135, CLONE = 220, WAIT4 = 260, CHDIR = 49, PTRACE = 117, PRCTL = 167, EXIT_GROUP = 94, PIPE2 = 59, CLOSE_RANGE = 436, OPENAT2 = 437,
  /* There are none here. */
  OPEN = -1, RENAME = -2, MKDIR = -3, RMDIR = -4, CREAT = -5, UNLINK = -6, SYMLINK = -7,
};
enum { REGISTERS = 34, RESULT = 0, NUMBER = 8, FIRST = 0, SECOND = 1, THIRD = 2, FOURTH = 3, NEXT = 32, CALL_LENGTH = 4 };
#define THIS_PROCESSOR 0xc00000b7u
#endif

enum {
  PEEK = 2, POKE = 5, DETACH = 17, TO_NEXT_CALL = 24, GET_REGISTERS = 0x4204, SET_REGISTERS = 0x4205, SEIZE = 0x4206, LISTEN = 0x4208, GET_SIGNAL_MASK = 0x420a,
  SET_SIGNAL_MASK = 0x420b, GET_CALL = 0x420e,
  /* A bit for calls, new processes and threads, and new programs, and that all of them end with this process. */
  SEEN = 0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x100000,
  NEW_PROGRAM = 4, STOPPED = 128, AT_CALL = 5 | 0x80, TRAPPED = 5, EVERY_KIND = 0x40000000, CHILD_ENDED = 17,
  GENERAL = 1, SET_NAME = 15, MAY_BE_SEEN_BY = 0x59616d61, NAME_OF_PROGRAM = 31,
};

/* What the system says about a call: before it (1) or after it (2). */
struct seen {
  unsigned char when, unused[3];
  unsigned processor;
  size next, stack;
  union {
    struct { size number, arguments[6]; } before;
    struct { long result; } after;
  } call;
};

enum kind { OPENS, MAKES_FOLDER, REMOVES, REMOVES_FOLDER, LINKS, RENAMES };

/* A call that may be refused, from before it. The addresses are those of the other program, and so are the numbers of open folders. */
struct step {
  struct step *next;
  long who;
  enum kind kind;
  int at, to_at;
  size path, to;
  unsigned flags, mode;
};

static struct step *begun, *empty;

__attribute__((noreturn)) static void leave(int code) {
  for (;;) call(EXIT_GROUP, code, 0, 0, 0, 0);
}

static struct step *new_step(void) {
  if (!empty) {
    enum { AT_ONCE = 64 };
    struct step *more = (struct step *)((call(BRK, 0, 0, 0, 0, 0) + 15) & ~15L);
    size last = (size)(more + AT_ONCE);
    if ((size)call(BRK, (long)last, 0, 0, 0, 0) < last) return 0;
    for (int i = 0; i < AT_ONCE; i++) { more[i].next = empty; empty = &more[i]; }
  }
  struct step *one = empty;
  empty = one->next;
  return one;
}

/* The one that this program has begun. It is no longer in the list. */
static struct step *step_of(long who) {
  for (struct step **at = &begun; *at; at = &(*at)->next) {
    struct step *one = *at;
    if (one->who != who) continue;
    *at = one->next;
    return one;
  }
  return 0;
}

static void forget(struct step *one) {
  if (!one) return;
  one->next = empty;
  empty = one;
}

static int word_at(long who, size address, size *word) { return call(PTRACE, PEEK, who, (long)address, (long)word, 0) >= 0; }

/* Adds a text of the other program. The end of it, or MOST. */
static size add_text_of(char *to, size at, long who, size address) {
  size word, in = address % sizeof word;
  for (address -= in; at < MOST && word_at(who, address, &word); address += sizeof word, in = 0) {
    for (; in < sizeof word && at < MOST; in++, at++) if (!(to[at] = (char)(word >> (in * 8)))) return at;
  }
  return MOST;
}

static size add_process(char *to, long who, const char *more) { return add(to, add_number(to, add(to, 0, "/proc/"), who), more); }

/* Opens what the system says of a program. */
static long open_of(long who, const char *what) {
  char path[64];
  end(path, add_process(path, who, what));
  return call(OPENAT, HERE, (long)path, NOT_FOR_OTHERS, 0, 0);
}

/* A path of the other program, as it is from here. */
static int path_of(char *to, long who, int folder, size address) {
  char text[MOST];
  if (add_text_of(text, 0, who, address) >= MOST || !*text) return 0;
  size at = 0;
  if (*text != '/') {
    at = add_process(to, who, folder == HERE ? "/cwd/" : "/fd/");
    if (folder != HERE) at = add(to, add_number(to, at, (unsigned)folder), "/");
  }
  return end(to, add(to, at, text)) < MOST;
}

/* What a question says about it is asked from this process. */
static void take_mask_of(long who) {
  char text[MOST];
  long fd = open_of(who, "/status"), got = call(READ, fd, (long)text, MOST - 1, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (got <= 0) return;
  text[got] = 0;
  for (char *line = text; *line; line++) {
    char *at = after(line, "\nUmask:\t");
    if (!at) continue;
    unsigned mask = 0;
    for (; *at >= '0' && *at <= '7'; at++) mask = mask * 8 + (unsigned)(*at - '0');
    call(UMASK, mask, 0, 0, 0, 0);
    return;
  }
}

static int set_step(struct step *step, enum kind kind, size at, size path, size flags, size mode) {
  step->kind = kind;
  step->at = (int)at;
  step->path = path;
  step->flags = (unsigned)flags;
  step->mode = (unsigned)mode;
  return 1;
}

static int set_open(struct step *step, size at, size path, size flags, size mode) {
  return (flags & (MAKE | ONLY_WRITE | BOTH)) && set_step(step, OPENS, at, path, flags, mode);
}

/* The two paths of a link or of a new name. */
static int set_two(struct step *step, enum kind kind, size at, size path, size to_at, size to) {
  step->to_at = (int)to_at;
  step->to = to;
  return set_step(step, kind, at, path, 0, 0);
}

/* Whether a call can be one of those above. */
static int is_step(struct step *step, long who, long number, const size *given) {
  const size here = (size)HERE;
  size how[3];
  switch (number) {
    case OPEN: return set_open(step, here, given[0], given[1], given[2]);
    case CREAT: return set_open(step, here, given[0], MAKE | ONLY_WRITE | 01000, given[1]);
    case OPENAT: return set_open(step, given[0], given[1], given[2], given[3]);
    case OPENAT2:
      for (int i = 0; i < 3; i++) if (!word_at(who, given[2] + (size)i * 8, &how[i])) return 0;
      return !how[2] && set_open(step, given[0], given[1], how[0], how[1]);
    case MKDIR: return set_step(step, MAKES_FOLDER, here, given[0], 0, given[1]);
    case MKDIRAT: return set_step(step, MAKES_FOLDER, given[0], given[1], 0, given[2]);
    case UNLINK: return set_step(step, REMOVES, here, given[0], 0, 0);
    case RMDIR: return set_step(step, REMOVES_FOLDER, here, given[0], 0, 0);
    case UNLINKAT: return set_step(step, given[2] & A_FOLDER ? REMOVES_FOLDER : REMOVES, given[0], given[1], 0, 0);
    case SYMLINK: return set_two(step, LINKS, here, given[0], here, given[1]);
    case SYMLINKAT: return set_two(step, LINKS, here, given[0], given[1], given[2]);
    case RENAME: return set_two(step, RENAMES, here, given[0], here, given[1]);
    case RENAMEAT: return set_two(step, RENAMES, given[0], given[1], given[2], given[3]);
    case RENAMEAT2: return !given[4] && set_two(step, RENAMES, given[0], given[1], given[2], given[3]);
    default: return 0;
  }
}

static long registers(long who, int what, size *all) {
  struct { size *all; size length; } where = { all, REGISTERS * sizeof *all };
  return call(PTRACE, what, who, GENERAL, (long)&where, 0);
}

static void answer_with(long who, long result) {
  size all[REGISTERS];
  if (registers(who, GET_REGISTERS, all) < 0) return;
  all[RESULT] = (size)result;
  registers(who, SET_REGISTERS, all);
}

static int is_at_call(int status) { return (status & 0xff) == 0x7f && status >> 8 == AT_CALL; }

/*
 * After a call, has the other program make another one: it opens this path, and gets what the system says as the answer to the
 * first one. The path stands at the top of its stack for that time, where nothing else of it looks. It gets no signal meanwhile.
 */
static void have_opened(long who, const char *path, unsigned flags, size stack) {
  enum { WORDS = 8 };
  size kept[WORDS], all[REGISTERS], mask, none = ~0UL;
  long result = 0;
  int status = 0;
  size number = 0;
  if (registers(who, GET_REGISTERS, all) < 0 || call(PTRACE, GET_SIGNAL_MASK, who, sizeof mask, (long)&mask, 0) < 0) return;
  while (number < WORDS && word_at(who, stack + number * 8, &kept[number])) number++;
  if (number < WORDS || call(PTRACE, SET_SIGNAL_MASK, who, sizeof none, (long)&none, 0) < 0) return;
  for (size i = 0; i < WORDS; i++) {
    size word = 0;
    for (size j = 0; j < 8 && *path; j++) word |= (size)(unsigned char)*path++ << (j * 8);
    call(PTRACE, POKE, who, (long)(stack + i * 8), (long)word, 0);
  }
  const size before[] = { all[RESULT], all[FIRST], all[SECOND], all[THIRD], all[FOURTH], all[NUMBER], all[NEXT] };
  all[NUMBER] = OPENAT;
  all[FIRST] = (size)HERE;
  all[SECOND] = stack;
  all[THIRD] = flags;
  all[FOURTH] = 0;
  all[NEXT] -= CALL_LENGTH;
  registers(who, SET_REGISTERS, all);
  for (int seen = 0; seen < 2;) {
    call(PTRACE, TO_NEXT_CALL, who, 0, 0, 0);
    long got = call(WAIT4, who, (long)&status, EVERY_KIND, 0, 0);
    if (got == -INTERRUPTED) continue;
    /* It has ended. */
    if (got != who || (status & 0xff) != 0x7f) return;
    seen += is_at_call(status);
  }
  struct seen end;
  if (call(PTRACE, GET_CALL, who, sizeof end, (long)&end, 0) > 0) result = end.call.after.result;
  registers(who, GET_REGISTERS, all);
  all[FIRST] = before[1];
  all[SECOND] = before[2];
  all[THIRD] = before[3];
  all[FOURTH] = before[4];
  all[NUMBER] = before[5];
  all[NEXT] = before[6];
  all[RESULT] = (size)result;
  registers(who, SET_REGISTERS, all);
  for (size i = 0; i < WORDS; i++) call(PTRACE, POKE, who, (long)(stack + i * 8), (long)kept[i], 0);
  call(PTRACE, SET_SIGNAL_MASK, who, sizeof mask, (long)&mask, 0);
}

/* The system has refused it. `stack` is where the one of the other program is at the moment. */
static void help_with(const struct step *step, size stack) {
  static const char what[] = "file\0\0\0\0folder\0\0unlink\0\0rmdir\0\0\0link\0\0\0\0rename\0";
  char first[MOST], second[MOST];
  const char *name = what + step->kind * 8;
  long who = step->who;
  unsigned number = next();
  int has_two = step->kind == LINKS || step->kind == RENAMES;
  if (step->kind == LINKS ? add_text_of(first, 0, who, step->path) >= MOST : !path_of(first, who, step->at, step->path)) return;
  if (has_two && !path_of(second, who, step->to_at, step->to)) return;
  if (step->kind == OPENS && !(step->flags & MAKE)) name = "there";
  else if (step->kind == OPENS && (step->flags & IF_NEW)) name = "new";
  take_mask_of(who);
  long answer = ask(name, number, step->mode, first, step->kind == LINKS, has_two ? second : 0);
  if (answer == NO) return;
  if (answer || step->kind != OPENS) return answer_with(who, answer);
  /* It opens the file that is open here. So the second name can go before it looks at the file. */
  end(first, add_place(first, number, ".new"));
  long fd = call(OPENAT, HERE, (long)first, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0);
  take_second_name(first);
  if (fd < 0) return;
  end(second, add_number(second, add_process(second, call(GETPID, 0, 0, 0, 0, 0), "/fd/"), (unsigned long)fd));
  have_opened(who, second, step->flags & ~(unsigned)(MAKE | IF_NEW | NO_LINK), stack);
  call(CLOSE, fd, 0, 0, 0, 0);
}

/* Before and after each call. False if this program can't be helped, because it is made for another processor. */
static int look_at(long who) {
  struct seen seen;
  if (call(PTRACE, GET_CALL, who, sizeof seen, (long)&seen, 0) <= 0) return 1;
  if (seen.processor != THIS_PROCESSOR) return 0;
  if (seen.when == 1) {
    struct step *step = new_step();
    if (!step) return 1;
    step->who = who;
    if (!is_step(step, who, (long)seen.call.before.number, seen.call.before.arguments)) return forget(step), 1;
    step->next = begun;
    begun = step;
  } else if (begun) {
    struct step *step = step_of(who);
    long result = seen.call.after.result;
    if (step && (is_refused(result) || (step->kind == RENAMES && result == -OTHER_DRIVE))) help_with(step, seen.stack);
    forget(step);
  }
  return 1;
}

/*
 * Whether a program that has just started was called by a name of Git's. For a script that is the name of the script. A Git that
 * stays for others that come later, such as `git fsmonitor--daemon run`, changes no files and is left alone.
 */
static int is_now_git(long who) {
  char text[MOST];
  size pair[2] = { 0, 0 };
  long fd = open_of(who, "/auxv");
  while (pair[0] != NAME_OF_PROGRAM && call(READ, fd, (long)pair, sizeof pair, 0, 0) == sizeof pair);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (pair[0] != NAME_OF_PROGRAM || add_text_of(text, 0, who, pair[1]) >= MOST || !is_git(text)) return 0;
  fd = open_of(who, "/cmdline");
  long got = call(READ, fd, (long)text, MOST - 1, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (got <= 0) return 1;
  text[got] = 0;
  char *command = text;
  while (*command) command++;
  /* It is the first argument. The end of the text is there twice if there is none. */
  if (command < text + got) command++;
  for (; *command; command++) if (after(command, "--daemon")) return 0;
  return 1;
}

/* The second process. It says that it sees the calls of the first one with a byte. */
__attribute__((noreturn)) static void watch(long first, int say) {
  size every = ~0UL;
  int status = 0;
  /* Nothing that Git has open stays open for longer because of it, and it ends with Git and not before. */
  if (say > 0) call(CLOSE_RANGE, 0, say - 1, 0, 0, 0);
  call(CLOSE_RANGE, say + 1, ~0u, 0, 0, 0);
  call(CHDIR, (long)"/", 0, 0, 0, 0);
  /* Who looks whether a Git is still at work goes by the name. */
  call(PRCTL, SET_NAME, (long)"for-git-steps", 0, 0, 0);
  call(SIGNAL_MASK, 0, (long)&every, 0, sizeof every, 0);
  if (call(PTRACE, SEIZE, first, 0, SEEN, 0) < 0) leave(1);
  call(WRITE, say, (long)"", 1, 0, 0);
  call(CLOSE, say, 0, 0, 0, 0);
  for (;;) {
    long who = call(WAIT4, -1, (long)&status, EVERY_KIND, 0, 0);
    if (who == -INTERRUPTED) continue;
    /* There is none left. */
    if (who < 0) leave(0);
    int signal = status >> 8 & 0xff, event = status >> 16;
    if ((status & 0xff) != 0x7f) forget(step_of(who));
    else if (is_at_call(status)) call(PTRACE, look_at(who) ? TO_NEXT_CALL : DETACH, who, 0, 0, 0);
    /* Its whole group is stopped, until somebody lets it go on. */
    else if (event == STOPPED && signal != TRAPPED) call(PTRACE, LISTEN, who, 0, 0, 0);
    else if (event == NEW_PROGRAM && !is_now_git(who)) {
      forget(step_of(who));
      call(PTRACE, DETACH, who, 0, 0, 0);
    } else call(PTRACE, TO_NEXT_CALL, who, 0, event ? 0 : signal, 0);
  }
}

/* Whether there is a second process now that sees the calls of this one. */
static int is_watched(char **variables) {
  int ends[2];
  char byte;
  asks = value_of(variables, "GV_STEPS=");
  if (call(PIPE2, (long)ends, NOT_FOR_OTHERS, 0, 0, 0) < 0) return 0;
  /* On many computers, only a program above another one may see its calls, unless that one allows it to what stands below. */
  long first = call(GETPID, 0, 0, 0, 0, 0), got = 0;
  call(PRCTL, MAY_BE_SEEN_BY, first, 0, 0, 0);
  long second = call(CLONE, CHILD_ENDED, 0, 0, 0, 0);
  if (!second) watch(first, ends[1]);
  call(CLOSE, ends[1], 0, 0, 0, 0);
  if (second > 0) do got = call(READ, ends[0], (long)&byte, 1, 0, 0); while (got == -INTERRUPTED);
  call(CLOSE, ends[0], 0, 0, 0, 0);
  call(PRCTL, MAY_BE_SEEN_BY, 0, 0, 0, 0);
  if (second > 0 && got != 1) call(WAIT4, second, 0, 0, 0, 0);
  return got == 1;
}

/* `given` is how the system begins a program: how many arguments, the arguments, nothing, the variables, nothing. */
__attribute__((noreturn, used)) static void run(char **given) {
  long count = (long)given[0];
  char **arguments = given + 2, **variables = given + count + 2;
  int is_seen = is_watched(variables);
  if (count < 2) leave(!is_seen);
  if (is_seen) take_out_of(variables, "GV_STEPS=", &asks);
  /* What `starting.h` does for a Git that loads it, so that one that this Git starts is not taken for this one. */
  if (kind_of_program(arguments[0]) & WITHOUT_LIBRARIES) {
    char **to = variables;
    for (char **from = variables; *from; from++) if (!after(*from, "GV_STARTED=")) *to++ = *from;
    *to = 0;
  }
  long result = call(EXECVE, (long)arguments[0], (long)arguments, (long)variables, 0, 0);
  char text[MOST];
  size length = add(text, add(text, 0, arguments[0]), ": this Git could not be started\n");
  call(WRITE, 2, (long)text, (long)length, 0, 0);
  leave(result == -2 ? 127 : 126);
}

__attribute__((naked, noreturn, used, visibility("hidden"))) void start(void) {
#if defined(__x86_64__)
  __asm__("xor %ebp, %ebp; mov %rsp, %rdi; and $-16, %rsp; call run");
#elif defined(__aarch64__)
  __asm__("mov x29, xzr; mov x0, sp; b run");
#endif
}
