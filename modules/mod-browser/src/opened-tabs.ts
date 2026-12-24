import { unrefTimer } from '@goodvibes/contracts';
import type { BrowserPageSession } from './url-guard.ts';

/** A tab that a page opened: the page it became, or the address that could not be opened. */
export type OpenedTab = { readonly page: BrowserPageSession } | { readonly failedUrl: string };

/** What an action reports about the tabs it opened. */
export interface OpenedTabsReport {
  readonly newPages?: ReadonlyArray<{ readonly pageId: string; readonly title: string; readonly url: string }>;
  readonly failedTabs?: readonly string[];
}

/** An action waits this long for the tab it opened to show its page; a later one is reported with the next action. */
const MAX_TAB_WAIT_MS = 6_000;

/** The tabs that one page opened and that nobody has been told about yet. */
export class OpenedTabs {
  private readonly loading = new Set<Promise<void>>();
  private tabs: OpenedTab[] = [];

  /** Call when a tab begins to open, and the returned function once it is known what became of it. */
  begin(): (tab?: OpenedTab) => void {
    let stopWaiting: () => void = () => {};
    const settled = new Promise<void>((resolve) => { stopWaiting = resolve; });
    const timer = setTimeout(stopWaiting, MAX_TAB_WAIT_MS);
    unrefTimer(timer);
    this.loading.add(settled);
    void settled.then(() => this.loading.delete(settled));
    return (tab) => {
      clearTimeout(timer);
      if (tab) this.tabs.push(tab);
      stopWaiting();
    };
  }

  /** The tabs since the last call, once those that are still opening are there. */
  async take(): Promise<OpenedTabsReport> {
    if (this.loading.size > 0) await Promise.all(this.loading);
    const tabs = this.tabs;
    this.tabs = [];
    const newPages = tabs.flatMap((tab) => ('page' in tab
      ? [{ pageId: tab.page.pageId, title: tab.page.title, url: tab.page.url }]
      : []));
    const failedTabs = tabs.flatMap((tab) => ('failedUrl' in tab ? [tab.failedUrl] : []));
    return {
      ...(newPages.length > 0 ? { newPages } : {}),
      ...(failedTabs.length > 0 ? { failedTabs } : {}),
    };
  }
}

/** The same in words for the agent, or an empty text when no tab was opened. */
export function describeOpenedTabs(report: OpenedTabsReport): string {
  return [
    ...(report.newPages ?? []).map((page) => `\nA new tab was opened. Page ID: ${page.pageId}, title: ${page.title}, URL: ${page.url}`),
    ...(report.failedTabs ?? []).map((url) => `\nA new tab was opened, but its page could not be loaded: ${url}`),
  ].join('');
}
