import type { McpRegistry } from '../../mcp/registry.js';
import type {
  McpConfigRoots,
  McpConfigScope,
  McpEffectiveConfig,
  McpServerConfig,
  McpToolRule,
} from '../../mcp/config.js';
import { validateMcpServerUrl } from '../../mcp/http-sse-client.js';
import { validateClientIdMetadataUrl } from '../../mcp/oauth-discovery.js';
import type { JsonRecord } from '../helpers.js';
import { jsonErrorResponse } from './error-response.js';
import { isRecord } from '../../utils/record-coerce.js';
import { decodePathSegment } from './route-helpers.js';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';

interface McpRouteContext {
  readonly mcpRegistry: Pick<
    McpRegistry,
    | 'getEffectiveConfig'
    | 'reload'
    | 'upsertServerConfig'
    | 'removeServerConfig'
    | 'storeServerToolRule'
    | 'storeServerPolicy'
    | 'clearServerToolDenial'
    | 'approveSchemaQuarantine'
    | 'listServers'
    | 'listServerSecurity'
    | 'listServerSandboxBindings'
    | 'listAllTools'
    | 'heldForWorkspaceTrust'
    | 'repinServerTools'
    | 'getDriftedTools'
    | 'getServerOAuthDiscovery'
    | 'authenticateServerOAuth'
  >;
  readonly roots: McpConfigRoots;
  readonly parseJsonBody: (req: Request) => Promise<JsonRecord | Response>;
  readonly parseOptionalJsonBody: (req: Request) => Promise<JsonRecord | null | Response>;
  readonly requireAdmin: (req: Request) => Response | null;
}


function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? [...value]
    : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === 'string')) return undefined;
  return Object.fromEntries(entries);
}

/**
 * A present field must have its documented shape; a wrong one is refused by
 * name rather than saved as "none", which would replace what is stored.
 */
function readShaped<T>(
  value: unknown,
  field: string,
  expectation: string,
  read: (value: unknown) => T | undefined,
): T | undefined | Response {
  if (value === undefined || value === null) return undefined;
  const parsed = read(value);
  if (parsed !== undefined) return parsed;
  return jsonErrorResponse({ error: `MCP server ${field} must be ${expectation}.`, code: 'INVALID_ARGUMENT', field }, { status: 400 });
}

function parseScope(value: unknown): McpConfigScope {
  return value === 'global' ? 'global' : 'project';
}

type McpTrustMode = NonNullable<McpServerConfig['trustMode']>;
type McpServerRole = NonNullable<McpServerConfig['role']>;
const TRUST_MODES: readonly McpTrustMode[] = ['constrained', 'ask-on-risk', 'blocked', 'allow-all'];
const ROLES: readonly McpServerRole[] = ['general', 'docs', 'filesystem', 'git', 'database', 'browser', 'automation', 'ops', 'remote'];

