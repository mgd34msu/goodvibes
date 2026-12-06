/**
 * ps-command.ts — `goodvibes-daemon ps [list|inspect|stop|clean|wait]`.
 *
 * Thin daemon-CLI adapter over the shared pure `runPsCli` engine in
 * `@goodvibes/engine/terminal-shell`: resolves the target daemon via
 * `--host`/`--port`/`--token`, dispatches `fleet.*` methods through
 * `callDaemonMethod`, and streams output lines to stdout/stderr.
 */
import {
  callDaemonMethod,
  runPsCli,
  type DaemonFetch,
  type PsDaemonInvoke,
} from '@goodvibes/engine/terminal-shell';
import {
  resolveTargetOrFailure,
  type RemoteCommandDeps,
  type RemoteCommandFlags,
} from './status-command.js';

export interface RunPsCommandInput extends RemoteCommandDeps {
  readonly flags: RemoteCommandFlags;
  /** Words after `ps`: subcommand (optional), arguments, and ps options. */
  readonly args: readonly string[];
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly isTty?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly cwd?: string | undefined;
}

export async function runPsCommand(input: RunPsCommandInput): Promise<number> {
  const resolved = resolveTargetOrFailure(input.flags, input);
  if (!resolved.ok) {
    const sink = input.flags.json ? input.stdout : input.stderr;
    for (const line of resolved.result.lines) sink(line);
    return resolved.result.exitCode;
  }
  const target = resolved.target;
  const baseFetch = input.fetchImpl;

  const invoke: PsDaemonInvoke = async <T = unknown>(
    methodId: string,
    body: Record<string, unknown>,
    options: { readonly readOnly?: boolean; readonly explicitUserRequest?: boolean },
  ) => {
    const fetchImpl: DaemonFetch = options.explicitUserRequest === true
      ? (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set('x-goodvibes-explicit-user-request', 'true');
          return baseFetch(url, { ...init, headers });
        }
      : baseFetch;
    const outcome = await callDaemonMethod<T>(
      target,
      methodId,
      {
        input: body,
        ...(options.readOnly ? { readOnly: true } : {}),
      },
      fetchImpl,
    );
    if (outcome.ok) return outcome;
    return {
      ok: false,
      code: outcome.daemonCode ?? outcome.code,
      error: outcome.error,
      fix: outcome.fix,
    };
  };

  return runPsCli({
    program: 'goodvibes-daemon',
    args: input.args,
    json: input.flags.json,
    targetUrl: target.baseUrl,
    invoke,
    stdout: input.stdout,
    stderr: input.stderr,
    ...(input.isTty !== undefined ? { isTty: input.isTty } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  });
}
