import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { gitSettings, hasOsContainmentBackend } from '@goodvibes/sandbox';
import { look } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import { execHardenedGit, type VcsContainmentOptions } from './index.ts';

/** What the settings that apply in a repository say about its files. */
export interface FileSettings {
  /** Whether Git may store the contents of files in another form than they have on disk. */
  readonly contents: boolean;
  /** The same for links and the executable bit. */
  readonly modes: boolean;
  /** Whether `A` and `a` are the same file. */
  readonly ignoresCase: boolean;
  /** The user's own ignore file, whether it is there or not. */
  readonly excludesFile: string | undefined;
}

const KEYS = '^(core\\.(autocrlf|excludesfile|filemode|ignorecase|symlinks)|attr\\.tree)$';

export async function readFileSettings(top: string, c: VcsContainmentOptions): Promise<FileSettings> {
  const { commonDir, gitDir } = discoverRepoLayout(top);
  const { stdout } = await execHardenedGit(top, ['config', '-z', '--get-regexp', KEYS], c);
  const settings = new Map(stdout.split('\0').filter(Boolean).map((entry) => {
    const end = entry.indexOf('\n');
    return end < 0 ? [entry, 'true'] as const : [entry.slice(0, end), entry.slice(end + 1)] as const;
  }));
  const isOff = (name: string): boolean => /^(?:false|no|off|0|)$/i.test(settings.get(name) ?? 'true');
  const isOn = (name: string): boolean => settings.has(name) && !isOff(name);
  return {
    contents: isOn('core.autocrlf') || settings.has('attr.tree')
      || look(join(commonDir ?? gitDir ?? join(top, '.git'), 'info', 'attributes')) !== undefined,
    modes: isOff('core.filemode') || isOff('core.symlinks'),
    ignoresCase: isOn('core.ignorecase'),
    excludesFile: await findExcludesFile(top, ownIgnoreList(settings.get('core.excludesfile')), c),
  };
}

/** In its sandbox, Git is told where a copy of the user's list is. */
const ownIgnoreList = (set: string | undefined): string | undefined =>
  (set !== undefined && hasOsContainmentBackend() ? gitSettings().ignoreLists.get(set) ?? set : set);

async function findExcludesFile(top: string, set: string | undefined, c: VcsContainmentOptions): Promise<string | undefined> {
  const home = process.env['HOME'] || homedir();
  if (set === undefined) return join(process.env['XDG_CONFIG_HOME'] || join(home, '.config'), 'git', 'ignore');
  if (set.startsWith('~/')) return join(home, set.slice(2));
  if (!/^[~%:]/.test(set)) return set === '' ? undefined : resolve(top, set);
  // The home folder of somebody else, for example.
  const { ok, stdout } = await execHardenedGit(top, ['config', '-z', '--type=path', '--get', 'core.excludesFile'], c);
  const path = ok ? stdout.replace(/\0$/, '') : '';
  return path === '' ? undefined : resolve(top, path);
}
