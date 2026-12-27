/*
 * Loaded into the Gits of a command where Landlock alone decides what a command may change (`git-steps.ts`). Landlock knows
 * folders and no names, so in the top folder of a repository, where `.git` is closed, Git can't make, rename or delete
 * anything. When the system refuses one of the six calls for that, this asks GoodVibes, which goes by the name and does it.
 * When it says no, or doesn't answer, Git gets the error it would have had.
 *
 * It takes nothing from the C library but the environment and `errno`, so one file is right for all of them. clang and lld
 * 22.1.8 make the same two files that lie beside this one, in whatever folder. In this one:
 *
 *   clang --target=x86_64-linux-gnu -Os -ffreestanding -fno-stack-protector -fomit-frame-pointer \
 *     -fno-asynchronous-unwind-tables -fno-ident -fvisibility=hidden -fPIC -shared -nostdlib -fuse-ld=lld \
 *     -Wl,--build-id=none -Wl,-z,noexecstack -Wl,-s -o git-steps-x64.so git-steps.c
 *
 * and the same with `--target=aarch64-linux-gnu -mno-outline-atomics` and `-o git-steps-arm64.so`.
 *
 * In the environment, GV_STEPS names the folder with the named pipe `ask`, where the pipe for each answer is made as well.
 * A new file can only be opened by a second name, in a folder where the command may write, and so can one that is there
 * already. A link with the name of the question leads to it. GV_STEPS and this library are taken out of the environment
 * before Git starts, and only a Git that it starts itself gets them again.
 */
typedef unsigned long size;

enum { NOT_ALLOWED = 1, INTERRUPTED = 4, FULL = 11, NO_ACCESS = 13, OTHER_DRIVE = 18, READ_ONLY = 30 };
/* The answers besides the errors of the system, which end at 254 here. */
enum { DONE = 0, NO = 255 };
enum { HERE = -100, MOST = 4096 };
/* The same on both kinds of processor. */
enum { ONLY_WRITE = 1, BOTH = 2, MAKE = 0100, IF_NEW = 0200, NO_WAIT = 04000, NOT_FOR_OTHERS = 02000000, ONLY_PLACE = 010000000, A_FOLDER = 0x200, A_PIPE = 010000 };

#if defined(__x86_64__)
enum {
  READ = 0, WRITE = 1, CLOSE = 3, GETPID = 39, EXECVE = 59, UMASK = 95, OPENAT = 257, MKDIRAT = 258, MKNODAT = 259, UNLINKAT = 263, RENAMEAT = 264,
  SYMLINKAT = 266, READLINKAT = 267, PPOLL = 271,
};
static long call(long n, long a, long b, long c, long d, long e) {
  long r;
  register long r10 __asm__("r10") = d;
  register long r8 __asm__("r8") = e;
  __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8) : "rcx", "r11", "memory");
  return r;
}
#elif defined(__aarch64__)
enum {
  READ = 63, WRITE = 64, CLOSE = 57, GETPID = 172, EXECVE = 221, UMASK = 166, OPENAT = 56, MKDIRAT = 34, MKNODAT = 33, UNLINKAT = 35, RENAMEAT = 38,
  SYMLINKAT = 36, READLINKAT = 78, PPOLL = 73,
};
static long call(long n, long a, long b, long c, long d, long e) {
  register long x8 __asm__("x8") = n;
  register long x0 __asm__("x0") = a;
  register long x1 __asm__("x1") = b;
  register long x2 __asm__("x2") = c;
  register long x3 __asm__("x3") = d;
  register long x4 __asm__("x4") = e;
  __asm__ volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4) : "memory");
  return x0;
}
#endif

extern int *__errno_location(void);
extern char **environ;

/* From the environment: the folder, and the path of this library. */
static const char *steps, *own;
static unsigned count;

/* What follows `start` in `text`, or null. */
static char *after(char *text, const char *start) {
  for (; *start; start++, text++) if (*text != *start) return 0;
  return text;
}

/* Before anything of Git runs. Not every C library has set `environ` by then, and not every one gives the third value. */
__attribute__((constructor)) static void begin(int unused, char **unused_too, char **given) {
  (void)unused;
  (void)unused_too;
  char **from = environ ? environ : given, **to = from;
  for (; *from; from++) {
    char *value;
    if ((value = after(*from, "GV_STEPS="))) { steps = value; continue; }
    if ((value = after(*from, "LD_PRELOAD="))) {
      /* This library comes last. What stands before it is the person's. */
      own = value;
      for (char *at = value; *at; at++) if (*at == ':') own = at + 1;
      if (own == value) continue;
      *(char *)(own - 1) = 0;
    }
    *to++ = *from;
  }
  *to = 0;
}

static size add(char *to, size at, const char *text) {
  for (; at < MOST && *text; text++) to[at++] = *text;
  return at;
}

static size add_number(char *to, size at, unsigned long number) {
  char digits[20];
  int n = 0;
  do digits[n++] = '0' + number % 10; while (number /= 10);
  while (n && at < MOST) to[at++] = digits[--n];
  return at;
}

