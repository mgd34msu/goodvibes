/**
 * Git runs in a sandbox, but not everything that it starts can run in there with it: the filters of the person fetch files
 * from other computers, a filter of the repository and a hook have a sandbox of their own. So Git starts a small script
 * instead that asks for the program by its name and hands on what goes in and out. Outside, a shell waits for that and
 * starts the program. It starts no others than those that were written down for it, in folders that Git can't reach, and
 * takes what comes from the sandbox as text only.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { makePipe } from './held-folder.ts';

/** Tells the script where the folder is. */
const FOLDER = 'GOODVIBES_RELAY';

/** A value as one word for the shell. */
export const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** For the settings of Git, in place of a program: a filter of the person (`p…`), of the repository (`f…`), or a hook (`h…`). */
export const relayed = (name: string, isProcess = false): string => `/bin/sh "$${FOLDER}/ask" ${name}${isProcess ? '' : ' %f'}`;
const ASKED = /\/bin\/sh "\$GOODVIBES_RELAY\/ask" (f\d+)( %f)?/;
/** What Git finds in place of a hook. */
export const relayedHook = (name: string): string => `#!/bin/sh\nexec /bin/sh "$${FOLDER}/ask" h${name} "$@"\n`;

const CONTENTS = 'c';
/** What a script in the sandbox starts to get contents from a server, whose name it puts behind it. */
export const askForContents = `/bin/sh "$${FOLDER}/ask" ${CONTENTS}`;

/** The script that is started outside for a filter, which gets the name of the file as its first argument. */
export const relayProgram = (command: string, isProcess = false): string =>
  // Git puts the quoted name of the file where %f stands.
  `${isProcess ? command : command.replace(/%([%f])/g, (_all, c: string) => (c === 'f' ? '"$1"' : '%'))}\n`;

/** What Git says when a filter of the person fails: it names the command that they have set, not the script that asks for it. */
export const withOwnPrograms = (said: string, own: string): string =>
  said.replace(/\/bin\/sh "\$GOODVIBES_RELAY\/ask" (p\d+)(?: %f)?/g, (all, name: string) => {
    try {
      return readFileSync(join(own, name), 'utf8').trimEnd().replaceAll('"$1"', '%f');
    } catch {
      return all;
    }
  });