function parseServerConfig(value: unknown): McpServerConfig | Response {
  if (!isRecord(value)) {
    return jsonErrorResponse({ error: 'Missing MCP server config object.' }, { status: 400 });
  }
  if (typeof value.name !== 'string' || !value.name.trim()) {
    return jsonErrorResponse({ error: 'MCP server name is required.' }, { status: 400 });
  }
  const command = typeof value.command === 'string' && value.command.trim() ? value.command.trim() : undefined;
  const url = typeof value.url === 'string' && value.url.trim() ? value.url.trim() : undefined;
  if (!command && !url) {
    return jsonErrorResponse({ error: 'MCP server needs a command (stdio) or a url (HTTP).' }, { status: 400 });
  }
  if (command && url) {
    return jsonErrorResponse({ error: 'MCP server may set command (stdio) or url (HTTP), not both.' }, { status: 400 });
  }
  if (url) {
    try {
      validateMcpServerUrl(url);
    } catch (error) {
      return jsonErrorResponse({ error: summarizeError(error), code: 'INVALID_ARGUMENT', field: 'url' }, { status: 400 });
    }
  }
  const args = readShaped(value.args, 'args', 'an array of strings', stringArray);
  if (args instanceof Response) return args;
  const env = readShaped(value.env, 'env', 'an object of string values', stringRecord);
  if (env instanceof Response) return env;
  const headers = readShaped(value.headers, 'headers', 'an object of string values', stringRecord);
  if (headers instanceof Response) return headers;
  if (headers !== undefined && !url) {
    return jsonErrorResponse({ error: 'MCP server headers are sent only to a url (HTTP) server; this server has a command.', code: 'INVALID_ARGUMENT', field: 'headers' }, { status: 400 });
  }
  let clientMetadataUrl: string | undefined;
  if (value.clientMetadataUrl !== undefined && value.clientMetadataUrl !== null) {
    if (typeof value.clientMetadataUrl !== 'string' || !value.clientMetadataUrl.trim()) {
      return jsonErrorResponse({ error: 'MCP server clientMetadataUrl must be a valid https CIMD URL.', code: 'INVALID_ARGUMENT', field: 'clientMetadataUrl' }, { status: 400 });
    }
    try {
      clientMetadataUrl = validateClientIdMetadataUrl(value.clientMetadataUrl.trim());
    } catch (error) {
      return jsonErrorResponse({ error: summarizeError(error), code: 'INVALID_ARGUMENT', field: 'clientMetadataUrl' }, { status: 400 });
    }
  }
  // Absent: the kept per-tool rules stay as they are. A list replaces them; an empty one clears them.
  const deniedTools = readShaped(value.deniedTools, 'deniedTools', 'an array of tool names', stringArray);
  if (deniedTools instanceof Response) return deniedTools;
  const allowedTools = readShaped(value.allowedTools, 'allowedTools', 'an array of tool names', stringArray);
  if (allowedTools instanceof Response) return allowedTools;
  // A role or trust level the server would not know is refused naming the allowed values, as the role and trust routes do.
  const role = readShaped(value.role, 'role', `one of ${ROLES.join(', ')}`, (candidate) =>
    typeof candidate === 'string' && (ROLES as readonly string[]).includes(candidate) ? candidate as McpServerRole : undefined);
  if (role instanceof Response) return role;
  const trustMode = readShaped(value.trustMode, 'trustMode', `one of ${TRUST_MODES.join(', ')}`, (candidate) =>
    typeof candidate === 'string' && (TRUST_MODES as readonly string[]).includes(candidate) ? candidate as McpTrustMode : undefined);
  if (trustMode instanceof Response) return trustMode;
  return {
    name: value.name.trim(),
    command,
    url,
    args,
    env,
    headers,
    ...(clientMetadataUrl !== undefined ? { clientMetadataUrl } : {}),
    role,
    trustMode,
    allowedPaths: stringArray(value.allowedPaths),
    allowedHosts: stringArray(value.allowedHosts),
    deniedTools,
    allowedTools,
  };
}

const REDACTED = '***';
const CREDENTIAL_NAME = /token|secret|key|passw|auth|credential|bearer|cookie|session/i;

/** Keeps the shape of a URL and drops userinfo and every query value, where an API key usually rides. */
export function redactMcpUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.username) parsed.username = REDACTED;
    if (parsed.password) parsed.password = REDACTED;
    for (const key of [...parsed.searchParams.keys()]) parsed.searchParams.set(key, REDACTED);
    return parsed.toString();
  } catch {
    return value.replace(/\/\/[^/@\s]*@/, `//${REDACTED}@`).replace(/([?&][^=&#]*=)[^&#]*/g, `$1${REDACTED}`);
  }
}

/** Hides the value of a credential-looking flag, in both `--flag=value` and `--flag value` form, and any URL argument's secrets. */
export function redactMcpArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push(REDACTED);
      redactNext = false;
      continue;
    }
    const flag = /^(-{1,2}[^=\s]+)(=(.*))?$/s.exec(arg);
    if (flag && CREDENTIAL_NAME.test(flag[1]!)) {
      if (flag[2] !== undefined) out.push(`${flag[1]}=${REDACTED}`);
      else {
        out.push(arg);
        redactNext = true;
      }
      continue;
    }
    out.push(/^[a-z][a-z0-9+.-]*:\/\//i.test(arg) ? redactMcpUrl(arg) : arg);
  }
  return out;
}

