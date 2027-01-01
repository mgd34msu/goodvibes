/**
 * Git runs in a sandbox, but not everything that it starts can run in there with it: the filters of the person fetch files
 * from other computers, a filter of the repository, a hook and a program that joins two versions of a file have a sandbox of
 * their own. So Git starts a small script instead that asks for the program by its name and hands on what goes in and out.
 * Outside, a shell waits for that and starts the program. It starts no others than those that were written down for it, in
 * folders that Git can't reach, and takes what comes from the sandbox as text only.
 *
 * All that goes in or out goes through pipes that are made outside. In the sandbox they can be written to, but nothing can be
 * made there or put in their place: the shell opens them by their names.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { becomePerson, secretsOf, type AsPerson } from './git-host-run.ts';
import { asHandedOn, inShort } from './git-config-overflow.ts';
import { makePipe } from './folder-handle.ts';
import { HELPER } from './mount-helper.ts';
import { quote } from './shell.ts';

/** The variable that tells the script where the folder is. */
export const RELAY_FOLDER = 'GOODVIBES_RELAY';
const FOLDER = RELAY_FOLDER;

/**
 * For the settings of Git, in place of a program: a filter of the person (`p…`), one from the settings of the computer (`s…`), or
 * one of the repository (`f…`). A hook is called by its name (`h…`), and Git LFS calls programs of the person (`t…`). What the shell
 * outside starts for a filter of the person that runs in the sandbox is in the file `in-p…`, see `LfsSandbox`. Git starts it with a shell
 * of its own, and that has to go: `dash` would stay, with the end open by which Git hears that the filter has ended.
 */
export const relayed = (name: string, isProcess = false): string => `exec /bin/sh "$${FOLDER}/ask" ${name}${isProcess ? '' : ' %f'}`;
const ASKED = /exec \/bin\/sh "\$GOODVIBES_RELAY\/ask" ([fs]\d+)( %f)?/;
/** What Git finds in place of a hook. */
export const relayedHook = (name: string): string => `#!/bin/sh\nexec /bin/sh "$${FOLDER}/ask" h${name} "$@"\n`;
/** The same in place of a program of the person that joins two versions of a file (`m…`). An older Git leaves the last ones as they are. */
export const relayedMerge = (name: string): string => `/bin/sh "$${FOLDER}/ask" ${name} %O %A %B %L x%P x%S x%X x%Y`;

const CONTENTS = 'c';
/** What a script in the sandbox starts to get contents from a server, whose name it puts behind it. */
export const askForContents = `/bin/sh "$${FOLDER}/ask" ${CONTENTS}`;

const SIGN_IN = 'k';
/** What Git starts in place of a program that signs in. */
export const askForSignIn = `/bin/sh "$${FOLDER}/ask" ${SIGN_IN}`;

/** The script that is started outside for a filter, which gets the name of the file as its first argument. */
export const relayProgram = (command: string, isProcess = false): string =>
  // Git puts the quoted name of the file where %f stands.
  `${isProcess ? command : command.replace(/%([%f])/g, (_all, c: string) => (c === 'f' ? '"$1"' : '%'))}\n`;

/** What Git says when a filter of the person fails: it names the command that they have set, not the script that asks for it. */
export const withOwnPrograms = (said: string, own: string): string =>
  said.replace(/exec \/bin\/sh "\$GOODVIBES_RELAY\/ask" (p\d+)(?: %f)?/g, (all, name: string) => {
    try {
      return readFileSync(join(own, name), 'utf8').trimEnd().replaceAll('"$1"', '%f');
    } catch {
      return all;
    }
  });

/** What the safety flags and the environment of our Git runs would otherwise hand down to those of a program in a sandbox of its own. */
export const NOT_HANDED_DOWN = 'GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_NOSYSTEM GIT_ALLOW_PROTOCOL GIT_NO_LAZY_FETCH GIT_ASKPASS GIT_PAGER GIT_COMMITTER_DATE LANGUAGE';

