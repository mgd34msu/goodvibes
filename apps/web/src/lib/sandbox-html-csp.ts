/**
 * Client-side CSP and size hardening for the HTML that `McpAppFrame`, `PluginPanelRenderer`, and
 * `preview-tunnel-client` put into an opaque-origin sandboxed frame (`PageFrame`).
 *
 * Delegates directly to the shared WHATWG HTML5 §13.2 `parse5` implementation in
 * `@goodvibes/client-runtime/sandbox-html` so the pages the web app puts in and the daemon's
 * direct-served routes share a single spec-compliant HTML5 sanitizer and byte-0 liveness bootstrap.
 */
export {
  MAX_SANDBOXED_HTML_BYTES,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
  buildNavigationRevokeBeaconTag,
  buildSandboxedSrcDocCsp,
  decodeHtmlEntities,
  hardenSandboxedSrcDocHtml,
  inspectSandboxedHtmlDocument,
  stripDangerousSandboxedHtml,
  type HardenSandboxedSrcDocOptions,
  type SandboxedHtmlInspection,
} from '@goodvibes/client-runtime/sandbox-html';
