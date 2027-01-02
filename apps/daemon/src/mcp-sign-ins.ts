/**
 * Signing in to the MCP servers that GoodVibes connects itself. A screen is led through it step by step; the
 * command line starts and ends it with the same two calls.
 */
import { z } from 'zod';
import { RefusedError, type ModuleContext, type ProgramSignIn } from '@goodvibes/contracts';
import {
  checkedReturnAddress,
  orAborted,
  SignInFlows,
  signInReturnOf,
  type SignInReturn,
  type SignInSource,
  type SignInStage,
} from '@goodvibes/driver-core';
import { CloudAddressError, ensurePrivateSafeTmpCwd, isCloudMetadataHost } from '@goodvibes/sandbox';
import {
  assertSafeOAuthUrl,
  buildMcpOAuthPkceAuthorization,
  discoverAuthorizationServerMetadata,
  discoverProtectedResourceMetadata,
  exchangeMcpOAuthCode,
  McpHttpClient,
  McpOAuthNoRegistrationError,
  mcpOAuthSecretKey,
  McpUnauthorizedError,
  oauthTokenMatchesServerUrl,
  ownMcpOAuthClient,
  registerMcpOAuthClient,
  validateMcpOAuthRedirectUri,
  type BearerChallenge,
  type McpOAuthClientRegistration,
  type McpOAuthTokenRecord,
} from '@goodvibes/tools-core';
import type { DaemonContext, PendingMcpOAuthFlow } from './daemon-context.ts';
import { withoutAuthorization } from './mcp-keys.ts';
import { clientSecretReader, mcpSignInReach, normalizeMcpUrlForComparison, parseSaved, resolveMcpRecordSecretRefs, runWithMcpServerLock } from './mcp-manager.ts';
import { askingDevice } from './rpc-program-sign-ins.ts';

const SERVER_ID = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

const pendingMeta = new WeakMap<
  PendingMcpOAuthFlow,
  {
    readonly existedAtStart: boolean;
    readonly expectedServerUrl: string;
    readonly allowHttp?: boolean | undefined;
    readonly approvedPrivateHosts?: ReadonlySet<string> | undefined;
  }
>();

const SIGN_IN_WAITS_MS = 10 * 60_000;

/** Ends the sign-ins whose page was opened too long ago, for instance before the computer slept. */
export function endExpiredMcpSignIns(flows: Map<string, PendingMcpOAuthFlow>): void {
  for (const [state, flow] of [...flows]) {
    if (Date.now() - flow.createdAt <= SIGN_IN_WAITS_MS) continue;
    flows.delete(state);
    flow.onEnd?.('The sign-in took too long. Start it again.');
  }
}

/** The sign-ins to these servers are kept with those to the programs, under this key. */
export function mcpSignInKey(id: string): string {
  return JSON.stringify(['own-mcp-server', id]);
}

function assertRunning({ live, daemonShutdownAbort, sink }: DaemonContext): void {
  if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) throw new Error('GoodVibes is stopping.');
}

/** Where a server is; nothing when there is none of this name. A running one may still be where it was before a change. */
function serverAt({ mcpClients, sink }: DaemonContext, id: string): { readonly transport?: string | undefined; readonly url?: string | undefined } | undefined {
  const saved = sink.db
    .query<{ transport: string; url: string | null }, [string]>('SELECT transport, url FROM mcp_servers WHERE id = ?')
    .get(id);
  return saved ? { transport: saved.transport, url: saved.url ?? undefined } : mcpClients.get(id)?.client.config;
}

/** The refusal of a server that is asked without a sign-in, in the way it is connected: it may name the place of the details for one. */
async function refusalWithoutSignIn(
  { mcpClients, secrets }: DaemonContext,
  id: string,
  url: string,
  transport: 'http' | 'sse',
): Promise<BearerChallenge | undefined> {
  let client: McpHttpClient | undefined;
  try {
    const running = mcpClients.get(id)?.client.config;
    const headers = (running?.url === url ? running.headers : undefined)
      ?? await resolveMcpRecordSecretRefs(secrets, parseSaved(secrets.get(`mcp.${id}.headers`)), 'header');
    client = new McpHttpClient({
      id,
      transport,
      url,
      headers: Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'authorization')),
      cwd: ensurePrivateSafeTmpCwd('goodvibes-mcp'),
    });
    await client.start();
    return undefined;
  } catch (err) {
    return err instanceof McpUnauthorizedError ? err.challenge : undefined;
  } finally {
    await client?.stop().catch(() => {});
  }
}