static size end(char *to, size at) {
  if (at < MOST) to[at++] = 0;
  return at;
}

/* `<process>-<number>`, which no other call has. */
static size add_name(char *to, size at, unsigned number) {
  return add_number(to, add(to, add_number(to, at, call(GETPID, 0, 0, 0, 0, 0)), "-"), number);
}

/* That in the folder for the questions, and the end of the name. The end of the text. */
static size add_place(char *to, unsigned number, const char *more) {
  return end(to, add(to, add_name(to, add(to, add(to, 0, steps), "/"), number), more));
}

/* A path from the root on, with the real one of the folder it is in: `clean` says `part/../file`, and `part` could be a link. */
static size add_path(char *to, size at, const char *path) {
  char folder[MOST];
  size length = 0, cut;
  while (path[length]) length++;
  while (length > 1 && path[length - 1] == '/') length--;
  for (cut = length; cut && path[cut - 1] != '/'; cut--);
  if (at >= MOST || cut + 2 > MOST) return MOST;
  for (size i = 0; i < cut; i++) folder[i] = path[i];
  if (!cut) folder[0] = '.';
  folder[cut ? cut : 1] = 0;
  long fd = call(OPENAT, HERE, (long)folder, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0);
  if (fd < 0) return MOST;
  end(folder, add_number(folder, add(folder, 0, "/proc/self/fd/"), fd));
  long got = call(READLINKAT, HERE, (long)folder, (long)(to + at), MOST - at, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (got <= 0) return MOST;
  at += got;
  if (got > 1) at = add(to, at, "/");
  for (; cut < length && at < MOST; cut++) to[at++] = path[cut];
  return end(to, at);
}

static long open_pipe(const char *path, int how) { return call(OPENAT, HERE, (long)path, how | NO_WAIT | NOT_FOR_OTHERS, 0, 0); }

/* A second at the longest. */
static long wait_for(long fd, short what) {
  struct { long seconds, more; } a_second = { 1, 0 };
  struct { int fd; short events, seen; } wait = { (int)fd, what, 0 };
  return call(PPOLL, (long)&wait, 1, (long)&a_second, 0, 0);
}

/*
 * Has GoodVibes do it. The first path is taken as it is with `is_text`. The answer is one byte in a pipe of its own. Returns
 * DONE, or NO if that is the answer or if there is none, or an error as the system gives it.
 */
static long ask(const char *what, unsigned number, unsigned mode, const char *first, int is_text, const char *second) {
  char text[MOST], path[MOST], entrance[MOST];
  if (!steps || end(entrance, add(entrance, add(entrance, 0, steps), "/ask")) >= MOST) return NO;
  if (add_place(path, number, "") >= MOST) return NO;
  /* \0 \0 name \0 what \0 mode \0 umask \0 first \0 [second \0] \0: two zeros are only between two of them. */
  size at = end(text, add_name(text, end(text, end(text, 0)), number));
  long mask = call(UMASK, 077, 0, 0, 0, 0);
  call(UMASK, mask, 0, 0, 0, 0);
  at = end(text, add(text, at, what));
  at = end(text, add_number(text, at, mode));
  at = end(text, add_number(text, at, mask));
  at = is_text ? end(text, add(text, at, first)) : add_path(text, at, first);
  if (second) at = add_path(text, at, second);
  at = end(text, at);
  /* Up to this length, nothing of another program gets in between. */
  if (at >= MOST || call(MKNODAT, HERE, (long)path, A_PIPE | 0600, 0, 0) < 0) return NO;
  /* Open at both ends, so that opening it waits for nobody. */
  long answers = open_pipe(path, BOTH), done = answers < 0 ? -1 : -FULL;
  while (done == -FULL || done == -INTERRUPTED) {
    /* This works only while GoodVibes has the other end open. */
    long is_there = open_pipe(entrance, ONLY_WRITE);
    if (is_there < 0) break;
    /* With both ends open, it doesn't end Git when GoodVibes ends just now. */
    long questions = open_pipe(entrance, BOTH);
    call(CLOSE, is_there, 0, 0, 0, 0);
    done = questions < 0 ? questions : call(WRITE, questions, (long)text, at, 0, 0);
    /* It can be full of what others have asked. */
    if (done == -FULL) wait_for(questions, 4);
    if (questions >= 0) call(CLOSE, questions, 0, 0, 0, 0);
  }
  long answer = NO;
  while (done > 0) {
    unsigned char byte;
    if (wait_for(answers, 1) > 0 && call(READ, answers, (long)&byte, 1, 0, 0) == 1) {
      answer = byte == NO || byte == DONE ? byte : -(long)byte;
      break;
    }
    /* Once GoodVibes has ended, nobody reads the questions any more. */
    long again = open_pipe(entrance, ONLY_WRITE);
    if (again < 0) break;
    call(CLOSE, again, 0, 0, 0, 0);
  }
  if (answers >= 0) call(CLOSE, answers, 0, 0, 0, 0);
  call(UNLINKAT, HERE, (long)path, 0, 0, 0);
  return answer;
}

static int finish(long result) {
  if (result >= 0) return (int)result;
  *__errno_location() = (int)-result;
  return -1;
}

static int is_refused(long result) { return result == -NO_ACCESS || result == -NOT_ALLOWED || result == -READ_ONLY; }

static unsigned next(void) { return __atomic_add_fetch(&count, 1, __ATOMIC_RELAXED); }

/* `result` is what the system said. */
static int instead(long result, const char *what, unsigned mode, const char *first, int is_text, const char *second) {
  long answer = ask(what, next(), mode, first, is_text, second);
  return finish(answer == NO ? result : answer);
}

static int open_at(const char *path, int flags, unsigned mode) {
  long result = call(OPENAT, HERE, (long)path, flags, mode, 0);
  if (!is_refused(result) || !(flags & (MAKE | ONLY_WRITE | BOTH))) return finish(result);
  char second[MOST];
  unsigned number = next();
  long answer = ask(!(flags & MAKE) ? "there" : flags & IF_NEW ? "new" : "file", number, mode, path, 0, 0);
  if (answer) return finish(answer == NO ? result : answer);
  char to[MOST];
  add_place(second, number, ".new");
  long fd = call(OPENAT, HERE, (long)second, flags & ~(MAKE | IF_NEW), 0, 0);
  /* The second name goes before Git looks at the file, because that changes one of its times. */
  long length = call(READLINKAT, HERE, (long)second, (long)to, MOST - 1, 0);
  if (length > 0) {
    to[length] = 0;
    call(UNLINKAT, HERE, (long)to, 0, 0, 0);
  }
  call(UNLINKAT, HERE, (long)second, 0, 0, 0);
  return finish(fd);
}

#define SHOWN __attribute__((visibility("default")))

SHOWN int open(const char *path, int flags, unsigned mode) { return open_at(path, flags, mode); }
SHOWN int open64(const char *path, int flags, unsigned mode) { return open_at(path, flags, mode); }
SHOWN int __open_2(const char *path, int flags) { return open_at(path, flags, 0); }
SHOWN int __open64_2(const char *path, int flags) { return open_at(path, flags, 0); }

SHOWN int unlink(const char *path) {
  long result = call(UNLINKAT, HERE, (long)path, 0, 0, 0);
  return is_refused(result) ? instead(result, "unlink", 0, path, 0, 0) : finish(result);
}

SHOWN int rmdir(const char *path) {
  long result = call(UNLINKAT, HERE, (long)path, A_FOLDER, 0, 0);
  return is_refused(result) ? instead(result, "rmdir", 0, path, 0, 0) : finish(result);
}

SHOWN int mkdir(const char *path, unsigned mode) {
  long result = call(MKDIRAT, HERE, (long)path, mode, 0, 0);
  return is_refused(result) ? instead(result, "folder", mode, path, 0, 0) : finish(result);
}

SHOWN int symlink(const char *to, const char *path) {
  long result = call(SYMLINKAT, (long)to, HERE, (long)path, 0, 0);
  return is_refused(result) ? instead(result, "link", 0, to, 1, path) : finish(result);
}

/* Landlock says that it is another drive when a name goes from one folder to another one with fewer rights. */
SHOWN int rename(const char *from, const char *to) {
  long result = call(RENAMEAT, HERE, (long)from, HERE, (long)to, 0);
  return is_refused(result) || result == -OTHER_DRIVE ? instead(result, "rename", 0, from, 0, to) : finish(result);
}

/* Git is what is called so, and scripts of its own. */
static int is_git(const char *path) {
  const char *name = path;
  for (const char *at = path; *at; at++) if (*at == '/') name = at + 1;
  char *rest = after((char *)name, "git");
  return rest && (!*rest || after(rest, "-merge-") || after(rest, "-submodule"));
}

/* Everything else is started as it is. */
SHOWN int execve(const char *path, char *const arguments[], char *const variables[]) {
  size n = 0;
  const char *before = 0;
  int is_plain = !steps || !own || !path || !variables || !is_git(path);
  for (; !is_plain && variables[n]; n++) {
    const char *value = after(variables[n], "LD_PRELOAD=");
    if (value) before = value;
    /* The `git` that comes before the real one has seen to it. */
    if (after(variables[n], "GV_STEPS=")) is_plain = 1;
  }
  if (is_plain) return finish(call(EXECVE, (long)path, (long)arguments, (long)variables, 0, 0));
  const char *all[n + 3];
  char for_steps[MOST], preload[MOST];
  size to = 0, length = add(preload, 0, "LD_PRELOAD=");
  for (size i = 0; i < n; i++) if (!after(variables[i], "LD_PRELOAD=")) all[to++] = variables[i];
  if (before && *before) length = add(preload, add(preload, length, before), ":");
  if (end(preload, add(preload, length, own)) >= MOST || end(for_steps, add(for_steps, add(for_steps, 0, "GV_STEPS="), steps)) >= MOST) {
    return finish(call(EXECVE, (long)path, (long)arguments, (long)variables, 0, 0));
  }
  all[to++] = for_steps;
  all[to++] = preload;
  all[to] = 0;
  return finish(call(EXECVE, (long)path, (long)arguments, (long)all, 0, 0));
}
