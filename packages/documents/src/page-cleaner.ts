import { hardenMcpAppServedHtml, SandboxedHtmlHardeningError, stripDangerousSandboxedHtml } from '@goodvibes/client-runtime/sandbox-html';

/** A page that somebody else wrote, and what GoodVibes puts into it. */
export type UnsafePage =
  | { readonly from: 'mcp-server'; readonly html: string; readonly navToken?: string | null | undefined }
  | { readonly from: 'plugin'; readonly html: string; readonly styleSheet?: string | undefined };

/** The page as it may be shown, or why it can't be. */
export type CleanedPage = { readonly html: string } | { readonly unsafe: string };

export function cleanedPage(page: UnsafePage): CleanedPage {
  try {
    return {
      html: page.from === 'mcp-server'
        ? hardenMcpAppServedHtml(page.html, page.navToken)
        : stripDangerousSandboxedHtml(page.html, { styleSheet: page.styleSheet }),
    };
  } catch (err) {
    if (err instanceof SandboxedHtmlHardeningError) return { unsafe: err.why };
    throw err;
  }
}
