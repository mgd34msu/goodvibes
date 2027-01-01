/*
 * Loaded into the Gits of a command where Landlock alone decides what a command may change (`git-landlock-steps.ts`). Landlock knows
 * folders and no names, so in the top folder of a repository, where `.git` is closed, Git can't make, rename or delete
 * anything. When the system refuses one of the six calls for that, this asks GoodVibes, which goes by the name and does it.
 * When it says no, or doesn't answer, Git gets the error it would have had.
 *
 * In the environment, GV_STEPS names the folder with the named pipe `ask`, where the pipe for each answer is made as well.
 * A new file can only be opened by a second name, in a folder where the command may write, and so can one that is there
 * already. A link with the name of the question leads to it. GV_STEPS and this library are taken out of the environment
 * before Git starts, and only a Git that it starts itself gets them again.
 *
 * For a Git that this can't be loaded into, the file is a program too (`git-steps-watch.h`).
 */
#include "asking.h"

/* Before anything of Git runs. */
__attribute__((constructor)) static void begin(int unused, char **unused_too, char **given) {
  (void)unused;
  (void)unused_too;
  take_out(given, "GV_STEPS=", &asks);
}

/* The name of a question in the folder for these, and the end of the name. The end of the text. */
static size add_place(char *to, unsigned number, const char *more) {
  return end(to, add(to, add_name(to, add(to, add(to, 0, asks), "/"), number), more));
}

/*
 * Has GoodVibes do it. The first path is taken as it is with `is_text`. The answer is one byte in a pipe of its own. Returns
 * DONE, or NO if that is the answer or if there is none, or an error as the system gives it.
 */
static long ask(const char *what, unsigned number, unsigned mode, const char *first, int is_text, const char *second) {
  char text[MOST], path[MOST], entrance[MOST];
  if (!asks || end(entrance, add(entrance, add(entrance, 0, asks), "/ask")) >= MOST) return NO;
  if (add_place(path, number, "") >= MOST) return NO;
  /* \0 \0 name \0 what \0 mode \0 umask \0 first \0 [second \0] \0: two zeros are only between two of them. */
  size at = end(text, add_name(text, end(text, end(text, 0)), number));
  at = end(text, add(text, at, what));
  at = end(text, add_number(text, at, mode));
  at = end(text, add_number(text, at, mask_of()));
  at = is_text ? end(text, add(text, at, first)) : add_path(text, at, HERE, first);
  if (second) at = add_path(text, at, HERE, second);
  at = end(text, at);
  if (at >= MOST || call(MKNODAT, HERE, (long)path, A_PIPE | 0600, 0, 0) < 0) return NO;
  /* Open at both ends, so that opening it waits for nobody. */
  long answers = open_pipe(path, BOTH), answer = NO;
  int is_asked = answers >= 0 && put_question(entrance, text, at);
  while (is_asked) {
    unsigned char byte;
    if (wait_for(answers, 1) > 0 && call(READ, answers, (long)&byte, 1, 0, 0) == 1) {
      answer = byte == NO || byte == DONE ? byte : -(long)byte;
      break;
    }
    is_asked = is_heard(entrance);
  }
  if (answers >= 0) call(CLOSE, answers, 0, 0, 0, 0);
  call(UNLINKAT, HERE, (long)path, 0, 0, 0);
  return answer;
}

/* `result` is what the system said. */
static int instead(long result, const char *what, unsigned mode, const char *first, int is_text, const char *second) {
  long answer = ask(what, next(), mode, first, is_text, second);
  return finish(answer == NO ? result : answer);
}

/* The second name of a file that is open now, and the link to it. They go before Git looks at the file, because that changes one of its times. */
static void take_second_name(const char *link) {
  char to[MOST];
  long length = call(READLINKAT, HERE, (long)link, (long)to, MOST - 1, 0);
  if (length > 0) {
    to[length] = 0;
    call(UNLINKAT, HERE, (long)to, 0, 0, 0);
  }
  call(UNLINKAT, HERE, (long)link, 0, 0, 0);
}

SHOWN int open(const char *path, int flags, unsigned mode) {
  long result = call(OPENAT, HERE, (long)path, flags, mode, 0);
  if (!is_refused(result) || !(flags & (MAKE | ONLY_WRITE | BOTH))) return finish(result);
  char second[MOST];
  unsigned number = next();
  long answer = ask(!(flags & MAKE) ? "there" : flags & IF_NEW ? "new" : "file", number, mode, path, 0, 0);
  if (answer) return finish(answer == NO ? result : answer);
  add_place(second, number, ".new");
  long fd = call(OPENAT, HERE, (long)second, flags & ~(MAKE | IF_NEW), 0, 0);
  take_second_name(second);
  return finish(fd);
}
ALSO(open64, open);
SHOWN int __open_2(const char *path, int flags) { return open(path, flags, 0); }
ALSO(__open64_2, __open_2);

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
  char *rest = after(name_of(path), "git");
  return rest && (!*rest || after(rest, "-merge-") || after(rest, "-submodule"));
}

/* Everything else is started as it is. */
SHOWN int execve(const char *path, char *const arguments[], char *const variables[]) {
  size n = 0;
  const char *before = 0;
  int is_plain = !asks || !own || !path || !variables || !is_git(path);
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
  if (end(preload, add(preload, length, own)) >= MOST || end(for_steps, add(for_steps, add(for_steps, 0, "GV_STEPS="), asks)) >= MOST) {
    return finish(call(EXECVE, (long)path, (long)arguments, (long)variables, 0, 0));
  }
  all[to++] = for_steps;
  all[to++] = preload;
  all[to] = 0;
  return finish(call(EXECVE, (long)path, (long)arguments, (long)all, 0, 0));
}

ALSO(gv_next_open, open);
ALSO(gv_next_unlink, unlink);
ALSO(gv_next_rmdir, rmdir);
ALSO(gv_next_mkdir, mkdir);
ALSO(gv_next_symlink, symlink);
ALSO(gv_next_rename, rename);
ALSO(gv_next_execve, execve);

#include "git-steps-watch.h"