/** What the names of the pipes for the programs that join files begin with. */
const JOINS = 'joins/file';

/** What Git tells the programs that it starts, apart from what is known outside, and what it tells only a hook. */
const TOLD = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_PREFIX'];
const TOLD_HOOKS = ['GIT_INDEX_FILE', 'GIT_EDITOR', 'GIT_REFLOG_ACTION', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE'];

/** Reads what is told below `$gv_call`: it sets the variables, and the arguments of the program become those of the shell. */
const hearing = (more = ''): string => `set --
exec 5<"$gv_call.told"
while IFS= read -r gv_line <&5; do
  gv_name=\${gv_line%%=*} gv_value=\${gv_line#*=}
  case $gv_value in *\\\\*) gv_value=$(printf '%b' "$gv_value") ;; esac
  gv_value=\${gv_value%x}
  case $gv_name in
    '') set -- "$@" "$gv_value" ;;
    ${TOLD.join(' | ')}) export "$gv_name=$gv_value" ;;
    ${more}
  esac
done
exec 5<&-`;
export const HEAR = hearing();

/**
 * What Git starts. For each call there are pipes with a number of its own, and one program after the other takes a number out of
 * the pipe `free`. What is told is a line for each, with an "x" at its end that is taken away again: a shell loses the line ends at
 * the end of a text. The programs that join files all have the same pipes, for Git starts one after the other, and there is one for
 * each version of a file. What comes back begins with a line that says that the program has run: without it, Git learns that it has
 * failed.
 */
const ASK = `export LC_ALL=C
name=$1
shift
end='
'
tell() {
  case $2 in
    *\\\\* | *"$end"*)
      printf '%s=' "$1"
      printf '%sx' "$2" | sed 's/\\\\/\\\\\\\\/g; $!s/$/\\\\n/' | tr -d '\\n'
      echo
      ;;
    *) printf '%s=%sx\\n' "$1" "$2" ;;
  esac
}
more= base= ours= theirs= in= out=
case $name in
  h*) more='${TOLD_HOOKS.join(' ')}' ;;
  m*)
    base=$1 ours=$2 theirs=$3
    shift 3
    set -- "$name" "$@"
    ;;
esac
if [ "$ours" ]; then
  call=- pipes=$${FOLDER}/${JOINS}
else
  call=$(dd bs=16 count=1 2>/dev/null < "$${FOLDER}/pipes/free")
  [ "$call" ] || exit 129
  pipes=$${FOLDER}/pipes/$call
fi
# The shell outside may be waiting for the other end of one of them.
trap 'kill $in $out 2>/dev/null; exec 6<>"$pipes.told" 7<>"$pipes.in" 8<>"$pipes.out" 9<>"$pipes.end"; exit 143' HUP INT TERM
echo "$call $name" > "$${FOLDER}/pipes/calls"
{
  for one in ${TOLD.join(' ')} $more; do
    eval "[ -z \\"\\\${$one+x}\\" ] || tell $one \\"\\\${$one-}\\""
  done
  for one; do tell '' "$one"; done
} > "$pipes.told"
if [ "$ours" ]; then
  exec </dev/null
  # They lie in the project. Once they are on their way, nothing is left there, also when all of this is killed.
  (
    sent=0
    cat "$base" > "$pipes.in" || sent=1
    cat "$ours" > "$pipes.ours" || sent=1
    cat "$theirs" > "$pipes.theirs" || sent=1
    rm -f "$base" "$ours" "$theirs"
    exit "$sent"
  ) &
  in=$!
  # The result goes into a new file, for a command can have put a link in its place.
  { read -r ran && wait "$in" && set -C && cat > "$ours" || ran=; } < "$pipes.out"
else
  exec 3<&0 </dev/null
  cat <&3 > "$pipes.in" 3<&- &
  in=$!
  exec 3<&-
  # Git ends a filter that says something it doesn't understand, and waits for that. A shell hears it only while it waits itself.
  cat "$pipes.out" &
  out=$!
  case $#$name in
    0[fps]*)
      # One that Git keeps for all files. Git hears that it has ended from the end of what it says. When Git needs it no more, it closes
      # both ends and waits for it, but not for what it has left running with the same outputs.
      exec >/dev/null
      wait "$in" && kill "$out" 2>/dev/null
      ;;
  esac
  wait "$out"
  ran=1
fi
# To its end, for the next file goes through the same pipes. When Git has ended, nobody says anything any more.
{ read -r code && ! read -r more; } 2>/dev/null < "$pipes.end"
kill "$in" 2>/dev/null
[ "$code" ] || code=129
[ "$ran" ] || [ "$code" -gt 128 ] || code=129
[ -z "$ours" ] || [ "$code" -le 128 ] || rm -f "$base" "$ours" "$theirs"
exit "$code"
`;

/** So many shells stand between the one with `heard` in it and the program. */
export const SHELLS_AROUND_HEARD = 2;
/**
 * For a shell: runs `program`, hands on to the place `into` all it says, and becomes its exit code, which goes through the file `code`.
 * Without it, the program was killed together with the shells around it. What says something gets a pipe that has no path, unlike a file
 * or a pipe with a name: in every sandbox a program can open what has none as `/dev/stdout` or `/dev/stderr`. What it leaves running may
 * go on writing into that, for days. So the shell writes a mark behind the program and nobody waits for more, but somebody has to read
 * it, or the next thing it says would end it. Whoever reads isn't below the shell, and any signal is for the program: what that says
 * last is still heard.
 */
export function heard(program: string, { into, code }: { readonly into: string; readonly code: string }): string {
  const endMark = randomUUID();
  return `$({
trap : HUP INT QUIT TERM
{
trap : HUP INT QUIT TERM
${program} </dev/null 2>&1
echo "$?" > ${code}
echo ${endMark}
} | (
exec 3<&0
{
trap '' HUP INT QUIT TERM
LC_ALL=C sed -n -e '/${endMark}$/{' -e 's///' -e '/./p' -e q -e '}' -e p <&3 ${into} 2>/dev/null
cat ${code} 2>/dev/null
cd /
exec cat <&3 3<&- >/dev/null 2>&1
} &
)
})`;
}

/**
 * Runs a filter with pipes that have no path for what goes in and out, in place of those with a name, see `heard`. And a program
 * that opens `/dev/stdin` would wait for ever at a pipe with a name into which all is written already. The two that hand it on end by
 * themselves, once nobody writes or reads any more, and nobody waits for them.
 */
const RUN_FILTER = `exec 3<&0 4>&1
    gv_code=$({
      (cat <&3 3<&- 4>&- 5>&- &) | {
        /bin/sh "$gv_file" "$@" 3<&- 4>&- 5>&-
        echo "$?" >&5
      } | (exec 6<&0; cat <&6 >&4 3<&- 4>&- 5>&- 6<&- &)
    } 5>&1)
    exit "\${gv_code:-137}"`;

/**
 * What a shell is that stands around Git. Git hands its outputs on to filters, hooks and programs that join files, and those to what they
 * leave running, such as a server: it can keep them open for days after the end of Git. So once all is said, the shell writes a mark behind
 * it, and nobody has to wait for the end of the outputs, see `readPieces`.
 */
export interface StartAround {
  /** Goes before the command. */
  readonly start: readonly string[];
  readonly endMark: string;
}

const SAY_END = 'printf %s "$gv_mark"; printf %s "$gv_mark" >&2';

/**
 * Runs Git and waits for its calls. Two sets of pipes are ready from the start, and there is a new one for each that is taken: a
 * number that wasn't given out, or a second time, starts nothing. A hook runs in the foreground, for a shell lets a program that it
 * starts in the background pass over Ctrl+C, and that is how a hook is ended. While a hook runs, Git calls nothing else. For the
 * programs that join files, only their sandbox is started here, when Git asks for the first one. The two sandboxes have some pipes in
 * common then, and nothing else.
 *
 * What runs outside of any sandbox gets the Git folder and the folder with the files from GoodVibes, and in place of the settings
 * of the repository those in the folder `common`, see `makeCommonFolder`. It starts in the folder with the files: that is gone
 * into once, and then looked at whether it is the right one, so it stays the same whatever is at its path later. A program goes by
 * the paths itself, so it isn't started any more once something else is there. Passwords in the environment are only for what runs
 * for the person.
 */
const RELAY = `gv_pipes=$1 gv_own=$2 gv_filters=$3 gv_hooks=$4 gv_contents=$5 gv_programs=$6 gv_git_dir=$7 gv_common=$8 gv_top=$9 gv_joins=\${10} gv_fetches= gv_joiner=
gv_sign_in=\${11} gv_secrets=\${12} gv_mark=\${13} gv_signs_in= gv_inside= gv_outside=
shift 13
gv_had_all=\${LC_ALL+x} gv_all=\${LC_ALL-}
exec 3<>"$gv_pipes/calls" 4<"$gv_pipes/calls" 5<&0 6<>"$gv_pipes/free"
trap : HUP INT QUIT TERM
gv_hide() {
  [ -z "$gv_secrets" ] || unset $gv_secrets
}
(
  trap : HUP INT QUIT TERM
  gv_hide
  "$@" <&5 3>&- 5<&-
  gv_code=$?
  exit "$gv_code"
) 4<&- 6>&- &
gv_git=$!
echo "$gv_git" > "$gv_filters/git"
exec 3>&- 5<&- </dev/null
LC_ALL=C
gv_is_there=1
if [ "$gv_top" ]; then
  { cd -P -- "$gv_top" && [ "$PWD" = "$gv_top" ]; } 2>/dev/null || gv_is_there=
fi
gv_next=${1e14}
gv_free=' '
gv_offer() {
  gv_next=$((gv_next + 1))
  gv_free="$gv_free$gv_next "
  echo "$gv_next" >&6
}
gv_offer
gv_offer
# What all programs find.
gv_ready() {
  unset GIT_CONFIG_GLOBAL ${FOLDER}
  GIT_CONFIG_PARAMETERS=$(cat "$gv_filters/settings")
  export PATH="$gv_programs\${PATH:+:$PATH}" GIT_CONFIG_PARAMETERS GIT_NO_LAZY_FETCH=1
  if [ "$gv_had_all" ]; then LC_ALL=$gv_all; else unset LC_ALL; fi
}
# Whoever waits for the other end of one of these pipes goes on, and whoever comes later finds nothing and gives up.
gv_let_go() {
  [ -p "$1.end" ] || return 0
  exec 6<>"$1.told" 7<>"$1.in" 8<>"$1.out" 9<>"$1.end"
  [ ! -p "$1.ours" ] || exec 3<>"$1.ours" 5<>"$1.theirs"
  rm -f "$1.told" "$1.in" "$1.ours" "$1.theirs" "$1.out" "$1.end"
}
gv_below() {
  cat "/proc/$1/task/"*/children 2>/dev/null || pgrep -P "$1"
}
# Ends all that is below a process.
gv_end_below() {
  gv_all= gv_helpers=
  set -- $(gv_below "$1")
  while [ "$#" -gt 0 ]; do
    # So that none of them starts another one meanwhile.
    kill -STOP "$@" 2>/dev/null
    gv_level=
    for gv_each; do
      # A helper of the sandbox puts things in order and ends by itself.
      if grep -qa '${HELPER.replace('G', '[G]')}' "/proc/$gv_each/cmdline" 2>/dev/null; then
        gv_helpers="$gv_helpers $gv_each"
      else
        gv_all="$gv_all $gv_each"
      fi
      gv_level="$gv_level $(gv_below "$gv_each")"
    done
    set -- $gv_level
  done
  [ -z "$gv_all" ] || kill -9 $gv_all 2>/dev/null
  [ -z "$gv_helpers" ] || kill -CONT $gv_helpers 2>/dev/null
}
# Tells all that is below a process to end.
gv_tell_below() {
  gv_all=
  set -- $(gv_below "$1")
  while [ "$#" -gt 0 ]; do
    gv_all="$gv_all $*" gv_level=
    for gv_each; do gv_level="$gv_level $(gv_below "$gv_each")"; done
    set -- $gv_level
  done
  [ -z "$gv_all" ] || kill $gv_all 2>/dev/null
}
# The sandbox for the programs that join files, in the background. It can also end before its time, or not begin. This shell passes over
# a signal, so that what is below it is still found.
gv_join() {
  trap : HUP INT QUIT TERM
  exec 4<&- 6>&-
  (
    unset GIT_INDEX_FILE
    gv_hide
    gv_ready
    exec /bin/sh "$gv_filters/join"
  )
  gv_let_go "$gv_joins"
}
gv_run() (
  gv_call=$gv_pipes/$1 gv_file=$2 gv_kind=$3
  exec 4<&- 6>&-
  (
    [ "$gv_kind" = hook ] || unset GIT_INDEX_FILE
    ${hearing(`${TOLD_HOOKS.join(' | ')}) [ "$gv_kind" != hook ] || export "$gv_name=$gv_value" ;;`)}
    exec <"$gv_call.in" >"$gv_call.out"
    gv_ready
    case $gv_kind in
      outside)
        if [ -z "$gv_is_there" ] || ! [ "$gv_top" -ef . ]; then
          echo "\\"$gv_top\\" leads somewhere else by now: there is a link in its way that was not there before" >&2
          exit 1
        fi
        if [ -e "$gv_filters/person" ]; then
          . "$gv_filters/person"
          GIT_CONFIG_PARAMETERS=$(cat "$gv_filters/settings-person")
          export GIT_CONFIG_PARAMETERS GIT_NO_LAZY_FETCH=1
        fi
        export GIT_DIR="$gv_git_dir" GIT_COMMON_DIR="$gv_common" GIT_WORK_TREE="$gv_top"
        ;;
      hook | filter) gv_hide ;;
    esac
    case $gv_kind in outside | filter) ;; *) exec /bin/sh "$gv_file" "$@" ;; esac
    ${RUN_FILTER}
  )
  gv_code=$?
  # If Git has been killed, nobody reads this. The shell that Git runs in goes on for a hook only after it.
  case $gv_kind in
    hook) { echo "$gv_code" > "$gv_call.end"; rm -f "$gv_call.told" "$gv_call.in" "$gv_call.out" "$gv_call.end"; } & ;;
    *)
      echo "$gv_code" > "$gv_call.end"
      rm -f "$gv_call.told" "$gv_call.in" "$gv_call.out" "$gv_call.end"
      ;;
  esac
)
gv_serve() {
  while read -r gv_call gv_name <&4; do
    case $gv_name in
      m*)
        if [ "$gv_joins" ] && [ -z "$gv_joiner" ]; then
          gv_join &
          gv_joiner=$!
        fi
        continue
        ;;
    esac
    case $gv_free in *" $gv_call "*) ;; *) continue ;; esac
    gv_free="\${gv_free%% $gv_call *} \${gv_free#* $gv_call }"
    # Beside the programs are other files.
    case $gv_name in
      h*[!a-z0-9-]* | [!h]*[!a-z0-9]*) gv_name= ;;
      h*) [ "$gv_hooks" ] || gv_name= ;;
      ${CONTENTS}) [ "$gv_contents" ] || gv_name= ;;
      ${SIGN_IN}) [ "$gv_sign_in" ] || gv_name= ;;
    esac
    case $gv_name in
      h*) gv_run "$gv_call" "$gv_hooks/\${gv_name#h}" hook ;;
      p[0-9]*)
        if [ -e "$gv_filters/in-$gv_name" ]; then
          gv_run "$gv_call" "$gv_filters/in-$gv_name" filter &
          gv_inside="$gv_inside $!"
        else
          gv_run "$gv_call" "\${gv_own:-$gv_filters}/$gv_name" outside &
          gv_outside="$gv_outside $!"
        fi
        ;;
      [st][0-9]*)
        gv_run "$gv_call" "$gv_filters/$gv_name" outside &
        gv_outside="$gv_outside $!"
        ;;
      ${CONTENTS})
        gv_run "$gv_call" "$gv_contents" contents &
        gv_fetches="$gv_fetches $!"
        ;;
      ${SIGN_IN})
        gv_run "$gv_call" "$gv_sign_in" sign-in &
        gv_signs_in=$!
        ;;
      f[0-9]*)
        gv_run "$gv_call" "$gv_filters/$gv_name" filter &
        gv_inside="$gv_inside $!"
        ;;
      *) gv_run "$gv_call" "$gv_filters/none" filter & ;;
    esac
    [ "$gv_next" ] || continue
    gv_new=$gv_pipes/$((gv_next + 1))
    if mkfifo "$gv_new.told" "$gv_new.in" "$gv_new.out" "$gv_new.end"; then
      gv_offer
    else
      # Whoever asks from now on finds nothing and gives up.
      gv_next=
      rm -f "$gv_pipes/free"
      exec 6>&-
    fi
  done
  wait "$gv_git"
}
gv_serve
gv_code=$?
# A signal ends both of them early.
while kill -0 "$gv_git" 2>/dev/null; do
  gv_serve
  gv_code=$?
done
# When Git was killed, what it has asked for waits for the other ends of the pipes, or is just about to ask.
[ "$gv_code" -le 128 ] || rm -f "$gv_pipes/calls" "$gv_pipes/free"
exec 6>&-
for gv_one in "$gv_pipes"/*.end; do
  gv_one=\${gv_one%.end}
  case $gv_free in *" \${gv_one##*/} "*) ;; *) gv_let_go "$gv_one" ;; esac
done
if [ "$gv_joins" ]; then
  # Nobody takes any more what a program that joins files is still working on. If its sandbox only begins now, it finds no pipes. When Git
  # has ended by itself, none of them is at work, and the shell in there ends without them. What they have left running goes on.
  [ -z "$gv_joiner" ] || [ "$gv_code" -le 128 ] || gv_end_below "$gv_joiner"
  gv_let_go "$gv_joins"
fi
exec 3<&- 5<&- 6<&- 7<&- 8<&- 9<&-
[ -z "$gv_joiner" ] || wait "$gv_joiner"
# Nor what a filter is still working on, which can be waiting for a server. A program of the person is told to end, as in a terminal.
if [ "$gv_code" -gt 128 ]; then
  for gv_one in $gv_outside; do gv_tell_below "$gv_one"; done
  for gv_one in $gv_inside; do gv_end_below "$gv_one"; done
  [ -z "$gv_inside" ] || wait $gv_inside
fi
# Nobody takes any more what is still being fetched. As long as that goes on, there is a folder with the number of the process.
if [ "$gv_fetches" ]; then
  echo > "\${gv_contents%/*}/over"
  for gv_one in "\${gv_contents%/*}"/[0-9]*; do
    [ ! -d "$gv_one" ] || kill "\${gv_one##*/}" 2>/dev/null
  done
  wait $gv_fetches
fi
# The same for a sign-in: the program for it may be waiting for something.
if [ "$gv_signs_in" ] && [ -e "\${gv_sign_in%/*}/asks" ]; then
  gv_end_below "$gv_signs_in"
fi
${SAY_END}
exit "$gv_code"
`;

