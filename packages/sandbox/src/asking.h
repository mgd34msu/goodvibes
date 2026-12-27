/*
 * What `git-steps.c` and `beside-closed.c` have in common: how a library that is loaded into a program has GoodVibes do what
 * the system has refused. It puts the question into the named pipe `ask` in a folder that GoodVibes has made for the command
 * (`library-questions.ts`), and waits for the answer in a place of its own there.
 */
#include "preloaded.h"

/* The answers besides the errors of the system, which are lower numbers. */
enum { DONE = 0, NO = 255 };

/* The folder, from the environment. */
static const char *asks;
static unsigned count;

static unsigned next(void) { return __atomic_add_fetch(&count, 1, __ATOMIC_RELAXED); }

/* `<process>-<number>`, which no other call has. */
static size add_name(char *to, size at, unsigned number) {
  return add_number(to, add(to, add_number(to, at, call(GETPID, 0, 0, 0, 0, 0)), "-"), number);
}

/* The real path of something open, from the root on, and the end of the text. */
static size add_real(char *to, size at, long fd) {
  char shown[40];
  end(shown, add_number(shown, add(shown, 0, "/proc/self/fd/"), fd));
  long got = at < MOST ? call(READLINKAT, HERE, (long)shown, (long)(to + at), MOST - at, 0) : 0;
  return got > 0 ? end(to, at + got) : MOST;
}

/* A path from the root on, with the real one of the folder it is in: `clean` says `part/../file`, and `part` could be a link. */
static size add_path(char *to, size at, int from, const char *path) {
  char folder[MOST];
  size length = 0, cut;
  while (path[length]) length++;
  while (length > 1 && path[length - 1] == '/') length--;
  for (cut = length; cut && path[cut - 1] != '/'; cut--);
  if (at >= MOST || cut + 2 > MOST) return MOST;
  for (size i = 0; i < cut; i++) folder[i] = path[i];
  if (!cut) folder[0] = '.';
  folder[cut ? cut : 1] = 0;
  long fd = call(OPENAT, from, (long)folder, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0);
  if (fd < 0) return MOST;
  size after_it = add_real(to, at, fd);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (after_it >= MOST) return MOST;
  /* Over the end of the text. The one of the top folder has its slash. */
  if (after_it - at > 2) to[after_it - 1] = '/';
  else after_it--;
  for (at = after_it; cut < length && at < MOST; cut++) to[at++] = path[cut];
  return end(to, at);
}

static long open_pipe(const char *path, int how) { return call(OPENAT, HERE, (long)path, how | NO_WAIT | NOT_FOR_OTHERS, 0, 0); }

/* A second at the longest. */
static long wait_for(long fd, short what) {
  struct { long seconds, more; } a_second = { 1, 0 };
  struct { int fd; short events, seen; } wait = { (int)fd, what, 0 };
  return call(PPOLL, (long)&wait, 1, (long)&a_second, 0, 0);
}

/* Whether GoodVibes reads the questions. Once it has ended, nobody does. */
static int is_heard(const char *entrance) {
  long fd = open_pipe(entrance, ONLY_WRITE);
  if (fd >= 0) call(CLOSE, fd, 0, 0, 0, 0);
  return fd >= 0;
}

/* Up to MOST letters, nothing of another program gets in between. Whether it is asked. */
static int put_question(const char *entrance, const char *text, size length) {
  long done = -FULL;
  while (done == -FULL || done == -INTERRUPTED) {
    /* This works only while GoodVibes has the other end open. */
    long is_there = open_pipe(entrance, ONLY_WRITE);
    if (is_there < 0) return 0;
    /* With both ends open, it doesn't end the program when GoodVibes ends just now. */
    long questions = open_pipe(entrance, BOTH);
    call(CLOSE, is_there, 0, 0, 0, 0);
    done = questions < 0 ? questions : call(WRITE, questions, (long)text, length, 0, 0);
    /* It can be full of what others have asked. */
    if (done == -FULL) wait_for(questions, 4);
    if (questions >= 0) call(CLOSE, questions, 0, 0, 0, 0);
  }
  return done > 0;
}

/* The permissions that new files don't get. The call for that would change them for a moment, for all threads. */
static long mask_of(void) {
  char status[512];
  long mask = -1, length = 0, fd = call(OPENAT, HERE, (long)"/proc/self/status", NOT_FOR_OTHERS, 0, 0);
  if (fd >= 0) {
    length = call(READ, fd, (long)status, sizeof status - 1, 0, 0);
    call(CLOSE, fd, 0, 0, 0, 0);
  }
  status[length > 0 ? length : 0] = 0;
  for (char *at = status; *at && mask < 0; at++) {
    char *digits = after(at, "\nUmask:\t");
    if (digits) for (mask = 0; *digits >= '0' && *digits <= '7'; digits++) mask = mask * 8 + *digits - '0';
  }
  if (mask < 0) call(UMASK, mask = call(UMASK, 077, 0, 0, 0, 0), 0, 0, 0, 0);
  return mask;
}
