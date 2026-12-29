/** The page an MCP server has for one of its tools, in a frame kept apart from the web app. */
import { useCallback, useEffect, useInsertionEffect, useRef, useState, type RefObject } from 'react';
import { AppWindow, Code, RefreshCw } from 'lucide-react';
import { isRefused, whyNotDone, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { CallOfPage, McpCallResult, ToolActivitySummary } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { isTauriDesktop } from '../lib/desktop-bridge.ts';
import { safeAtob } from '../lib/file-bytes.ts';
import { isFields, newPageToken, PageBridge, PageRequestError } from '../lib/mcp-app-bridge.ts';
import { highestPage, pageLooks, pageSurroundings } from '../lib/mcp-app-context.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { makePageSafe } from '../lib/safe-page.ts';
import { isStepUpCancelledError, isStepUpRequiredError, quietly } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';
import { PageFrame } from './PageFrame.tsx';
import { TextInBlocks } from './TextInBlocks.tsx';

type Fields = Readonly<Record<string, unknown>>;
type Call = ReturnType<typeof useStepUpRpc>['callWithStepUp'];

export interface PlaceOfPage {
  readonly server: string;
  readonly uri: string;
  /** What it is called where it is chosen. */
  readonly title?: string | undefined;
}

export interface McpAppFrameProps {
  readonly client: GoodVibesClient | null;
  /** Missing for a call an earlier version has stored; the service finds it then. */
  readonly page?: PlaceOfPage | undefined;
  readonly sessionId?: string | undefined;
  /** The call the page belongs to. Without one it is opened by itself. */
  readonly call?: {
    readonly turnId: string;
    readonly callId: string;
    readonly status: ToolActivitySummary['status'];
  } | undefined;
  readonly httpBaseUrl?: string | undefined;
  /** Set when the page is to go: it is told first, so that it can keep what it holds, and `onClosed` follows. */
  readonly isClosing?: boolean | undefined;
  readonly onClosed?: (() => void) | undefined;
  /** Nobody opens it now: it was open when the app was loaded again. */
  readonly isBack?: boolean | undefined;
}

const LOWEST_PAGE = 60;
const FIRST_HEIGHT = 240;
/** So long a page may take to keep what it holds before it goes. */
const TEARDOWN_WAIT_MS = 1_000;
/** The word of the script in a page comes before the frame says that it has loaded, or right after it. */
const NO_PAGE_AFTER_MS = 250;

/** The address the service gives a page under, with the rule of its own that comes along. */
export function buildMcpAppFrameUrl(httpBaseUrl: string | undefined, { server, uri }: PlaceOfPage, sessionId?: string, navToken?: string): string {
  const query = new URLSearchParams({ uri, ...(sessionId ? { sessionId } : {}), ...(navToken ? { navToken } : {}) });
  const path = `/api/mcp/apps/${encodeURIComponent(server)}?${query.toString()}`;
  try {
    const { protocol, origin, pathname } = new URL((httpBaseUrl ?? '').trim());
    if (protocol === 'http:' || protocol === 'https:') return `${origin}${pathname.replace(/\/+$/, '')}${path}`;
  } catch {
    // Then it is at the web app's own address.
  }
  return path;
}

/** A frame cannot send a key along and does not reach another origin, so the page is fetched and put into it there. */
function isFetched(client: GoodVibesClient | null, address: string): boolean {
  if (!client) return false;
  if (client.getActiveTransport?.() === 'relay' || client.getActiveRoute?.()?.kind === 'relay' || client.getAuthToken?.() || isTauriDesktop()) return true;
  const own = window.location?.origin;
  try {
    return Boolean(own) && own !== 'null' && new URL(address, window.location.href).origin !== own;
  } catch {
    return true;
  }
}

function htmlOf(answer: unknown): string | undefined {
  const contents: readonly unknown[] = isFields(answer) && Array.isArray(answer['contents']) ? answer['contents'] : [];
  const items = contents.filter(isFields).filter(({ text, blob }) => typeof text === 'string' || typeof blob === 'string');
  const item = items.find(({ mimeType }) => typeof mimeType === 'string' && mimeType.toLowerCase().includes('html')) ?? items[0];
  if (typeof item?.['text'] === 'string') return item['text'];
  const decoded = typeof item?.['blob'] === 'string' ? safeAtob(item['blob']) : null;
  if (!decoded) return undefined;
  const bytes = new Uint8Array(decoded.length);
  for (let at = 0; at < decoded.length; at += 1) bytes[at] = decoded.charCodeAt(at);
  return new TextDecoder().decode(bytes);
}

function shownJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

/** What the page wants and only the person can say; `other` goes on "The page wants to". */
type Wanted =
  | { readonly tool: string; readonly args: Fields }
  | { readonly url: string }
  | { readonly other: string };
type Wish = { readonly id: number; readonly answer: (isAllowed: boolean) => void; readonly isRunning?: boolean | undefined } & Wanted;

interface PageProps {
  readonly client: GoodVibesClient | null;
  readonly place: PlaceOfPage;
  readonly sessionId: string | undefined;
  readonly httpBaseUrl: string | undefined;
  /** What the page is told about its call; `undefined` while that is being read, `null` when there is none. */
  readonly told: CallOfPage | null | undefined;
  readonly callId: string | undefined;
  readonly isClosing: boolean;
  readonly onClosed: (() => void) | undefined;
  readonly onOpenAgain: () => void;
  /** The person opened it, so the passkey may be asked for. */
  readonly isByPerson: boolean;
  readonly callWithStepUp: Call;
}

function Page({ client, place, sessionId, httpBaseUrl, told, callId, isClosing, onClosed, onOpenAgain, isByPerson, callWithStepUp }: PageProps) {
  const { server, uri } = place;
  const [token] = useState(newPageToken);
  const [address] = useState(() => buildMcpAppFrameUrl(httpBaseUrl, place, sessionId, token));
  // A page that is open goes on when the connection takes another way.
  const [mustFetch, setMustFetch] = useState(() => isFetched(client, address));
  const frame = useRef<HTMLIFrameElement | null>(null);
  const room = useRef<HTMLDivElement | null>(null);
  const [html, setHtml] = useState<string>();
  /** Whether what is at the address has come. */
  const [isThere, setThere] = useState(false);
  const [problem, setProblem] = useState<string>();
  /** Why it isn't there until the person opens it again. */
  const [unopened, setUnopened] = useState<string>();
  const [hasLeft, setLeft] = useState(false);
  const [height, setHeight] = useState(FIRST_HEIGHT);
  const [wishes, setWishes] = useState<readonly Wish[]>([]);
  const [forAgent, setForAgent] = useState('');
  const [source, setSource] = useState('');
  const [isReadingSource, setReadingSource] = useState(false);
  const [sourceProblem, setSourceProblem] = useState<string>();
  const lastWish = useRef(0);

  const at = { serverName: server, ...(sessionId ? { sessionId } : {}) };

  /** What the page still has to hear about its call since it last said that it is ready. */
  const due = useRef({ isReady: false, input: false, end: false });
  const waitsForCall = useRef<Array<() => void>>([]);

  const wish = (what: Wanted): { readonly id: number; readonly isAllowed: Promise<boolean> } => {
    lastWish.current += 1;
    const id = lastWish.current;
    return { id, isAllowed: new Promise((answer) => { setWishes((all) => [...all, { ...what, id, answer }]); }) };
  };
  const isOver = (id: number): void => setWishes((all) => all.filter((one) => one.id !== id));

  /** Does what the page wants once the person allows it. */
  const onceAllowed = async <T,>(what: Wanted, work: () => Promise<T>): Promise<T> => {
    const { id, isAllowed } = wish(what);
    try {
      if (!(await isAllowed)) throw new PageRequestError(-32001, 'The user did not allow this.');
      setWishes((all) => all.map((one) => (one.id === id ? { ...one, isRunning: true } : one)));
      return await work();
    } finally {
      isOver(id);
    }
  };

  /** A page asks at any time by itself. Where that needs the passkey, the person first reads what the page wants. */
  const pass = async <T,>(method: string, params: Record<string, unknown>, what: Wanted): Promise<T> => {
    try {
      return await (client ? quietly(client)(method, params) as Promise<T> : callWithStepUp<T>(method, params));
    } catch (error) {
      if (!isStepUpRequiredError(error)) throw error;
    }
    return onceAllowed(what, () => callWithStepUp<T>(method, params));
  };

  const callTool = async ({ name, arguments: input }: Fields): Promise<Fields> => {
    if (typeof name !== 'string' || !name.trim()) throw new PageRequestError(-32602, 'The name of the tool is missing.');
    const tool = name.trim();
    const args = isFields(input) ? input : {};
    const use = async (approved: boolean): Promise<Fields> => {
      const call: ProgramRpcCall = client && !approved ? quietly(client) : callWithStepUp;
      const { result, output, ok, error } = await call('mcp.apps.callTool', { ...at, toolName: tool, args, approved }) as {
        result?: McpCallResult;
        output?: string;
        ok: boolean;
        error?: string;
      };
      return result ?? { content: [{ type: 'text', text: output || error || '' }], ...(ok ? {} : { isError: true }) };
    };
    try {
      return await use(false);
    } catch (error) {
      if (!isStepUpRequiredError(error) && !isRefused(error, 'APPROVAL_NEEDED')) throw error;
    }
    return onceAllowed({ tool, args }, () => use(true));
  };

  const openLink = async ({ url }: Fields): Promise<Fields> => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new PageRequestError(-32602, 'Only web addresses can be opened.');
    const { id, isAllowed } = wish({ url });
    const isOpened = await isAllowed;
    isOver(id);
    if (!isOpened) throw new PageRequestError(-32001, 'The user did not open the link.');
    return {};
  };

  const tellAgent = async ({ content, structuredContent }: Fields): Promise<Fields> => {
    if (!sessionId) throw new PageRequestError(-32000, 'This page was not opened from a chat, so there is no agent to tell.');
    const context = { ...(content === undefined ? {} : { content }), ...(structuredContent === undefined ? {} : { structuredContent }) };
    const { text } = await pass<{ text: string }>('mcp.apps.updateModelContext', { ...at, uri, context }, { other: 'tell the agent something for your next message' });
    setForAgent(text);
    return {};
  };

  const initialize = async (): Promise<Fields> => {
    // What the page is told first already says for which tool it is there.
    if (toldNow.current === undefined) await new Promise<void>((resolve) => { waitsForCall.current.push(resolve); });
    const tool = toldNow.current?.tool;
    return {
      protocolVersion: '2026-01-26',
      hostInfo: { name: 'GoodVibes', version: GOODVIBES_VERSION },
      hostCapabilities: {
        openLinks: {},
        serverTools: {},
        serverResources: {},
        sandbox: { permissions: {}, csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } },
        ...(sessionId ? { updateModelContext: { text: {}, structuredContent: {} } } : {}),
      },
      hostContext: {
        ...pageSurroundings(),
        containerDimensions: roomOf(room.current),
        ...(tool ? { toolInfo: { ...(callId ? { id: callId } : {}), tool } } : {}),
      },
    };
  };

  const request = async (method: string, params: Fields): Promise<Fields> => {
    switch (method) {
      case 'ui/initialize': return initialize();
      case 'ping': return {};
      case 'tools/call': return callTool(params);
      case 'resources/read': {
        if (typeof params['uri'] !== 'string') throw new PageRequestError(-32602, 'The address of the resource is missing.');
        const { contents } = await pass<{ contents: readonly unknown[] }>(
          'mcp.apps.readResource',
          { ...at, uri: params['uri'] },
          { other: `read ${params['uri']} of ${server}` },
        );
        return { contents };
      }
      case 'ui/open-link': return openLink(params);
      case 'ui/update-model-context': return tellAgent(params);
      case 'ui/request-display-mode': return { mode: 'inline' };
      default: throw new PageRequestError(-32601, `GoodVibes does not offer "${method}" to pages.`);
    }
  };

  const bridge = useRef<PageBridge | undefined>(undefined);
  const toldNow = useRef(told);
  toldNow.current = told;

  const tellOfCall = (): void => {
    const now = toldNow.current;
    if (!now || !due.current.isReady) return;
    if (due.current.input) {
      due.current.input = false;
      void bridge.current?.tell('ui/notifications/tool-input', { arguments: now.arguments });
    }
    if (!due.current.end || now.status === 'running') return;
    due.current.end = false;
    if (now.result) void bridge.current?.tell('ui/notifications/tool-result', now.result);
    else void bridge.current?.tell('ui/notifications/tool-cancelled', { reason: 'The call was stopped.' });
  };

  const notice = (method: string, params: Fields): void => {
    if (method === 'ui/notifications/initialized') {
      due.current = { isReady: true, input: true, end: true };
      tellOfCall();
    } else if (method === 'ui/notifications/size-changed' && typeof params['height'] === 'number' && Number.isFinite(params['height'])) {
      setHeight(Math.max(LOWEST_PAGE, Math.ceil(params['height'])));
    }
  };

  const now = useRef({ request, notice });
  now.current = { request, notice };

  // Before the page can say its first word. The page hands over its port only once and stays while another tab is shown, so
  // this goes on meanwhile, unlike the other effects.
  useInsertionEffect(() => {
    const made = new PageBridge(() => frame.current?.contentWindow, token, {
      request: (method, params) => now.current.request(method, params),
      notice: (method, params) => now.current.notice(method, params),
      left: () => setLeft(true),
    });
    bridge.current = made;
    window.addEventListener('message', made.receive);
    return () => {
      window.removeEventListener('message', made.receive);
      made.close();
    };
  }, [token, mustFetch]);

  useEffect(() => {
    if (told !== undefined) for (const resolve of waitsForCall.current.splice(0)) resolve();
    tellOfCall();
  }, [told]);

  useSurroundings(room, (change) => { if (due.current.isReady) void bridge.current?.tell('ui/notifications/host-context-changed', change); });

  useEffect(() => {
    // It is there already when its tab is opened again.
    if (!mustFetch || html !== undefined) return undefined;
    const gone = new AbortController();
    const call: ProgramRpcCall = client && !isByPerson ? quietly(client) : callWithStepUp;
    void call('mcp.apps.readResource', { ...at, uri }, { signal: gone.signal }).then(async (answer) => {
      if (gone.signal.aborted) return;
      const found = htmlOf(answer);
      if (found === undefined) throw new Error('The MCP server gave no page that can be shown.');
      const safe = await makePageSafe(found, { navigationRevokeToken: token }, gone.signal);
      if (!gone.signal.aborted) setHtml(safe);
    }).catch((error: unknown) => {
      if (gone.signal.aborted) return;
      if (isStepUpCancelledError(error)) setUnopened('You closed the question for your passkey, so the page was not opened.');
      else if (isStepUpRequiredError(error)) setUnopened('Over this connection, the page is only opened with your passkey.');
      else setProblem(errMsg(error));
    });
    return () => gone.abort();
    // What a page is made of does not change while it is open.
  }, [mustFetch]);

  /** Without the script in it, what the service gave was no page but the reason why there is none; fetching tells it. */
  const onAddressLoad = (): void => {
    const made = bridge.current;
    made?.loaded();
    setThere(true);
    setTimeout(() => { if (made?.isWithoutPage) setMustFetch(true); }, NO_PAGE_AFTER_MS);
  };

  useEffect(() => {
    if (!isClosing) return undefined;
    if (!due.current.isReady || !bridge.current) {
      onClosed?.();
      return undefined;
    }
    let isDone = false;
    const done = (): void => {
      if (!isDone) onClosed?.();
      isDone = true;
    };
    const timer = setTimeout(done, TEARDOWN_WAIT_MS);
    void bridge.current.ask('ui/resource-teardown', {}).then(done);
    return () => {
      isDone = true;
      clearTimeout(timer);
    };
  }, [isClosing]);

  const showSource = async (): Promise<void> => {
    if (source) {
      setSource('');
      return;
    }
    setReadingSource(true);
    setSourceProblem(undefined);
    try {
      setSource(htmlOf(await callWithStepUp('mcp.apps.readResource', { ...at, uri })) ?? '');
    } catch (error) {
      if (!isStepUpCancelledError(error)) setSourceProblem(errMsg(error));
    } finally {
      setReadingSource(false);
    }
  };

  const [asked] = hasLeft ? [] : wishes;
  const title = told?.tool?.title ?? told?.tool?.name ?? place.title ?? uri;
  const style = { width: '100%', height: Math.min(height, highestPage()), border: 0, display: 'block' } as const;

  return (
    <div className="gv-card gv-dest-stack" data-testid="mcp-app-frame" style={{ gap: 8 }}>
      <div className="gv-row-wrap" style={{ justifyContent: 'space-between' }}>
        <span className="gv-row-wrap" style={{ minWidth: 0 }}>
          <AppWindow size={13} style={{ flex: 'none' }} />
          <strong style={{ overflowWrap: 'anywhere' }}>{title}</strong>
          <span className="gv-muted">{server}</span>
        </span>
        <button type="button" className="gv-btn" disabled={!client || isReadingSource} title={uri} onClick={() => void showSource()}>
          <Code size={12} /> {source ? 'Hide the source' : 'Show the source'}
        </button>
      </div>
      {forAgent && (
        <details data-testid="mcp-app-for-agent" style={{ fontSize: 12 }}>
          <summary>The agent reads this from the page with your next message</summary>
          <pre className="gv-code" style={{ maxHeight: 160, overflow: 'auto' }}>{forAgent}</pre>
        </details>
      )}
      {asked && (
        <div key={asked.id} className="gv-banner-warn" role="alert" data-testid="mcp-app-asks" style={{ fontSize: 12 }}>
          {'tool' in asked ? (
            <>
              <span>The page wants to use <strong>{asked.tool}</strong> of {server}.</span>
              {Object.keys(asked.args).length > 0 && (
                <pre className="gv-code" style={{ maxHeight: 160, overflow: 'auto', marginTop: 4 }}>{shownJson(asked.args)}</pre>
              )}
            </>
          ) : (
            <span style={{ overflowWrap: 'anywhere' }}>
              The page wants to {'url' in asked ? <>open <strong>{asked.url}</strong></> : `${asked.other}.`}
            </span>
          )}
          <div className="gv-row" style={{ gap: 6, marginTop: 6 }}>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={asked.isRunning}
              onClick={(event) => {
                // The second click of a double click would be for what is asked next.
                if (event.detail > 1) return;
                if ('url' in asked) void openExternalUrl(asked.url);
                asked.answer(true);
              }}
            >
              {'url' in asked ? 'Open' : asked.isRunning ? 'Running…' : 'Allow'}
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={asked.isRunning}
              onClick={(event) => { if (!(event.detail > 1)) asked.answer(false); }}
            >
              {'url' in asked ? 'Don\'t open' : 'Don\'t allow'}
            </button>
          </div>
        </div>
      )}
      {problem && <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>{whyNotDone('The page could not be loaded', problem)}</div>}
      {hasLeft || unopened ? (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
          <span>{unopened ?? 'The page was closed because it went to another address.'}</span>
          <button type="button" className="gv-btn" onClick={onOpenAgain}><RefreshCw size={12} /> Open it again</button>
        </div>
      ) : (
        <div ref={room} style={{ border: '1px solid var(--line)', borderRadius: 6, overflow: 'hidden' }} hidden={problem !== undefined && html === undefined && mustFetch}>
          {!mustFetch ? (
            <>
              {!isThere && <div className="gv-muted" style={{ fontSize: 12, padding: 8 }}>Loading the page…</div>}
              <iframe
                ref={(element) => {
                  // There is none while another tab is shown, but the page is still there
                  if (element) frame.current = element;
                }}
                title={title}
                sandbox="allow-scripts"
                src={address}
                referrerPolicy="no-referrer"
                onLoad={onAddressLoad}
                style={style}
              />
            </>
          ) : html === undefined ? (
            <div className="gv-muted" style={{ fontSize: 12, padding: 8 }}>Loading the page…</div>
          ) : (
            <PageFrame
              frameRef={frame}
              title={title}
              html={html}
              onLoad={() => bridge.current?.loaded()}
              onLeft={() => {
                bridge.current?.close();
                setLeft(true);
              }}
              style={style}
            />
          )}
        </div>
      )}
      {sourceProblem && <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>{whyNotDone('The source could not be loaded', sourceProblem)}</div>}
      {source && <TextInBlocks text={source} maxHeight={240} />}
    </div>
  );
}