function redactServer(server: McpServerConfig): Record<string, unknown> {
  return {
    name: server.name,
    command: server.command ?? null,
    url: server.url ? redactMcpUrl(server.url) : null,
    args: redactMcpArgs(server.args ?? []),
    envKeys: Object.keys(server.env ?? {}).sort(),
    headerKeys: Object.keys(server.headers ?? {}).sort(),
    ...(server.clientMetadataUrl !== undefined ? { clientMetadataUrl: server.clientMetadataUrl } : {}),
    role: server.role ?? null,
    trustMode: server.trustMode ?? null,
    allowedPaths: server.allowedPaths ?? [],
    allowedHosts: server.allowedHosts ?? [],
    deniedTools: server.deniedTools ?? [],
    allowedTools: server.allowedTools ?? [],
  };
}

/**
 * The same server record with its `env` and `headers` VALUES included.
 *
 * Admin-only, and deliberately a separate route rather than a flag on the
 * redacted one: a reader has to ask for the values by name, so a surface that
 * only ever wanted `envKeys` cannot acquire them by accident.
 *
 * `args` and `url` are redacted on the plain routes as well, since a token
 * passed as `--token=...` or `?key=` is just as secret as an env value; the
 * reveal route returns them whole so an edit can resend them.
 *
 * It exists because `envKeys` alone made env values readable by nothing at
 * all. An admin who had set them could not see what was set, could not check a
 * value against the server it authenticates to, and, since the write path is
 * a whole-object replace, had no way to resend them when editing an
 * unrelated field.
 */
function revealServer(server: McpServerConfig): Record<string, unknown> {
  return {
    ...redactServer(server),
    url: server.url ?? null,
    args: [...(server.args ?? [])],
    env: { ...(server.env ?? {}) },
    headers: { ...(server.headers ?? {}) },
  };
}

function serializeEffectiveConfig(config: McpEffectiveConfig): Record<string, unknown> {
  return {
    locations: config.locations,
    servers: config.servers.map((entry) => ({
      ...redactServer(entry.server),
      source: entry.source,
    })),
  };
}

/**
 * The effective config as the operator reads it, with the servers a project
 * file names that wait on the owner's trust of this workspace (`heldForTrust`):
 * kept, but not started until the folder is trusted, so a screen can say why
 * one is not connected instead of showing it as merely down.
 */
async function configView(context: McpRouteContext): Promise<Record<string, unknown>> {
  return {
    ...serializeEffectiveConfig(context.mcpRegistry.getEffectiveConfig(context.roots)),
    heldForTrust: await context.mcpRegistry.heldForWorkspaceTrust(context.roots),
  };
}

function serializeRevealedConfig(config: McpEffectiveConfig): Record<string, unknown> {
  return {
    locations: config.locations,
    servers: config.servers.map((entry) => ({
      ...revealServer(entry.server),
      source: entry.source,
    })),
  };
}

/**
 * The paths this sub-router serves.
 * Read by the capability-route reconcile, which cannot see a sub-router that is
 * dispatched ahead of the shared route table. `{param}` is one path segment.
 */
export const MCP_ROUTES: readonly { readonly method: string; readonly path: string }[] = [
  { method: 'GET', path: '/api/mcp/config' },
  { method: 'GET', path: '/api/mcp/servers' },
  { method: 'GET', path: '/api/mcp/servers/reveal' },
  { method: 'GET', path: '/api/mcp/tools' },
  { method: 'POST', path: '/api/mcp/reload' },
  { method: 'POST', path: '/api/mcp/config/servers' },
  { method: 'DELETE', path: '/api/mcp/config/servers/{serverName}' },
  { method: 'POST', path: '/api/mcp/config/servers/{serverName}/tools/{toolName}/block' },
  { method: 'POST', path: '/api/mcp/config/servers/{serverName}/tools/{toolName}/unblock' },
  { method: 'POST', path: '/api/mcp/config/servers/{serverName}/tools/{toolName}/exempt' },
  { method: 'POST', path: '/api/mcp/config/servers/{serverName}/tools/{toolName}/unexempt' },
  { method: 'POST', path: '/api/mcp/config/servers/{serverName}/trust' },
  { method: 'POST', path: '/api/mcp/config/servers/{serverName}/role' },
  { method: 'POST', path: '/api/mcp/servers/{serverName}/accept-tools' },
  { method: 'GET', path: '/api/mcp/drifted-tools' },
  { method: 'POST', path: '/api/mcp/servers/{serverName}/repin-tools' },
  { method: 'GET', path: '/api/mcp/servers/{serverName}/oauth/discovery' },
  { method: 'POST', path: '/api/mcp/servers/{serverName}/oauth/authenticate' },
];

