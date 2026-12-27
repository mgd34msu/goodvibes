/*
 * The part of `beside-closed.c` for Bun, and for the programs that are made with it. Bun doesn't ask the C library to open or
 * rename a file. It asks the system itself, so nothing can stand before that. But from version 5.11 on, Linux on this kind of
 * processor hands such a call to the program as a signal, for all calls from one part of its memory. Here that is Bun's own
 * part: the C library lies elsewhere, and its calls go on as ever.
 *
 * The signal has the call with everything that was given to it. It is done here instead, by the functions that stand before
 * those of the C library, and Bun finds the result where the system would have put it.
 *
 * It is set for each thread by itself, and is over in what the thread starts. The signal must never be held back: Linux ends the
 * program then. So four functions of the C library are others for Bun, in its list of them. No other program sees any of this,
 * and where Linux can't do it, everything is as without it.
 */
#if defined(__x86_64__)

enum {
  OLD_OPEN = 2, OLD_RENAME = 82, OLD_MKDIR = 83, OLD_RMDIR = 84, OLD_CREAT = 85, OLD_LINK = 86, OLD_UNLINK = 87, OLD_SYMLINK = 88, OLD_MKNOD = 133,
  PROTECT = 10, SET_ACTION = 13, SET_HELD_BACK = 14, SET_STACK = 131, CONTROL = 157, CLONE = 56, FORK = 57, VFORK = 58, CLONE_BY_LIST = 435,
};
/* `PR_SET_SYSCALL_USER_DISPATCH`, and that it is on. */
enum { HAND_OVER = 59, IS_ON = 1 };
enum { ITS_SIGNAL = 31, WITH_DETAILS = 4, ALSO_WITHIN = 0x40000000, GOES_BACK_BY = 0x04000000, GOES_ON = 0x10000000 };
enum { NO_LONGER_HELD_BACK = 1, SIGNALS = 8 };
/* Where the processor's registers stand in what the signal comes with, and behind them the signals that were held back. */
enum { STACK_AT = 2, REGISTERS_AT = 5, SIGNALS_AT = 37, R8 = 0, R9 = 1, R10 = 2, RDI = 8, RSI = 9, RDX = 12, RAX = 13, RIP = 16 };

/* Where the part of the memory with Bun's code ends. Null in every other program. */
static unsigned long behind;

static long hand_over(void) { return call(CONTROL, HAND_OVER, IS_ON, (long)behind, (long)((1UL << 47) - behind), 0); }

static long call_with_six(long n, long a, long b, long c, long d, long e, long f) {
  long r;
  register long r10 __asm__("r10") = d;
  register long r8 __asm__("r8") = e;
  register long r9 __asm__("r9") = f;
  __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9) : "rcx", "r11", "memory");
  return r;
}

static __attribute__((noinline)) long do_instead(long n, long a, long b, long c, long d, long e, long f) {
  switch (n) {
    case OLD_OPEN: return open_at(HERE, (const char *)a, (int)b, (unsigned)c);
    case OPENAT: return open_at((int)a, (const char *)b, (int)c, (unsigned)d);
    case OLD_CREAT: return open_at(HERE, (const char *)a, MAKE | ONLY_WRITE | CUT, (unsigned)b);
    case OLD_UNLINK: return remove_at(HERE, (const char *)a, 0);
    case OLD_RMDIR: return remove_at(HERE, (const char *)a, A_FOLDER);
    case UNLINKAT: return remove_at((int)a, (const char *)b, (int)c);
    case OLD_MKDIR: return make_folder(HERE, (const char *)a, (unsigned)b);
    case MKDIRAT: return make_folder((int)a, (const char *)b, (unsigned)c);
    case OLD_SYMLINK: return make_symlink((const char *)a, HERE, (const char *)b);
    case SYMLINKAT: return make_symlink((const char *)a, (int)b, (const char *)c);
    case OLD_LINK: return make_link(HERE, (const char *)a, HERE, (const char *)b, 0);
    case LINKAT: return make_link((int)a, (const char *)b, (int)c, (const char *)d, (int)e);
    case OLD_RENAME: return move(HERE, (const char *)a, HERE, (const char *)b, 0);
    case RENAMEAT: return move((int)a, (const char *)b, (int)c, (const char *)d, 0);
    case RENAMEAT2: return move((int)a, (const char *)b, (int)c, (const char *)d, (unsigned)e);
    case OLD_MKNOD: return make_node(HERE, (const char *)a, (unsigned)b, (unsigned long)c);
    case MKNODAT: return make_node((int)a, (const char *)b, (unsigned)c, (unsigned long)d);
    case TRUNCATE: return cut_at((const char *)a, b);
    default: return call_with_six(n, a, b, c, d, e, f);
  }
}

