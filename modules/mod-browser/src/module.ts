import { z } from 'zod';
import { notReadText } from '@goodvibes/browser-history';
import { chatsOf, defineModule, type GoodVibesModule, type ModuleToolRegistration, type ToolFile } from '@goodvibes/contracts';
import { ASK_USER_TOOL } from '@goodvibes/contracts/browser-view';
import { UserHasBrowserError, WAS_BUSY, WAS_THERE, type AgentStep } from './browser-views.ts';
import type { HistoryAnswer } from './controller-secrets.ts';
import { BrowserController } from './controller.ts';
import { describeActionReport, MAX_FOLLOWS_MS, NOT_ANSWERED } from './opened-tabs.ts';
import { PageBoxOpenError } from './page-dialog.ts';
import { FileInsteadError } from './page-downloads.ts';
import { showText, STILL_ARRIVING, type PageView } from './page-view.ts';
import { asAddress } from './page-viewer.ts';
import { describeSaved } from './saved-credentials.ts';
import { describeStep, type StepOnPage } from './step-words.ts';
import { BROWSER_REF_ACTIONS, type BrowserRefActionInput, type BrowserTaintLedgerPort } from './url-guard.ts';
import { registerViewCalls, VIEW_METHODS } from './view-rpcs.ts';

interface ToolAnswer {
  readonly output: string;
  readonly isError?: boolean;
  readonly detail?: string;
  readonly files?: readonly ToolFile[] | undefined;
}

interface StepContext {
  readonly sessionId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((said: string, since?: number) => void) | undefined;
  readonly keepFile?: ((name: string, path: string) => Promise<ToolFile & { readonly path: string }>) | undefined;
}

/** What the agent reads of a page as it is now. */
async function readPage(ctrl: BrowserController, { pageId, ...view }: { readonly pageId: string } & PageView, sessionId: string | undefined, stop: AbortSignal | undefined): Promise<ToolAnswer> {
  const shown = await ctrl.showPage(pageId, view, sessionId, stop).catch((err: unknown) => {
    if (err instanceof PageBoxOpenError && ctrl.openBox(pageId)) return null;
    throw err;
  });
  if (!shown) {
    return {
      output: `URL: ${ctrl.getPageUrl(pageId) ?? ''}${describeActionReport({ ...(await ctrl.takeOpenedTabs(pageId, stop)), box: ctrl.openBox(pageId, sessionId) })}`,
      detail: 'A box is open',
    };
  }
  const asksForPassword = shown.snap.controls.some(({ inputType, sensitive }) => inputType === 'password' || sensitive);
  return {
    output: `# ${shown.snap.title}\nURL: ${shown.snap.url}\n\n${shown.output}${asksForPassword ? describeSaved(ctrl.savedNames()) : ''}${describeActionReport({ ...(await ctrl.takeOpenedTabs(pageId, stop)), notes: ctrl.notesOf(pageId, sessionId) })}`,
    detail: shown.detail,
  };
}

const STILL_SILENT = 'The site has not answered for a minute, so there is nothing to see on the page yet. Another browser_snapshot waits for it again. Or go on without this page.';

const savedName = z.string().trim().min(1).describe('The name of a password or another text that the user has saved, in place of `text`');

function given(text: string | undefined): string {
  if (text === undefined) throw new Error('Nothing was typed: give the text, or as `saved` the name of a saved password.');
  return text;
}

/** What the agent reads of a part of a history. */
function describeHistory({ items, total, next, notRead }: HistoryAnswer, offset: number): { readonly output: string; readonly detail: string } {
  const all = total.toLocaleString('en-US');
  const place = items.length > 0
    ? `Entries ${offset + 1}-${offset + items.length} of ${all}, the newest first.${next === undefined ? '' : ` The next ones: offset ${next}.`}`
    : total > 0 ? `No more entries, there are ${all}.` : notRead.length > 0 ? '' : 'No matching history items.';
  return {
    output: [notReadText(notRead), place, ...items.map(({ title, url, source }) => `- ${title} (${url}) [${source}]`)].filter(Boolean).join('\n'),
    detail: items.length < total ? `${items.length} of ${all} entries` : total === 1 ? '1 entry' : `${all} entries`,
  };
}