/** Git goes on when GoodVibes is killed, also in a sandbox that ends with the process that has started it: that is this shell then. */
const STAY = `gv_mark=$1; shift; trap : HUP INT QUIT TERM; "$@"; gv_code=$?; ${SAY_END}; exit "$gv_code"`;
/** The same for files that are for nobody but their owner. */
const STAY_PRIVATE = `umask 077; ${STAY}`;

/** Folders with the programs, and what those need that run outside. */
export interface RelayPlaces {
  /** The filters of the person. */
  readonly own?: string | undefined;
  /** Those of the repository and of the computer, and the programs that join files. It is only for this run of Git. */
  readonly filters: string;
  readonly hooks?: string | undefined;
  /** The script itself that fetches what is missing in a partial clone, see `prepareContents`. */
  readonly contents?: string | undefined;
  /** The one that looks for a sign-in, see `prepareSignIn`. */
  readonly signIn?: string | undefined;
  /** What runs outside of any sandbox for the person, a filter among it, runs as it would in a terminal: in a folder that they trust. */
  readonly person?: AsPerson | undefined;
  /** The folder with the files, by its real path. */
  readonly worktree?: string | undefined;
  readonly gitDir?: string | undefined;
  /** What stands in for the Git folder that all worktrees share, see `makeCommonFolder`. */
  readonly common?: string | undefined;
  /** There are programs that join files. The caller puts what starts their sandbox into the file `join` in `filters`, see `mergeScript`. */
  readonly joinsFiles?: boolean | undefined;
}

