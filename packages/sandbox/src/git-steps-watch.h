/*
 * The second half of `git-steps.c`, for a Git without shared libraries, which doesn't load any, and for one that makes its calls
 * by other names. `git-steps.so <git> <arguments>` becomes that Git, and a second process sees its calls and those of the Gits it
 * starts (`watching.h`). Everything else that Git starts goes on without being seen. None of these Gits goes on without the
 * second process.
 *
 * Where nobody may see the calls of another program, the Git starts with the variables it was given. Without a Git, the
 * program only says whether it may: it ends with 0 then.
 */
#define WATCHER "for-git-steps"
#define END_WITH_IT 1
#define IS_APART 0
#include "watching.h"

enum kind { NOTHING, OPENS, MAKES_FOLDER, REMOVES, REMOVES_FOLDER, LINKS, RENAMES };

/* What a call does, as the questions have it. */
struct change {
  enum kind kind;
  int at, to_at;
  size path, to;
  unsigned flags, mode;
};

static struct change change_to(enum kind kind, size at, size path, size flags, size mode) {
  struct change change = { kind, (int)at, 0, path, 0, (unsigned)flags, (unsigned)mode };
  return change;
}

static struct change opening(size at, size path, size flags, size mode) {
  return change_to(flags & (MAKE | ONLY_WRITE | BOTH) ? OPENS : NOTHING, at, path, flags, mode);
}

/* The two paths of a link or of a new name. */
static struct change with_two(enum kind kind, size at, size path, size to_at, size to) {
  struct change change = change_to(kind, at, path, 0, 0);
  change.to_at = (int)to_at;
  change.to = to;
  return change;
}

static struct change change_of(const struct step *step) {
  const size here = (size)HERE, *given = step->given;
  size how[3] = { 0, 0, 1 };
  switch (step->number) {
    case OPEN: return opening(here, given[0], given[1], given[2]);
    case CREAT: return opening(here, given[0], MAKE | ONLY_WRITE | 01000, given[1]);
    case OPENAT: return opening(given[0], given[1], given[2], given[3]);
    case OPENAT2:
      for (int i = 0; i < 3; i++) if (!word_at(step->who, given[2] + (size)i * 8, &how[i])) how[2] = 1;
      return opening(given[0], given[1], how[2] ? 0 : how[0], how[1]);
    case MKDIR: return change_to(MAKES_FOLDER, here, given[0], 0, given[1]);
    case MKDIRAT: return change_to(MAKES_FOLDER, given[0], given[1], 0, given[2]);
    case UNLINK: return change_to(REMOVES, here, given[0], 0, 0);
    case RMDIR: return change_to(REMOVES_FOLDER, here, given[0], 0, 0);
    case UNLINKAT: return change_to(given[2] & A_FOLDER ? REMOVES_FOLDER : REMOVES, given[0], given[1], 0, 0);
    case SYMLINK: return with_two(LINKS, here, given[0], here, given[1]);
    case SYMLINKAT: return with_two(LINKS, here, given[0], given[1], given[2]);
    case RENAME: return with_two(RENAMES, here, given[0], here, given[1]);
    case RENAMEAT: return with_two(RENAMES, given[0], given[1], given[2], given[3]);
    case RENAMEAT2: return with_two(given[4] ? NOTHING : RENAMES, given[0], given[1], given[2], given[3]);
    default: return change_to(NOTHING, 0, 0, 0, 0);
  }
}

static int is_followed(struct step *step) { return change_of(step).kind != NOTHING; }

/* After a call, has the other program open this path, and gives it what the system says to that as the answer to the first one. */
static void have_opened(long who, const char *path, unsigned flags, size stack) {
  size words[WORDS];
  struct held_up one;
  if (!hold_up(&one, who, stack)) return;
  for (size i = 0; i < WORDS; i++) {
    words[i] = 0;
    for (size j = 0; j < 8 && *path; j++) words[i] |= (size)(unsigned char)*path++ << (j * 8);
  }
  put_words(&one, words);
  let_on(&one, make_call(&one, OPENAT, (size)HERE, stack, flags, 0));
}

static void help_with(const struct step *step, long result, size stack) {
  static const char what[] = "file\0\0\0\0folder\0\0unlink\0\0rmdir\0\0\0link\0\0\0\0rename\0";
  if (!is_refused(result) && result != -OTHER_DRIVE) return;
  struct change change = change_of(step);
  char first[MOST], second[MOST];
  const char *name = what + (change.kind - OPENS) * 8;
  long who = step->who;
  unsigned number = next();
  int has_two = change.kind == LINKS || change.kind == RENAMES;
  if (change.kind == NOTHING || (result == -OTHER_DRIVE && change.kind != RENAMES)) return;
  if (change.kind == LINKS ? add_text_of(first, 0, who, change.path) >= MOST : !path_of(first, who, change.at, change.path)) return;
  if (has_two && !path_of(second, who, change.to_at, change.to)) return;
  if (change.kind == OPENS && !(change.flags & MAKE)) name = "there";
  else if (change.kind == OPENS && (change.flags & IF_NEW)) name = "new";
  take_mask_of(who);
  long answer = ask(name, number, change.mode, first, change.kind == LINKS, has_two ? second : 0);
  if (answer == NO) return;
  if (answer || change.kind != OPENS) return answer_with(who, answer);
  /* It opens the file that is open here. So the second name can go before it looks at the file. */
  end(first, add_place(first, number, ".new"));
  long fd = call(OPENAT, HERE, (long)first, ONLY_PLACE | NOT_FOR_OTHERS, 0, 0);
  take_second_name(first);
  if (fd < 0) return;
  end(second, add_number(second, add_process(second, call(GETPID, 0, 0, 0, 0, 0), "/fd/"), (unsigned long)fd));
  have_opened(who, second, change.flags & ~(unsigned)(MAKE | IF_NEW | NO_LINK), stack);
  call(CLOSE, fd, 0, 0, 0, 0);
}

/*
 * Whether a program that has just started was called by a name of Git's. For a script that is the name of the script. A Git that
 * stays for others that come later, such as `git fsmonitor--daemon run`, changes no files and is left alone.
 */
static int is_still_seen(long who) {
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

static void run(char **given) {
  long count = (long)given[0];
  char **arguments = given + 2, **variables = given + count + 2;
  asks = value_of(variables, "GV_STEPS=");
  int is_seen = is_watched();
  if (count < 2) leave(!is_seen);
  if (is_seen) take_out_of(variables, "GV_STEPS=", &asks);
  /* What `starting.h` does for a Git that loads it, so that one that this Git starts is not taken for this one. */
  if (kind_of_program(arguments[0]) & WITHOUT_LIBRARIES) {
    char **to = variables;
    for (char **from = variables; *from; from++) if (!after(*from, "GV_STARTED=")) *to++ = *from;
    *to = 0;
  }
  could_not_start(arguments[0], call(EXECVE, (long)arguments[0], (long)arguments, (long)variables, 0, 0));
}