static void do_for_bun(int unused, void *unused_too, void *context) {
  (void)unused;
  (void)unused_too;
  long *all = context, *registers = all + REGISTERS_AT, n = registers[RAX];
  if (n == CLONE || n == FORK || n == VFORK || n == CLONE_BY_LIST) {
    /* What that starts would come out in here. So this thread makes the call again by itself, and is left alone from then on. */
    call(CONTROL, HAND_OVER, 0, 0, 0, 0);
    registers[RIP] -= 2;
    return;
  }
  registers[RAX] = do_instead(n, registers[RDI], registers[RSI], registers[RDX], registers[R10], registers[R8], registers[R9]);
  /* These two are set back at the end of a signal. */
  if (n == SET_HELD_BACK && registers[RAX] == 0) {
    call(SET_HELD_BACK, 0, 0, (long)(all + SIGNALS_AT), SIGNALS, 0);
    all[SIGNALS_AT] &= ~(1L << (ITS_SIGNAL - 1));
  }
  if (n == SET_STACK && registers[RAX] == 0) call(SET_STACK, 0, (long)(all + STACK_AT), 0, 0, 0);
}

__asm__(".text\n.type gv_go_back, @function\n.hidden gv_go_back\ngv_go_back:\n  mov $15, %eax\n  syscall\n");
extern void gv_go_back(void);

/* The functions of the C library that Bun gets others for. */
typedef int (*with_signals)(int, const unsigned long *, unsigned long *);
typedef int (*beginning_thread)(void *, const void *, void *(*)(void *), void *);
static with_signals sigmask_of_thread, sigmask_of_process, set_action;
static beginning_thread begin_another;

struct beginning { void *(*first)(void *); void *given; };

static void *begin_thread(void *given) {
  struct beginning *one = given;
  void *(*first)(void *) = one->first;
  void *own_given = one->given;
  free(one);
  hand_over();
  return first(own_given);
}

static int begin_thread_of_bun(void *thread, const void *how, void *(*first)(void *), void *given) {
  struct beginning *one = malloc(sizeof *one);
  if (!one) return begin_another(thread, how, first, given);
  one->first = first;
  one->given = given;
  int result = begin_another(thread, how, begin_thread, one);
  if (result) free(one);
  return result;
}

/* A set of signals, and what is to be done for one, as every C library has them: 128 bytes, and behind the first 8 of 152. */
enum { OF_SET = 16, OF_ACTION = 19 };

/* A copy in which this signal isn't held back: its bit is in the word `at`. */
static const unsigned long *let_through(const unsigned long *all, unsigned long *copy, int count, int at) {
  for (int i = 0; i < count; i++) copy[i] = all[i];
  copy[at] &= ~(1UL << (ITS_SIGNAL - 1));
  return copy;
}

static int hold_back_in_thread(int how, const unsigned long *all, unsigned long *before) {
  unsigned long copy[OF_SET];
  return sigmask_of_thread(how, all && how != NO_LONGER_HELD_BACK ? let_through(all, copy, OF_SET, 0) : all, before);
}

static int hold_back_in_process(int how, const unsigned long *all, unsigned long *before) {
  unsigned long copy[OF_SET];
  return sigmask_of_process(how, all && how != NO_LONGER_HELD_BACK ? let_through(all, copy, OF_SET, 0) : all, before);
}

static int act_on(int number, const unsigned long *action, unsigned long *before) {
  unsigned long copy[OF_ACTION];
  return set_action(number, !action || number == ITS_SIGNAL ? 0 : let_through(action, copy, OF_ACTION, 1), before);
}

/* A part of a program, and what its dynamic linker goes by. */
struct part { unsigned kind, may; unsigned long offset, at, real, in_file, in_memory, border; };
struct said_of { long kind; unsigned long value; };
struct version { unsigned short edition, flags, number, count; unsigned hash, name, next; };
struct symbol { unsigned name, more; unsigned long at, length; };
struct place { unsigned long at, what; long added; };
enum { LOADED = 1, OF_LINKER = 2, ITSELF = 6, ONLY_READ_LATER = 0x6474e552, IS_CODE = 1 };
enum { NAMES = 5, SYMBOLS = 6, PLACES = 7, PLACES_LENGTH = 8, CALLS = 23, CALLS_LENGTH = 2, VERSIONS = 0x6ffffffc, VERSION_COUNT = 0x6ffffffd };
enum { OF_FUNCTION = 6, OF_CALL = 7 };

struct program { const struct part *parts; unsigned long count, moved; const struct said_of *said_of_it; };

