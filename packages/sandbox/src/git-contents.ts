/**
 * A clone can have only a part of what its commits name (`git clone --filter`). As soon as Git needs more of it, it starts
 * `git fetch` with the names of what is missing. GoodVibes' own Git finds another program in place of that one: it has the
 * contents fetched outside of the sandbox, by a repository of its own that has none of the settings of the project but the
 * addresses. What comes back is stored in the project from inside the sandbox, once all of it is there.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { askForContents, programsOfGit, quote } from './git-relay.ts';
import type { PrivateFolder } from './private-folder.ts';

export interface ContentsSource {
  /** What the repository calls the servers that have the rest. */
  readonly remotes: readonly string[];
  /** The settings file of the repository that fetches it. There a server is called by its place in `remotes`, from 1 on. */
  readonly config: string;
  /** The settings of the person, each byte as one character. */
  readonly settings: string;
  readonly env: Readonly<Record<string, string>>;
}

/** The names of the folders in which something is before it is whole. Git clears away what is called `tmp_…` as well. */
export const UNFINISHED_CONTENTS = 'tmp_goodvibes_';
/** Before what Git says when there is no room for what has come, or the like. */
export const NOT_STORED = 'could not be stored: ';
/** For Git behind a server that says nothing any more. The person can set something else. */
const SILENT_SERVER = '[http]\n\tlowSpeedLimit = 1\n\tlowSpeedTime = 60\n';
/** What Git and the shell around it set, and what would lead the one that fetches to the project. */
const OF_THE_RUN = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG_PARAMETERS', 'GIT_EXEC_PATH', 'GIT_REFLOG_ACTION', 'GIT_ALLOW_PROTOCOL',
  'GIT_NO_LAZY_FETCH', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_ATTR_NOSYSTEM', 'GIT_EDITOR',
];

/**
 * Fetches what is asked for, and nothing else: Git never leaves out a commit, so whoever asks for one here wants to see something
 * that the project doesn't have. It leaves why it failed in `failed.<server>`, and isn't tried again in the same run then.
 */
const fetchScript = ({ remotes, env }: ContentsSource, before: Readonly<Record<string, string>>): string => `umask 077
dir=\${0%/*}
case $1 in
${remotes.map((name, i) => `  ${quote(name)}) remote=${i + 1} ;;`).join('\n')}
  *) exit 1 ;;
esac
[ ! -e "$dir/failed.$remote" ] || exit 1
unset ${[...new Set([...OF_THE_RUN, ...Object.keys(before).filter((name) => /^\w+$/.test(name) && !(name in env))])].join(' ')}
${Object.entries(env).filter(([name, value]) => /^[A-Za-z_]\w*$/.test(name) && name !== 'PATH' && before[name] !== value).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n')}
export GIT_DIR="$dir/repo" GIT_CONFIG_GLOBAL="$dir/settings" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=https:ssh LANGUAGE=C
export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= SSH_ASKPASS_REQUIRE=never GCM_INTERACTIVE=never
new=$dir/$$
export GIT_OBJECT_DIRECTORY="$new"
mkdir "$new" "$new/pack" || exit 1
is_over=
# When Git is ended, what it has started for the connection goes on waiting for the server.
end() {
  set -- "$!"
  while [ "$#" -gt 0 ]; do
    below=$(for one; do cat "/proc/$one/task/"*/children || pgrep -P "$one"; done)
    kill "$@"
    set -- $below
  done
  wait
}
trap '[ "$is_over" ] || [ -z "$!" ] || end 2>/dev/null; rm -rf "$new"; exit 143' HUP INT TERM
fail() {
  mv "$new/said" "$dir/failed.$remote"
  rm -rf "$new"
  exit 1
}
tr -cd '0-9a-f\\n' > "$new/asked"
# From here on the relay finds the folder when it is over.
[ ! -e "$dir/over" ] || { rm -rf "$new"; exit 1; }
git fetch -q --no-tags --no-write-fetch-head --recurse-submodules=no --filter=blob:none --stdin "$remote" < "$new/asked" > "$new/said" 2>&1 &
wait "$!" || fail
is_over=1
git cat-file --batch-all-objects --batch-check='%(objecttype) %(objectname)' > "$new/got" 2>> "$new/said" || fail
if grep -v -e '^blob ' -e '^tree ' "$new/got" > /dev/null; then
  echo 'Git asked for a commit, and those are never missing.' > "$new/said"
  fail
fi
cut -d ' ' -f 2 "$new/got" | git pack-objects -q --stdout --window=0 --delta-base-offset 2>> "$new/said" || fail
rm -rf "$new"
`;

