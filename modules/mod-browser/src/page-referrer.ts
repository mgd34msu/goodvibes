import type { CdpSessionClient } from './cdp-client.ts';

/** From where a page was reached. */
export interface PageOrigin {
  /** The sites its tab has shown, the present one first, and after them those of the page that opened the tab. */
  readonly sites: readonly string[];
  /** The page that opened its tab. It may be closed by now. */
  readonly openedBy?: string | undefined;
}

/** Notes which sites a tab shows, one after the other, so that a purchase knows whether the shop led to a page. */
export class PageTrail {
  private readonly sites: string[] = [];

  /** `opener` is the page that opened the tab, with its sites at that moment. */
  constructor(private readonly opener?: { readonly pageId: string; readonly sites: readonly string[] }) {}

  note(url: string): void {
    const site = URL.parse(url);
    if (site?.protocol !== 'https:' && site?.protocol !== 'http:') return;
    if (site.origin !== this.sites[0]) this.sites.unshift(site.origin);
  }

  /** Follows the page that a CDP session shows. */
  follow(cdp: CdpSessionClient, sessionId: string | undefined): void {
    cdp.onEvent('Page.frameNavigated', (params, from) => {
      const frame = params['frame'] as { readonly parentId?: unknown; readonly url?: unknown } | undefined;
      if (from === sessionId && !frame?.parentId && typeof frame?.url === 'string') this.note(frame.url);
    });
  }

  origin(): PageOrigin {
    return { sites: [...this.sites, ...this.opener?.sites ?? []], openedBy: this.opener?.pageId };
  }
}
