import { unrefTimer } from '@goodvibes/contracts';
import { withinLimit } from '@goodvibes/sandbox';
import { describePageBox, type PageBox } from './page-dialog.ts';
import type { BrowserPageSession } from './url-guard.ts';

/** A tab that a page opened: the page it became, or the address that could not be opened, with the reason in a sentence if it is known. */
export type OpenedTab = { readonly page: BrowserPageSession } | { readonly failedUrl: string; readonly why?: string };

/** What an action reports about the tabs it opened. */
export interface OpenedTabsReport {
  readonly newPages?: ReadonlyArray<{ readonly pageId: string; readonly title: string; readonly url: string }>;
  /** Each with its address, and with the reason after that. */
  readonly failedTabs?: readonly string[];
  /** How many show nothing yet. They are told of once, and again when they do. */
  readonly emptyTabs?: number;
}

/** An action waits this long for the tab it opened to show its page, or for a file to be there; a later one is reported with the next action. */
export const MAX_FOLLOWS_MS = 6_000;

/** Of the page itself, when it takes longer than that. */
export const NOT_ANSWERED = 'The site has not answered yet. The next browser_snapshot waits for it, and shows what came.';

/** The tabs that one page opened and that nobody has been told about yet. */
export class OpenedTabs {
  private readonly loading = new Set<Promise<void>>();
  /** Those that take longer than one waits for them. */
  private readonly late = new Set<Promise<void>>();
  private tabs: OpenedTab[] = [];

  /** Call when a tab begins to open, and the returned function once it is known what became of it. */
  begin(): (tab?: OpenedTab) => void {
    let stopWaiting: () => void = () => {};
    const settled = new Promise<void>((resolve) => { stopWaiting = resolve; });
    const timer = setTimeout(() => {
      this.late.add(settled);
      stopWaiting();
    }, MAX_FOLLOWS_MS);
    unrefTimer(timer);
    this.loading.add(settled);
    void settled.then(() => this.loading.delete(settled));
    return (tab) => {
      clearTimeout(timer);
      this.late.delete(settled);
      if (tab) this.tabs.push(tab);
      stopWaiting();
    };
  }

  /** The tabs since the last call, once those that are still opening are there. One that has closed again is left out. */
  async take(isOpen: (pageId: string) => boolean, stop?: AbortSignal): Promise<OpenedTabsReport> {
    // After a Stop, those that are still opening are left for the next call.
    if (this.loading.size > 0) await withinLimit(Promise.all(this.loading), stop).catch(() => undefined);
    const tabs = this.tabs;
    this.tabs = [];
    const emptyTabs = this.late.size;
    this.late.clear();
    const newPages = tabs.flatMap((tab) => ('page' in tab && isOpen(tab.page.pageId)
      ? [{ pageId: tab.page.pageId, title: tab.page.title, url: tab.page.url }]
      : []));
    const failedTabs = tabs.flatMap((tab) => ('failedUrl' in tab ? [tab.why === undefined ? tab.failedUrl : `${tab.failedUrl} (${tab.why})`] : []));
    return {
      ...(newPages.length > 0 ? { newPages } : {}),
      ...(failedTabs.length > 0 ? { failedTabs } : {}),
      ...(emptyTabs > 0 ? { emptyTabs } : {}),
    };
  }
}

/** What an action brought up besides its own effect: new tabs, and a box that waits for an answer. */
export interface ActionReport extends OpenedTabsReport {
  readonly box?: PageBox | undefined;
  /** What else there is to say of the page, as sentences. */
  readonly notes?: readonly string[] | undefined;
}

/** The same in words for the agent, or an empty text when there is nothing to report. */
export function describeActionReport(report: ActionReport): string {
  const { emptyTabs = 0 } = report;
  return [
    ...(report.newPages ?? []).map((page) => `\nA new tab was opened. Page ID: ${page.pageId}, title: ${page.title}, URL: ${page.url}`),
    ...(report.failedTabs ?? []).map((url) => `\nA new tab was opened, but its page could not be loaded: ${url}`),
    ...(emptyTabs === 0 ? [] : [emptyTabs === 1
      ? '\nA new tab was opened, and shows nothing yet. Once it does, a browser_snapshot of this page names it.'
      : `\n${emptyTabs} new tabs were opened, and show nothing yet. Once they do, a browser_snapshot of this page names them.`]),
    ...(report.notes ?? []).map((note) => `\n${note}`),
    ...(report.box ? [`\n${describePageBox(report.box)}`] : []),
  ].join('');
}
