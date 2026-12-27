/*
 * Loaded into Bun, and into the shells of a command, where Landlock alone decides what the command may see (`bun-lists.ts`).
 * Landlock knows folders and no names, so a folder with something closed in it, such as the home folder, can't be listed.
 * But Bun lists every folder on the way to a file, from the top one on, and goes by nothing else: it finds no packages when it
 * may not, and runs no script. So when the system refuses to list a folder, this opens another one in its place, in which
 * each name of the real one is a link to what has that name there. For what is behind the links, the system decides as ever.
 *
 * In the environment, GV_BUN names a folder. In it, `lists` leads to those folders, `way` has the ones for a closed folder
 * that a project lies in, and `bin` and `node` have scripts that start Bun with this library. GV_BUN and this library are
 * taken out of the environment before the program itself starts. A Bun, a shell and what starts the program in its arguments
 * get them again. For everything else, those scripts come first on PATH.
 *
 * Where there is no Node, Bun makes a folder in /tmp in which it is the `node` itself, and puts that on the PATH of its
 * scripts. A command can make nothing in /tmp here, so it lies in the command's own folder for temporary files instead.
 */
#include "preloaded.h"

enum { MISSING = 2, IS_THERE = 17, MOST_PATH = 1 << 17 };

extern int execvpe(const char *file, char *const arguments[], char *const variables[]) __attribute__((weak));

/* That folder, and the one for temporary files. */
static const char *place, *temporary;
/* Whether the `node` of this Bun lies in the second one. */
static int is_moved;

static const char *value_of(char *const variables[], const char *start) {
  const char *value = 0;
  for (; variables && *variables && !value; variables++) value = after(*variables, start);
  return value;
}

__attribute__((constructor)) static void begin(int unused, char **unused_too, char **given) {
  (void)unused;
  (void)unused_too;
  take_out(given, "GV_BUN=", &place);
  temporary = value_of(environ ? environ : given, "TMPDIR=");
}

/* `<lists>/d/home/d/me/l` is the one for `/home/me`: so none of the names is that of another list. */
static size add_list(char *to, const char *folder) {
  size at = add(to, add(to, 0, place), "/lists");
  while (*folder == '/' && folder[1]) {
    at = add(to, at, "/d/");
    for (folder++; *folder && *folder != '/' && at < MOST; folder++) to[at++] = *folder;
  }
  return end(to, add(to, at, "/l"));
}