/** An app the user registered by hand at a sign-in service that doesn't let apps register themselves. */
interface OwnClient {
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  /** False for one that the service once gave by itself. */
  readonly isSecretEntered?: boolean | undefined;
  /** The sign-in service it was registered at. Its secret goes to no other. */
  readonly clientIsAt?: string | undefined;
}

interface McpOAuthStart extends OwnClient {
  readonly id: string;
  readonly serverUrl: string;
  readonly redirectUri: string;
  readonly scope?: string | undefined;
  readonly clientName?: string | undefined;
  readonly allowHttp?: boolean | undefined;
  readonly allowPrivateHost?: boolean | undefined;
}

async function startMcpOAuth(daemon: DaemonContext, p: McpOAuthStart, onEnd?: PendingMcpOAuthFlow['onEnd']) {
  const { pendingMcpOAuthFlows } = daemon;
  assertRunning(daemon);
  const validatedRedirectUri = validateMcpOAuthRedirectUri(p.redirectUri);
  const existing = serverAt(daemon, p.id);
  if (existing) {
    if (existing.transport !== 'http' && existing.transport !== 'sse') {
      throw new Error(`The MCP server "${p.id}" is a local program. There is nothing to sign in to.`);
    }
    const existingUrl = normalizeMcpUrlForComparison(existing.url);
    const requestedUrl = normalizeMcpUrlForComparison(p.serverUrl);
    if (existingUrl && requestedUrl !== existingUrl) {
      throw new Error(
        `The MCP server "${p.id}" is saved with another address: ${existingUrl}, not ${requestedUrl}.`,
      );
    }
  }
  const expectedServerUrl = normalizeMcpUrlForComparison(existing?.url ?? p.serverUrl);
  let approvedPrivateHosts: ReadonlySet<string> | undefined;
  if (p.allowPrivateHost) {
    const serverHost = new URL(p.serverUrl).hostname.toLowerCase();
    if (isCloudMetadataHost(serverHost)) throw new CloudAddressError(serverHost, undefined, 'the address of the MCP server');
    approvedPrivateHosts = new Set<string>([serverHost]);
  }
  const fetchOpts = {
    ...(p.allowHttp ? { allowHttp: true } : {}),
    ...(approvedPrivateHosts ? { approvedPrivateHosts } : {}),
  };
  await assertSafeOAuthUrl(p.serverUrl, fetchOpts);
  const challenge = daemon.mcpServerStates?.get(p.id)?.refusal ?? await refusalWithoutSignIn(daemon, p.id, p.serverUrl, existing?.transport === 'sse' ? 'sse' : 'http');
  const prm = await discoverProtectedResourceMetadata(p.serverUrl, { ...fetchOpts, challenge });
  for (const address of [existing?.url, p.serverUrl]) {
    if (address && !oauthTokenMatchesServerUrl(prm.resource, address)) {
      throw new Error(`The sign-in that the MCP server "${p.id}" offers is for another address: ${prm.resource}, not ${normalizeMcpUrlForComparison(address)}.`);
    }
  }
  const authServerUrl = prm.authorization_servers[0];
  if (!authServerUrl) {
    throw new Error(`The MCP server "${p.id}" doesn't say where to sign in.`);
  }
  const asMetadata = await discoverAuthorizationServerMetadata(authServerUrl, fetchOpts);
  if (p.clientId && p.clientIsAt && p.clientIsAt !== asMetadata.issuer) {
    throw new Error(`"${p.id}" names another sign-in service now: ${new URL(asMetadata.issuer).host}. Start the sign-in again.`);
  }
  const registration: McpOAuthClientRegistration = p.clientId
    ? ownMcpOAuthClient(asMetadata, { clientId: p.clientId, clientSecret: p.clientSecret, isSecretEntered: p.isSecretEntered, redirectUri: validatedRedirectUri })
    : await registerMcpOAuthClient(
        asMetadata,
        {
          clientName: p.clientName ?? 'GoodVibes',
          redirectUris: [validatedRedirectUri],
          ...(p.scope ? { scope: p.scope } : {}),
        },
        fetchOpts,
      );
  assertRunning(daemon);
  const auth = buildMcpOAuthPkceAuthorization({
    asMetadata,
    clientId: registration.clientId,
    redirectUri: validatedRedirectUri,
    resourceUrl: prm.resource,
    ...(p.scope ? { callerScope: p.scope } : {}),
    ...(challenge?.scope ? { challengeScope: challenge.scope } : {}),
    ...(prm.scopes_supported ? { prmScopes: prm.scopes_supported } : {}),
    ...(p.allowHttp && approvedPrivateHosts ? { plainHttpHosts: approvedPrivateHosts } : {}),
  });
  endExpiredMcpSignIns(pendingMcpOAuthFlows);
  while (pendingMcpOAuthFlows.size >= 64) {
    const [oldest] = pendingMcpOAuthFlows;
    if (!oldest) break;
    pendingMcpOAuthFlows.delete(oldest[0]);
    oldest[1].onEnd?.('Too many sign-ins were started after this one. Start it again.');
  }
  const flowRecord: PendingMcpOAuthFlow = {
    serverId: p.id,
    serverUrl: prm.resource,
    redirectUri: validatedRedirectUri,
    codeVerifier: auth.codeVerifier,
    asMetadata,
    registration,
    createdAt: Date.now(),
    ...(onEnd ? { onEnd } : {}),
  };
  pendingMeta.set(flowRecord, {
    existedAtStart: existing !== undefined,
    expectedServerUrl,
    ...(p.allowHttp ? { allowHttp: true } : {}),
    ...(approvedPrivateHosts ? { approvedPrivateHosts } : {}),
  });
  pendingMcpOAuthFlows.set(auth.state, flowRecord);
  return {
    state: auth.state,
    authorizationUrl: auth.authorizationUrl,
    issuer: asMetadata.issuer,
    resource: auth.resource,
    clientId: registration.clientId,
  };
}