/**
 * What Git finds in place of itself. To store something it makes a folder beside the other packs, so that each file gets to its
 * place at once. The one that Git looks for things by is the last.
 */
const standInScript = (git: string, ask: string, name: string): string => `#!/bin/sh
[ "$1 $2 $3" = '-c fetch.negotiationAlgorithm=noop fetch' ] || exec ${quote(git)} "$@"
packs=$(${quote(git)} rev-parse --git-path objects/pack) || exit 1
new=$packs/${name}$$
trap 'rm -rf "$new"; exit 143' HUP INT TERM
fail() {
  [ -e "$new/none" ] || echo "$1" | sed 's/^/${NOT_STORED}/' >&2
  rm -rf "$new"
  exit 1
}
said=$(mkdir -p "$new/pack" 2>&1) || fail "$said"
{ ${ask} "$4" || echo > "$new/none"; } |
  GIT_OBJECT_DIRECTORY=$new GIT_ALTERNATE_OBJECT_DIRECTORIES=\${packs%/pack}\${GIT_ALTERNATE_OBJECT_DIRECTORIES:+:$GIT_ALTERNATE_OBJECT_DIRECTORIES} \\
    ${quote(git)} -c core.fsync=pack,pack-metadata -c core.fsyncMethod=writeout-only index-pack --stdin --promisor > /dev/null 2> "$new/said" || fail "$(cat "$new/said")"
for kind in promisor pack rev idx; do
  for file in "$new/pack/"*."$kind"; do
    [ ! -e "$file" ] || said=$(mv -f "$file" "$packs/" 2>&1) || fail "$said"
  done
done
rm -rf "$new"
`;

export interface ContentsFetch {
  /** For Git, before its command. */
  readonly flags: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** The folder that Git finds the program in. */
  readonly programs: string;
  /** What fetches, in a folder that nothing in the sandbox reaches. */
  readonly script: string;
  /** What the folders in the project begin with in which something is before it is whole. They are left when all is ended by force. */
  readonly unfinished: string;
  /** Why something could not be fetched, in the words of Git. Undefined when nothing has failed. */
  readonly failure: () => string | undefined;
}

/** `before` is the environment that Git gets. With `isApart` the program in the sandbox asks for the script to be started, and otherwise it starts it. */
export function prepareContents(place: PrivateFolder, source: ContentsSource, before: Readonly<Record<string, string>>, isApart: boolean): ContentsFetch {
  const folder = join(place.path, 'contents');
  const script = join(folder, 'fetch');
  for (const path of [folder, join(folder, 'repo'), join(folder, 'repo', 'refs'), join(folder, 'repo', 'objects')]) mkdirSync(path, { mode: 0o700 });
  const write = (path: string, text: string | Uint8Array, mode = 0o600): void => writeFileSync(path, text, { flag: 'wx', mode });
  write(join(folder, 'repo', 'HEAD'), 'ref: refs/heads/main\n');
  write(join(folder, 'repo', 'config'), source.config);
  write(join(folder, 'settings'), Buffer.from(`${SILENT_SERVER}${source.settings}`, 'latin1'));
  write(script, fetchScript(source, before));
  const programs = place.makeShared('programs');
  const unfinished = `${UNFINISHED_CONTENTS}${basename(place.path)}_`;
  const itsOwn = programsOfGit();
  const git = existsSync(join(itsOwn, 'git')) ? join(itsOwn, 'git') : Bun.which('git') ?? 'git';
  write(join(programs, 'git'), standInScript(git, isApart ? askForContents : `/bin/sh ${quote(script)}`, unfinished), 0o700);
  const failure = (): string | undefined => {
    const said = readdirSync(folder).filter((name) => name.startsWith('failed.')).map((name) => readFileSync(join(folder, name), 'utf8'));
    return said.length > 0 ? said.join('\n') : undefined;
  };
  // Git finds its other parts in the PATH then.
  return { flags: [`--exec-path=${programs}`], env: { PATH: `${before['PATH'] ?? '/usr/bin:/bin'}:${itsOwn}` }, programs, script, unfinished, failure };
}
