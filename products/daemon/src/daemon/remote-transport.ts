/** Selected-command network ownership; never install or mutate global trust. */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import {
  CALL_CLIENT_HOST_HEADER,
  CALL_CLIENT_PID_HEADER,
  CALL_CLIENT_PROGRAM_HEADER,
  CALL_CLIENT_STARTED_AT_HEADER,
} from '@goodvibes/engine/daemon-api';
import { programCallHeaders } from '@goodvibes/engine/platform/platform/runtime/client';
import { createNetworkFetch } from '@goodvibes/engine/platform/platform/runtime/network/outbound';

/**
 * Everything a command needs to reach a daemon: one fetch carrying the
 * configured outbound TLS trust, and the one reader of this machine's operator
 * token. Every remote command receives this one object, so none can open a
 * connection without it or pick its local token another way.
 */
export interface DaemonCommandRemote {
  readonly configManager: ConfigManager;
  readonly daemonHomeDir: string;
  /** The user's home directory, whose per-origin store holds credentials for paired remote daemons. */
  readonly homeDirectory?: string | undefined;
  /** Where the daemon writes its own lifecycle/receipt files, for the local-only lines. */
  readonly controlPlaneConfigDir: string;
  readonly fetchImpl: typeof globalThis.fetch;
  /**
   * This machine's operator token as the daemon serves it: `GOODVIBES_DAEMON_TOKEN`
   * when set, else the daemon home's token file. Consulted only for this
   * machine's own daemon, so it never leaves the machine.
   */
  readonly readToken: (daemonHomeDir: string) => string | undefined;
}

export function createDaemonCommandRemote(input: {
  readonly configManager: ConfigManager;
  readonly daemonHomeDir: string;
  readonly homeDirectory?: string | undefined;
  readonly controlPlaneConfigDir: string;
  readonly readToken: (daemonHomeDir: string) => string | undefined;
}): DaemonCommandRemote {
  const networkFetch = createNetworkFetch(globalThis.fetch, input.configManager);
  const fetchWithOrigin: typeof globalThis.fetch = Object.assign(
    (request: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]): Promise<Response> => {
      const headers = new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined));
      const origin = programCallHeaders();
      const existingProgram = headers.get(CALL_CLIENT_PROGRAM_HEADER);
      if (!existingProgram || existingProgram === 'cli') {
        headers.set(CALL_CLIENT_PROGRAM_HEADER, 'goodvibes-daemon');
      }
      for (const name of [CALL_CLIENT_PID_HEADER, CALL_CLIENT_HOST_HEADER, CALL_CLIENT_STARTED_AT_HEADER] as const) {
        const value = origin[name];
        if (value !== undefined && !headers.has(name)) headers.set(name, value);
      }
      return networkFetch(request, { ...(init ?? {}), headers });
    },
    { preconnect: networkFetch.preconnect },
  );
  return Object.freeze({
    ...input,
    fetchImpl: fetchWithOrigin,
  });
}
