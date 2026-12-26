/** Pull requests, issues and work items at Bitbucket and Azure DevOps. */
import { useEffect, useState } from 'react';
import {
  FORGES, type ClientRuntimeState, type Forge, type ForgeItem, type ForgeList, type GoodVibesClient, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { useReadings } from '../lib/readings.ts';
import { useAct, type Act } from '../lib/use-act.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useForgeList } from '../lib/use-forge-list.ts';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { SignInForm } from './SignInForm.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

interface ForgesProps {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly state: Pick<ClientRuntimeState, 'connection'>;
  readonly onNotify: Notify;
}

type Typed = Readonly<Record<string, string>>;

const NO_PULL_REQUEST = { title: '', sourceBranch: '', targetBranch: 'main', description: '' };

const idOf = ({ id }: ForgeItem): number => id;

export function Forges({ client, call, state, onNotify }: ForgesProps) {
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const { read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const readModules = (): void => void read<{ readonly modules: ReadonlyArray<{ readonly id: string; readonly enabled: boolean }> }>(
    'modules', 'modules.list', {},
    ({ modules }) => setOff(new Set(modules.flatMap(({ id, enabled }) => (enabled ? [] : [id])))),
  );
  useEffect(() => {
    if (state.connection === 'connected') readModules();
  }, [client, state.connection]);
  return (
    <div className="gv-dest-stack">
      {FORGES.map((forge) => (off.has(forge.moduleId) ? (
        <SwitchedOff key={forge.moduleId} client={client} call={call} moduleId={forge.moduleId} onOn={readModules} onError={tellError}>
          {forge.name} is switched off.
        </SwitchedOff>
      ) : (
        <ForgeCard key={forge.moduleId} forge={forge} client={client} call={call} onNotify={onNotify} />
      )))}
    </div>
  );
}

function ForgeCard({ forge, client, call, onNotify }: Omit<ForgesProps, 'state'> & { readonly forge: Forge }) {
  const [place, setPlace] = useState<Typed>({});
  const { act, isBusy } = useAct(client, onNotify);
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 10 }}>
      <strong>{forge.name}</strong>
      <div className="gv-row-wrap">
        {forge.place.map(({ key, label }) => (
          <input
            key={key}
            className="gv-input"
            style={{ flex: 1, minWidth: 140 }}
            aria-label={`${label} at ${forge.name}`}
            placeholder={label}
            value={place[key] ?? ''}
            onChange={(event) => setPlace((now) => ({ ...now, [key]: event.target.value }))}
          />
        ))}
      </div>
      {forge.lists.map((list) => <ForgeItems key={list.label} list={list} place={place} client={client} onNotify={onNotify} />)}
      <NewPullRequest forge={forge} place={place} call={call} isBusy={isBusy} act={act} />
      <details>
        <summary>Sign-in</summary>
        <div style={{ marginTop: 8 }}>
          <SignInForm
            fields={forge.signIn}
            isBusy={isBusy}
            onSave={(typed) => act(async () => {
              await forge.saveSignIn(call, typed);
              return `Saved the sign-in for ${forge.name}.`;
            })}
          />
        </div>
      </details>
    </div>
  );
}

function ForgeItems({ list, place, client, onNotify }: Pick<ForgesProps, 'client' | 'onNotify'> & { readonly list: ForgeList; readonly place: Typed }) {
  const [isLoading, setLoading] = useState(false);
  const { tellError } = useClientCalls(client, onNotify);
  const at = list.needs.map((key) => place[key]?.trim() ?? '');
  const shown = useForgeList<ForgeItem>(idOf, client, at.join('/'));
  const noun = list.label.toLowerCase();
  const load = async (): Promise<void> => {
    setLoading(true);
    await shown.load((from, cursor) => list.readPage((method, params, options) => from.call(method, params, options), place, cursor), tellError);
    setLoading(false);
  };
  return (
    <div className="gv-dest-stack" style={{ gap: 6 }}>
      <div className="gv-row-between">
        <strong>{list.label}{forgeListCount(shown)}</strong>
        <button type="button" className="gv-btn" disabled={!client || isLoading || at.includes('')} onClick={() => void load()}>
          {isLoading ? 'Loading…' : shown.isLoaded ? 'Load again' : `Show the ${noun}`}
        </button>
      </div>
      <ForgeListRows list={shown} noun={noun}>
        {({ name, title, state, url }) => (
          <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(url)}>
            <span>{name} {title}</span>
            <span className="gv-pill">{state}</span>
          </button>
        )}
      </ForgeListRows>
    </div>
  );
}

function NewPullRequest({ forge, place, call, isBusy, act }: {
  readonly forge: Forge;
  readonly place: Typed;
  readonly call: ProgramRpcCall;
  readonly isBusy: boolean;
  readonly act: Act;
}) {
  const [typed, setTyped] = useState(NO_PULL_REQUEST);
  const isPlaced = forge.place.every(({ key }) => place[key]?.trim());
  const create = async (): Promise<void> => {
    const isCreated = await act(async () => {
      const { name, title } = await forge.createPullRequest(call, place, {
        title: typed.title.trim(),
        sourceBranch: typed.sourceBranch.trim(),
        targetBranch: typed.targetBranch.trim() || 'main',
        ...(typed.description.trim() ? { description: typed.description.trim() } : {}),
      });
      return `Created the pull request ${name}: ${title}`;
    });
    if (isCreated) setTyped((now) => (now === typed ? NO_PULL_REQUEST : now));
  };
  const field = (key: 'title' | 'sourceBranch' | 'targetBranch', label: string, width?: number) => (
    <input
      className="gv-input"
      style={width ? { width } : { flex: 1, minWidth: 160 }}
      aria-label={label}
      placeholder={label}
      value={typed[key]}
      onChange={(event) => setTyped((now) => ({ ...now, [key]: event.target.value }))}
    />
  );
  return (
    <div className="gv-dest-stack" style={{ gap: 6 }}>
      <strong>New pull request</strong>
      <div className="gv-row-wrap">
        {field('title', 'Title')}
        {field('sourceBranch', 'From the branch', 150)}
        {field('targetBranch', 'Into the branch', 150)}
      </div>
      {typed.title && (
        <textarea
          className="gv-input"
          rows={3}
          aria-label="Description"
          placeholder="Description (if you like)"
          value={typed.description}
          onChange={(event) => setTyped((now) => ({ ...now, description: event.target.value }))}
        />
      )}
      <span>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={isBusy || !isPlaced || !typed.title.trim() || !typed.sourceBranch.trim()}
          onClick={() => void create()}
        >
          Create it
        </button>
      </span>
    </div>
  );
}
