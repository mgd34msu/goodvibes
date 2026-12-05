/**
 * guided-https.ts
 *
 * Shared terminal-shell helper for building read-only guided HTTPS checklists
 * from daemon/terminal config and detected host capabilities (`WEB-W3`).
 *
 * Consumed by `goodvibes-daemon webui enable --lan`, `goodvibes-daemon pair --lan`,
 * `goodvibes pair`, and `goodvibes-agent pair` so every CLI presents the same
 * concrete detected options and honest plain-HTTP fallback explanation.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import {
  detectGuidedHttpsOptions,
  formatGuidedHttpsChecklist,
  type DetectGuidedHttpsInput,
  type GuidedHttpsOptions,
} from '@goodvibes/engine/platform/platform/pairing';

export type GuidedHttpsConfigReader = Pick<ConfigManager, 'get'>;

export interface BuildLanHttpsGuidanceInput {
  readonly config?: GuidedHttpsConfigReader | undefined;
  /** The plain HTTP origin being served or paired (e.g. `http://192.168.1.10:3421`). */
  readonly origin?: string | undefined;
  /** Pre-probed Tailscale state (e.g. from `StableHostInputs.tailscale` or `tailscale.get`). */
  readonly tailscaleState?: DetectGuidedHttpsInput['tailscaleState'];
  /** Whether to invoke `detectTailscale` when `tailscaleState` is omitted. */
  readonly probeTailscale?: boolean | undefined;
  readonly tailscaleRunner?: DetectGuidedHttpsInput['tailscaleRunner'];
  readonly envPath?: string | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly certDir?: string | undefined;
  readonly indent?: string | undefined;
  readonly heading?: string | undefined;
}

function readConfigString(config: GuidedHttpsConfigReader | undefined, key: Parameters<ConfigManager['get']>[0]): string {
  if (!config) return '';
  try {
    const value = config.get(key);
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function readPort(config: GuidedHttpsConfigReader | undefined, origin: string | undefined): number {
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (parsed.port) {
        const numeric = Number(parsed.port);
        if (Number.isInteger(numeric) && numeric > 0) return numeric;
      }
    } catch {
      // Fall back to configured controlPlane.port.
    }
  }
  if (config) {
    try {
      const configured = Number(config.get('controlPlane.port'));
      if (Number.isInteger(configured) && configured > 0) return configured;
    } catch {
      // Fall back to default port.
    }
  }
  return 3421;
}

/** Detect local HTTPS options from config + read-only environment probes. */
export function detectLanHttpsGuidance(input: BuildLanHttpsGuidanceInput): GuidedHttpsOptions {
  const port = readPort(input.config, input.origin);
  return detectGuidedHttpsOptions({
    port,
    ...(input.origin ? { host: input.origin } : {}),
    ...(input.certDir ? { certDir: input.certDir } : {}),
    configuredCertFile: readConfigString(input.config, 'secureAddress.certFile'),
    configuredKeyFile: readConfigString(input.config, 'secureAddress.keyFile'),
    controlPlaneTlsCertFile: readConfigString(input.config, 'controlPlane.tls.certFile'),
    controlPlaneTlsKeyFile: readConfigString(input.config, 'controlPlane.tls.keyFile'),
    ...(input.tailscaleState !== undefined ? { tailscaleState: input.tailscaleState } : {}),
    ...(input.probeTailscale !== undefined ? { probeTailscale: input.probeTailscale } : {}),
    ...(input.tailscaleRunner ? { tailscaleRunner: input.tailscaleRunner } : {}),
    ...(input.envPath !== undefined ? { envPath: input.envPath } : {}),
    ...(input.fileExists ? { fileExists: input.fileExists } : {}),
  });
}

/** Build the formatted multi-line guided HTTPS checklist for plain-HTTP LAN outputs. */
export function buildLanHttpsGuidanceLines(input: BuildLanHttpsGuidanceInput): string[] {
  const options = detectLanHttpsGuidance(input);
  return formatGuidedHttpsChecklist(options, {
    ...(input.indent !== undefined ? { indent: input.indent } : {}),
    ...(input.heading !== undefined ? { heading: input.heading } : {}),
  });
}
