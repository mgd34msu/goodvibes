/*
 * What `git-steps.c`, `bun-lists.c` and `beside-closed.c` have in common: libraries that are loaded into a program before its
 * own, and take nothing from the C library but the environment, `errno` and what they name themselves. So one file is right for
 * every C library. clang and lld 22.1.8 make the same two files that lie beside the source, in whatever folder. In this one, for
 * each:
 *
 *   clang --target=x86_64-linux-gnu -Os -ffreestanding -fno-stack-protector -fomit-frame-pointer \
 *     -fno-asynchronous-unwind-tables -fno-ident -fvisibility=hidden -fPIC -shared -nostdlib -fuse-ld=lld \
 *     -Wl,--build-id=none -Wl,-Bsymbolic -Wl,-z,noexecstack -Wl,-s -o git-steps-x64.so git-steps.c
 *
 * where `-Bsymbolic` keeps a library that calls its own `open` from calling the one of a program instead. And the same with
 * `--target=aarch64-linux-gnu -mno-outline-atomics` and `-o git-steps-arm64.so`. Those of `git-steps.c` and `beside-closed.c`,
 * which are programs as well (`watching.h`), need `-Wl,-e,start_program` before the `-o`.
 */
typedef unsigned long size;

enum { NOT_ALLOWED = 1, INTERRUPTED = 4, FULL = 11, NO_ACCESS = 13, OTHER_DRIVE = 18, READ_ONLY = 30 };
enum { HERE = -100, MOST = 4096 };
/* The same on both kinds of processor. */
enum { ONLY_WRITE = 1, BOTH = 2, MAKE = 0100, IF_NEW = 0200, NO_WAIT = 04000, NOT_FOR_OTHERS = 02000000, ONLY_PLACE = 010000000, A_FOLDER = 0x200, A_PIPE = 010000 };

#if defined(__x86_64__)
enum {
  READ = 0, WRITE = 1, CLOSE = 3, GETPID = 39, EXECVE = 59, UMASK = 95, OPENAT = 257, MKDIRAT = 258, MKNODAT = 259, UNLINKAT = 263, RENAMEAT = 264,
  SYMLINKAT = 266, READLINKAT = 267, FACCESSAT = 269, PPOLL = 271, SOCKET = 41, RECVMSG = 47, BIND = 49, FCNTL = 72, TRUNCATE = 76, FTRUNCATE = 77,
  LINKAT = 265, DUP3 = 292, RENAMEAT2 = 316, GETRANDOM = 318, STATX = 332, OWN_NAME = 51, NAME_OF_OTHER = 52,
};
/* That it has to be a folder, and that it is no link, for `open`. */
enum { ONLY_FOLDER = 0200000, NO_LINK = 0400000 };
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
  SYMLINKAT = 36, READLINKAT = 78, FACCESSAT = 48, PPOLL = 73, SOCKET = 198, RECVMSG = 212, BIND = 200, FCNTL = 25, TRUNCATE = 45, FTRUNCATE = 46,
  LINKAT = 37, DUP3 = 24, RENAMEAT2 = 276, GETRANDOM = 278, STATX = 291, OWN_NAME = 204, NAME_OF_OTHER = 205,
};
enum { ONLY_FOLDER = 040000, NO_LINK = 0100000 };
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
/*
 * Another name for the same. Of two libraries, a program only finds the `open` of the first one. So `beside-closed.c`, which is
 * the first, finds what comes after it by names of its own. The C library can say which one is next as well, but an old one
 * says it only to programs that ask for it.
 */
#define ALSO(other, name) extern __typeof__(name) other SHOWN __attribute__((alias(#name)))

extern int *__errno_location(void);
extern char **environ;

static inline int finish(long result) {
  if (result >= 0) return (int)result;
  *__errno_location() = (int)-result;
  return -1;
}

static inline int is_refused(long result) { return result == -NO_ACCESS || result == -NOT_ALLOWED || result == -READ_ONLY; }

/* What follows `start` in `text`, or null. */
static char *after(char *text, const char *start) {
  for (; *start; start++, text++) if (*text != *start) return 0;
  return text;
}

static int contains(const char *text, const char *part) {
  for (; *text; text++) if (after((char *)text, part)) return 1;
  return 0;
}

/* What a path ends with. */
static inline char *name_of(const char *path) {
  const char *name = path;
  for (const char *at = path; *at; at++) if (*at == '/') name = at + 1;
  return (char *)name;
}

static inline const char *value_of(char *const variables[], const char *start) {
  const char *value = 0;
  for (; variables && *variables && !value; variables++) value = after(*variables, start);
  return value;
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

/* The first program with this name on a PATH, past what has `but` in its path. */
static inline int is_on(const char *all, const char *name, char *to, const char *but) {
  while (all && *all) {
    size at = 0;
    for (; *all && *all != ':'; all++) if (at < MOST) to[at++] = *all;
    if (*all) all++;
    if (!at) at = add(to, 0, ".");
    if (end(to, add(to, add(to, at, "/"), name)) >= MOST || (but && contains(to, but))) continue;
    if (call(FACCESSAT, HERE, (long)to, 1, 0, 0) == 0) return 1;
  }
  return 0;
}

#if defined(__x86_64__)
enum { THIS_KIND = 62 };
#else
enum { THIS_KIND = 183 };
#endif
enum { A_PROGRAM = 1, OF_OTHER_KIND = 2, WITHOUT_LIBRARIES = 4 };

/* 0 for a script, and for what can't be read. */
static inline int kind_of_program(const char *path) {
  enum { ITS_LOADER = 3 };
  unsigned long words[128];
  const unsigned char *head = (const unsigned char *)words;
  long fd = call(OPENAT, HERE, (long)path, NO_WAIT | NOT_FOR_OTHERS, 0, 0);
  if (fd < 0) return 0;
  long length = call(READ, fd, (long)words, sizeof words, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (length < 64 || head[0] != 0x7f || head[1] != 'E' || head[2] != 'L' || head[3] != 'F') return 0;
  /* For Linux, with 64 bits. */
  if (head[4] != 2 || head[18] != THIS_KIND || head[19] != 0) return A_PROGRAM | OF_OTHER_KIND;
  size at = words[4], each = head[54], count = head[56];
  for (; count; count--, at += each) if (at + 4 > (size)length || *(const unsigned *)(head + at) == ITS_LOADER) return A_PROGRAM;
  return A_PROGRAM | WITHOUT_LIBRARIES;
}

/* The path of this library, from the environment. */
static const char *own;

/* Takes the variable that `start` begins with out of these, and this library too. */
static inline void take_out_of(char **from, const char *start, const char **into) {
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
static inline void take_out(char **given, const char *start, const char **into) { take_out_of(environ ? environ : given, start, into); }