export function createBrowserModule(
  controllerOrFactory?: BrowserController | (() => BrowserController),
  options?: {
    readonly onReady?: ((ctrl: BrowserController | null) => void) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    readonly isNeverRun?: ((command: string) => boolean) | undefined;
    readonly taintLedger?: BrowserTaintLedgerPort | undefined;
    /** The device whose call is being worked on. */
    readonly device?: (() => string) | undefined;
    /** The user is done with what the agent asked them to do in the browser, and the chat has to go on by itself with `told`. */
    readonly onHandedBack?: ((sessionId: string, told: string) => void) | undefined;
    /**
     * Has an agent wait in its reply for what it asks the user to do, and the user told of it. Undefined for a chat with the
     * user, whose reply ends and tells them itself.
     */
    readonly whileAsked?: ((sessionId: string, request: string, wait: () => Promise<string>) => Promise<string> | undefined) | undefined;
  },
): GoodVibesModule {
  const effectiveFactory: BrowserController | (() => BrowserController) = controllerOrFactory
    ?? (() => new BrowserController(undefined, fetch, {
      ...(options?.taintLedger ? { taintLedger: options.taintLedger } : {}),
      ...(options?.isNeverRun ? { isNeverRun: options.isNeverRun } : {}),
    }));
  let controller: BrowserController | null = typeof effectiveFactory === 'function' ? null : effectiveFactory;
  let disposed = false;
  let generation = 0;
  let stopListening: (() => void) | undefined;
  const getController = (): BrowserController => {
    if (!controller) controller = typeof effectiveFactory === 'function' ? effectiveFactory() : effectiveFactory;
    return controller;
  };
  return defineModule({
    manifest: {
      id: 'mod-browser',
      name: 'Browser Automation',
      version: '4.7.2',
      kind: 'tool-pack',
      description: 'Managed Chromium, CDP/ref DOM control engine, CardFieldGuard secret containment, and browser history readers',
      capabilities: [
        'browser.launch',
        'browser.status',
        'browser.shutdown',
        'browser.open',
        'browser.snapshot',
        'browser.snapshotControls',
        'browser.actRef',
        'browser.click',
        'browser.type',
        'browser.screenshot',
        'browser.evaluate',
        'browser.cookies',
        'browser.history.profiles',
        'browser.history.read',
        'browser.list',
        'browser.close',
        ...VIEW_METHODS,
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const myGen = generation;
      const activeCtrl = getController();
      const DISPOSED = 'Browser Automation was switched off meanwhile, or GoodVibes stopped.';
      const isActive = (): boolean => !disposed && myGen === generation && controller !== null;
      const assertActive = (): BrowserController => {
        if (!isActive()) throw new Error(DISPOSED);
        return activeCtrl;
      };
      options?.onReady?.(activeCtrl);
      const chats = chatsOf(options, 'the browser');
      const resolveToolSession = (
        toolCtx?: { readonly sessionId?: string | undefined },
      ): { readonly ok: true; readonly ctrl: BrowserController; readonly sessionId: string | undefined } | { readonly ok: false; readonly output: string } => {
        if (!isActive()) return { ok: false, output: DISPOSED };
        const chat = chats.ofTool(toolCtx?.sessionId);
        return chat.refusal === undefined ? { ok: true, ctrl: activeCtrl, sessionId: chat.sessionId } : { ok: false, output: chat.refusal };
      };
      activeCtrl.views.options = {
        device: options?.device,
        onChanged: () => ctx.listChanged?.('browser'),
        onDone: options?.onHandedBack,
      };
      stopListening = ctx.subscribeEvents?.(({ event }) => {
        const { views } = activeCtrl;
        if (event.type === 'turn.started') views.asksNoMore(event.sessionId);
        else if (event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'turn.cancelled') views.turnEnds(event.sessionId);
        else if (event.type === 'message.upserted') {
          const { role, ownTurn, sessionId, createdAt } = event.message;
          if (role === 'user' && !ownTurn) views.written(sessionId, createdAt);
        } else if (event.type === 'queue.enqueued' && !event.item.ownTurn) views.written(event.item.sessionId, event.item.createdAt);
      }, { domains: ['turn', 'session', 'queue'] });

      /** How a step on a page is named in the chat, on its card and to what judges it. */
      const wordsOf = (read: (input: unknown) => StepOnPage): Pick<ModuleToolRegistration, 'activityLabel' | 'actsOn'> => {
        const describe = (input: unknown): ReturnType<typeof describeStep> => {
          const now = read(input);
          return describeStep(now, isActive() ? activeCtrl.pageOfStep(now) : undefined);
        };
        return { activityLabel: (input) => describe(input).label, actsOn: (input) => describe(input).target };
      };

      /**
       * A step of the agent. While the user has the browser it waits, also in its middle, and afterwards it is told of it. When
       * the user did something meanwhile, a step that changes something isn't done any more: what it was meant for may be done
       * already.
       */
      const step = async (
        toolCtx: StepContext,
        { pageId, isRead }: { readonly pageId?: string | undefined; readonly isRead: boolean },
        act: (ctrl: BrowserController, sessionId: string | undefined) => Promise<ToolAnswer>,
      ): Promise<ToolAnswer> => {
        const resolved = resolveToolSession(toolCtx);
        if (!resolved.ok) return { output: resolved.output, isError: true };
        const { ctrl, sessionId } = resolved;
        const chat = sessionId ?? '';
        // A page that no chat has used yet can be with the user as well.
        const wasThere = pageId !== undefined && ctrl.isOfNoChat(pageId) && ctrl.views.isTakenOver('') ? await ctrl.views.beforeStep('', toolCtx) : undefined;
        const before = await ctrl.views.beforeStep(chat, toolCtx) ?? wasThere;
        if (!isActive()) return { output: DISPOSED, isError: true };
        const now: AgentStep = { chat, isRead, signal: toolCtx.signal, onProgress: toolCtx.onProgress };
        const isTheirs = (): boolean => !isRead && (before?.wasBusy === true || now.was?.wasBusy === true);
        const doStep = async (): Promise<ToolAnswer> => {
          if (pageId === undefined) return ctrl.views.inStep(now, () => act(ctrl, sessionId));
          const whyClosed = ctrl.whyClosed(pageId, sessionId);
          if (whyClosed !== undefined) return { output: whyClosed, isError: true };
          ctrl.assertPageOwnedBySession(pageId, sessionId);
          ctrl.views.agentIsAt(chat, pageId);
          if (!await ctrl.untilAnswered(pageId, toolCtx)) {
            if (!isRead) throw new Error(`Nothing was done. ${STILL_SILENT}`);
            return { output: STILL_SILENT, detail: 'The site has not answered yet' };
          }
          const whyClosedNow = ctrl.whyClosed(pageId, sessionId);
          if (whyClosedNow !== undefined) return { output: whyClosedNow, isError: true };
          await ctrl.views.isAtWork(pageId);
          if (!isTheirs()) {
            const answer = await ctrl.views.inStep(now, () => act(ctrl, sessionId)).catch((err: unknown) => {
              if (err instanceof UserHasBrowserError && isActive()) return undefined;
              throw err;
            });
            if (answer) return answer;
          }
          return { ...await readPage(ctrl, { pageId }, sessionId, toolCtx.signal), detail: 'Not done, because you used the browser' };
        };
        try {
          const answer = await doStep();
          const { text, files } = await ctrl.downloads.news(chat, ctrl.views.hasPages(chat), toolCtx.keepFile);
          const user = !before && !now.was ? '' : `${isTheirs() ? WAS_BUSY : WAS_THERE}\n\n`;
          return { ...answer, output: `${user}${answer.output}${text}`, ...(files.length > 0 ? { files } : {}) };
        } catch (err) {
          if (toolCtx.signal?.aborted || (!before && !now.was)) throw err;
          throw new Error(`${WAS_THERE} ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      };
      ctx.registerRpc({
        method: 'browser.launch',
        riskClass: 'admin',
        description: 'Launch a managed local Chromium instance with isolated v4 profile and loopback CDP',
        inputSchema: z.object({
          profileName: z.string().min(1).max(48).optional(),
          headless: z.boolean().optional(),
          debugPort: z.number().int().min(1024).max(65535).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }).strict().optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          chats.ofCall(p?.sessionId);
          return ctrl.launchManagedChromium({
            ...(p?.profileName !== undefined ? { profileName: p.profileName } : {}),
            ...(p?.headless !== undefined ? { headless: p.headless } : {}),
            ...(p?.debugPort !== undefined ? { debugPort: p.debugPort } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'browser.status',
        riskClass: 'admin',
        description: 'Inspect managed Chromium runtime status and open page count',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          chats.ofCall(p?.sessionId);
          return { managed: ctrl.getManagedChromiumStatus(), openPages: ctrl.list().length };
        },
      });
      ctx.registerRpc({
        method: 'browser.shutdown',
        riskClass: 'admin',
        description: 'Gracefully stop the managed local Chromium process',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          chats.ofCall(p?.sessionId);
          await ctrl.shutdownManagedChromium();
          return { stopped: true };
        },
      });
      ctx.registerRpc({
        method: 'browser.open',
        riskClass: 'admin',
        description: 'Open a web URL safely, also one without https:// as people type it, and record session external exposure',
        inputSchema: z.object({ url: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p, call) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          const since = performance.now();
          return ctrl.openForUser(asAddress(p.url), sid, call?.signal).catch(async (err: unknown) => {
            if (!(err instanceof FileInsteadError)) throw err;
            await ctrl.downloads.settled(sid ?? '', { since, until: performance.now() + MAX_FOLLOWS_MS, stop: call?.signal });
            throw new Error(`${err.message} ${ctrl.downloads.saidOf(sid ?? '', since)}`.trim(), { cause: err });
          });
        },
      });
      ctx.registerRpc({
        method: 'browser.snapshot',
        riskClass: 'admin',
        description: 'Read current text snapshot of an open browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.snapshot(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.snapshotControls',
        riskClass: 'admin',
        description: 'Capture a scrubbed, ref-indexed DOM/accessibility control snapshot (`e1`, `e2`, ...)',
        inputSchema: z.object({
          pageId: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
          /** Where to begin in the text of the page, which comes in parts. */
          textOffset: z.number().int().nonnegative().optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          const snap = await ctrl.snapshotControls(p.pageId, sid);
          if (ctrl.isSecretContained(p.pageId)) return { ...snap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' };
          const { text, next, length } = showText(snap.textExcerpt, p.textOffset);
          return { ...snap, textExcerpt: text, textLength: length, ...(next !== undefined ? { nextTextOffset: next } : {}) };
        },
      });
      ctx.registerRpc({
        method: 'browser.actRef',
        riskClass: 'admin',
        description: 'Execute a ref-addressed DOM action (click, type, paste, select, press, scroll) with identity verification',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1).optional(),
          action: z.enum(BROWSER_REF_ACTIONS),
          text: z.string().optional(),
          saved: savedName.optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.actRef(p.pageId, { ...p, text: await ctrl.typed(p) });
        },
      });
      ctx.registerRpc({
        method: 'browser.click',
        riskClass: 'admin',
        description: 'Click a DOM element by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.click(p.pageId, p.selector);
        },
      });
      ctx.registerRpc({
        method: 'browser.type',
        riskClass: 'admin',
        description: 'Type text into a DOM input by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          text: z.string().optional(),
          saved: savedName.optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.type(p.pageId, p.selector, given(await ctrl.typed(p)));
        },
      });
      ctx.registerRpc({
        method: 'browser.screenshot',
        riskClass: 'admin',
        description: 'Capture a PNG screenshot of a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.screenshot(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.evaluate',
        riskClass: 'admin',
        description: 'Evaluate JavaScript in a CDP browser page and return the result',
        inputSchema: z.object({ pageId: z.string().min(1), expression: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p, call) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.evaluate(p.pageId, p.expression, sid, call?.signal);
        },
      });
      ctx.registerRpc({
        method: 'browser.cookies',
        riskClass: 'admin',
        description: 'List cookie metadata (names/domains, never values) for a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.cookies(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.history.profiles',
        riskClass: 'admin',
        description: 'Discover local Chromium, Firefox, and Safari browser history profiles',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          chats.ofCall(p?.sessionId);
          return { profiles: ctrl.discoverHistoryProfiles() };
        },
      });
      ctx.registerRpc({
        method: 'browser.history.read',
        riskClass: 'admin',
        description: 'Read the history and the bookmarks of a local browser profile, the newest first, also while the browser is open (taints session)',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(500).optional(),
          offset: z.number().int().nonnegative().optional(),
          sinceMs: z.number().int().nonnegative().optional(),
          domain: z.string().min(1).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p, call) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          return ctrl.readHistory(p.profileId, { ...p, sessionId: sid, signal: call?.signal });
        },
      });
      ctx.registerRpc({
        method: 'browser.list',
        riskClass: 'admin',
        description: 'List open browser pages, and the files that pages have downloaded: those of a chat, or those of no chat',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p?.sessionId);
          return { pages: ctrl.list(sid), downloads: ctrl.downloads.list(sid ?? '') };
        },
      });
      ctx.registerRpc({
        method: 'browser.close',
        riskClass: 'admin',
        description: 'Close a browser page session',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = chats.ofCall(p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return { closed: ctrl.close(p.pageId, sid) };
        },
      });
      registerViewCalls(ctx, () => assertActive().views, () => assertActive().downloads, (named) => chats.ofCall(named));

      ctx.registerTool?.({
        name: 'browser_open',
        isRepeatable: true,
        description: 'Open a public web page in the agent\'s own browser, which starts when it is needed. The page can then be read, clicked and typed into by its page ID. '
          + `The user can see the page live and take it over, to click and type in it themselves. So when only they can go on, as with a sign-in, a code from their phone or a puzzle that is to be solved by a person, ask them with ${ASK_USER_TOOL}.`,
        riskClass: 'network',
        inputSchema: z.object({ url: z.string().url() }),
        activityLabel: (input) => `Opening ${(input as { url?: string }).url ?? 'URL'}`,
        execute: async (input, toolCtx) => step(toolCtx, { isRead: true }, async (ctrl, sessionId) => {
          const p = input as { url: string };
          const since = performance.now();
          const page = await ctrl.open(p.url, sessionId, toolCtx.signal).catch((err: unknown) => {
            if (err instanceof FileInsteadError) return undefined;
            throw err;
          });
          if (!page) {
            await ctrl.downloads.settled(sessionId ?? '', { since, stop: toolCtx.signal, onProgress: toolCtx.onProgress });
            return { output: 'There is a file at this address, not a page, so no page was opened.', detail: 'A file' };
          }
          ctrl.views.agentIsAt(sessionId ?? '', page.pageId);
          await ctrl.views.isAtWork(page.pageId);
          const readOnlyNote = page.backend === 'fetch'
            ? `\nThis page was read without a browser, so nothing on it can be clicked or typed into. ${ctrl.whyNoBrowser(page.pageId)}`
            : '';
          const length = page.textLength ?? 0;
          const restNote = length > page.textExcerpt.length
            ? `\n\n(The first ${page.textExcerpt.length} of ${length} characters. Read on with browser_snapshot and textOffset ${page.textExcerpt.length}, or find something on the page with its query.)`
            : '';
          const arrivingNote = ctrl.isUnanswered(page.pageId) ? `\n\n${NOT_ANSWERED}` : page.wasArriving ? `\n\n${STILL_ARRIVING}` : '';
          const users = ctrl.describeOpenPages(sessionId, true);
          const usersNote = users && `\n\nThe user has opened these pages in this browser. You can use them too, by their page IDs, when it is about them:${users}`;
          return { output: `Page ID: ${page.pageId} (${page.backend})${readOnlyNote}\n# ${page.title}\nURL: ${page.url}\n\n${page.textExcerpt}${restNote}${arrivingNote}${describeActionReport({ box: ctrl.openBox(page.pageId, sessionId), notes: ctrl.notesOf(page.pageId, sessionId) })}${usersNote}`, detail: page.title || page.url };
        }),
      });
      ctx.registerTool?.({
        name: 'browser_snapshot',
        description: 'Read an open browser page as it is now: its controls with their refs (`e1`, `e2`, ...), what they hold and whether they are checked or disabled, those on the screen first, and its text. Of a long page the first part comes, with how much there is; `offset` and `textOffset` go on, and `query` finds controls and text anywhere on the page. A control keeps its ref while it is on the page. Take a new one after the page changed. Without a page ID it says which pages are open, also those that the user has opened.',
        riskClass: 'read',
        inputSchema: z.object({
          pageId: z.string().min(1).optional(),
          untilDownloaded: z.boolean().optional().describe('Wait first until the files that pages of this chat are downloading are here, for as long as something of them comes'),
          query: z.string().trim().min(1).optional().describe('Only controls and places of the text that contain this'),
          offset: z.number().int().nonnegative().optional().describe('Go on with the controls after this many'),
          textOffset: z.number().int().nonnegative().optional().describe('Go on with the text at this character'),
        }),
        // Another call of the same answer can be opening a page, or beginning a download.
        waitsForOthers: (i) => {
          const { pageId, untilDownloaded } = i as { pageId?: string; untilDownloaded?: boolean };
          return pageId === undefined || untilDownloaded === true;
        },
        activityLabel: (i) => {
          const { pageId, query } = i as { pageId?: string; query?: string };
          if (pageId === undefined) return 'Checking which pages are open in the browser';
          return query ? `Searching a page in the browser for “${query}”` : 'Reading a page in the browser';
        },
        execute: async (input, toolCtx) => {
          const { untilDownloaded, pageId, ...view } = input as { pageId?: string; untilDownloaded?: boolean } & PageView;
          return step(toolCtx, { pageId, isRead: true }, async (ctrl, sessionId) => {
            if (untilDownloaded) await ctrl.downloads.settled(sessionId ?? '', { stop: toolCtx.signal, onProgress: toolCtx.onProgress });
            if (pageId !== undefined) return readPage(ctrl, { pageId, ...view }, sessionId, toolCtx.signal);
            const open = ctrl.describeOpenPages(sessionId);
            return { output: open ? `The open pages, by their page IDs:${open}` : 'No page is open. Open one with browser_open.' };
          });
        },
      });
      ctx.registerTool?.({
        name: ASK_USER_TOOL,
        description: 'Ask the user to do something themselves on an open browser page, where you can\'t go on without them: signing in, a code from their phone, a puzzle that is to be solved by a person. '
          + 'They get a button that shows them the page, where they can click and type. The answer says how to go on. In a chat with the user it comes at once: end your reply then, with a sentence on what they are asked to do, and you go on by yourself once they hand the browser back. In the work of an agent it comes once they are done.',
        riskClass: 'read',
        inputSchema: z.object({
          pageId: z.string().min(1),
          request: z.string().trim().min(1).describe('What the user should do on the page, in one short sentence in their language, such as “Please sign in to your bank account.”'),
        }),
        activityLabel: () => 'Asking you to use the browser',
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(toolCtx);
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const { ctrl, sessionId } = resolved;
          const { pageId, request } = input as { pageId: string; request: string };
          ctrl.assertPageOwnedBySession(pageId, sessionId);
          const told = sessionId === undefined ? undefined
            : options?.whileAsked?.(sessionId, request, () => ctrl.views.askAndWait(sessionId, pageId, request, toolCtx));
          if (told) return { output: await told };
          ctrl.views.ask(sessionId ?? '', pageId, request);
          return { output: 'The user is asked, and has a button that shows them the page. End your reply now, and say in a sentence what they are asked to do. You go on by yourself once they hand the browser back.', detail: request };
        },
      });
      ctx.registerTool?.({
        name: 'browser_act',
        description: 'Interact with a ref-indexed control (`e1`, `e2`, ...) via click, type, paste, select, press, or scroll. `select` chooses one entry of a list. In a multiple choice it adds that entry to those chosen, or takes it back when it is chosen already. `scroll` with a ref alone brings that control into view. With `deltaY` it moves the part of the page around that control by so many pixels, such as a long list, and without a ref the page. Typing and pasting fill a field anew, and set a slider or a color. In rich text, such as the text of a mail, typing replaces all that is in the field, and `paste` puts something in where the cursor is. `paste` tells the page of a paste, which some pages wait for, such as those with a field for each digit of a code. A saved password is typed or pasted by its name, with `saved` in place of `text`.',
        riskClass: 'write',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1).optional().describe('The ref of the control from browser_snapshot. Only scrolling the page works without one.'),
          action: z.enum(BROWSER_REF_ACTIONS),
          text: z.string().optional(),
          saved: savedName.optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional().describe('For `scroll`: how many pixels down, or up when it is less than 0.'),
        }),
        ...wordsOf((i) => i as { pageId: string; saved?: string | undefined } & BrowserRefActionInput),
        execute: async (input, toolCtx) => {
          const p = input as { pageId: string; saved?: string | undefined } & BrowserRefActionInput;
          return step(toolCtx, { pageId: p.pageId, isRead: false }, async (ctrl) => {
            const res = await ctrl.actRef(p.pageId, { ...p, text: await ctrl.typed(p, toolCtx.signal) }, toolCtx.signal);
            return { output: `Performed ${res.action}${res.ref === undefined ? '' : ` on ${res.ref}`}${describeActionReport(res)}` };
          });
        },
      });
      ctx.registerTool?.({
        name: 'browser_dialog',
        description: 'Answer the message or question box that is open on a browser page: accept true for OK, false for Cancel, and the text for a box that asks for one.',
        riskClass: 'write',
        inputSchema: z.object({
          pageId: z.string().min(1),
          accept: z.boolean(),
          text: z.string().max(2_000).optional(),
        }),
        ...wordsOf((i) => ({ ...i as { pageId: string; accept: boolean; text?: string }, action: 'answer' })),
        execute: async (input, toolCtx) => {
          const p = input as { pageId: string; accept: boolean; text?: string | undefined };
          return step(toolCtx, { pageId: p.pageId, isRead: false }, async (ctrl) => {
            const res = await ctrl.answerBox(p.pageId, { accept: p.accept, text: p.text }, toolCtx.signal);
            return { output: `${p.accept ? 'Answered with OK' : 'Cancelled'}${describeActionReport(res)}` };
          });
        },
      });
      ctx.registerTool?.({
        name: 'browser_click',
        description: 'Click an element on an open CDP browser page by CSS selector.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1) }),
        ...wordsOf((i) => ({ ...i as { pageId: string; selector: string }, action: 'click' })),
        execute: async (input, toolCtx) => {
          const p = input as { pageId: string; selector: string };
          return step(toolCtx, { pageId: p.pageId, isRead: false }, async (ctrl) => {
            const res = await ctrl.click(p.pageId, p.selector, toolCtx.signal);
            return { output: `Clicked ${p.selector} on ${p.pageId}${describeActionReport(res)}` };
          });
        },
      });
      ctx.registerTool?.({
        name: 'browser_type',
        description: 'Type text, or a saved password by its name, into an input or a field for rich text on an open CDP browser page. It replaces what is in the field.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1), text: z.string().optional(), saved: savedName.optional() }),
        ...wordsOf((i) => ({ ...i as { pageId: string; selector: string; text?: string; saved?: string }, action: 'type' })),
        execute: async (input, toolCtx) => {
          const p = input as { pageId: string; selector: string; text?: string; saved?: string };
          return step(toolCtx, { pageId: p.pageId, isRead: false }, async (ctrl) => {
            const res = await ctrl.type(p.pageId, p.selector, given(await ctrl.typed(p, toolCtx.signal)), toolCtx.signal);
            return { output: `Typed into ${p.selector} on ${p.pageId}${describeActionReport(res)}` };
          });
        },
      });
      ctx.registerTool?.({
        name: 'browser_history_read',
        description: 'Read the history and the bookmarks of a local browser profile, the newest first (records untrusted exposure on the session). '
          + 'The answer says how many there are; offset goes on after those already seen.',
        riskClass: 'admin',
        inputSchema: z.object({
          profileId: z.string().min(1).describe('Such as "chrome:Default". For one that doesn\'t exist the answer names those that do.'),
          limit: z.number().int().min(1).max(100).optional(),
          offset: z.number().int().nonnegative().optional(),
          domain: z.string().min(1).optional().describe('Only its pages and those of the domains below it'),
        }),
        activityLabel: (i) => `Reading browser history (${(i as { profileId?: string }).profileId ?? ''})`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(toolCtx);
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const { profileId, limit = 30, offset = 0, domain } = input as { profileId: string; limit?: number; offset?: number; domain?: string };
          return describeHistory(await resolved.ctrl.readHistory(profileId, {
            limit, offset, domain, sessionId: resolved.sessionId, signal: toolCtx.signal,
          }), offset);
        },
      });
    },
    async dispose() {
      disposed = true;
      generation += 1;
      stopListening?.();
      options?.onReady?.(null);
      const current = controller;
      if (typeof effectiveFactory === 'function') controller = null;
      await current?.clear();
    },
  });
}