/** The server a sign-in was started for has to be the one that is there when it ends. */
function assertStillThatServer(daemon: DaemonContext, pending: PendingMcpOAuthFlow): void {
  const meta = pendingMeta.get(pending);
  const existing = serverAt(daemon, pending.serverId);
  if (!existing) {
    if (meta?.existedAtStart) throw new Error(`The MCP server "${pending.serverId}" was removed before the sign-in was finished.`);
    return;
  }
  const currentUrl = normalizeMcpUrlForComparison(existing.url);
  const expectedUrl = meta?.expectedServerUrl ?? normalizeMcpUrlForComparison(pending.serverUrl);
  if (
    (existing.transport !== 'http' && existing.transport !== 'sse')
    || (currentUrl && currentUrl !== expectedUrl && currentUrl !== normalizeMcpUrlForComparison(pending.serverUrl))
    || (existing.url && !oauthTokenMatchesServerUrl(pending.serverUrl, existing.url))
  ) {
    throw new Error(`The address of the MCP server "${pending.serverId}" was changed before the sign-in was finished. Sign in again.`);
  }
}

interface McpOAuthEnd {
  readonly state: string;
  readonly code: string;
  readonly iss?: string | undefined;
  readonly allowHttp?: boolean | undefined;
  readonly allowPrivateHost?: boolean | undefined;
}