export interface GitRelay extends StartAround {
  /** Git reaches this folder in its sandbox, but can't change it. */
  readonly folder: string;
  /** Folders in it: Git writes to what is in there. */
  readonly pipes: readonly string[];
  /** One of them is for the programs that join files, too: where it is, and what the names of the pipes in there begin with. */
  readonly joins?: { readonly joins: string; readonly call: string } | undefined;
  readonly env: Readonly<Record<string, string>>;
  /** What has to be in the environment of `start` as well. Git doesn't get it. */
  readonly secrets: Readonly<Record<string, string>>;
  /** Once it runs, this file has the number of the process that Git is below. What it has asked for is beside that one. */
  readonly number: string;
}

/** The folder with the parts of Git, which it puts before all others for what it starts: a hook can have `. git-sh-setup`. */
let ownPrograms: string | undefined;
export const programsOfGit = (): string =>
  (ownPrograms ??= new TextDecoder().decode(runBackendSyncProbe(['git', '--exec-path'], { stdout: 'pipe', stderr: 'ignore' }).stdout).trim());

/**
 * The settings among the arguments of Git, as it hands them on to other Git runs. Those start the programs in `filters` themselves. When
 * there are too many for that, most of them are in the file `rest`.
 */
const handedOn = (args: readonly string[], filters: string, rest: string): string => {
  const direct = (_all: string, name: string, file = ''): string => {
    const program = `exec /bin/sh ${quote(join(filters, name))}`;
    return file ? `${program.replace(/%/g, '%%')}${file}` : program;
  };
  return inShort(args.flatMap((arg, i) => (args[i - 1] === '-c' ? ['-c', arg.replace(ASKED, direct)] : [])), rest)
    .flatMap((arg, i) => (i % 2 === 1 ? [asHandedOn(arg)] : [])).join(' ');
};

