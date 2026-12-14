/**
 * Playwright E2E support client for starting an isolated, real live local
 * `GoodVibesDaemon` per test via the Bun loopback supervisor started by
 * `playwright.config.ts`'s `webServer`.
 *
 * Every daemon gets its own temporary `dataDir`, its own ephemeral loopback
 * port (`port: 0`), its own fresh bearer token, and serves the real production
 * build of `apps/web/dist`.
 */

export interface LiveDaemonOptions {
  readonly enableModules?: readonly string[];
}

export interface LiveApiResponse {
  readonly status: number;
  readonly body: unknown;
  readonly text: string;
}

export interface TriggerApprovalOptions {
  readonly sessionId: string;
  readonly toolName?: string;
  readonly command?: string;
  readonly summary?: string;
}

export interface TriggeredApproval {
  readonly approvalId: string;
  readonly callId: string;
  readonly sessionId: string;
}

export interface GateResultSnapshot {
  readonly settled: boolean;
  readonly allowed?: boolean;
  readonly scope?: string;
  readonly reason?: string;
}

export interface LiveDaemonHandle {
  readonly id: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly dataDir: string;
  api(
    method: string,
    path: string,
    body?: unknown,
    bearerToken?: string,
  ): Promise<LiveApiResponse>;
  rpc<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    bearerToken?: string,
  ): Promise<T>;
  triggerApproval(options: TriggerApprovalOptions): Promise<TriggeredApproval>;
  gateResult(callId: string): Promise<GateResultSnapshot>;
  stop(): Promise<void>;
}

function resolveSupervisorUrl(): string {
  const port = process.env['GV_E2E_SUPERVISOR_PORT'] ?? '4891';
  return process.env['GV_E2E_SUPERVISOR_URL'] ?? `http://127.0.0.1:${port}`;
}

export async function startLiveDaemon(options: LiveDaemonOptions = {}): Promise<LiveDaemonHandle> {
  const supervisorUrl = resolveSupervisorUrl();
  const res = await fetch(`${supervisorUrl}/daemons`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...(options.enableModules ? { enableModules: [...options.enableModules] } : {}),
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed to start live daemon via supervisor (${res.status}): ${errText}`);
  }
  const spawned = (await res.json()) as {
    readonly id: string;
    readonly url: string;
    readonly wsUrl: string;
    readonly token: string;
    readonly dataDir: string;
  };

  let stopped = false;

  const api: LiveDaemonHandle['api'] = async (method, path, body, bearerToken) => {
    const authToken = bearerToken ?? spawned.token;
    const response = await fetch(`${spawned.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${authToken}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Plain text or non-JSON response
    }
    return { status: response.status, body: parsed, text };
  };

  const rpc: LiveDaemonHandle['rpc'] = async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    bearerToken?: string,
  ): Promise<T> => {
    const result = await api('POST', '/api/rpc', { method, params }, bearerToken);
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`RPC ${method} failed with HTTP ${result.status}: ${result.text}`);
    }
    const payload = result.body as { readonly ok?: boolean; readonly result?: T; readonly message?: string };
    if (payload && typeof payload === 'object' && payload.ok === false) {
      throw new Error(`RPC ${method} returned error: ${payload.message ?? result.text}`);
    }
    return (payload && typeof payload === 'object' && 'result' in payload ? payload.result : result.body) as T;
  };

  const triggerApproval: LiveDaemonHandle['triggerApproval'] = async (opts) => {
    const response = await fetch(
      `${supervisorUrl}/daemons/${encodeURIComponent(spawned.id)}/trigger-approval`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(opts),
      },
    );
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`triggerApproval failed (${response.status}): ${text}`);
    }
    return (await response.json()) as TriggeredApproval;
  };

  const gateResult: LiveDaemonHandle['gateResult'] = async (callId) => {
    const response = await fetch(
      `${supervisorUrl}/daemons/${encodeURIComponent(spawned.id)}/gate-results/${encodeURIComponent(callId)}`,
    );
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`gateResult failed (${response.status}): ${text}`);
    }
    return (await response.json()) as GateResultSnapshot;
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await fetch(`${supervisorUrl}/daemons/${encodeURIComponent(spawned.id)}`, {
      method: 'DELETE',
    }).catch(() => undefined);
  };

  return {
    id: spawned.id,
    url: spawned.url,
    wsUrl: spawned.wsUrl,
    token: spawned.token,
    dataDir: spawned.dataDir,
    api,
    rpc,
    triggerApproval,
    gateResult,
    stop,
  };
}
