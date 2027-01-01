/** Has GoodVibes watch the checks of a branch on GitHub: the one of the open project, until another is typed. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { whatWatchDoes } from '@goodvibes/client-runtime/ci-check-text';
import { takenOut, useKeptForm, useSending } from '../lib/form-draft.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useProjectRemotes } from '../lib/use-project-remotes.ts';
import { ForgeServerMismatch } from './ForgeServerMismatch.tsx';
import { AS_TYPED } from './FormField.tsx';

export function WatchChecksForm({ client, isConnected, hostId, cwd, from, isPart = false, onAdded, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly cwd: string;
  /** The open project. Failures are repaired there if it has the repository. */
  readonly from: Readonly<Record<string, unknown>>;
  /** It stands below what it belongs to, which names it and has the card. */
  readonly isPart?: boolean | undefined;
  readonly onAdded: () => void;
  readonly onNotify: Notify;
}) {
  const { remotes } = useProjectRemotes(client, isConnected, cwd);
  const [typed, type] = useKeptForm(hostId, `checks:${cwd}`);
  const [isSending, send] = useSending(`${hostId}:checks:${cwd}`, onNotify);
  const onGitHub = remotes?.repositories.flatMap((one) => (one.forge === 'github' ? [{ ...one, name: `${one.owner}/${one.repo}` }] : [])) ?? [];
  const own = onGitHub.find(({ isSetUp }) => isSetUp);
  const repository = typed['repository'] ?? own?.name ?? '';
  // It isn't filled in: the checks would be looked for on the server that is set up.
  const elsewhere = own ? undefined : onGitHub.find(({ name }) => repository === '' || repository.trim() === name);
  const branch = typed['branch'] ?? (own ? remotes?.branch ?? own.mainBranch : undefined) ?? 'main';
  const [owner = '', repo = '', ...rest] = repository.split('/').map((part) => part.trim());
  const isReady = owner !== '' && repo !== '' && rest.length === 0 && branch.trim() !== '';
  const watch = (): void => {
    if (!client || !isReady) return;
    const isOut = takenOut({ repository: typed['repository'], branch: typed['branch'] });
    void send(async () => {
      await client.call('ci.watch.add', { ...from, owner, repo, ref: branch.trim() });
      type(isOut);
      onAdded();
      return `Watching the checks of ${owner}/${repo} now.`;
    });
  };
  const field = (name: 'repository' | 'branch', label: string, placeholder: string, value: string) => (
    <input
      {...AS_TYPED}
      className="gv-input"
      aria-label={label}
      placeholder={placeholder}
      value={value}
      onChange={(event) => type(() => ({ [name]: event.target.value }))}
      onBlur={() => { if (!typed[name]?.trim()) type(() => ({ [name]: undefined })); }}
    />
  );
  return (
    <form
      className={isPart ? 'gv-dest-stack' : 'gv-card'}
      onSubmit={(event) => {
        event.preventDefault();
        watch();
      }}
    >
      {!isPart && <strong>Watch GitHub Checks</strong>}
      {elsewhere && <ForgeServerMismatch server={elsewhere.server} forge="GitHub" />}
      {field('repository', 'Repository on GitHub, as owner/name', 'owner/name', repository)}
      {field('branch', 'Branch or commit', 'Branch or commit', branch)}
      <div className="gv-muted">{whatWatchDoes(onGitHub.some(({ name }) => name.toLowerCase() === `${owner}/${repo}`.toLowerCase()) ? 'the open project' : undefined)}</div>
      <button type="submit" className="gv-btn gv-btn-accent" disabled={!client || isSending || !isReady}>Watch</button>
    </form>
  );
}
