/*
 * What the second halves of `git-steps.c` and `beside-closed.c` have in common: the same file as a program, for programs that
 * don't ask the C library. It becomes such a program, after it has started a second process that sees every call of it (ptrace),
 * and of what it starts. When the system refuses one that matters, that process asks GoodVibes in the same way, and gives the
 * program the answer instead. It ends with the last program that it sees.
 *
 * Whoever includes this defines, before: WATCHER, what the second process is called. END_WITH_IT, whether the programs are to end
 * if it does. IS_APART, whether the program must not find it among the processes it has started. And after it `is_followed`,
 * `help_with` and `is_still_seen`.
 *
 * There is no C library here, so nothing may be used that is taken from one, and no address that a loader would have to fill in.
 */
#if defined(__x86_64__)
enum {
  BRK = 12, SIGNAL_MASK = 14, CLONE = 56, WAIT4 = 61, KILL = 62, CHDIR = 80, PTRACE = 101, GETPPID = 110, PRCTL = 157, EXIT_GROUP = 231, PIPE2 = 293,
  PIDFD_OPEN = 434, CLOSE_RANGE = 436, OPENAT2 = 437, PIDFD_GETFD = 438,
  /* Those that take no open folder. */
  OPEN = 2, RENAME = 82, MKDIR = 83, RMDIR = 84, CREAT = 85, LINK = 86, UNLINK = 87, SYMLINK = 88, MKNOD = 133,
};
/* Which register is which, and how long the instruction for a call is. */
enum { REGISTERS = 27, RESULT = 10, NUMBER = 10, FIRST = 14, SECOND = 13, THIRD = 12, FOURTH = 7, NEXT = 16, CALL_LENGTH = 2 };
#define THIS_PROCESSOR 0xc000003eu
#elif defined(__aarch64__)
enum {
  BRK = 214, SIGNAL_MASK = 135, CLONE = 220, WAIT4 = 260, KILL = 129, CHDIR = 49, PTRACE = 117, GETPPID = 173, PRCTL = 167, EXIT_GROUP = 94, PIPE2 = 59,
  PIDFD_OPEN = 434, CLOSE_RANGE = 436, OPENAT2 = 437, PIDFD_GETFD = 438,
  /* There are none here. */
  OPEN = -1, RENAME = -2, MKDIR = -3, RMDIR = -4, CREAT = -5, UNLINK = -6, SYMLINK = -7, LINK = -8, MKNOD = -9,
};
enum { REGISTERS = 34, RESULT = 0, NUMBER = 8, FIRST = 0, SECOND = 1, THIRD = 2, FOURTH = 3, NEXT = 32, CALL_LENGTH = 4 };
#define THIS_PROCESSOR 0xc00000b7u
#endif

