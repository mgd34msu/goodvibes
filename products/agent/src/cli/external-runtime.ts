import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import {
  probeConnectedHostAndKnowledge,
  type PreflightFetchLike,
} from '@goodvibes/engine/terminal-shell/agent-setup-preflight';

export interface CliExternalRuntimeInspectionOptions {
  readonly configManager: Pick<ConfigManager, 'get'>;
  readonly homeDirectory: string;
  readonly timeoutMs?: number;
  readonly freshMs?: number;
  readonly force?: boolean;
  readonly fetchImpl?: PreflightFetchLike;
}

export interface CliExternalRuntimeSnapshot {
  readonly baseUrl: string;
  readonly statusCode: number | null;
  readonly reachable: boolean;
  readonly compatible: boolean;
  readonly operatorToken: {
    readonly present: boolean;
    readonly path: string;
  };
  readonly agentKnowledge: {
    readonly route: '/api/goodvibes-agent/knowledge/status';
    readonly ready: boolean;
    readonly kind: 'ok' | 'auth_required' | 'connected_host_unavailable' | 'connected_host_incompatible' | 'connected_host_route_unavailable' | 'connected_host_error';
    readonly statusCode: number | null;
    /** False when the Agent Knowledge route was never requested (host refused `/status`, or no operator token). */
    readonly probed?: boolean;
  };
  readonly error: string | null;
}

export async function inspectCliExternalRuntime(
  options: CliExternalRuntimeInspectionOptions,
): Promise<CliExternalRuntimeSnapshot> {
  const probe = await probeConnectedHostAndKnowledge({
    configManager: options.configManager,
    homeDirectory: options.homeDirectory,
    timeoutMs: options.timeoutMs,
    freshMs: options.freshMs,
    force: options.force,
    fetchImpl: options.fetchImpl,
  });
  return {
    baseUrl: probe.baseUrl,
    statusCode: probe.statusCode,
    reachable: probe.reachable,
    compatible: probe.compatible,
    operatorToken: {
      present: probe.operatorToken.present,
      path: probe.operatorToken.path,
    },
    agentKnowledge: {
      route: probe.agentKnowledge.route,
      ready: probe.agentKnowledge.ready,
      kind: probe.agentKnowledge.kind,
      statusCode: probe.agentKnowledge.statusCode,
      probed: probe.agentKnowledge.probed,
    },
    error: probe.error,
  };
}
