/**
 * The filters in the person's own Git settings, for the Git of a command. Git LFS is the only one that a command gets: its lines
 * are always the same, hold nothing private, and the agent could call that program itself. Every other one gets a line in its
 * place that takes the files as they are and says so. Without that, Git would store them like this and say nothing.
 */

/** What `git lfs install` writes, now and in earlier versions. */
const OF_LFS: Readonly<Record<string, RegExp>> = {
  clean: /^git-lfs clean (?:-- )?%f$/,
  smudge: /^git-lfs smudge (?:--skip )?(?:-- )?%f$/,
  process: /^git-lfs filter-process(?: --skip)?$/,
};

/** Whether this setting makes something else of Git LFS than `git lfs install` does. */
export function changesLfs(key: string, value: string | null): boolean {
  const way = /^filter\.lfs\.(\w+)$/.exec(key)?.[1];
  return key.startsWith('lfs.extension.') || (way !== undefined && OF_LFS[way]?.test(value ?? '') === false);
}

/** Whether a filter with this name and this program is Git LFS, however it is started. */
export const isLfsFilter = (name: string, command: string): boolean => name === 'lfs' || /\blfs\b/.test(command);

/**
 * What a program answers that Git keeps running for all files of one filter, in Git's protocol for these: that it wants none of
 * them. Git asks once for the files it stores and once for those it checks out, and reads an answer when it has sent a file.
 */
const WANTS_NONE = [
  '0016git-filter-server\\n000eversion=2\\n0000', '0015capability=clean\\n0016capability=smudge\\n0000', '0011status=abort\\n0000', '0011status=abort\\n0000',
].join('');

/** The setting for a filter that a command doesn't get, or null if there is none for this. Whether Git needs it is one such. */
export function insteadOfFilter(key: string): string | null {
  const [, name = '', way] = /^filter\.([^]+)\.(clean|smudge|process)$/.exec(key) ?? [];
  if (way === undefined) return null;
  const told = `'${`The filter "${name}" from your Git settings does not run in commands. Git takes`.replaceAll("'", `'\\''`)}'`;
  return way === 'process'
    ? `printf '${WANTS_NONE}'; f=$(LC_ALL=C grep -a -m1 '^[0-9a-f]\\{4\\}pathname=' | cut -d= -f2-); [ -z "$f" ] || printf '%s\\n' ${told}" $f as it is, and all others with this filter." >&2; cat >/dev/null`
    // Git puts the quoted name of the file where %f stands, and one % for two.
    : `printf '%%s\\n' ${told.replaceAll('%', '%%')}" "%f" as it is." >&2; cat`;
}