/**
 * For a shell, before it starts a sandbox for something: the file with the rest isn't in sight in there. Git would pass over it, or end at
 * it where a sandbox only closes files. What is in the file keeps Git from starting programs outside of any sandbox, so it isn't missed.
 */
export const WITHOUT_REST = `case \${GIT_CONFIG_PARAMETERS-} in
  *"'include.path"*) GIT_CONFIG_PARAMETERS=\${GIT_CONFIG_PARAMETERS%"'include.path"*} ;;
esac
`;

/** Those of the safety flags that keep Git from signing in and from going the way to a server that the person has set. */
const KEEPS_FROM_SERVERS = /^(?:(?:credential|http|protocol|remote)\.|core\.(?:askpass|gitproxy|sshcommand)=)/i;
/**
 * Files that come from a folder on this computer or go to one are handed over by a second Git LFS. It also looks at the repository there,
 * and with `GIT_COMMON_DIR` it would find the one here in its place.
 */
const BETWEEN_FOLDERS = 'customtransfer.lfs-standalone-file';
export const betweenFolders = [
  [`lfs.${BETWEEN_FOLDERS}.path`, '/bin/sh'], [`lfs.${BETWEEN_FOLDERS}.args`, "-c 'unset GIT_COMMON_DIR; exec git-lfs standalone-file'"],
] as const;