async function completeMcpOAuth(daemon: DaemonContext, p: McpOAuthEnd) {
  const { pendingMcpOAuthFlows, mcpServerLocks, secrets } = daemon;
  assertRunning(daemon);
  endExpiredMcpSignIns(pendingMcpOAuthFlows);
  const initialPending = pendingMcpOAuthFlows.get(p.state);
  if (!initialPending) throw new Error('This sign-in is over. Start it again.');
  const exchange = async (pending: PendingMcpOAuthFlow) => {
    const meta = pendingMeta.get(pending);
    assertStillThatServer(daemon, pending);
    let approvedPrivateHosts: ReadonlySet<string> | undefined = meta?.approvedPrivateHosts;
    if (!approvedPrivateHosts && p.allowPrivateHost) {
      const resourceHost = new URL(pending.serverUrl).hostname.toLowerCase();
      if (isCloudMetadataHost(resourceHost)) throw new CloudAddressError(resourceHost, undefined, 'the address of the MCP server');
      approvedPrivateHosts = new Set<string>([resourceHost]);
    }
    const token = await exchangeMcpOAuthCode(
      {
        asMetadata: pending.asMetadata,
        registration: pending.registration,
        code: p.code,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
        resourceUrl: pending.serverUrl,
        ...(p.iss !== undefined ? { callbackIss: p.iss } : {}),
      },
      {
        ...(p.allowHttp || meta?.allowHttp ? { allowHttp: true } : {}),
        ...(approvedPrivateHosts ? { approvedPrivateHosts } : {}),
        readClientSecret: clientSecretReader(secrets),
      },
    );
    assertRunning(daemon);
    assertStillThatServer(daemon, pending);
    const oauthSuffix = mcpOAuthSecretKey(pending.serverId).slice('GOODVIBES_MCP_OAUTH_'.length);
    const headers = parseSaved(secrets.get(`mcp.${pending.serverId}.headers`));
    secrets.setAll({
      [`GOODVIBES_MCP_OAUTH_${oauthSuffix}`]: JSON.stringify(token),
      // It takes the place of a key that is sent in the same header.
      [`mcp.${pending.serverId}.headers`]: headers ? JSON.stringify(withoutAuthorization(headers)) : undefined,
    });
    return {
      ok: true,
      serverId: pending.serverId,
      issuer: token.issuer,
      resource: token.resource,
      ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
      hasRefreshToken: Boolean(token.refreshToken),
    };
  };
  const result = await runWithMcpServerLock(mcpServerLocks, initialPending.serverId, async () => {
    assertRunning(daemon);
    const pending = pendingMcpOAuthFlows.get(p.state);
    pendingMcpOAuthFlows.delete(p.state);
    if (pending !== initialPending) throw new Error('This sign-in is over. Start it again.');
    try {
      return await exchange(pending);
    } catch (err) {
      pending.onEnd?.(err instanceof Error ? err.message : String(err));
      throw err;
    }
  });
  connectAfterSignIn(daemon, initialPending.serverId);
  initialPending.onEnd?.();
  return result;
}

/** The server connects with its new sign-in; whatever else was known of its sign-in no longer holds. */
function connectAfterSignIn(daemon: DaemonContext, id: string): void {
  const { mcpServerStates, pendingMcpOAuthFlows, harnessProviderService } = daemon;
  const state = mcpServerStates?.get(id);
  if (state) {
    mcpServerStates.set(id, {
      ...state,
      needsSignIn: false,
      needsKey: undefined,
      ...(state.status === 'connected' ? {} : { status: 'reconnecting', lastError: undefined, nextRetryAt: undefined }),
    });
  }
  for (const [key, other] of [...pendingMcpOAuthFlows.entries()]) {
    if (other.serverId !== id || !other.onEnd) continue;
    pendingMcpOAuthFlows.delete(key);
    other.onEnd();
  }
  if (harnessProviderService && !harnessProviderService.signIns.isUnderway(mcpSignInKey(id))) {
    void harnessProviderService.signIns.drop(mcpSignInKey(id));
  }
  daemon.execution?.onSecretChanged(mcpOAuthSecretKey(id));
}

/** What the user brought back from the page: the address the browser ended on, or only the code in it. */
function readReturn(expected: SignInReturn, pasted: string): { readonly code: string; readonly iss?: string | undefined } | { readonly refusal: string } {
  const typed = pasted.trim();
  const isAddress = /[\s?&=]|:\/\//.test(typed) || typed.startsWith(new URL(expected.origin).host);
  // A code copied out of the address is encoded as it is in there.
  const query = isAddress ? checkedReturnAddress(expected, typed).searchParams : new URLSearchParams(`code=${typed}`);
  const code = query.get('code');
  return code
    ? { code, iss: query.get('iss') ?? undefined }
    : { refusal: refusalText(query.get('error') ?? '', query.get('error_description')) };
}

