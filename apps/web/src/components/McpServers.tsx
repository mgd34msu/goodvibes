/** The MCP servers: a new one, and those there are, with how each one stands and what can be done with it. */
import { useEffect, useState, type ComponentProps } from 'react';
import { Upload } from 'lucide-react';
import {
  isMcpServerConnected,
  isMcpServerLeaving,
  isSigningIn,
  MCP_LOOK_EVERY_MS,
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
import { placeBefore, useKeptPlace } from '../lib/page-state.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useTypedPlace } from '../lib/use-form-state.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { McpProjectSelect } from './McpProjectSelect.tsx';
import { McpKeyFields, McpServerForm, McpVariableFields, variablesToKeep } from './McpServerForm.tsx';
import { McpServerSignIn } from './McpServerSignIn.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface McpServer extends McpServerStanding {
  readonly id: string;
  readonly transport: string;
  /** The folder of the only project that gets its tools. */
  readonly project?: string | undefined;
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

interface Listed {
  readonly servers: readonly McpServer[];
  /** The servers with something typed in their form. */
  readonly typedIn: ReadonlySet<string>;
  /** Those of them that were removed elsewhere, as they were and where they stood. Their form stays until it is closed. */
  readonly gone: ReadonlyArray<{ readonly server: McpServer; readonly at: number }>;
}

const NOTHING_LISTED: Listed = { servers: [], typedIn: new Set(), gone: [] };

const serverIn = (servers: readonly McpServer[], id: string): McpServer | undefined => servers.find((one) => one.id === id && !isMcpServerLeaving(one));
const goneIn = (gone: Listed['gone'], id: string): McpServer | undefined => gone.find(({ server }) => server.id === id)?.server;

function rowsOf({ servers, gone }: Listed): readonly McpServer[] {
  const rows = servers.filter(({ id }) => !goneIn(gone, id));
  for (const { server, at } of gone) rows.splice(at, 0, servers.find(({ id }) => id === server.id) ?? server);
  return rows;
}

function withServers(before: Listed, servers: readonly McpServer[]): Listed {
  const { typedIn } = before;
  // The first ones that are read: those that are gone still know where they stood before the page was loaded again
  if (before.servers.length === 0) return { servers, typedIn, gone: before.gone.filter(({ server }) => !serverIn(servers, server.id)) };
  const gone = rowsOf(before).flatMap(({ id }, at) => {
    const server = typedIn.has(id) && !serverIn(servers, id) ? goneIn(before.gone, id) ?? serverIn(before.servers, id) : undefined;
    return server ? [{ server, at }] : [];
  });
  return { servers, typedIn, gone };
}

function withTyped(now: Listed, id: string, isTyped: boolean): Listed {
  if (now.typedIn.has(id) === isTyped) return now;
  const typedIn = new Set(now.typedIn);
  if (isTyped) typedIn.add(id);
  else typedIn.delete(id);
  return { ...now, typedIn, gone: now.gone.filter(({ server }) => typedIn.has(server.id)) };
}

export function McpServers({ client, call, isConnected, changes, projects, activeCwd, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Another number whenever a server was added, changed or removed, or stands differently. */
  readonly changes: number | undefined;
  readonly projects: readonly ProjectRecord[];
  readonly activeCwd?: string | undefined;
  readonly onNotify: Notify;
}) {
  const [listed, setListed] = useState<Listed>(() => {
    const wasGone = placeBefore<Listed['gone']>('places.mcp.gone') ?? [];
    return { ...NOTHING_LISTED, typedIn: new Set(wasGone.map(({ server }) => server.id)), gone: wasGone };
  });
  const { servers, typedIn, gone } = listed;
  useKeptPlace('places.mcp.gone', () => gone);
  const [typed, setTyped] = useTypedPlace('typed.mcp.new', NOTHING_TYPED, ({ project, variables }) => ({ ...NOTHING_TYPED, project, variables: variablesToKeep(variables) }));
  /** The server that is being changed. After the page was loaded again also those with something typed in their form. */
  const [openIds, setOpenIds] = useState<readonly string[]>(() => placeBefore('places.mcp.open') ?? []);
  useKeptPlace('places.mcp.open', () => [...new Set([...openIds, ...typedIn])]);
  const [reconnectingId, setReconnectingId] = useState<string>();
  const [removing, setRemoving] = useState<McpServer>();
  const [isAskingForProject, setAskingForProject] = useState(false);
  const { readings, read } = useReadings(client);
  const reading = readings['servers'];
  const { act, isBusy } = useAct(client, onNotify, () => setListed(NOTHING_LISTED));
  const isOff = isBusy || !isConnected;

  const readServers = (why: WhyRead): Promise<void> => (
    read<{ readonly servers: readonly McpServer[] }>('servers', 'mcp.servers.list', {}, ({ servers: all }) => setListed((now) => withServers(now, all)), why)
  );
  useReadingByItself(client, isConnected, changes, (why) => void readServers(why));
  useEffect(() => {
    if (!isConnected) return undefined;
    const timer = setInterval(() => void readServers({}), MCP_LOOK_EVERY_MS);
    return () => clearInterval(timer);
  }, [client, isConnected]);
  // It can have been removed elsewhere while it is asked about here
  useOnChange([servers], () => setRemoving((asked) => asked && serverIn(servers, asked.id)));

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
  /** Saves one that was removed elsewhere while it was being changed here. */
  const addAgain = ({ id, transport, project = '' }: McpServer, what: Readonly<Record<string, unknown>>): Promise<boolean> => change(async () => {
    await call('mcp.servers.add', {
      id, transport, project, waitForStart: false,
      ...(project && transport === 'stdio' ? { cwd: project } : {}),
      ...what,
    });
    return `"${id}" is saved and is being started.`;
  });
  const setTypedIn = (id: string, isTyped: boolean): void => setListed((now) => withTyped(now, id, isTyped));
  const closeForm = (id: string): void => {
    setOpenIds((now) => now.filter((other) => other !== id));
    setTypedIn(id, false);
  };
  const formOf = (server: McpServer, about: Pick<ComponentProps<typeof McpServerForm>, 'isRemoved' | 'isWanted' | 'takesKey' | 'save'>) => (
    <McpServerForm
      // Another one when it became a program or an address: what is typed for the one is nothing for the other
      key={server.transport === 'stdio' ? 'program' : 'address'}
      server={server}
      onProblem={(problem) => onNotify(problem, 'error')}
      onTyped={(isTyped) => setTypedIn(server.id, isTyped)}
      onClose={() => closeForm(server.id)}
      {...about}
    />
  );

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
        <LoadStatusLine reading={reading} what="The MCP servers" onLoad={() => void readServers({ isByPerson: true })} />
        {isUpToDate(reading) && servers.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>None is added yet.</div>}
        {rowsOf(listed).map((server) => {
          const { id, changedTools, lastError } = server;
          const nextLine = mcpServerNextLine(server);
          const was = goneIn(gone, id);
          const isLeaving = isMcpServerLeaving(server);
          if (was || isLeaving) {
            return (
              <div key={id} data-row={id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div>
                  <strong>{id}</strong> {isLeaving && <span className="gv-pill gv-pill-warn">{mcpServerStateLabel(server)}</span>}
                  {isLeaving && <div className="gv-muted" role="status" style={SMALL}>{nextLine}</div>}
                </div>
                {was && formOf(was, { isRemoved: true, takesKey: true, save: (what) => addAgain(was, what) })}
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
          const isOpen = openIds.includes(id) || typedIn.has(id);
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
                  {nextLine && <div className="gv-muted" role="status" style={{ ...SMALL, overflowWrap: 'anywhere' }}>{nextLine}</div>}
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
                    <button type="button" className="gv-btn" aria-expanded={isOpen} onClick={() => (isOpen ? closeForm(id) : setOpenIds([id]))}>Change</button>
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
              {(showsKey || isOpen) && formOf(server, { isWanted: showsKey, takesKey, save: (what) => save(id, what) })}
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
          if (!removing) return;
          const { id } = removing;
          setRemoving(undefined);
          // Its form goes with it, and stays as it is when that fails
          setTypedIn(id, false);
          void change(async () => {
            const { afterCalls } = await call('mcp.servers.remove', { id }) as { readonly afterCalls?: boolean };
            return afterCalls ? `"${id}": ${mcpServerAfterCallsLine('remove')}` : `"${id}" is removed.`;
          }).then((isRemoved) => {
            if (isRemoved) closeForm(id);
            else if (typedIn.has(id)) setTypedIn(id, true);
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
