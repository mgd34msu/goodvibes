/** Has GoodVibes watch the checks of a branch on GitHub: the one of the open project, until another is typed. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { takenOut, useKeptForm, useSending } from '../lib/kept-form.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useProjectRemotes } from '../lib/use-project-remotes.ts';
import { AS_TYPED } from './FormField.tsx';

export function WatchChecksForm({ client, isConnected, hostId, cwd, from, onAdded, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly cwd: string;
  /** Where repairs of a check that fails belong to. */
  readonly from: Readonly<Record<string, unknown>>;
  readonly onAdded: () => void;
  readonly onNotify: Notify;
}) {
  const { remotes } = useProjectRemotes(client, isConnected, cwd);
  const [typed, type] = useKeptForm(hostId, `checks:${cwd}`);
  const [isSending, send] = useSending(`${hostId}:checks:${cwd}`, onNotify);
  const own = remotes?.repositories.find(({ forge, isSetUp }) => forge === 'github' && isSetUp);
  const ownName = own?.forge === 'github' ? `${own.owner}/${own.repo}` : '';
  const repository = typed['repository'] ?? ownName;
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
      className="gv-card"
      onSubmit={(event) => {
        event.preventDefault();
        watch();
      }}
    >
      <strong>Watch GitHub Checks</strong>
      {field('repository', 'Repository on GitHub, as owner/name', 'owner/name', repository)}
      {field('branch', 'Branch or commit', 'Branch or commit', branch)}
      <button type="submit" className="gv-btn gv-btn-accent" disabled={!client || isSending || !isReady}>Watch</button>
    </form>
  );
}
