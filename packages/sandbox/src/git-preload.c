/*
 * Loaded into all programs of a command that has a `git` of its own (`git-preload.ts`), in every sandbox but Landlock alone, where
 * `beside-closed.c` does the same: a Git that a program calls by its full path goes through that one as well. What it does stands
 * in `starting.h`, and GV_CALLED_GIT has what that goes by.
 */
#define IN_VARIABLE "GV_CALLED_GIT="
#include "preloaded.h"
#include "starting.h"

static int is_made_startable(const char *path) {
  (void)path;
  return 0;
}

static int is_to_be_seen(const char *path) {
  (void)path;
  return 0;
}

__attribute__((constructor)) static void begin(int unused, char **arguments, char **given) {
  (void)unused;
  char **variables = environ ? environ : given;
  if (read_said(variables)) begin_git(arguments, variables);
}