const roomOf = (place: HTMLElement | null): Fields => ({
  ...(place?.clientWidth ? { width: place.clientWidth } : {}),
  maxHeight: highestPage(),
});

/** Says when the page gets other colors or another room. */
function useSurroundings(place: RefObject<HTMLElement | null>, changed: (change: Fields) => void): void {
  const tell = useRef(changed);
  tell.current = changed;
  /** What the page knows. */
  const known = useRef<{ looks: string; room: string }>(undefined);
  useEffect(() => {
    const now = known.current ??= { looks: JSON.stringify(pageLooks()), room: JSON.stringify(roomOf(place.current)) };
    const onLooks = (): void => {
      const next = pageLooks();
      if (JSON.stringify(next) === now.looks) return;
      now.looks = JSON.stringify(next);
      tell.current(next);
    };
    const onRoom = (): void => {
      const next = roomOf(place.current);
      if (JSON.stringify(next) === now.room) return;
      now.room = JSON.stringify(next);
      tell.current({ containerDimensions: next });
    };
    // Its tab is opened again
    onLooks();
    onRoom();
    const attributes = typeof MutationObserver === 'function' ? new MutationObserver(onLooks) : undefined;
    attributes?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('resize', onRoom);
    const size = typeof ResizeObserver === 'function' ? new ResizeObserver(onRoom) : undefined;
    if (place.current) size?.observe(place.current);
    return () => {
      attributes?.disconnect();
      size?.disconnect();
      window.removeEventListener('resize', onRoom);
    };
  }, [place]);
}

