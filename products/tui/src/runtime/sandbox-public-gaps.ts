import {
  buildSandboxReview,
  type ConfigManagerLike,
} from '@goodvibes/engine/platform/platform/runtime/sandbox';

/** Product presentation only: all sandbox state comes from the public platform. */
export function renderSandboxDoctor(manager: ConfigManagerLike): string {
  const review = buildSandboxReview(manager);
  const probe = review.backendProbe;
  return [
    'Sandbox doctor',
    `  backend: ${probe?.resolvedBackend ?? 'host'}`,
    `  mcp servers: ${review.config.mcpIsolation === 'contained' ? 'each strictly in its own boundary' : review.config.mcpIsolation === 'auto' ? 'auto-contained on supported OSes' : 'host processes'} (sandbox.mcpIsolation)`,
    ...(probe?.backends ?? []).map((backend) => `  ${backend.id}: ${backend.available ? 'available' : 'missing'} (${backend.detail})`),
    ...(probe?.warnings ?? []).map((warning) => `  warning: ${warning}`),
    ...review.host.warnings.map((warning) => `  warning: ${warning}`),
  ].join('\n');
}