/**
 * What is handed on to the programs of the person, for `GIT_CONFIG_PARAMETERS`: they reach servers as in a terminal. In `folder` is what they
 * start, and what is too much for this.
 */
export const settingsForPerson = (flags: readonly string[], folder: string, { settings }: AsPerson): string => handedOn([
  ...flags.filter((flag, i) => !KEEPS_FROM_SERVERS.test(flags[flag === '-c' ? i + 1 : i] ?? '')),
  ...(settings.includes(BETWEEN_FOLDERS) ? [] : betweenFolders.flatMap(([key, value]) => ['-c', `${key}=${value}`])),
], folder, join(folder, 'rest-person'));

/** Puts into `filters` what makes a program of the person run as theirs. `start` has `before` as its environment. */
export function letRunAsPerson(filters: string, person: AsPerson, flags: readonly string[], before: Readonly<Record<string, string>>): void {
  writeFileSync(join(filters, 'settings-person'), settingsForPerson(flags, filters, person), { flag: 'wx', mode: 0o600 });
  writeFileSync(join(filters, 'person'), `${becomePerson(person, before, filters)}\n`, { flag: 'wx', mode: 0o600 });
}

/**
 * Makes `folder` anew, for one run of Git, which has these `flags` behind its name and `before` as its environment. Whoever knows that
 * only later calls `letRunAsPerson` then.
 */