export function McpAppFrame({ client, page, sessionId, call, httpBaseUrl, isClosing = false, onClosed, isBack = false }: McpAppFrameProps) {
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [told, setTold] = useState<CallOfPage | null>();
  const [problem, setProblem] = useState<string>();
  /** Counts up when the page is to begin anew. */
  const [opened, setOpened] = useState(0);
  /** A page of another computer is another page, and nobody opened that one until it is opened again. */
  const host = useRef({ client, count: 0, openedBefore: isBack ? 0 : -1 });
  if (host.current.client !== client) host.current = { client, count: host.current.count + 1, openedBefore: opened };
  const { turnId, callId, status } = call ?? {};

  useEffect(() => {
    if (!client || !sessionId || !turnId || !callId) {
      setTold(null);
      return undefined;
    }
    let isGone = false;
    void client.call<CallOfPage>('mcp.apps.ofCall', { sessionId, turnId, callId }).then((found) => {
      if (isGone) return;
      setTold(found);
      setProblem(undefined);
    }, (error: unknown) => {
      if (isGone) return;
      setProblem(errMsg(error));
      setTold((before) => before ?? null);
    });
    return () => { isGone = true; };
  }, [client, sessionId, turnId, callId, status]);

  const openAgain = useCallback(() => setOpened((count) => count + 1), []);
  const server = page?.server ?? told?.server;
  const uri = page?.uri ?? told?.uri;
  const isMissing = !server || !uri;

  // Nothing there that could be told.
  useEffect(() => {
    if (isClosing && isMissing) onClosed?.();
  }, [isClosing, isMissing, onClosed]);

  return (
    <>
      {isMissing
        ? problem === undefined
          ? <div className="gv-muted" style={{ fontSize: 12 }}>Loading the page…</div>
          : <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>{whyNotDone('The page could not be loaded', problem)}</div>
        : (
          <Page
            key={`${opened} ${host.current.count} ${server} ${uri} ${sessionId ?? ''} ${callId ?? ''}`}
            client={client}
            place={{ server, uri, title: page?.title }}
            sessionId={sessionId}
            httpBaseUrl={httpBaseUrl}
            told={told}
            callId={callId}
            isClosing={isClosing}
            onClosed={onClosed}
            onOpenAgain={openAgain}
            isByPerson={opened > host.current.openedBefore}
            callWithStepUp={callWithStepUp}
          />
        )}
      {problem && !isMissing && (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>{whyNotDone('The page could not be told about its call', problem)}</div>
      )}
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </>
  );
}
