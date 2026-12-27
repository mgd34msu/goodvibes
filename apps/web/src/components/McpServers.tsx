/** The MCP servers: a new one, and those there are, with how each one stands and what can be done with it. */
import { useEffect, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import {
  isMcpServerConnected,
  isMcpServerLeaving,
  isSigningIn,
  mcpLeftOutToolsLine,
  mcpNotKeptLine,
  mcpServerAfterCallsLine,
  mcpServerNeedLabel,
  mcpServerNextLine,
  mcpServerSignInLine,
  mcpServerStateLabel,
  splitCommandLine,
  toolCountText,
  typedSecret,
  variableChanges,
  type McpNotKept,
  type McpServerStanding,
  type McpServerVariable,
  type McpVariableDraft,
  type ProjectRecord,
} from '@goodvibes/contracts';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-place.ts';
import { isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useTypedPlace } from '../lib/typed-place.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { McpProjectSelect } from './McpProjectSelect.tsx';
import { McpKeyFields, McpServerForm, McpVariableFields, variablesToKeep } from './McpServerForm.tsx';
import { McpServerSignIn } from './McpServerSignIn.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';

interface McpServer extends McpServerStanding {
  readonly id: string;
  readonly transport: string;
  /** The folder of the only project that gets its tools. */
  readonly project?: string | undefined;
  readonly lastError?: string | undefined;
  readonly changedTools?: readonly string[] | undefined;
  /** Its address or its command, without the secrets in it. */
  readonly target?: string | undefined;
  readonly variables?: readonly McpServerVariable[] | undefined;
  readonly toolCount: number;
}

interface NewServer {
  readonly id: string;
  readonly command: string;
  readonly url: string;
  readonly project: string;
  readonly key: string;
  readonly keyHeader: string;
  readonly variables: readonly McpVariableDraft[];
}

const NOTHING_TYPED: NewServer = { id: '', command: '', url: '', project: '', key: '', keyHeader: '', variables: [] };
const SMALL = { fontSize: 11 } as const;

export function McpServers({ client, call, isConnected, projects, activeCwd, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly projects: readonly ProjectRecord[];
  readonly activeCwd?: string | undefined;
  readonly onNotify: Notify;
}) {
  const [servers, setServers] = useState<readonly McpServer[]>([]);
  const [typed, setTyped] = useTypedPlace('typed.mcp.new', NOTHING_TYPED, ({ project, variables }) => ({ ...NOTHING_TYPED, project, variables: variablesToKeep(variables) }));
  /** The server that is being changed. */
  const [openId, setOpenId] = usePlaceState<string | undefined>('places.mcp', undefined);
  const [reconnectingId, setReconnectingId] = useState<string>();
  const [removing, setRemoving] = useState<McpServer>();
  const [isAskingForProject, setAskingForProject] = useState(false);
  const { readings, read } = useReadings(client);
  const reading = readings['servers'];
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;

  const readServers = (why: WhyRead): Promise<void> => (
    read<{ readonly servers: readonly McpServer[] }>('servers', 'mcp.servers.list', {}, ({ servers: all }) => setServers(all), why)
  );
  useReadingByItself(client, isConnected, undefined, (why) => void readServers(why));

  // A server can end or come back at any time. One that is being started is up or has failed any moment.
  const isReading = useRef(false);
  const again = servers.some(({ isStarting }) => isStarting) ? 1_000 : 5_000;
  useEffect(() => {
    if (!isConnected) return undefined;
    const timer = setInterval(() => {
      if (isReading.current) return;
      isReading.current = true;
      void readServers({}).finally(() => { isReading.current = false; });
    }, again);
    return () => clearInterval(timer);
  }, [client, isConnected, again]);

  /** Does it, and reads the servers again however it went. */
  const change = (work: () => Promise<string>): Promise<boolean> => act(async () => {
    try {
      return await work();
    } finally {
      void readServers({ isChanged: true });
    }
  });

  const type = (part: Partial<NewServer>): void => setTyped((now) => ({ ...now, ...part }));
  const add = async (): Promise<void> => {
    const { id, command, url, project, key, keyHeader } = typed;
    const variables = variableChanges(typed.variables);
    if (command.trim() && url.trim()) {
      onNotify('A server has a command or an address, not both. Empty one of the two fields.', 'error');
      return;
    }
    if (!url.trim() && 'problem' in variables) {
      onNotify(variables.problem, 'error');
      return;
    }
    if (url.trim() && keyHeader.trim() && !key.trim()) {
      onNotify('The header is there, but no key.', 'error');
      return;
    }
    const how = url.trim()
      ? {
          transport: 'http',
          url: url.trim(),
          ...(key.trim() ? { key: { value: typedSecret(key), ...(keyHeader.trim() ? { header: keyHeader.trim() } : {}) } } : {}),
        }
      : {
          transport: 'stdio',
          command: splitCommandLine(command),
          // The program of one project runs in its folder, as one added in the terminal does.
          ...(project ? { cwd: project } : {}),
          ...('changes' in variables ? { variables: variables.changes } : {}),
        };
    await change(async () => {
      const added = await call('mcp.servers.add', { id: id.trim(), project, waitForStart: false, ...how }) as { readonly id: string };
      setTyped((now) => (now === typed ? NOTHING_TYPED : now));
      return `"${added.id}" is saved and is being started.`;
    });
  };
  const addThoseOfProject = (): Promise<boolean> => change(async () => {
    const { imported, warnings } = await call('mcp.servers.importProjectConfig', { workspaceRoot: activeCwd, waitForStart: false }) as {
      readonly imported: readonly string[];
      readonly warnings: readonly string[];
    };
    const what = imported.length === 0
      ? 'There is no new server in .mcp.json'
      : `${imported.map((id) => `"${id}"`).join(', ')} ${imported.length === 1 ? 'is saved and is' : 'are saved and are'} being started`;
    return [what, ...warnings].join('. ');
  });
  const giveToProject = (id: string, project: string): Promise<boolean> => change(async () => {
    await call('mcp.servers.add', { id, replace: true, project });
    const only = projects.find(({ path }) => path === project)?.name ?? project;
    return project ? `Only ${only} gets the tools of "${id}" now.` : `All projects get the tools of "${id}" now.`;
  });
  const useTools = (id: string): Promise<boolean> => change(async () => {
    const { afterCalls } = await call('mcp.repin', { id }) as { readonly afterCalls?: boolean };
    return afterCalls ? `"${id}": ${mcpServerAfterCallsLine('change')}` : `The new and changed tools of "${id}" are used now.`;
  });
  const reconnect = async (id: string): Promise<void> => {
    setReconnectingId(id);
    await change(async () => {
      const { toolNames = [], afterCalls, isStarting } = await call('mcp.servers.reconnect', { id, waitForStart: false }) as {
        readonly toolNames?: readonly string[];
        readonly afterCalls?: boolean;
        readonly isStarting?: boolean;
      };
      if (afterCalls) return `"${id}": ${mcpServerAfterCallsLine('reconnect')}`;
      return isStarting ? `"${id}" is being started.` : `"${id}" is connected again, with ${toolCountText(toolNames.length)}.`;
    });
    setReconnectingId(undefined);
  };
  const save = (id: string, what: Readonly<Record<string, unknown>>): Promise<boolean> => change(async () => {
    const { notKept } = await call('mcp.servers.add', { id, replace: true, waitForStart: false, ...what }) as { readonly notKept?: readonly McpNotKept[] };
    return `Saved. "${id}" is being started with it. ${mcpNotKeptLine(notKept) ?? ''}`.trim();
  });

  const isAddable = typed.id.trim() !== '' && (typed.command.trim() !== '' || typed.url.trim() !== '');
  return (
    <div className="gv-dest-grid">
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (isAddable && !isOff) void add();
        }}
      >
        <strong>Add an MCP Server</strong>
        <Field label="Name">
          <input {...AS_TYPED} className="gv-input" placeholder="memory" value={typed.id} onChange={(event) => type({ id: event.target.value })} />
        </Field>
        <Field label="Command that starts it" help="For example npx -y @modelcontextprotocol/server-memory">
          <input {...AS_TYPED} className="gv-input gv-mono" value={typed.command} onChange={(event) => type({ command: event.target.value })} />
        </Field>
        <Field label="Or its address, when it runs elsewhere">
          <input {...AS_TYPED} className="gv-input gv-mono" type="url" placeholder="https://…" value={typed.url} onChange={(event) => type({ url: event.target.value })} />
        </Field>
        {typed.url.trim() ? (
          <McpKeyFields
            value={typed.key}
            header={typed.keyHeader}
            label="Key, if the server wants one"
            onValue={(key) => type({ key })}
            onHeader={(keyHeader) => type({ keyHeader })}
          />
        ) : typed.command.trim() ? (
          <McpVariableFields drafts={typed.variables} onChange={(variables) => type({ variables })} />
        ) : null}
        <McpProjectSelect label="Projects that get its tools" projects={projects} value={typed.project} onChange={(project) => type({ project })} />
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !isAddable}>Add It</button>
        <button type="button" className="gv-btn" disabled={isOff || !activeCwd || activeCwd === '.'} onClick={() => setAskingForProject(true)}>
          <Upload size={13} /> Add Those in .mcp.json
        </button>
      </form>
      <div className="gv-card">
        <strong>MCP Servers{reading?.isShown ? ` (${servers.length})` : ''}</strong>
        <ReadingLine reading={reading} what="The MCP servers" onLoad={() => void readServers({ isByPerson: true })} />
        {isRead(reading) && servers.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>None is added yet.</div>}
        {servers.map((server) => {
          const { id, changedTools, lastError } = server;
          const nextLine = mcpServerNextLine(server);
          if (isMcpServerLeaving(server)) {
            return (
              <div key={id} data-row={id}>
                <strong>{id}</strong> <span className="gv-pill gv-pill-warn">{mcpServerStateLabel(server)}</span>
                <div className="gv-muted" role="status" style={SMALL}>{nextLine}</div>
              </div>
            );
          }
          const leftOutLine = mcpLeftOutToolsLine(server.leftOutTools);
          const isUp = isMcpServerConnected(server);
          const isStarting = server.isStarting === true && !isUp;
          const isWaiting = mcpServerNeedLabel(server) !== undefined || isStarting || (!isUp && server.nextRetryAt !== undefined);
          const isProgram = server.transport === 'stdio';
          /** The field is there by itself when the server wants a key, and otherwise on demand. */
          const showsKey = server.needsKey !== undefined && !isSigningIn(server);
          const takesKey = !isSigningIn(server) && !server.signedIn;
          const close = (): void => setOpenId((now) => (now === id ? undefined : now));
          return (
            <div key={id} data-row={id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="gv-row-between" style={{ gap: 8, alignItems: 'flex-start' }}>
                <div style={{ minWidth: 0 }}>
                  <strong>{id}</strong>{' '}
                  <span className={`gv-pill ${isWaiting ? 'gv-pill-warn' : isUp ? 'gv-pill-ok' : 'gv-pill-danger'}`}>{mcpServerStateLabel(server)}</span>
                  {isUp && ` ${toolCountText(server.toolCount)}`}
                  <div className="gv-muted" style={SMALL}>{isProgram ? 'A program GoodVibes starts' : 'A server at an address'}</div>
                  {lastError && !isSigningIn(server) && !isStarting && (
                    <div style={{ ...SMALL, color: 'var(--gv-danger, #f87171)', overflowWrap: 'anywhere' }}>{lastError}</div>
                  )}
                  {nextLine && <div className="gv-muted" role="status" style={SMALL}>{nextLine}</div>}
                  {leftOutLine && <div className="gv-muted" style={{ ...SMALL, overflowWrap: 'anywhere' }}>{leftOutLine}</div>}
                  {changedTools && (
                    <div className="gv-muted" style={SMALL}>
                      {changedTools.length > 0 ? `New or changed tools, not used yet: ${changedTools.join(', ')}` : 'Its tools changed.'}
                    </div>
                  )}
                </div>
                <div className="gv-row-wrap" style={{ justifyContent: 'flex-end' }}>
                  <McpProjectSelect label={`Projects that get the tools of ${id}`} projects={projects} value={server.project ?? ''} onChange={(project) => void giveToProject(id, project)} />
                  {changedTools && <button type="button" className="gv-btn" disabled={isOff} onClick={() => void useTools(id)}>Use these tools</button>}
                  {!showsKey && (
                    <button type="button" className="gv-btn" aria-expanded={openId === id} onClick={() => setOpenId((now) => (now === id ? undefined : id))}>Change</button>
                  )}
                  {!isStarting && (
                    <button type="button" className="gv-btn" disabled={isOff} onClick={() => void reconnect(id)}>
                      {!isUp ? 'Try again' : reconnectingId === id ? 'Reconnecting…' : 'Reconnect'}
                    </button>
                  )}
                  <button type="button" className="gv-btn gv-btn-danger" disabled={isOff} onClick={() => setRemoving(server)}>Remove</button>
                </div>
              </div>
              {showsKey && (
                <span role="status" style={{ fontSize: 12, color: 'var(--warn)' }}>
                  {mcpServerSignInLine({ needsKey: server.needsKey, needsSignIn: server.needsSignIn })}
                </span>
              )}
              {client && <McpServerSignIn client={client} server={server} onChanged={() => void readServers({ isChanged: true })} onNotify={onNotify} />}
              {(showsKey || openId === id) && (
                <McpServerForm
                  server={server}
                  takesKey={takesKey}
                  save={(what) => save(id, what)}
                  onProblem={(problem) => onNotify(problem, 'error')}
                  {...(showsKey ? {} : { onClose: close })}
                />
              )}
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        open={removing !== undefined}
        title={`Remove "${removing?.id ?? ''}"?`}
        message={`Its saved ${removing?.transport === 'stdio' ? 'variables are' : 'key and sign-in are'} removed with it.`}
        confirmLabel="Remove"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          const id = removing?.id;
          setRemoving(undefined);
          void change(async () => {
            const { afterCalls } = await call('mcp.servers.remove', { id }) as { readonly afterCalls?: boolean };
            return afterCalls ? `"${id}": ${mcpServerAfterCallsLine('remove')}` : `"${id}" is removed.`;
          });
        }}
      />
      <ConfirmDialog
        open={isAskingForProject}
        title="Add the MCP Servers of This Project?"
        message={`"${activeCwd ?? ''}/.mcp.json" names programs and addresses. GoodVibes adds them all and starts the programs on this computer. Do it only for a project you trust.`}
        confirmLabel="Add Them"
        danger
        onCancel={() => setAskingForProject(false)}
        onConfirm={() => {
          setAskingForProject(false);
          void addThoseOfProject();
        }}
      />
    </div>
  );
}