export function refusalText(error: string, description: string | null | undefined): string {
  return `The sign-in page answered: ${[error, description?.trim()].filter(Boolean).join(': ')}`;
}

/** Where to get a client ID, for a sentence that goes on with what to do with it. */
const toRegisterAnApp = (redirectUri: string): string => `Create an OAuth app there, in the developer settings, with the return address ${redirectUri}`;

/** Registering an app at a service takes longer than signing in. */
const REGISTERING_WAITS_MS = 30 * 60_000;

/** Asks for the app that the user registers by hand. The one of the last sign-in goes on when nothing is entered. */
async function askForOwnClient(
  { secrets }: DaemonContext,
  { id, serverUrl, redirectUri }: Pick<McpOAuthStart, 'id' | 'serverUrl' | 'redirectUri'>,
  { issuer, message }: McpOAuthNoRegistrationError,
  stage: SignInStage,
): Promise<OwnClient> {
  const last = parseSaved<McpOAuthTokenRecord>(secrets.get(mcpOAuthSecretKey(id)));
  const saved = last?.issuer === issuer && oauthTokenMatchesServerUrl(last.resource, serverUrl) ? last : undefined;
  stage.show({
    kind: 'form',
    fields: [
      { name: 'clientId', label: 'Client ID', isSecret: false, ...(saved ? { isStored: true } : {}) },
      { name: 'clientSecret', label: 'Client secret', isSecret: true, isOptional: true, ...(saved?.clientSecret ? { isStored: true } : {}) },
    ],
    toCopy: { what: 'the return address', text: redirectUri },
  }, `${message} ${toRegisterAnApp(redirectUri)}. Then enter its client ID here, and its client secret if it has one.`, REGISTERING_WAITS_MS);
  const own = await stage.answer((answer): OwnClient => {
    const typed = answer.kind === 'form' ? answer.values : {};
    const clientId = typed['clientId']?.trim() || saved?.clientId;
    if (!clientId) throw new Error('The client ID is missing.');
    // A stored secret belongs to the client it came with.
    const entered = typed['clientSecret']?.trim();
    const known = clientId === saved?.clientId ? saved : undefined;
    return { clientId, clientSecret: entered || known?.clientSecret, isSecretEntered: entered ? true : known?.isSecretEntered, clientIsAt: issuer };
  });
  stage.checking(`Asking ${id}…`);
  return own;
}

async function signInOnPage(daemon: DaemonContext, id: string, isRemote: boolean, stage: SignInStage): Promise<void> {
  const { pendingMcpOAuthFlows } = daemon;
  const serverUrl = serverAt(daemon, id)?.url;
  if (!serverUrl) throw new Error(`There is no MCP server "${id}" to sign in to.`);
  const end = Promise.withResolvers<void>();
  end.promise.catch(() => {});
  const redirectUri = `http://127.0.0.1:${daemon.getBoundPort()}/api/mcp/oauth/callback`;
  const start = async (own?: OwnClient) => startMcpOAuth(daemon, {
    id,
    serverUrl,
    redirectUri,
    ...own,
    ...(await mcpSignInReach(serverUrl)),
  }, (failure) => (failure === undefined ? end.resolve() : end.reject(new Error(failure))));
  const { state, authorizationUrl } = await orAborted(start().catch(async (err: unknown) => {
    if (!(err instanceof McpOAuthNoRegistrationError)) throw err;
    return start(await askForOwnClient(daemon, { id, serverUrl, redirectUri }, err, stage));
  }).catch((err: unknown) => {
    throw new Error(`Found no page to sign in on: ${err instanceof Error ? err.message : String(err)}`);
  }), stage.signal);

  const bringBack = async (expected: SignInReturn): Promise<void> => {
    const back = await stage.answer((answer) => readReturn(expected, answer.kind === 'text' ? answer.text : ''));
    if ('refusal' in back) {
      end.reject(new Error(back.refusal));
      return;
    }
    stage.checking('Checking the sign-in…');
    // How it went is told through `onEnd`, also when the page itself was faster.
    await completeMcpOAuth(daemon, { state, ...back }).catch(() => {});
  };
  try {
    const back = isRemote ? signInReturnOf(authorizationUrl) : undefined;
    stage.show(
      { kind: 'page', url: authorizationUrl, ...(back ? { bringsBack: 'address' } : {}) },
      back
        ? 'Sign in on this page. The browser then ends on an address that does not load. Copy that address and paste it here.'
        : 'Sign in on this page. The rest happens by itself.',
    );
    if (back) void bringBack(back).catch(() => {});
    await orAborted(end.promise, stage.signal);
  } finally {
    pendingMcpOAuthFlows.delete(state);
  }
}

