/**
 * Git LFS sends its files from a hook of the repository, and GoodVibes pushes without those: a command can have written them. Without
 * its files, a server refuses the push, or people get no more than their names. So GoodVibes has Git LFS send them first. That runs in
 * the sandbox of the commands, for the settings of the repository can name programs that it starts, and signs in just as it does there.
 * Only the programs that the person has set for it in their own settings run outside, as they do when GoodVibes checks files out.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import {
  betweenFolders, gitSettings, hasOsContainmentBackend, makeCommonFolder, openGitServers, ownTransfers, PrivateFolder, runContained, untilSandboxIsKnown, type ContainedRunResult, type GitServersFor,
} from '@goodvibes/sandbox';
import { listGit, nameText, readGit } from './file-names.ts';
import { isGitContained } from './git-runner.ts';
import { discoverRepoLayout, type DiscoveredRepoLayout } from './hardening.ts';
import { execHardenedGit, type VcsContainmentOptions } from './index.ts';
import { settingsOutside } from './external-filter-settings.ts';
import { personFor } from './sign-in.ts';

/** Its folder is there once it has kept a file, unless that is elsewhere. */
async function usesLfs(cwd: string, { gitDir, commonDir = gitDir }: DiscoveredRepoLayout, c: VcsContainmentOptions): Promise<boolean> {
  if (commonDir === undefined) return false;
  return existsSync(join(commonDir, 'lfs')) || gitSettings().lfsStorage !== undefined || (await execHardenedGit(cwd, ['config', '--get', 'lfs.storage'], c)).ok;
}

/** What Git has in place of a file is no longer than this. */
const MOST_IN_PLACE = 1024;

/** The files of Git LFS in the commits that the remote doesn't have yet, as far as is known here, by what they are called there. */
async function filesToSend(cwd: string, remote: string, commit: string, c: VcsContainmentOptions): Promise<ReadonlyMap<string, string>> {
  const names = new Map<string, string>();
  await listGit(cwd, ['rev-list', '--objects', `--filter=blob:limit=${MOST_IN_PLACE}`, commit, '--not', `--remotes=${remote}`], c, (line) => {
    const [object, name] = [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)];
    if (object !== '' && name !== '') names.set(object, nameText(name));
  }, '\n');
  const files = new Map<string, string>();
  if (names.size === 0) return files;
  const contents = await readGit(cwd, ['cat-file', '--batch'], { ...c, input: Buffer.from([...names.keys()].map((object) => `${object}\n`).join('')) });
  for (let at = 0; at < contents.length;) {
    const end = contents.indexOf('\n', at);
    if (end < 0) break;
    const [object = '', kind, size = '0'] = contents.toString('latin1', at, end).split(' ');
    const next = end + 1 + Number(size) + 1;
    const [, file] = kind === 'blob' ? /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:[^\n]+\n)*?oid sha256:([0-9a-f]{64})\n/.exec(contents.toString('latin1', end + 1, next)) ?? [] : [];
    if (file !== undefined && !files.has(file)) files.set(file, names.get(object) ?? '');
    at = next;
  }
  return files;
}

/** How far it has come, and what else says nothing about why it has ended. */
const NOT_WHY = /^(?:Uploading LFS objects: |Git LFS upload failed:|Locking support detected |Remote "[^"]*" does not support the Git LFS locking|\$ git config lfs\.|hint: |GET - |Errors logged to |Use `git lfs logs )/;
/** Nobody is asked here, and GoodVibes says itself why it doesn't sign in. */
const ASKS = /could not read (?:Username|Password)|^batch response: Git credentials for .* not found/;