/** What Git tells the programs that it starts, apart from what is known outside, and what it tells only a hook. */
const TOLD = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_PREFIX'];
const TOLD_HOOKS = ['GIT_INDEX_FILE', 'GIT_EDITOR', 'GIT_REFLOG_ACTION', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE'];

/**
 * What Git starts. Each call has its own pipes. What is told goes into a file, a line for each, with an "x" at its end that is
 * taken away again: a shell loses the line ends at the end of a text.
 */
const ASK = `export LC_ALL=C
call=$${FOLDER}/$$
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
clear() { rm -f "$call.in" "$call.out" "$call.end" "$call.told"; }
mkfifo "$call.in" "$call.out" "$call.end" || exit 1
case $name in
  h*) more='${TOLD_HOOKS.join(' ')}' ;;
  *) more= ;;
esac
{
  tell PWD "$(pwd -P)"
  for one in ${TOLD.join(' ')} $more; do
    eval "[ -z \\"\\\${$one+x}\\" ] || tell $one \\"\\\${$one-}\\""
  done
  for one; do tell '' "$one"; done
} > "$call.told" || { clear; exit 1; }
exec 3<&0 </dev/null
cat <&3 > "$call.in" 3<&- &
in=$!
exec 3<&-
# The shell outside may be waiting for the other end of one of them.
trap 'kill "$in" 2>/dev/null; exec 7<>"$call.in" 8<>"$call.out" 9<>"$call.end"; clear; exit 143' HUP INT TERM
echo "$$ $name" > "$${FOLDER}/calls"
cat "$call.out"
read -r code < "$call.end"
kill "$in" 2>/dev/null
clear
exit "$code"
`;

/**
 * Runs Git and waits for its calls. A hook runs in the foreground, for a shell lets a program that it starts in the
 * background pass over Ctrl+C, and that is how a hook is ended. While a hook runs, Git calls nothing else.
 */
const RELAY = `gv_relay=$1 gv_own=$2 gv_filters=$3 gv_hooks=$4 gv_contents=$5 gv_programs=$6 gv_fetches=
shift 6
gv_had_all=\${LC_ALL+x} gv_all=\${LC_ALL-}
exec 3<>"$gv_relay/calls" 4<"$gv_relay/calls" 5<&0
trap : HUP INT QUIT TERM
(
  trap : HUP INT QUIT TERM
  "$@" <&5 3>&- 4<&- 5<&-
  gv_code=$?
  exit "$gv_code"
) 4<&- &
gv_git=$!
echo "$gv_git" > "$gv_filters/git"
exec 3>&- 5<&- </dev/null
LC_ALL=C
gv_run() (
  gv_call=$gv_relay/$1 gv_file=$2 gv_kind=$3
  exec 4<&- <"$gv_call.in" >"$gv_call.out"
  (
    set --
    [ "$gv_kind" = hook ] || unset GIT_INDEX_FILE
    exec 5<"$gv_call.told"
    while IFS= read -r gv_line <&5; do
      gv_name=\${gv_line%%=*} gv_value=\${gv_line#*=}
      case $gv_value in *\\\\*) gv_value=$(printf '%b' "$gv_value") ;; esac
      gv_value=\${gv_value%x}
      case $gv_name in
        '') set -- "$@" "$gv_value" ;;
        PWD) [ "$gv_value" = "$PWD" ] || cd -- "$gv_value" || exit 1 ;;
        ${TOLD.join(' | ')}) export "$gv_name=$gv_value" ;;
        ${TOLD_HOOKS.join(' | ')}) [ "$gv_kind" != hook ] || export "$gv_name=$gv_value" ;;
      esac
    done
    exec 5<&-
    unset GIT_CONFIG_GLOBAL ${FOLDER}
    GIT_CONFIG_PARAMETERS=$(cat "$gv_filters/settings")
    export PATH="$gv_programs\${PATH:+:$PATH}" GIT_CONFIG_PARAMETERS GIT_NO_LAZY_FETCH=1
    if [ "$gv_had_all" ]; then LC_ALL=$gv_all; else unset LC_ALL; fi
    exec /bin/sh "$gv_file" "$@"
  )
  gv_code=$?
  exec <&- >&-
  # If Git has been killed, nobody reads this. The shell that Git runs in goes on for a hook only after it.
  case $gv_kind in
    hook) echo "$gv_code" > "$gv_call.end" & ;;
    *) echo "$gv_code" > "$gv_call.end" ;;
  esac
)
gv_serve() {
  while read -r gv_call gv_name <&4; do
    case $gv_call$gv_name in
      */*) ;;
      [0-9]*h*) gv_run "$gv_call" "$gv_hooks/\${gv_name#h}" hook ;;
      [0-9]*f*) gv_run "$gv_call" "$gv_filters/$gv_name" filter & ;;
      [0-9]*p*) gv_run "$gv_call" "$gv_own/$gv_name" filter & ;;
      [0-9]*${CONTENTS})
        gv_run "$gv_call" "$gv_contents" contents &
        gv_fetches="$gv_fetches $!"
        ;;
    esac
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
# When Git was killed, what it has asked for waits for the other ends of the pipes.
for gv_one in "$gv_relay"/*.end; do
  gv_call=\${gv_one%.end}
  [ -p "$gv_call.in" ] && [ -p "$gv_call.out" ] && [ -p "$gv_call.end" ] || continue
  exec 7<>"$gv_call.in" 8<>"$gv_call.out" 9<>"$gv_call.end"
  rm -f "$gv_call.in" "$gv_call.out" "$gv_call.end"
done
exec 7<&- 8<&- 9<&-
# Nobody takes any more what is still being fetched. As long as that goes on, there is a folder with the number of the process.
if [ "$gv_fetches" ]; then
  echo > "\${gv_contents%/*}/over"
  for gv_one in "\${gv_contents%/*}"/[0-9]*; do
    [ ! -d "$gv_one" ] || kill "\${gv_one##*/}" 2>/dev/null
  done
  wait $gv_fetches
fi
exit "$gv_code"
`;

/** Git goes on when GoodVibes is killed, also in a sandbox that ends with the process that has started it: that is this shell then. */
const STAY = 'trap : HUP INT QUIT TERM; "$@"; exit "$?"';
/** The same for files that are for nobody but their owner. */
const STAY_PRIVATE = `umask 077; ${STAY}`;

/** Folders with the programs. */
export interface RelayPlaces {
  /** The filters of the person. */
  readonly own?: string | undefined;
  /** Those of the repository. It is only for this run of Git. */
  readonly filters: string;
  readonly hooks?: string | undefined;
  /** The script itself that fetches what is missing in a partial clone, see `prepareContents`. */
  readonly contents?: string | undefined;
}

export interface GitRelay {
  /** Git reaches this folder in its sandbox and writes to it, but not to what is outside of it. */
  readonly folder: string;
  readonly env: Readonly<Record<string, string>>;
  /** What Git is started with. */
  readonly start: readonly string[];
  /** Once it runs, this file has the number of the process that Git is below. What it has asked for is beside that one. */
  readonly number: string;
}

/** The folder with the parts of Git, which it puts before all others for what it starts: a hook can have `. git-sh-setup`. */
let ownPrograms: string | undefined;
export const programsOfGit = (): string =>
  (ownPrograms ??= new TextDecoder().decode(runBackendSyncProbe(['git', '--exec-path'], { stdout: 'pipe', stderr: 'ignore' }).stdout).trim());

/** The settings among the arguments of Git, as it hands them on to other Git runs. Those start the programs in `filters` themselves. */
const handedOn = (args: readonly string[], filters: string): string => {
  const direct = (_all: string, name: string, file = ''): string => {
    const program = `/bin/sh ${quote(join(filters, name))}`;
    return file ? `${program.replace(/%/g, '%%')}${file}` : program;
  };
  return args.flatMap((arg, i) => (args[i - 1] === '-c' ? [`'${arg.replace(ASKED, direct).replace(/['!]/g, (c) => `'\\${c}'`)}'`] : [])).join(' ');
};

/** Makes `folder` anew, for one run of Git, which has these `flags` behind its name. */
export function makeRelay(folder: string, { own = '', filters, hooks = '', contents = '' }: RelayPlaces, flags: readonly string[]): GitRelay {
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'ask'), ASK, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(filters, 'settings'), handedOn(flags, filters), { flag: 'wx', mode: 0o600 });
  makePipe(join(folder, 'calls'));
  return {
    folder, env: { [FOLDER]: folder }, number: join(filters, 'git'), start: ['/bin/sh', '-c', RELAY, 'sh', folder, own, filters, hooks, contents, programsOfGit()],
  };
}

/** The first number of an open file that Git may get besides the usual ones: the shell around it uses the others. */
export const FIRST_FREE_NUMBER = 6;

/** What Git is started with when it writes into a project, and calls nothing outside. */
export const thatStays = (privately = false): readonly string[] => ['/bin/sh', '-c', privately ? STAY_PRIVATE : STAY, 'sh'];