function refused(error: string, status = 400, code = 'INVALID_ARGUMENT'): Response {
  return jsonErrorResponse({ error, code }, { status });
}

export async function dispatchMcpRoutes(req: Request, context: McpRouteContext): Promise<Response | null> {
  const url = new URL(req.url);
  const { pathname } = url;

  if (pathname === '/api/mcp/config' && req.method === 'GET') {
    return Response.json(await configView(context));
  }

  if (pathname === '/api/mcp/servers' && req.method === 'GET') {
    return Response.json({
      servers: context.mcpRegistry.listServers(),
      security: context.mcpRegistry.listServerSecurity(),
      sandboxBindings: context.mcpRegistry.listServerSandboxBindings(),
    });
  }

  if (pathname === '/api/mcp/servers/reveal' && req.method === 'GET') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    return Response.json(serializeRevealedConfig(context.mcpRegistry.getEffectiveConfig(context.roots)));
  }

  if (pathname === '/api/mcp/tools' && req.method === 'GET') {
    return Response.json({ tools: await context.mcpRegistry.listAllTools() });
  }

  if (pathname === '/api/mcp/reload' && req.method === 'POST') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    return Response.json({
      reload: await context.mcpRegistry.reload(context.roots),
      config: await configView(context),
    });
  }

  if (pathname === '/api/mcp/config/servers' && req.method === 'POST') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const body = await context.parseJsonBody(req);
    if (body instanceof Response) return body;
    const server = parseServerConfig(body.server ?? body);
    if (server instanceof Response) return server;
    const scope = parseScope(body.scope);
    let result: Awaited<ReturnType<McpRouteContext['mcpRegistry']['upsertServerConfig']>>;
    try {
      // A person's form (the method refuses a model's call): the server is that person's request, not something the folder brought.
      result = await context.mcpRegistry.upsertServerConfig(context.roots, scope, server, { byOwner: true });
    } catch (error) {
      // A name the config refuses, exempt tools aimed at the project file, a file that cannot be written: nothing was written.
      return refused(summarizeError(error));
    }
    return Response.json({
      scope,
      path: result.path,
      removed: false,
      reload: result.reload,
      config: await configView(context),
    });
  }

  // One tool's kept rule, by the /mcp action's word. Who may call each is the catalog's to say: unblock and exempt are the owner's own acts.
  const toolRuleMatch = pathname.match(/^\/api\/mcp\/config\/servers\/([^/]+)\/tools\/([^/]+)\/(block|unblock|exempt|unexempt)$/);
  if (toolRuleMatch && req.method === 'POST') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const serverName = decodePathSegment(toolRuleMatch[1]!);
    const rawTool = decodePathSegment(toolRuleMatch[2]!);
    if (serverName === null || rawTool === null || !rawTool.trim()) return refused('Malformed server or tool name in path');
    const toolName = rawTool.trim();
    const rule = toolRuleMatch[3] as McpToolRule;
    const entry = context.mcpRegistry.getEffectiveConfig(context.roots).servers.find((candidate) => candidate.server.name === serverName);
    // unblock and unexempt say what they drop; one that has nothing of its kind to drop changed nothing and says so.
    let sessionLifted = false;
    if (rule === 'unblock') {
      const kept = entry?.server.deniedTools?.includes(toolName) ?? false;
      const session = context.mcpRegistry.listServerSecurity().find((server) => server.name === serverName)?.toolRules
        ?.some((record) => record.toolName === toolName && record.rule === 'deny' && record.source === 'session') ?? false;
      if (!kept && !session) return refused(`${toolName} on ${serverName} is not blocked; nothing changed.`, 409, 'NOT_BLOCKED');
      if (session) sessionLifted = context.mcpRegistry.clearServerToolDenial(serverName, toolName);
      if (!kept) {
        return Response.json({
          serverName, toolName, rule, scope: entry?.source.scope === 'global' ? 'global' : 'project', path: entry?.source.path ?? '',
          changed: sessionLifted, reload: { added: 0, changed: 0, removed: 0, unchanged: 0, servers: [] },
          config: await configView(context),
        });
      }
    }
    if (rule === 'unexempt' && !(entry?.server.allowedTools?.includes(toolName) ?? false)) {
      return refused(`${toolName} on ${serverName} does not go past its limits; nothing changed.`, 409, 'NOT_EXEMPT');
    }
    let result: Awaited<ReturnType<McpRouteContext['mcpRegistry']['storeServerToolRule']>>;
    try {
      result = await context.mcpRegistry.storeServerToolRule(serverName, toolName, rule, context.roots);
    } catch (error) {
      // An unknown server, a file another program owns, or an exemption aimed at the project file: nothing was written.
      return refused(summarizeError(error));
    }
    return Response.json({
      serverName,
      toolName,
      rule,
      scope: result.scope,
      path: result.path,
      changed: result.changed || sessionLifted,
      reload: result.reload,
      config: await configView(context),
    });
  }

  // A server's trust level or role, kept with its entry (the session's value for it ends).
  const policyMatch = pathname.match(/^\/api\/mcp\/config\/servers\/([^/]+)\/(trust|role)$/);
  if (policyMatch && req.method === 'POST') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const serverName = decodePathSegment(policyMatch[1]!);
    if (serverName === null) return refused('Malformed server name in path');
    const body = await context.parseJsonBody(req);
    if (body instanceof Response) return body;
    let policy: { readonly trustMode: McpTrustMode } | { readonly role: McpServerRole };
    if (policyMatch[2] === 'trust') {
      const mode = body.trustMode;
      if (typeof mode !== 'string' || !(TRUST_MODES as readonly string[]).includes(mode)) return refused(`trustMode must be one of ${TRUST_MODES.join(', ')}.`);
      policy = { trustMode: mode as McpTrustMode };
    } else {
      const role = body.role;
      if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) return refused(`role must be one of ${ROLES.join(', ')}.`);
      policy = { role: role as McpServerRole };
    }
    let result: Awaited<ReturnType<McpRouteContext['mcpRegistry']['storeServerPolicy']>>;
    try {
      result = await context.mcpRegistry.storeServerPolicy(serverName, policy, context.roots);
    } catch (error) {
      return refused(summarizeError(error));
    }
    return Response.json({
      serverName,
      scope: result.scope,
      path: result.path,
      changed: result.changed,
      reload: result.reload,
      config: await configView(context),
    });
  }

  const acceptMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/accept-tools$/);
  if (acceptMatch && req.method === 'POST') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const serverName = decodePathSegment(acceptMatch[1]!);
    if (serverName === null) return refused('Malformed server name in path');
    const server = context.mcpRegistry.listServerSecurity().find((entry) => entry.name === serverName);
    if (!server) return refused(`No MCP server named ${serverName}.`, 404, 'NOT_FOUND');
    if (server.schemaFreshness !== 'quarantined') return refused(`${serverName}'s tools are not held back; nothing changed.`, 409, 'NOT_HELD_BACK');
    context.mcpRegistry.approveSchemaQuarantine(serverName, 'owner');
    return Response.json({ serverName, accepted: true });
  }

  if (pathname === '/api/mcp/drifted-tools' && req.method === 'GET') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const serverFilter = url.searchParams.get('server')?.trim() || undefined;
    return Response.json({ driftedTools: context.mcpRegistry.getDriftedTools(serverFilter) });
  }

  const repinMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/repin-tools$/);
  if (repinMatch && req.method === 'POST') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const serverName = decodePathSegment(repinMatch[1]!);
    if (serverName === null) return refused('Malformed server name in path');
    try {
      const pins = await context.mcpRegistry.repinServerTools(serverName);
      return Response.json({ serverName, pins });
    } catch (error) {
      return refused(summarizeError(error));
    }
  }

  const oauthDiscoveryMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/oauth\/discovery$/);
  if (oauthDiscoveryMatch && req.method === 'GET') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const serverName = decodePathSegment(oauthDiscoveryMatch[1]!);
    if (serverName === null) return refused('Malformed server name in path');
    return Response.json({
      serverName,
      discovery: context.mcpRegistry.getServerOAuthDiscovery(serverName),
    });
  }

  const oauthAuthMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/oauth\/authenticate$/);
  if (oauthAuthMatch && req.method === 'POST') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const serverName = decodePathSegment(oauthAuthMatch[1]!);
    if (serverName === null) return refused('Malformed server name in path');
    const body = await context.parseOptionalJsonBody(req);
    if (body instanceof Response) return body;
    const serverUrl = typeof body?.serverUrl === 'string' && body.serverUrl.trim() ? body.serverUrl.trim() : undefined;
    const clientId = typeof body?.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined;
    const clientSecret = typeof body?.clientSecret === 'string' && body.clientSecret.trim() ? body.clientSecret.trim() : undefined;
    const clientMetadataUrl = typeof body?.clientMetadataUrl === 'string' && body.clientMetadataUrl.trim() ? body.clientMetadataUrl.trim() : undefined;
    const clientName = typeof body?.clientName === 'string' && body.clientName.trim() ? body.clientName.trim() : undefined;
    const scopes = readShaped(body?.scopes, 'scopes', 'an array of strings', stringArray);
    if (scopes instanceof Response) return scopes;
    const timeoutMs = typeof body?.timeoutMs === 'number' && Number.isSafeInteger(body.timeoutMs) && body.timeoutMs > 0
      ? body.timeoutMs
      : undefined;
    const reconnect = typeof body?.reconnect === 'boolean' ? body.reconnect : undefined;
    type OAuthBeginPayload = {
      readonly serverName: string;
      readonly authorizationUrl: string;
      readonly issuer: string;
      readonly redirectUri: string;
      readonly pending: true;
    };
    let resolveBegin!: (payload: OAuthBeginPayload) => void;
    let rejectBegin!: (error: unknown) => void;
    let beginSettled = false;
    const beginPromise = new Promise<OAuthBeginPayload>((resolve, reject) => {
      resolveBegin = (payload) => {
        if (beginSettled) return;
        beginSettled = true;
        resolve(payload);
      };
      rejectBegin = (error) => {
        if (beginSettled) return;
        beginSettled = true;
        reject(error);
      };
    });

    const authPromise = context.mcpRegistry.authenticateServerOAuth(serverName, {
      ...(serverUrl !== undefined ? { serverUrl } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(clientMetadataUrl !== undefined ? { clientMetadataUrl } : {}),
      ...(clientName !== undefined ? { clientName } : {}),
      ...(scopes !== undefined ? { scopes } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(reconnect !== undefined ? { reconnect } : {}),
      onAuthorizationUrl: (authorizationUrl, discovery) => {
        let redirectUri = '';
        try {
          redirectUri = new URL(authorizationUrl).searchParams.get('redirect_uri') ?? '';
        } catch {
          redirectUri = '';
        }
        resolveBegin({
          serverName,
          authorizationUrl,
          issuer: discovery.authorizationServer.issuer,
          redirectUri,
          pending: true,
        });
      },
    });

    void authPromise.then(
      (result) => {
        if (!beginSettled) {
          rejectBegin(new Error(`OAuth sign-in for '${serverName}' completed without producing an authorization URL.`));
          return;
        }
        logger.info('MCP OAuth background sign-in completed', {
          serverName: result.serverName,
          issuer: result.issuer,
          connected: result.connected,
        });
      },
      (error: unknown) => {
        if (!beginSettled) {
          rejectBegin(error);
          return;
        }
        logger.warn('MCP OAuth background sign-in failed', {
          serverName,
          error: summarizeError(error),
        });
      },
    );

    try {
      const started = await beginPromise;
      // Never return raw OAuth accessToken/refreshToken/clientSecret over HTTP; return begin metadata only.
      return Response.json(started);
    } catch (error) {
      return refused(summarizeError(error));
    }
  }

  const serverMatch = pathname.match(/^\/api\/mcp\/config\/servers\/([^/]+)$/);
  if (serverMatch && req.method === 'DELETE') {
    const admin = context.requireAdmin(req);
    if (admin) return admin;
    const body = await context.parseOptionalJsonBody(req);
    if (body instanceof Response) return body;
    const scope = parseScope(body?.scope ?? url.searchParams.get('scope'));
    const serverName = decodePathSegment(serverMatch[1]!);
    if (serverName === null) return Response.json({ error: 'Malformed server name in path' }, { status: 400 });
    let result: Awaited<ReturnType<McpRouteContext['mcpRegistry']['removeServerConfig']>>;
    try {
      result = await context.mcpRegistry.removeServerConfig(context.roots, scope, serverName);
    } catch (error) {
      // A file that cannot be written or is held by another writer: nothing was removed.
      return refused(summarizeError(error));
    }
    return Response.json({
      scope,
      path: result.path,
      removed: result.removed,
      reload: result.reload,
      config: await configView(context),
    });
  }

  return null;
}
