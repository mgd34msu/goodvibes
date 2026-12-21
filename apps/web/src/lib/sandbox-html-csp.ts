/**
 * Client-side CSP and size hardening for opaque-origin sandboxed `<iframe srcDoc>` HTML
 * rendered by `McpAppFrame`, `PluginPanelRenderer`, and `preview-tunnel-client`.
 *
 * Delegates directly to the shared WHATWG HTML5 §13.2 `parse5` implementation in
 * `@goodvibes/client-runtime/sandbox-html` so WebUI `srcDoc` and daemon direct-served
 * routes share a single spec-compliant HTML5 sanitizer and byte-0 liveness bootstrap.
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