enum {
  TO_BE_SEEN = 0, PEEK = 2, POKE = 5, ATTACH = 16, DETACH = 17, TO_NEXT_CALL = 24, GET_REGISTERS = 0x4204, SET_REGISTERS = 0x4205, SEIZE = 0x4206,
  LISTEN = 0x4208, GET_SIGNAL_MASK = 0x420a, SET_SIGNAL_MASK = 0x420b, GET_CALL = 0x420e,
  /* A bit for calls, new processes and threads, and new programs, and that all of them end with this process. */
  SEEN = 0x1 | 0x2 | 0x4 | 0x8 | 0x10, WITH_ITS_END = 0x100000,
  NEW_PROGRAM = 4, STOPPED = 128, AT_CALL = 5 | 0x80, TRAPPED = 5, KILLED = 9, EVERY_KIND = 0x40000000, CHILD_ENDED = 17,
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

/* A call that may be refused, from before it. The addresses are those of the other program, and so are the numbers of open folders. */
struct step {
  struct step *next;
  long who, number;
  size given[5];
  int is_again;
};

/* Whether a call is one of those that matter. */
static int is_followed(struct step *step);
/* After it. `stack` is where the one of the other program is at the moment. */
static void help_with(const struct step *step, long result, size stack);
/* Whether a program that has just started is one whose calls are seen. */
static int is_still_seen(long who);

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

/* This path of the other program, as it is from here. */
static int path_from(char *to, long who, int folder, const char *text) {
  size at = 0;
  if (*text != '/') {
    at = add_process(to, who, folder == HERE ? "/cwd/" : "/fd/");
    if (folder != HERE) at = add(to, add_number(to, at, (unsigned)folder), "/");
  }
  return end(to, add(to, at, text)) < MOST;
}

static int path_of(char *to, long who, int folder, size address) {
  char text[MOST];
  return add_text_of(text, 0, who, address) < MOST && *text && path_from(to, who, folder, text);
}

/* What the system says of a program behind these letters, in the text it has for each. Null if there is nothing. */
static char *said_of(long who, const char *letters, char text[MOST]) {
  long fd = open_of(who, "/status"), got = call(READ, fd, (long)text, MOST - 1, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  text[got > 0 ? got : 0] = 0;
  for (char *at = text; *at; at++) {
    char *value = after(at, letters);
    if (value) return value;
  }
  return 0;
}

/* What a question says about it is asked from this process. */
static void take_mask_of(long who) {
  char text[MOST], *at = said_of(who, "\nUmask:\t", text);
  unsigned mask = 0;
  if (!at) return;
  for (; *at >= '0' && *at <= '7'; at++) mask = mask * 8 + (unsigned)(*at - '0');
  call(UMASK, mask, 0, 0, 0, 0);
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
 * A program that has just made a call, and is to make others for this process. Texts for them stand at the top of its stack for
 * that time, where nothing else of it looks. It gets no signal meanwhile.
 */
enum { WORDS = 8 };
struct held_up { long who; size stack, all[REGISTERS], mask, kept[WORDS]; };

static int hold_up(struct held_up *one, long who, size stack) {
  size number = 0, none = ~0UL;
  one->who = who;
  one->stack = stack;
  if (registers(who, GET_REGISTERS, one->all) < 0 || call(PTRACE, GET_SIGNAL_MASK, who, sizeof one->mask, (long)&one->mask, 0) < 0) return 0;
  while (number < WORDS && word_at(who, stack + number * 8, &one->kept[number])) number++;
  return number == WORDS && call(PTRACE, SET_SIGNAL_MASK, who, sizeof none, (long)&none, 0) >= 0;
}

static void put_words(const struct held_up *one, const size *words) {
  for (size i = 0; i < WORDS; i++) call(PTRACE, POKE, one->who, (long)(one->stack + i * 8), (long)words[i], 0);
}

/* What the system says to it. */
static long make_call(const struct held_up *one, long number, size first, size second, size third, size fourth) {
  size all[REGISTERS];
  int status = 0;
  for (int i = 0; i < REGISTERS; i++) all[i] = one->all[i];
  all[NUMBER] = (size)number;
  all[FIRST] = first;
  all[SECOND] = second;
  all[THIRD] = third;
  all[FOURTH] = fourth;
  all[NEXT] -= CALL_LENGTH;
  registers(one->who, SET_REGISTERS, all);
  for (int seen = 0; seen < 2;) {
    call(PTRACE, TO_NEXT_CALL, one->who, 0, 0, 0);
    long got = call(WAIT4, one->who, (long)&status, EVERY_KIND, 0, 0);
    if (got == -INTERRUPTED) continue;
    /* It has ended. */
    if (got != one->who || (status & 0xff) != 0x7f) return -INTERRUPTED;
    seen += is_at_call(status);
  }
  struct seen end;
  return call(PTRACE, GET_CALL, one->who, sizeof end, (long)&end, 0) > 0 ? end.call.after.result : -INTERRUPTED;
}

/* As it was, with this as the answer to the call that it has made itself. */
static void let_on(struct held_up *one, long result) {
  one->all[RESULT] = (size)result;
  registers(one->who, SET_REGISTERS, one->all);
  put_words(one, one->kept);
  call(PTRACE, SET_SIGNAL_MASK, one->who, sizeof one->mask, (long)&one->mask, 0);
}

/* Which program makes its call once more. */
static long again;
static inline void have_again(const struct step *step) {
  size all[REGISTERS];
  if (registers(step->who, GET_REGISTERS, all) < 0) return;
  all[NUMBER] = (size)step->number;
  all[FIRST] = step->given[0];
  all[NEXT] -= CALL_LENGTH;
  registers(step->who, SET_REGISTERS, all);
  again = step->who;
}

/* Before and after each call. False if this program can't be helped, because it is made for another processor or is to be seen by another program. */
static int look_at(long who) {
  struct seen seen;
  if (call(PTRACE, GET_CALL, who, sizeof seen, (long)&seen, 0) <= 0) return 1;
  if (seen.processor != THIS_PROCESSOR) return 0;
  if (seen.when == 1) {
    struct step *step = new_step();
    if (!step) return 1;
    step->who = who;
    step->number = (long)seen.call.before.number;
    for (int i = 0; i < 5; i++) step->given[i] = seen.call.before.arguments[i];
    step->is_again = again == who;
    if (step->is_again) again = 0;
    if (step->number == PTRACE && step->given[0] == TO_BE_SEEN) return forget(step), 0;
    if (!is_followed(step)) return forget(step), 1;
    step->next = begun;
    begun = step;
  } else if (begun) {
    struct step *step = step_of(who);
    if (step) help_with(step, seen.call.after.result, seen.stack);
    forget(step);
  }
  return 1;
}

/* The second process. It says that it sees the calls of the first one with a byte, and ends the one `between` them, if there is one. */
__attribute__((noreturn)) static void watch(long first, long between, int say) {
  size every = ~0UL;
  int status = 0;
  /* Nothing that the first one has open stays open for longer because of it, and it ends with that one and not before. */
  if (say > 0) call(CLOSE_RANGE, 0, say - 1, 0, 0, 0);
  call(CLOSE_RANGE, say + 1, ~0u, 0, 0, 0);
  call(CHDIR, (long)"/", 0, 0, 0, 0);
  /* Who looks whether a program is still at work goes by the name. */
  call(PRCTL, SET_NAME, (long)WATCHER, 0, 0, 0);
  call(SIGNAL_MASK, 0, (long)&every, 0, sizeof every, 0);
  if (call(PTRACE, SEIZE, first, 0, SEEN | (END_WITH_IT ? WITH_ITS_END : 0), 0) < 0) leave(1);
  if (between && call(GETPPID, 0, 0, 0, 0, 0) == between) call(KILL, between, KILLED, 0, 0, 0);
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
    else if (event == NEW_PROGRAM && !is_still_seen(who)) {
      forget(step_of(who));
      call(PTRACE, DETACH, who, 0, 0, 0);
    } else call(PTRACE, TO_NEXT_CALL, who, 0, event ? 0 : signal, 0);
  }
}

/* Whether there is a second process now that sees the calls of this one. */
static int is_watched(void) {
  int ends[2];
  char byte;
  if (call(PIPE2, (long)ends, NOT_FOR_OTHERS, 0, 0, 0) < 0) return 0;
  /* On many computers, only a program above another one may see its calls, unless that one allows it to what stands below. */
  long first = call(GETPID, 0, 0, 0, 0, 0), got = 0;
  call(PRCTL, MAY_BE_SEEN_BY, first, 0, 0, 0);
  long second = call(CLONE, IS_APART ? 0 : CHILD_ENDED, 0, 0, 0, 0);
  if (!second) {
    /* What a process has started goes to another one above when it ends. So this one lies between them, until it isn't needed. */
    long between = IS_APART ? call(GETPID, 0, 0, 0, 0, 0) : 0, third = between ? call(CLONE, 0, 0, 0, 0, 0) : 0;
    if (!third) watch(first, between, ends[1]);
    call(CLOSE, ends[1], 0, 0, 0, 0);
    if (third > 0) call(WAIT4, third, 0, EVERY_KIND, 0, 0);
    leave(0);
  }
  call(CLOSE, ends[1], 0, 0, 0, 0);
  if (second > 0) do got = call(READ, ends[0], (long)&byte, 1, 0, 0); while (got == -INTERRUPTED);
  call(CLOSE, ends[0], 0, 0, 0, 0);
  call(PRCTL, MAY_BE_SEEN_BY, 0, 0, 0, 0);
  if (second > 0 && (IS_APART || got != 1)) while (call(WAIT4, second, 0, EVERY_KIND, 0, 0) == -INTERRUPTED);
  return got == 1;
}

/* `given` is how the system begins a program: how many arguments, the arguments, nothing, the variables, nothing. */
__attribute__((noreturn, used)) static void run(char **given);

/* It has become the program, unless the system has refused that. */
__attribute__((noreturn)) static void could_not_start(const char *path, long result) {
  char text[MOST];
  size length = add(text, add(text, 0, path), ": this program could not be started\n");
  call(WRITE, 2, (long)text, (long)length, 0, 0);
  leave(result == -2 ? 127 : 126);
}

__attribute__((naked, noreturn, used, visibility("hidden"))) void start_program(void) {
#if defined(__x86_64__)
  __asm__("xor %ebp, %ebp; mov %rsp, %rdi; and $-16, %rsp; call run");
#elif defined(__aarch64__)
  __asm__("mov x29, xzr; mov x0, sp; b run");
#endif
}