/** What GoodVibes says in the name of SSH. It stands between what SSH said about the same, and that can be many lines. */
const ABOUT_SSH = /^(?:This computer (?:doesn't know the key of|has no SSH key that) |\S+ has another key than the one this computer )[^]*\./m;

/** What Git LFS said, with the names of the files in place of what they are called there, and what GoodVibes has to say about it. */
function whyNot(said: string, files: ReadonlyMap<string, string>, notes: readonly string[]): string {
  const [aboutSsh] = said.split('\n').flatMap((line) => ABOUT_SSH.exec(line.trim()) ?? []);
  if (aboutSsh !== undefined) return aboutSsh;
  const lines = said.split('\n').map((line) => line.trim()).filter((line) => line && !NOT_WHY.test(line) && !(notes.length > 0 && ASKS.test(line))).map((line) => line
    .replace(/^(?:warning: Authentication error: Authentication required|batch response): /, '')
    .replace(/^\((missing|corrupt)\) (.+) \([0-9a-f]{64}\)$/, (_all, how: string, name: string) => `"${name}" is ${how === 'missing' ? 'not' : 'damaged'} on this computer`)
    .replace(/^\[([0-9a-f]{64})\] /, (all, file: string) => (files.has(file) ? `"${files.get(file)}": ` : all))
    // The server says it, and Git LFS says it again behind that.
    .replace(/^(.*?)(\S.*): \[\d+\] \2$/, '$1$2')
    .replace(/[.\s]+$/, ''));
  const why = firstChars([...new Set(lines)].slice(0, 6).join('; '), 800) || (notes.length > 0 ? '' : 'it did not say why');
  return [...(why === '' ? [] : [`${why}.`]), ...notes].join(' ');
}

const listed = (names: readonly string[]): string => {
  const shown = names.slice(0, 5).map((name) => `"${name}"`).join(', ');
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
};

/** What Git and Git LFS say is read here. */
const IN_ENGLISH = { LC_ALL: 'C' };

/**
 * Has Git LFS send files, `args` say which. It takes the programs that the person has set for that, and those run outside, unless all of
 * Git has to stay in the sandbox: then it does without them. On a computer without a sandbox, Git LFS gets the settings of the repository
 * without the programs in them.
 */
async function send(
  args: readonly string[], top: string, layout: DiscoveredRepoLayout, c: VcsContainmentOptions, input: Uint8Array,
): Promise<Pick<ContainedRunResult, 'exitCode' | 'stdout' | 'stderr' | 'newFileNotes'>> {
  const isAllInside = isGitContained(c);
  const { gitDir = '', commonDir = gitDir } = layout;
  const place = await PrivateFolder.make('git-filters');
  try {
    const settings = gitSettings();
    let made: string | undefined;
    const common = (): string => (made ??= makeCommonFolder(place, commonDir, settingsOutside(layout, settings.lfsStorage)));
    const own = isAllInside ? undefined : ownTransfers(place, { worktree: top, gitDir, commonDir, common, settings, person: personFor(top, layout) });
    const gitServers: GitServersFor = { folders: [top], mayPush: () => true, namesGit: true, isOwn: true, actionsAt: own?.actionsAt };
    const secrets = own?.secrets ?? {};
    const options = {
      input, signal: c.signal, cwd: top, workspaceRoot: top, onStart: (pid: number) => place.begun(pid), around: own?.around, endMark: own?.endMark, allowSecretEnvKeys: Object.keys(secrets),
    };
    const env: Record<string, string> = { ...IN_ENGLISH, ...own?.env, ...secrets };
    if (isAllInside || hasOsContainmentBackend()) {
      // Without the folder of a session, it would find nothing in the home folder.
      return await runContained(args, { ...options, boundary: 'required', useBubblewrap: true, gitServers, sessionFolder: place.makeSessionFolder(), env, forGit: own?.forGit });
    }
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: own?.forGit.settings ?? settings.withoutPrograms, GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: gitDir, GIT_COMMON_DIR: common(), GIT_WORK_TREE: top,
    });
    const servers = await openGitServers(gitServers);
    try {
      servers.addTo(env, { sandboxedWithBwrap: false, containmentStatus: 'active' });
      const [git = '', ...rest] = args;
      const argv = [git, ...(own ? [] : betweenFolders.flatMap(([key, value]) => ['-c', `${key}=${value}`])), ...rest];
      const res = await runContained(argv, { ...options, boundary: 'host-allowed', env, allowDangerousEnvKeys: Object.keys(env) });
      return { ...res, newFileNotes: servers.notes(`${res.stdout}\n${res.stderr}`) };
    } finally {
      servers.end();
    }
  } finally {
    place.remove();
  }
}

/**
 * Sends the files of Git LFS that belong to a push of this branch to these addresses of a remote. What comes back is the commit to
 * push: while files were on their way, another one can have been made. Undefined when the repository doesn't use Git LFS. It throws when
 * a file can't be sent, and then nothing may be pushed.
 */
export async function sendLfsFiles(
  cwd: string, { remote, branch, addresses }: { readonly remote: string; readonly branch: string; readonly addresses: readonly string[] }, c: VcsContainmentOptions = {},
): Promise<string | undefined> {
  await untilSandboxIsKnown();
  const layout = discoverRepoLayout(cwd);
  if (!(await usesLfs(cwd, layout, c))) return undefined;
  const top = layout.worktreeRoot ?? cwd;
  const ref = `refs/heads/${branch}`;
  const head = await execHardenedGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], c);
  const commit = head.stdout.trim();
  // The push itself says that there is no such branch.
  if (!head.ok || commit === '') return undefined;
  const input = Buffer.from(`${ref} ${commit} ${ref} ${'0'.repeat(commit.length)}\n`);
  for (const address of addresses) {
    // It goes by the last one that the settings name.
    const way = addresses.length > 1 ? ['-c', `remote.${remote}.pushurl=${address}`] : [];
    const { exitCode, stdout, stderr, newFileNotes = [] } = await send(['git', ...way, 'lfs', 'pre-push', remote, address], top, layout, c, input);
    if (exitCode === 0) continue;
    const said = `${stderr}\n${stdout}`;
    const isMissing = /^git: 'lfs' is not a git command/m.test(said);
    const files = await filesToSend(cwd, remote, commit, c).catch((): ReadonlyMap<string, string> => new Map());
    if (isMissing && files.size === 0) continue;
    const named = [...files].filter(([file, name]) => said.includes(file) || said.includes(`) ${name} (`));
    const names = [...new Set((named.length > 0 ? named : [...files]).map(([, name]) => name))];
    const why = isMissing ? 'Git LFS is not installed on this computer. Install it from https://git-lfs.com and push again.' : whyNot(said, files, newFileNotes);
    const where = address.replace(/^(https:\/\/)[^/@]*@/i, '$1');
    throw new Error(names.length > 0
      ? `Nothing was pushed, because Git LFS could not send ${listed(names)} to ${where}: ${why}`
      : `Nothing was pushed, because Git LFS did not agree to a push to ${where}: ${why}`);
  }
  return commit;
}
