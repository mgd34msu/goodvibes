/**
 * Programs that join two versions of a file (`merge.<name>.driver`). The person has set them, but many of them run code of the
 * project, and Git itself gets to more than a command does. So they have a sandbox of their own, as a hook has it, and Git asks for
 * them, see `makeRelay`. The versions go in and out through pipes: no folder is open to both. Git joins one file after the other, and
 * a sandbox takes far longer to start than most of these programs, so there is one for all files.
 */
import { join } from 'node:path';
import { detectBubblewrapPath } from './backends.ts';
import { HEAR, NOT_HANDED_DOWN } from './git-relay.ts';
import { temporaryPath } from './session-folder.ts';
import { quote } from './shell.ts';
import { wrapContainedCommand, type WrappedCommand } from './wrap.ts';

/** The commands of Git that join two versions of a file. */
export const JOINING: ReadonlySet<string> = new Set(['cherry-pick', 'merge', 'merge-recursive', 'merge-tree', 'rebase', 'revert']);

/**
 * Runs in the sandbox for as long as the pipes are there. The first argument is what their names begin with, and each of the others is
 * the command of a program with its placeholders as variables, see `commandWith`. For each file it is told which of them it is, how
 * long the marks of a conflict are, and the names that Git has for it all, each with an "x" before it. The three versions come one
 * after the other. When they can't be kept, it ends, and Git learns from the shell outside that nobody answers any more. Only when the
 * program has run, which can also end with a conflict, the file goes back, behind a line that says so.
 */
const joinScript = (temp: string): string => `# A program that passes over a signal is ended from outside, where it is looked for below this shell: that ends only after it.
gv_after='exit 143'
trap "$gv_after" HUP INT QUIT TERM
unset ${NOT_HANDED_DOWN}
export TMPDIR=${quote(temp)} TEMP=${quote(temp)} TMP=${quote(temp)}
gv_call=$1
shift
gv_count=0
for gv_one; do
  gv_count=$((gv_count + 1))
  eval "gv_program$gv_count=\\$gv_one"
done
gv_word() {
  gv_text=$1
  case $1 in
    *"'"*)
      gv_text=$(printf '%sx' "$1" | sed "s/'/'\\\\\\\\''/g")
      gv_text=\${gv_text%x}
      ;;
  esac
  gv_text="'$gv_text'"
}
gv_take() {
  gv_number=\${1#m}
  case $gv_number in '' | *[!0-9]*) return 1 ;; esac
  eval "gv_program=\\\${gv_program$gv_number-}"
  [ "$gv_program" ] && gv_in=$(mktemp -d) &&
    cat "$gv_call.in" > "$gv_in/base" && cat "$gv_call.ours" > "$gv_in/ours" && cat "$gv_call.theirs" > "$gv_in/theirs"
}
gv_join() {
  gv_text=$gv_in
  case $gv_in in *[!A-Za-z0-9._/-]*) gv_word "$gv_in" ;; esac
  gv_O=$gv_text/base gv_A=$gv_text/ours gv_B=$gv_text/theirs gv_L=$2
  gv_word "\${3#x}"; gv_P=$gv_text
  gv_word "\${4#x}"; gv_S=$gv_text
  gv_word "\${5#x}"; gv_X=$gv_text
  gv_word "\${6#x}"; gv_Y=$gv_text
  eval "gv_command=$gv_program"
  (
    trap "$gv_after" HUP INT QUIT TERM
    set --
    eval "$gv_command"
  ) </dev/null > "$gv_in/said" 2>&1
  gv_code=$?
  # Not straight away: a program that it leaves behind would hold up whoever reads this.
  [ ! -s "$gv_in/said" ] || cat "$gv_in/said" >&2
  if [ "$gv_code" -le 128 ]; then
    echo ran
    cat "$gv_in/ours"
  fi
  rm -rf "$gv_in"
  return "$gv_code"
}
while [ -p "$gv_call.told" ]; do
  ${HEAR}
  gv_take "$@" || break
  gv_join "$@" > "$gv_call.out"
  echo "$?" > "$gv_call.end" || break
done
`;

/** Git puts the names of the files and so on into the text of the command, and starts a shell with it. */
const commandWith = (program: string): string => program.split(/%([OABLPSXY%])/)
  .map((part, i) => (i % 2 === 0 ? (part === '' ? '' : quote(part)) : part === '%' ? '%' : `"$gv_${part}"`)).join('');

/** What starts the sandbox for these programs, each byte as one character. In the folder `joins` are the pipes, whose names begin with `call`. */
export function mergeScript(
  programs: readonly string[], { worktree, sessionFolder, joins, call }: Record<'worktree' | 'sessionFolder' | 'joins' | 'call', string>,
): Pick<WrappedCommand, 'release' | 'keepFor'> & { readonly script: string } {
  const temp = detectBubblewrapPath() ? '/tmp' : temporaryPath(sessionFolder);
  const { cmd, release, keepFor } = wrapContainedCommand(['/bin/sh', '-c', joinScript(temp), 'sh', call], {
    cwd: worktree,
    useBubblewrap: true,
    boundary: 'required',
    privateTmpDir: join(sessionFolder, 'tmp'),
    sessionFolder,
    forGit: { reads: [joins], writes: [], pipes: [joins] },
    isAwaited: true,
  });
  const start = Buffer.from(cmd.map(quote).join(' ')).toString('latin1');
  return { script: `exec ${start} ${programs.map((program) => quote(commandWith(program))).join(' ')}\n`, release, keepFor };
}
