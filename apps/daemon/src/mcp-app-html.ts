import {
  buildNavigationRevokeBeaconTag,
  hardenMcpAppServedHtml,
  isValidMcpAppNavToken,
  MAX_SANDBOXED_HTML_BYTES,
  MCP_APPS_OPAQUE_CSP,
  PLUGIN_PANEL_HTML_SANDBOX_CSP,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
  stripDangerousSandboxedHtml,
} from '@goodvibes/client-runtime/sandbox-html';

/**
 * Server-side HTML hardening for opaque-origin MCP App `ui://` documents served by
 * `GET /api/mcp/apps/:serverName`, delegating directly to the shared WHATWG HTML5 §13.2
 * `parse5` hardening module (`@goodvibes/client-runtime/sandbox-html`).
 */
export {
  hardenMcpAppServedHtml,
  isValidMcpAppNavToken,
  MAX_SANDBOXED_HTML_BYTES,
  MCP_APPS_OPAQUE_CSP,
  PLUGIN_PANEL_HTML_SANDBOX_CSP,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
  stripDangerousSandboxedHtml,
  stripDangerousSandboxedHtml as stripDangerousMcpAppHtmlTags,
};

/**
 * Build the byte-0 navigation & liveness bootstrap `<script>` tag for a valid hex `?navToken`,
 * returning `''` when the token fails strict hex validation.
 */
export function buildMcpAppNavBootstrapScript(navToken: string): string {
  if (!isValidMcpAppNavToken(navToken)) return '';
  return buildNavigationRevokeBeaconTag(navToken);
}