export function registerMcpSignInRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const flows = new SignInFlows(daemon.mcpServersChanged);
  daemon.daemonShutdownAbort.signal.addEventListener('abort', () => { void flows.dispose(); }, { once: true });
  const source: SignInSource = {
    get: (flowId) => {
      // Nobody has to sign in on a page that is turned down afterwards. Timers stood still while the computer slept.
      endExpiredMcpSignIns(daemon.pendingMcpOAuthFlows);
      return flows.get(flowId);
    },
    answer: (flowId, answer) => flows.answer(flowId, answer),
    cancel: (flowId) => flows.cancel(flowId),
  };

  ctx.registerRpc({
    method: 'mcp.oauthStart',
    riskClass: 'admin',
    description: 'Start OAuth 2.1 PKCE + RFC 9728/8414/7591 discovery flow for a remote MCP server',
    inputSchema: z.object({
      id: SERVER_ID,
      serverUrl: z.string().url(),
      redirectUri: z.string().url(),
      scope: z.string().optional(),
      clientId: z.string().min(1).optional().describe('Of an app registered by hand, for a sign-in service that does not let apps register themselves'),
      clientSecret: z.string().min(1).optional().describe('Of that app, if it has one'),
      clientName: z.string().min(1).optional(),
      allowHttp: z.boolean().optional(),
      allowPrivateHost: z.boolean().optional(),
    }),
    handler: async (p) => startMcpOAuth(daemon, { ...p, isSecretEntered: true }).catch((err: unknown) => {
      if (!(err instanceof McpOAuthNoRegistrationError)) throw err;
      throw new RefusedError('NEEDS_CLIENT_ID', `${err.message} ${toRegisterAnApp(p.redirectUri)}, and start the sign-in with its client ID, and its client secret if it has one.`);
    }),
  });

  ctx.registerRpc({
    method: 'mcp.oauthComplete',
    riskClass: 'admin',
    description: 'Complete OAuth 2.1 PKCE token exchange for a remote MCP server and store tokens in encrypted vault',
    inputSchema: z.object({
      state: z.string().min(1),
      code: z.string().min(1),
      iss: z.string().optional(),
      allowHttp: z.boolean().optional(),
      allowPrivateHost: z.boolean().optional(),
    }),
    handler: async (p) => completeMcpOAuth(daemon, p),
  });

  ctx.registerRpc({
    method: 'mcp.servers.signIn',
    riskClass: 'admin',
    description: 'Start signing in to an MCP server. `drivers.auth.flow`, `answer` and `cancel` go on with it, and the server connects by itself afterwards.',
    inputSchema: z.object({
      id: SERVER_ID,
      remote: z.boolean().optional().describe('The user is not at the machine GoodVibes runs on'),
    }),
    handler: async ({ id, remote }): Promise<ProgramSignIn> => daemon.harnessProviderService.signIns.start({
      key: mcpSignInKey(id),
      driverId: 'native',
      account: {},
      server: id,
      method: 'mcp-server',
      device: askingDevice(),
      source,
      begin: async () => flows.start('mcp-server', `Asking ${id}…`, (stage) => signInOnPage(daemon, id, remote === true, stage)),
    }),
  });

  ctx.registerRpc({
    method: 'mcp.servers.signOut',
    riskClass: 'admin',
    description: 'Delete the sign-in to an MCP server and connect it again without one',
    inputSchema: z.object({ id: SERVER_ID }),
    handler: async ({ id }) => {
      await daemon.harnessProviderService.signIns.drop(mcpSignInKey(id));
      daemon.mcpServersChanged();
      return { signedOut: true, ...await daemon.signOutOfMcpServer(id) };
    },
  });
}
