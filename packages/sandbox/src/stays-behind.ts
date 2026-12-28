/**
 * A hook, a filter or a program that joins files can leave something running, such as a server for the next time. A sandbox of
 * Bubblewrap ends together with what was started in it, and takes that along. So here a shell stands around the sandbox and ends with
 * the program, and the sandbox goes on until all in it has ended, or GoodVibes does. The first process of the sandbox says over a pipe
 * that the program has ended (see "mount-helper.ts"), once all is done that it did for that one.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** In the environment of the sandbox: its first process says when the program has ended, and stays for what is left. */
export const STAYS = 'GOODVIBES_STAYS';

/** What such a sandbox notes in the folder: `left.` and a number, with the process that is there as long as the sandbox. */
const NOTE = /^left\.\d+$/;
/** A pipe in there. As long as GoodVibes runs and needs the folder, it has this open. */
export const LIVES = 'lives';

/**
 * Gets the folder, and then the sandbox with the program. The program has 0 and 1 of this shell as 3 and 4, for whoever is at the other
 * end of them waits until nobody has them any more, and over 5 comes how it went. If the sandbox ends without a word, the shell in the
 * background says it. That one stands below the first, where all that belongs to the program is looked for as long as it runs, and is the
 * one that Bubblewrap ends with. Both pass over a signal, for that is for the program.
 */
const AROUND = `gv_folder=$1 gv_note=$1/left.$$
shift
trap : HUP INT QUIT TERM
# A shell makes a pipe for this, which takes no time, or else a file.
exec 3<&0 4>&1 6<<'gv_end'
begins
gv_end
if [ -p /proc/self/fd/6 ]; then
  exec 5<>/proc/self/fd/6
  read -r gv_code <&6
else
  mkfifo -m 600 "$gv_note.said" || exec "$@"
  exec 5<>"$gv_note.said" 6<"$gv_note.said"
  rm -f "$gv_note.said"
fi
(
  trap : HUP TERM
  ${STAYS}=1 "$@" </dev/null >/dev/null 6<&- &
  gv_sandbox=$!
  exec 3<&- 4>&- 6<&- </dev/null >/dev/null
  while :; do
    wait "$gv_sandbox"
    gv_code=$?
    [ "$gv_code" -gt 128 ] && kill -0 "$gv_sandbox" 2>/dev/null || break
  done
  trap '' PIPE
  { : > "$gv_note.over"; echo "$gv_code" >&5; } 2>/dev/null
) &
gv_stays=$!
trap '' HUP INT QUIT TERM
exec 3<&- 4>&- 5>&- </dev/null
gv_code= gv_left=
read -r gv_code gv_left <&6
if [ "$gv_left" ]; then
  echo "$gv_stays" > "$gv_note"
  (
    # Nothing comes out of this pipe. It ends with GoodVibes, or when the folder isn't needed any more.
    exec 7<>"$gv_folder/${LIVES}" 8<"$gv_folder/${LIVES}" 7>&-
    read -r gv_nothing <&8
    [ -e "$gv_note" ] && [ ! -e "$gv_note.over" ] || exit
    gv_below() {
      cat "/proc/$1/task/"*/children 2>/dev/null || pgrep -P "$1"
    }
    gv_sandbox=$(gv_below "$gv_stays")
    gv_all=
    set -- $(for gv_each in $gv_sandbox; do gv_below "$gv_each"; done)
    while [ "$#" -gt 0 ]; do
      set -- $(for gv_each; do gv_below "$gv_each"; done)
      gv_all="$gv_all $*"
    done
    kill $gv_all
    for gv_each in 1 2 3 4 5 6 7 8 9 10; do
      sleep 0.2
      [ ! -e "$gv_note.over" ] || exit
    done
    kill -9 $gv_sandbox
  ) </dev/null >/dev/null 2>&1 6<&- &
fi
exit "\${gv_code:-137}"`;

/** `folder` is out of the reach of the sandbox, see `PrivateFolder.forThoseLeft`. */
export const thatStaysBehind = (folder: string, sandbox: readonly string[]): string[] => ['/bin/sh', '-c', AROUND, 'sh', folder, ...sandbox];
/** So many processes stand above the sandbox then. */
export const SHELLS_AROUND_SANDBOX = 2;

/**
 * In the sandbox, where no helper is its first process: does the same for the program. It goes by how many processes there are. A shell
 * can't undo that INT and QUIT are passed over, as in the one outside, which was started in the background.
 */
export const thatWaits = (argv: readonly string[]): readonly string[] => ['/bin/sh', '-c', `trap : HUP INT QUIT TERM
unset ${STAYS}
! env --default-signal=INT,QUIT true 2>/dev/null || set -- env --default-signal=INT,QUIT "$@"
count() { count=$#; }
count /proc/[0-9]*
before=$count
"$@" <&3 >&4 3<&- 4>&- 5>&-
code=$?
exec 3<&- 4>&-
count /proc/[0-9]*
if [ "$count" -gt "$before" ]; then
  echo "$code left" >&5
  exec 5>&-
  while [ "$count" -gt "$before" ]; do
    sleep 2
    count /proc/[0-9]*
  done
fi
exit "$code"`, 'sh', ...argv];

/** The processes that the sandboxes noted in this folder are known by. One that was killed is among them. */
export function sandboxesLeftIn(folder: string): readonly number[] {
  try {
    const names = readdirSync(folder);
    return names.filter((name) => NOTE.test(name) && !names.includes(`${name}.over`)).map((name) => Number(readFileSync(join(folder, name), 'utf8')))
      .filter((pid) => pid > 0);
  } catch {
    return [];
  }
}
