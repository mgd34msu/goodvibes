/** The agent programs that GoodVibes talks to through ACP: those that are there, and adding and removing them. */
import { useEffect, useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { AGENT_REMOVE_NOTE, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { programKey, type ProgramAccountSettings } from '@goodvibes/contracts/programs';
import { useReadings } from '../lib/use-readings.ts';
import { WithFullRights } from '../lib/rights.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ImportButton } from './ImportButton.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface AcpAgent {
  readonly id: string;
  readonly displayName: string;
  readonly binary: string;
  readonly args: readonly string[];
  readonly source: 'first-party' | 'registry' | 'custom';
  /** Its program is on the computer of GoodVibes. Older services don't say. */
  readonly installed?: boolean | undefined;
  /** Something was set or entered for it, which goes when it is removed. */
  readonly hasSettings?: boolean | undefined;
}

interface KnownAgent {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly binary: string;
  readonly args: readonly string[];
  readonly installed: boolean;
}

interface InstallAnswer {
  /** The agent that was typed in; the others are of a list. */
  readonly descriptor?: Pick<AcpAgent, 'installed'> | undefined;
  readonly installed?: ReadonlyArray<{ readonly name: string }> | undefined;
  readonly rejected?: ReadonlyArray<{ readonly id: string; readonly reason: string }> | undefined;
}

const COMES_FROM = { 'first-party': undefined, registry: 'from a list', custom: 'added by you' } as const;

const NotFound = () => <span className="gv-muted" style={{ fontSize: 12 }}>not found on this computer</span>;

const NOTHING = { id: '', name: '', command: '', args: '', address: '' };

const commandLine = ({ binary, args }: { readonly binary: string; readonly args: readonly string[] }): string => [binary, ...args].join(' ');

export function AcpAgentsPanel({ client, call, connected, accounts, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly connected: boolean;
  /** Others than before mean that the agents are read again. */
  readonly accounts: readonly ProgramAccountSettings[] | undefined;
  readonly onNotify: Notify;
}) {
  const [agents, setAgents] = useState<readonly AcpAgent[]>([]);
  const [known, setKnown] = useState<readonly KnownAgent[]>([]);
  const [typed, setTyped] = useState(NOTHING);
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !connected;

  const readAgents = (isByPerson?: boolean): Promise<void> => read<{ readonly agents: readonly AcpAgent[]; readonly presets: readonly KnownAgent[] }>(
    'agents', 'acp.agents.list', {},
    (answer) => {
      setAgents(answer.agents);
      setKnown(answer.presets);
    },
    { isByPerson },
  );
  useEffect(() => {
    if (connected) void readAgents();
  }, [client, connected, accounts]);

  /** The list is read again also when it failed: a list of agents may have been added in part. */
  const change = (work: () => Promise<string>): Promise<boolean> => act(work).finally(() => void readAgents());

  const add = (event: FormEvent): void => {
    event.preventDefault();
    const id = typed.id.trim();
    const address = typed.address.trim();
    const emptied = emptiedSince();
    void change(async () => {
      if (!address) {
        const name = typed.name.trim() || id;
        const command = typed.command.trim();
        const { descriptor } = await call('acp.agents.install', {
          id, name, command, args: typed.args.split(/\r?\n/).filter((line) => line !== ''),
        }) as InstallAnswer;
        return descriptor?.installed === false
          ? `Added ${name}. It can't start yet: ${command} was not found on the computer of GoodVibes.`
          : `Added ${name}.`;
      }
      const { installed = [], rejected = [] } = await call('acp.agents.install', {
        registryUrl: address,
        ...(id ? { agentId: id } : {}),
      }) as InstallAnswer;
      const left = id ? [] : rejected;
      return [
        installed.length ? `Added ${installed.map(({ name }) => name).join(', ')}.` : 'This list has no agent that can be added.',
        ...left.map((agent) => `Not added: ${agent.id}. ${agent.reason}`),
      ].join(' ');
    }).then((isAdded) => {
      if (!isAdded) return;
      const left = {
        id: emptied(typed.id),
        name: emptied(typed.name),
        command: emptied(typed.command),
        args: emptied(typed.args),
        address: emptied(typed.address),
      };
      setTyped((now) => ({
        id: left.id(now.id),
        name: left.name(now.name),
        command: left.command(now.command),
        args: left.args(now.args),
        address: left.address(now.address),
      }));
    });
  };

  const field = (key: 'id' | 'name' | 'command' | 'address', label: string, example?: string) => (
    <Field label={label}>
      <input
        {...AS_TYPED}
        className="gv-input"
        placeholder={example}
        value={typed[key]}
        onChange={(event) => setTyped((now) => ({ ...now, [key]: event.target.value }))}
      />
    </Field>
  );
  const missing = known.filter(({ id }) => !agents.some((agent) => agent.id === id));

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="acp-agents-panel">
      <strong>ACP agents</strong>
      <span className="gv-muted" style={{ fontSize: 12 }}>
        Agent programs that GoodVibes talks to through the Agent Client Protocol. You choose one for a conversation.
      </span>
      <LoadStatusLine reading={readings['agents']} what="The ACP agents" onLoad={() => void readAgents(true)} />
      {agents.map((agent) => (
        <div key={agent.id} className="gv-row-between" data-row={agent.id} style={{ flexWrap: 'wrap', gap: 6 }}>
          <span style={{ minWidth: 0 }}>
            <strong>{agent.displayName}</strong>{' '}
            {COMES_FROM[agent.source] && <span className="gv-pill">{COMES_FROM[agent.source]}</span>}{' '}
            {agent.installed === false && <NotFound />}
            <div className="gv-muted gv-mono" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{commandLine(agent)}</div>
          </span>
          <WithFullRights><span className="gv-row-wrap">
            <ImportButton className="gv-btn" program={programKey('acp', agent.id)} />
            {agent.source !== 'first-party' && (
              <button
                type="button"
                className="gv-btn gv-btn-danger"
                disabled={isOff}
                aria-label={`Remove ${agent.displayName}`}
                aria-describedby={agent.hasSettings ? `removes-${agent.id}` : undefined}
                onClick={() => void change(async () => {
                  await call('acp.agents.remove', { id: agent.id });
                  return `Removed ${agent.displayName}.`;
                })}
              >
                <Trash2 size={12} /> Remove
              </button>
            )}
            {agent.source !== 'first-party' && agent.hasSettings && (
              <span id={`removes-${agent.id}`} className="gv-muted" style={{ fontSize: 11 }}>{AGENT_REMOVE_NOTE}</span>
            )}
          </span></WithFullRights>
        </div>
      ))}
      <WithFullRights>{missing.length > 0 && <strong>Not added yet</strong>}
      {missing.map((agent) => (
        <div key={agent.id} className="gv-row-between" data-row={agent.id} style={{ flexWrap: 'wrap', gap: 6 }}>
          <span style={{ minWidth: 0 }}>
            <strong>{agent.displayName}</strong> {!agent.installed && <NotFound />}
            <div className="gv-muted" style={{ fontSize: 12 }}>{agent.description}</div>
            <div className="gv-muted gv-mono" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{commandLine(agent)}</div>
          </span>
          <button
            type="button"
            className="gv-btn"
            disabled={isOff}
            aria-label={`Add ${agent.displayName}`}
            onClick={() => void change(async () => {
              await call('acp.agents.install', { id: agent.id, name: agent.displayName, command: agent.binary, args: [...agent.args] });
              return `Added ${agent.displayName}.`;
            })}
          >
            <Plus size={12} /> Add
          </button>
        </div>
      ))}
      <form className="gv-dest-stack" style={{ gap: 6 }} onSubmit={add}>
        <strong>Add another one</strong>
        {field('id', 'Short name of the agent', 'my-agent')}
        {field('name', 'Name of the agent as it is shown')}
        {field('command', 'Command of the agent, or its path', 'my-agent')}
        <Field label="Arguments of the agent, one per line">
          <textarea
            {...AS_TYPED}
            className="gv-input gv-mono"
            rows={2}
            value={typed.args}
            onChange={(event) => setTyped((now) => ({ ...now, args: event.target.value }))}
          />
        </Field>
        <span className="gv-muted" style={{ fontSize: 12 }}>
          Or from a list on the web: its address, and the short name of one agent. Without a short name, all agents of the list are added.
        </span>
        {field('address', 'Address of a list of agents', 'https://example.com/agents.json')}
        <span>
          <button
            type="submit"
            className="gv-btn gv-btn-accent"
            disabled={isOff || (!typed.address.trim() && (!typed.id.trim() || !typed.command.trim()))}
          >
            <Plus size={12} /> {typed.address.trim() ? 'Add from the list' : 'Add it'}
          </button>
        </span>
      </form></WithFullRights>
    </div>
  );
}