export function makeRelay(
  folder: string,
  { own = '', filters, hooks = '', contents = '', signIn = '', person, worktree = '', gitDir = '', common = '', joinsFiles = false }: RelayPlaces,
  flags: readonly string[],
  before: Readonly<Record<string, string>> | undefined,
): GitRelay {
  const pipes = join(folder, 'pipes');
  const joins = joinsFiles ? { joins: join(folder, dirname(JOINS)), call: join(folder, JOINS) } : undefined;
  const pipeFolders = [pipes, ...(joins ? [joins.joins] : [])];
  for (const path of [folder, ...pipeFolders]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(folder, 'ask'), ASK, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(filters, 'settings'), handedOn(flags, filters, join(filters, 'rest')), { flag: 'wx', mode: 0o600 });
  if (person && before) letRunAsPerson(filters, person, flags, before);
  const secrets = person ? secretsOf(person) : {};
  for (const name of ['calls', 'free']) makePipe(join(pipes, name));
  for (const call of [...[1, 2].map((n) => join(pipes, String(1e14 + n))), ...(joins ? [joins.call] : [])]) {
    for (const part of ['told', 'in', 'out', 'end', ...(call === joins?.call ? ['ours', 'theirs'] : [])]) makePipe(`${call}.${part}`);
  }
  const endMark = randomUUID();
  return {
    folder, pipes: pipeFolders, joins, env: { [FOLDER]: folder }, secrets, number: join(filters, 'git'), endMark,
    start: [
      '/bin/sh', '-c', RELAY, 'sh', pipes, own, filters, hooks, contents, programsOfGit(), gitDir, common, worktree, joins?.call ?? '', signIn, Object.keys(secrets).join(' '),
      endMark,
    ],
  };
}

/** What Git is started with when it writes into a project, and calls nothing outside. */
export function thatStays(privately = false): StartAround {
  const endMark = randomUUID();
  return { start: ['/bin/sh', '-c', privately ? STAY_PRIVATE : STAY, 'sh', endMark], endMark };
}