static int open_at(int from, const char *path, int flags, unsigned mode) {
  long result = call(OPENAT, from, (long)path, flags, mode, 0);
  if (result != -NO_ACCESS || !(flags & ONLY_FOLDER) || !place) return finish(result);
  char real[MOST], list[MOST];
  /* The way to a folder is open to everyone. */
  long fd = call(OPENAT, from, (long)path, flags | ONLY_PLACE | NOT_FOR_OTHERS, 0, 0);
  if (fd < 0) return finish(result);
  end(list, add_number(list, add(list, 0, "/proc/self/fd/"), fd));
  long length = call(READLINKAT, HERE, (long)list, (long)real, MOST - 1, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (length <= 0) return finish(result);
  real[length] = 0;
  fd = add_list(list, real) < MOST ? call(OPENAT, HERE, (long)list, flags, 0, 0) : -1;
  if (fd < 0 && end(list, add(list, add(list, add(list, 0, place), "/way"), real)) < MOST) fd = call(OPENAT, HERE, (long)list, flags, 0, 0);
  return finish(fd < 0 ? result : fd);
}

SHOWN int openat(int from, const char *path, int flags, unsigned mode) { return open_at(from, path, flags, mode); }
SHOWN int openat64(int from, const char *path, int flags, unsigned mode) { return open_at(from, path, flags, mode); }

/* What follows `/tmp` in a path or a PATH that begins with that folder of Bun's. */
static const char *after_tmp(const char *text) { return text && after((char *)text, "/tmp/bun-node-") ? text + 4 : 0; }

/* The other place for a path in it, if the first one couldn't be made. */
static int is_elsewhere(long result, const char *path, char *to) {
  const char *rest = after_tmp(path);
  return (result == -NO_ACCESS || result == -MISSING) && rest && place && temporary && end(to, add(to, add(to, 0, temporary), rest)) < MOST;
}

/* What is there from before is told as new: a Bun that is told so looks at the first place to see whose it is. */
static int moved(long first, long second) {
  if (second != 0 && second != -IS_THERE) return finish(first);
  is_moved = 1;
  return 0;
}

SHOWN int mkdir(const char *path, unsigned mode) {
  char other[MOST];
  long result = call(MKDIRAT, HERE, (long)path, mode, 0, 0);
  return is_elsewhere(result, path, other) ? moved(result, call(MKDIRAT, HERE, (long)other, mode, 0, 0)) : finish(result);
}

SHOWN int symlink(const char *to, const char *path) {
  char other[MOST], old[MOST];
  long result = call(SYMLINKAT, (long)to, HERE, (long)path, 0, 0);
  if (!is_elsewhere(result, path, other)) return finish(result);
  long length = call(READLINKAT, HERE, (long)other, (long)old, MOST - 1, 0);
  if (length > 0) {
    old[length] = 0;
    char *rest = after(old, to);
    /* A Bun that has been moved. */
    if (!rest || *rest) call(UNLINKAT, HERE, (long)other, 0, 0, 0);
  }
  return moved(result, call(SYMLINKAT, (long)to, HERE, (long)other, 0, 0));
}

static char *name_of(const char *path) {
  const char *name = path;
  for (const char *at = path; *at; at++) if (*at == '/') name = at + 1;
  return (char *)name;
}

static int contains(const char *text, const char *part) {
  for (; *text; text++) if (after((char *)text, part)) return 1;
  return 0;
}

/* `names` has a space before and after each one. */
static int is_one_of(const char *name, const char *names) {
  for (; *names; names++) {
    const char *at = names + 1, *letter = name;
    if (*names != ' ') continue;
    for (; *letter && *at == *letter; at++) letter++;
    if (*letter == 0 && *at == ' ' && letter != name) return 1;
  }
  return 0;
}

/* SHELL: starts everything by `execve`, so nothing has to come first on its PATH. */
enum kind { OTHER, STARTS_ANOTHER, SHELL, BUN };

static enum kind kind_of(char *name) {
  char *rest = after(name, "bun");
  if (rest && (!*rest || *rest == '-' || (*rest == 'x' && !rest[1]))) return BUN;
  if (is_one_of(name, " sh bash dash zsh ash ")) return SHELL;
  return is_one_of(name, " env find flock ionice ksh mksh nice nohup setsid stdbuf time timeout xargs ") ? STARTS_ANOTHER : OTHER;
}

/* Of a script, that of the program in its first line. */
static enum kind kind_at(const char *path) {
  if (contains(path, "/bun-node-")) return BUN;
  enum kind kind = kind_of(name_of(path));
  if (kind != OTHER) return kind;
  char line[256];
  long fd = call(OPENAT, HERE, (long)path, NO_WAIT | NOT_FOR_OTHERS, 0, 0);
  if (fd < 0) return OTHER;
  long length = call(READ, fd, (long)line, sizeof line - 1, 0, 0);
  call(CLOSE, fd, 0, 0, 0, 0);
  if (length < 3 || line[0] != '#' || line[1] != '!') return OTHER;
  long from = 2, to;
  while (from < length && line[from] == ' ') from++;
  for (to = from; to < length && line[to] != ' ' && line[to] != '\t' && line[to] != '\n'; to++);
  line[to] = 0;
  return kind_of(name_of(line + from));
}

/* The first program with this name on a PATH, past the scripts that start Bun: also those of a GoodVibes that this one runs in. */
static int is_on(const char *all, const char *name, char *to) {
  while (all && *all) {
    size at = 0;
    for (; *all && *all != ':'; all++) if (at < MOST) to[at++] = *all;
    if (*all) all++;
    if (!at) at = add(to, 0, ".");
    if (end(to, add(to, add(to, at, "/"), name)) >= MOST || contains(to, "/goodvibes-bun-")) continue;
    if (call(FACCESSAT, HERE, (long)to, 1, 0, 0) == 0) return 1;
  }
  return 0;
}

/* `file` is what it was called, if it was looked for on PATH. */
static int start(const char *path, const char *file, char *const arguments[], char *const variables[]) {
  char found[MOST], preload[MOST], for_place[MOST], first[MOST];
  const char *before = 0, *search = 0, *script = 0;
  size n = 0, length = 0;
  int is_seen_to = !place || !own || !variables, is_as_bun = 0;
  for (; !is_seen_to && variables[n]; n++) {
    const char *value;
    if ((value = after(variables[n], "LD_PRELOAD="))) before = value;
    else if ((value = after(variables[n], "PATH="))) search = value;
    else if (after(variables[n], "BUN_BE_BUN=")) is_as_bun = 1;
    /* One of the scripts has done it. */
    else if (after(variables[n], "GV_BUN=")) is_seen_to = 1;
  }
  if (is_seen_to) return finish(call(EXECVE, (long)path, (long)arguments, (long)variables, 0, 0));
  if (contains(path, "/goodvibes-bun-") && is_on(search, name_of(path), found)) path = found;
  enum kind kind = is_as_bun ? BUN : kind_at(path);
  const char *rest = is_moved ? after_tmp(search) : 0;
  if (search && kind < SHELL) {
    int has_node = contains(search, "/bun-node-");
    char *others = after((char *)search, place);
    script = has_node ? "/node:" : "/bin:";
    /* None comes first where there is no Bun. */
    if ((others && after(others, script)) || !(has_node || is_on(search, "bun", preload))) script = 0;
  }
  if (rest) search = rest;
  while ((rest || script) && search[length]) length++;
  if (length > MOST_PATH) rest = script = 0;
  char searched[rest || script ? length + sizeof first : 1];
  const char *all[n + 3];
  if (kind != OTHER) {
    size at = add(preload, 0, "LD_PRELOAD=");
    if (before && *before) at = add(preload, add(preload, at, before), ":");
    if (end(preload, add(preload, at, own)) >= MOST || end(for_place, add(for_place, add(for_place, 0, "GV_BUN="), place)) >= MOST) kind = OTHER;
  }
  if (rest || script) {
    size at = add(first, 0, "PATH=");
    if (script) at = add(first, add(first, at, place), script);
    if (script && script[1] == 'n') at = add(first, add(first, at, place), "/bin:");
    if (rest) at = add(first, at, temporary);
    if (at >= MOST) rest = script = 0;
    else {
      for (size i = 0; i < at; i++) searched[i] = first[i];
      for (size i = 0; i <= length; i++) searched[at + i] = search[i];
    }
  }
  size to = 0;
  for (size i = 0; i < n; i++) {
    if (kind == OTHER || !after(variables[i], "LD_PRELOAD=")) all[to++] = (rest || script) && after(variables[i], "PATH=") ? searched : variables[i];
  }
  if (kind != OTHER) {
    all[to++] = for_place;
    all[to++] = preload;
  }
  all[to] = 0;
  long result = call(EXECVE, (long)path, (long)arguments, (long)all, 0, 0);
  /* It goes on to the next one, or takes it for the script of a shell. */
  return file && execvpe ? execvpe(file, arguments, (char *const *)all) : finish(result);
}

SHOWN int execve(const char *path, char *const arguments[], char *const variables[]) { return start(path, 0, arguments, variables); }

SHOWN int execvp(const char *file, char *const arguments[]) {
  char path[MOST];
  if (contains(file, "/")) return start(file, file, arguments, environ);
  const char *search = value_of(environ, "PATH=");
  if (is_on(search ? search : "/bin:/usr/bin", file, path)) return start(path, file, arguments, environ);
  return execvpe ? execvpe(file, arguments, environ) : finish(-MISSING);
}