/* What the linker goes by for this. Some have added where the program lies, and some haven't. */
static unsigned long value_in(const struct program *program, long kind, int is_place) {
  for (const struct said_of *one = program->said_of_it; one && one->kind; one++) {
    if (one->kind == kind) return is_place && one->value < program->moved ? program->moved + one->value : one->value;
  }
  return 0;
}

/* Only Bun names a version of its own for what it offers to others: `BUN_1.2`. */
static int is_bun(const struct program *program) {
  char *names = (char *)value_in(program, NAMES, 1);
  const char *version = (const char *)value_in(program, VERSIONS, 1);
  for (long left = version && names ? (long)value_in(program, VERSION_COUNT, 0) : 0; left > 0; left--) {
    const struct version *one = (const struct version *)version;
    if (after(names + *(const unsigned *)(version + one->name), "BUN_")) return 1;
    if (!one->next) return 0;
    version += one->next;
  }
  return 0;
}

static void *other_for(const char *name) {
  if (is_called(name, "pthread_create")) return begin_another && malloc && free ? (void *)begin_thread_of_bun : 0;
  if (is_called(name, "pthread_sigmask")) return sigmask_of_thread ? (void *)hold_back_in_thread : 0;
  if (is_called(name, "sigprocmask")) return sigmask_of_process ? (void *)hold_back_in_process : 0;
  return is_called(name, "sigaction") && set_action ? (void *)act_on : 0;
}

/* Puts these functions into the program's list. The linker has closed it to changes. */
static void put_others(const struct program *program, long places_kind, long length_kind) {
  const struct place *place = (const struct place *)value_in(program, places_kind, 1);
  const struct symbol *symbols = (const struct symbol *)value_in(program, SYMBOLS, 1);
  const char *names = (const char *)value_in(program, NAMES, 1);
  for (unsigned long left = place && symbols && names ? value_in(program, length_kind, 0) / sizeof *place : 0; left; left--, place++) {
    unsigned kind = (unsigned)place->what, symbol = (unsigned)(place->what >> 32);
    void *other = kind == OF_FUNCTION || kind == OF_CALL ? other_for(names + symbols[symbol].name) : 0;
    if (!other) continue;
    unsigned long at = program->moved + place->at, page = at & ~4095UL;
    int is_closed = 0;
    for (unsigned long i = 0; i < program->count; i++) {
      const struct part *part = program->parts + i;
      if (part->kind == ONLY_READ_LATER && at >= program->moved + part->at && at < program->moved + part->at + part->in_memory) is_closed = 1;
    }
    if (is_closed && call(PROTECT, (long)page, 4096, 3, 0, 0) < 0) continue;
    *(void **)at = other;
    if (is_closed) call(PROTECT, (long)page, 4096, 1, 0, 0);
  }
}

static void begin_for_bun(void) {
  struct program program = { getauxval ? (const struct part *)getauxval(3) : 0, 0, 0, 0 };
  unsigned long last = 0;
  if (!program.parts) return;
  program.count = getauxval(5);
  for (unsigned long i = 0; i < program.count; i++) if (program.parts[i].kind == ITSELF) program.moved = (unsigned long)program.parts - program.parts[i].at;
  for (unsigned long i = 0; i < program.count; i++) {
    const struct part *part = program.parts + i;
    unsigned long until = program.moved + part->at + part->in_memory;
    if (part->kind == OF_LINKER) program.said_of_it = (const struct said_of *)(program.moved + part->at);
    if (part->kind == LOADED && (part->may & IS_CODE) && until > last) last = until;
  }
  if (!is_bun(&program)) return;
  behind = (last + 4095) & ~4095UL;
  struct { void (*act)(int, void *, void *); unsigned long how; void (*back)(void); unsigned long held_back; } action = {
    do_for_bun, WITH_DETAILS | ALSO_WITHIN | GOES_BACK_BY | GOES_ON, gv_go_back, 0,
  };
  long its_signal = 1L << (ITS_SIGNAL - 1);
  if (call(SET_ACTION, ITS_SIGNAL, (long)&action, 0, SIGNALS, 0) < 0 || hand_over() < 0) return;
  call(SET_HELD_BACK, NO_LONGER_HELD_BACK, (long)&its_signal, 0, SIGNALS, 0);
  begin_another = (beginning_thread)next_one("pthread_create");
  sigmask_of_thread = (with_signals)next_one("pthread_sigmask");
  sigmask_of_process = (with_signals)next_one("sigprocmask");
  set_action = (with_signals)next_one("sigaction");
  put_others(&program, CALLS, CALLS_LENGTH);
  put_others(&program, PLACES, PLACES_LENGTH);
}

#else
static void begin_for_bun(void) {}
#endif
