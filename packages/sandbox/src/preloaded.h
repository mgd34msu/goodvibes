/*
 * What `git-steps.c` and `bun-lists.c` have in common: libraries that are loaded into a program before its own, and take
 * nothing from the C library but the environment, `errno` and what they name themselves. So one file is right for every C
 * library. clang and lld 22.1.8 make the same two files that lie beside the source, in whatever folder. In this one, for each:
 *
 *   clang --target=x86_64-linux-gnu -Os -ffreestanding -fno-stack-protector -fomit-frame-pointer \
 *     -fno-asynchronous-unwind-tables -fno-ident -fvisibility=hidden -fPIC -shared -nostdlib -fuse-ld=lld \
 *     -Wl,--build-id=none -Wl,-z,noexecstack -Wl,-s -o git-steps-x64.so git-steps.c
 *
 * and the same with `--target=aarch64-linux-gnu -mno-outline-atomics` and `-o git-steps-arm64.so`. The two of `git-steps.c`, which
 * are programs as well, need `-Wl,-e,start` before the `-o`.
 */
typedef unsigned long size;

enum { NOT_ALLOWED = 1, INTERRUPTED = 4, FULL = 11, NO_ACCESS = 13, OTHER_DRIVE = 18, READ_ONLY = 30 };
enum { HERE = -100, MOST = 4096 };
/* The same on both kinds of processor. */
enum { ONLY_WRITE = 1, BOTH = 2, MAKE = 0100, IF_NEW = 0200, NO_WAIT = 04000, NOT_FOR_OTHERS = 02000000, ONLY_PLACE = 010000000, A_FOLDER = 0x200, A_PIPE = 010000 };

#if defined(__x86_64__)
enum {
  READ = 0, WRITE = 1, CLOSE = 3, GETPID = 39, EXECVE = 59, UMASK = 95, OPENAT = 257, MKDIRAT = 258, MKNODAT = 259, UNLINKAT = 263, RENAMEAT = 264,
  SYMLINKAT = 266, READLINKAT = 267, FACCESSAT = 269, PPOLL = 271,
};
/* That it has to be a folder, for `open`. */
enum { ONLY_FOLDER = 0200000 };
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
  SYMLINKAT = 36, READLINKAT = 78, FACCESSAT = 48, PPOLL = 73,
};
enum { ONLY_FOLDER = 040000 };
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

#define SHOWN __attribute__((visibility("default")))

extern int *__errno_location(void);
extern char **environ;

static int finish(long result) {
  if (result >= 0) return (int)result;
  *__errno_location() = (int)-result;
  return -1;
}

/* What follows `start` in `text`, or null. */
static char *after(char *text, const char *start) {
  for (; *start; start++, text++) if (*text != *start) return 0;
  return text;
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

/* The path of this library, from the environment. */
static const char *own;

/* Takes the variable that `start` begins with out of these, and this library too. */
static void take_out_of(char **from, const char *start, const char **into) {
  char **to = from;
  for (; *from; from++) {
    char *value;
    if ((value = after(*from, start))) { *into = value; continue; }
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

/*
 * The same for the environment of this program. Not every C library has set `environ` before anything of the program runs, and
 * not every one gives the third value then.
 */
static void take_out(char **given, const char *start, const char **into) { take_out_of(environ ? environ : given, start, into); }
