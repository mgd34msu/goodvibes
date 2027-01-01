/**
 * The settings of a repository for the filters of the person, which run outside of any sandbox, with the person's sign-in. A command
 * can write there what it likes at any moment, and Git LFS and other programs start what they find in there. So they get a copy of
 * what stood there a moment ago, without anything that names a program or says how a server is reached. All else is passed on: Git LFS
 * reads there where its server is, where it keeps its files, and how it locks and sends them.
 */
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { inBytes, lineFor } from '@goodvibes/sandbox';
import { findIncluded, isDamaged, isOff, isWayToServer, readWholeConfig, type DiscoveredRepoLayout, type ParsedConfigEntry } from './hardening.ts';

/** Nearly all in these names a program, or is about one. */
const ABOUT_PROGRAMS: ReadonlySet<string> = new Set([
  'alias', 'browser', 'difftool', 'guitool', 'help', 'hook', 'imap', 'instaweb', 'man', 'mergetool', 'pager', 'protocol', 'sendemail', 'submodule', 'tar',
  'trailer', 'web',
]);
const NAMES_PROGRAM = new RegExp(
  '(?:agent|askpass|cmd|command|difffilter|driver|editor|exec|external|fsmonitor|helper|hook|pager|path|program|proxy|receivepack|shell|templatedir|textconv|uploadpack|vcs)$',
);

/** Whether a program that reads this could start another one by it. Git reads the names of sections and keys in any case, and here they are small. */
function namesProgram({ section, subsection = '', key }: ParsedConfigEntry): boolean {
  if (ABOUT_PROGRAMS.has(section) || NAMES_PROGRAM.test(key)) return true;
  if (section === 'filter') return ['clean', 'smudge', 'process', 'required'].includes(key);
  return section === 'lfs' && /^(?:extension|customtransfer)\./i.test(subsection);
}

/** What `GIT_DIR` and the like say instead. */
const isAboutPlace = ({ section, subsection, key }: ParsedConfigEntry): boolean =>
  subsection === undefined && ((section === 'core' && (key === 'worktree' || key === 'bare')) || (section === 'extensions' && key === 'worktreeconfig'));

const hasOwnForWorktree = (entries: readonly ParsedConfigEntry[]): boolean =>
  entries.some(({ section, subsection, key, value }) => section === 'extensions' && subsection === undefined && key === 'worktreeconfig' && !isOff(value));

/** Settings that say from where Git LFS fetches files, the names of remotes among them. */
const FROM_WHERE = /^(?:remote\.[^]+\.(?:lfs)?(?:push)?url|lfs\.(?:push)?url)$/;
const NAMES_REMOTE = /^(?:branch\.[^]+\.(?:push)?remote|remote\.(?:lfs|lfspush|push)default)$/;

/** See `LfsPlaces`. */
export function addressesForLfs({ gitDir, commonDir = gitDir }: DiscoveredRepoLayout): readonly string[] | undefined {
  if (gitDir === undefined || commonDir === undefined) return undefined;
  const ofAll = readWholeConfig(join(commonDir, 'config')) ?? [];
  const entries = hasOwnForWorktree(ofAll) ? [...ofAll, ...readWholeConfig(join(gitDir, 'config.worktree')) ?? []] : ofAll;
  const remotes = new Set(entries.flatMap(({ section, subsection }) => (section === 'remote' && subsection !== undefined ? [subsection] : [])));
  const found: string[] = [];
  for (const { section, subsection, key, value } of entries) {
    if (section === 'include' || section === 'includeif' || (section === 'lfs' && key === 'storage')) return undefined;
    const name = [section, ...(subsection === undefined ? [] : [subsection]), key].join('.');
    if (FROM_WHERE.test(name) || (NAMES_REMOTE.test(name) && value !== '.' && !remotes.has(value))) found.push(value);
  }
  return found;
}

/**
 * The text of the settings file, and behind it those of the files that it includes under a condition, which are called `config.1` and so
 * on. Each byte is one character. `lfsStorage` is where the person's own settings say that Git LFS keeps its files. It counts from the Git
 * folder, and in the copy that is another one.
 */
export function settingsOutside({ gitDir, commonDir = gitDir }: DiscoveredRepoLayout, lfsStorage = 'lfs'): readonly string[] {
  if (gitDir === undefined || commonDir === undefined) return [''];
  const texts = [''];
  const line = (key: string, value: string): string => lineFor(inBytes(key), inBytes(value));
  const storage = (value: string): string => (/^[~/]/.test(value) ? value : resolve(commonDir, value || 'lfs'));
  const textOf = (folder: string, file: string, entries: readonly ParsedConfigEntry[], above: readonly string[]): string => entries.map((entry) => {
    const { section, subsection, key, value } = entry;
    if (isDamaged(subsection ?? '') || isDamaged(value)) return '';
    if (section === 'include' || section === 'includeif') {
      const place = key === 'path' && value ? findIncluded(folder, value, file, new Set()) : null;
      if (place === null || above.includes(place.path)) return '';
      const text = textOf(place.folder, place.path, readWholeConfig(place.path) ?? [], [...above, place.path]);
      if (section === 'include' || text === '') return text;
      const condition = subsection?.replace(/^(gitdir(?:\/i)?:)\.(?=\/)/, (_all, kind: string) => `${kind}${folder.replace(/[\\*?[]/g, '\\$&')}`);
      return line(`includeif.${condition}.path`, `config.${texts.push(text) - 1}`);
    }
    if (namesProgram(entry) || isWayToServer(entry) || isAboutPlace(entry)) return '';
    const name = [section, ...(subsection === undefined ? [] : [subsection]), key].join('.');
    return line(name, name === 'lfs.storage' ? storage(value) : value);
  }).join('');

  const own = join(commonDir, 'config');
  const entries = readWholeConfig(own) ?? [];
  const isSeparate = hasOwnForWorktree(entries);
  const ofWorktree = join(gitDir, 'config.worktree');
  texts[0] = [
    isAbsolute(lfsStorage) || lfsStorage.startsWith('~') ? '' : line('lfs.storage', storage(lfsStorage)),
    textOf(dirname(own), own, entries, [own]),
    isSeparate ? textOf(gitDir, ofWorktree, readWholeConfig(ofWorktree) ?? [], [ofWorktree]) : '',
  ].join('');
  return texts;
}
