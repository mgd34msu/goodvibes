import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { BrowserController } from './controller.ts';
import { describeActionReport } from './opened-tabs.ts';
import { PageBoxOpenError } from './page-box.ts';
import { showText, type PageView } from './page-view.ts';
import {
  validateExpectedSite,
  type BrowserRefActionInput,
  type BrowserTaintLedgerPort,
} from './url-guard.ts';

export function createBrowserModule(
  controllerOrFactory?: BrowserController | (() => BrowserController),
  options?: {
    readonly onReady?: ((ctrl: BrowserController | null) => void) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    readonly isNeverRun?: ((command: string) => boolean) | undefined;
    readonly taintLedger?: BrowserTaintLedgerPort | undefined;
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
  const getController = (): BrowserController => {
    if (!controller) controller = typeof effectiveFactory === 'function' ? effectiveFactory() : effectiveFactory;
    return controller;
  };
  return defineModule({
    manifest: {
      id: 'mod-browser',
      name: 'Browser Automation',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Managed Chromium, CDP/ref DOM control engine, CardFieldGuard secret containment, failure remediation, and browser history readers',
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
        'browser.secretFill',
        'browser.assessSafety',
        'browser.remediateFailure',
        'browser.history.profiles',
        'browser.history.read',
        'browser.list',
        'browser.close',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const myGen = generation;
      const activeCtrl = getController();
      const assertActive = (): BrowserController => {
        if (disposed || myGen !== generation || !controller) {
          throw new Error('Browser module has been disposed.');
        }
        return activeCtrl;
      };
      options?.onReady?.(activeCtrl);
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        assertActive();
        if (sessionId !== undefined && sessionId.trim().length === 0) {
          throw new Error(`Refused ${method}: sessionId cannot be empty or whitespace-only.`);
        }
        const normalized = sessionId?.trim();
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(`Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session${effectiveSessionId ? ` "${effectiveSessionId}"` : ''} cannot access private owner browser.`,
          );
        }
        if (effectiveSessionId !== undefined && options?.isKnownSession && !options.isKnownSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      const resolveToolSession = (
        toolName: string,
        nonOwnerMessage: string,
        toolCtx?: { readonly sessionId?: string | undefined },
      ): { readonly ok: true; readonly ctrl: BrowserController; readonly sessionId?: string | undefined } | { readonly ok: false; readonly output: string } => {
        if (disposed || myGen !== generation || !controller) {
          return { ok: false, output: `Refused ${toolName}: browser module has been disposed.` };
        }
        const provided = toolCtx?.sessionId?.trim() || undefined;
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && provided !== undefined && provided !== callerSessionId) {
          return {
            ok: false,
            output: `Refused ${toolName}: sessionId "${provided}" does not match caller session "${callerSessionId}".`,
          };
        }
        const effectiveSessionId = provided ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          return { ok: false, output: nonOwnerMessage };
        }
        if (effectiveSessionId !== undefined && options?.isKnownSession && !options.isKnownSession(effectiveSessionId)) {
          return {
            ok: false,
            output: `Refused ${toolName}: unknown or closed sessionId "${effectiveSessionId}".`,
          };
        }
        return { ok: true, ctrl: activeCtrl, ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId } : {}) };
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
          assertOwnerSession('browser.launch', p?.sessionId);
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
          assertOwnerSession('browser.status', p?.sessionId);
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
          assertOwnerSession('browser.shutdown', p?.sessionId);
          await ctrl.shutdownManagedChromium();
          return { stopped: true };
        },
      });
      ctx.registerRpc({
        method: 'browser.open',
        riskClass: 'admin',
        description: 'Open a web URL safely and record session external exposure',
        inputSchema: z.object({ url: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.open', p.sessionId);
          return ctrl.open(p.url, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.snapshot',
        riskClass: 'admin',
        description: 'Read current text snapshot of an open browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.snapshot', p.sessionId);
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
          const sid = assertOwnerSession('browser.snapshotControls', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          const snap = await ctrl.snapshotControls(p.pageId, sid);
          if (ctrl.isSecretContained(p.pageId)) return { ...snap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' };
          const { text, next, length } = showText(snap.textExcerpt, { textOffset: p.textOffset });
          return { ...snap, textExcerpt: text, textLength: length, ...(next !== undefined ? { nextTextOffset: next } : {}) };
        },
      });
      ctx.registerRpc({
        method: 'browser.actRef',
        riskClass: 'admin',
        description: 'Execute a ref-addressed DOM action (click, type, select, press, scroll) with identity verification',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1),
          action: z.enum(['click', 'type', 'select', 'press', 'scroll']),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
          confirmed: z.boolean().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.actRef', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.actRef(p.pageId, p);
        },
      });
      ctx.registerRpc({
        method: 'browser.click',
        riskClass: 'admin',
        description: 'Click a DOM element by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          confirmed: z.boolean().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.click', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.click(p.pageId, p.selector, { confirmed: p.confirmed });
        },
      });
      ctx.registerRpc({
        method: 'browser.type',
        riskClass: 'admin',
        description: 'Type text into a DOM input by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          text: z.string(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.type', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.type(p.pageId, p.selector, p.text);
        },
      });
      ctx.registerRpc({
        method: 'browser.secretFill',
        riskClass: 'admin',
        description: 'Fill a verified password/credential DOM input with an allowed secret without exposing plaintext to the model',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          secretKey: z.string().min(1),
          expectedSite: z.string().trim().min(1).refine(
            (val) => {
              try {
                validateExpectedSite(val);
                return true;
              } catch {
                return false;
              }
            },
            { message: 'expectedSite must be a canonical multi-label hostname' },
          ),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.secretFill', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.secretFill(p.pageId, p.selector, p.secretKey, { expectedSite: p.expectedSite });
        },
      });
      ctx.registerRpc({
        method: 'browser.screenshot',
        riskClass: 'admin',
        description: 'Capture a PNG screenshot of a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.screenshot', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.screenshot(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.evaluate',
        riskClass: 'admin',
        description: 'Evaluate JavaScript in a CDP browser page and return the result',
        inputSchema: z.object({ pageId: z.string().min(1), expression: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.evaluate', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.evaluate(p.pageId, p.expression, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.cookies',
        riskClass: 'admin',
        description: 'List cookie metadata (names/domains, never values) for a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.cookies', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.cookies(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.assessSafety',
        riskClass: 'admin',
        description: 'Assess an open browser page for prompt injection and login/CAPTCHA walls',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.assessSafety', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.assessPageSafety(p.pageId);
        },
      });
      ctx.registerRpc({
        method: 'browser.remediateFailure',
        riskClass: 'admin',
        description: 'Classify a browser DOM/navigation failure into a concrete recovery strategy',
        inputSchema: z.object({ pageId: z.string().min(1), errorMessage: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.remediateFailure', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.remediateFailure(p.pageId, p.errorMessage);
        },
      });
      ctx.registerRpc({
        method: 'browser.history.profiles',
        riskClass: 'admin',
        description: 'Discover local Chromium, Firefox, and Safari browser history profiles',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          assertOwnerSession('browser.history.profiles', p?.sessionId);
          return { profiles: ctrl.discoverHistoryProfiles() };
        },
      });
      ctx.registerRpc({
        method: 'browser.history.read',
        riskClass: 'admin',
        description: 'Read history & bookmarks from a local browser profile via locked-DB copy (taints session)',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(500).optional(),
          sinceMs: z.number().int().nonnegative().optional(),
          domain: z.string().min(1).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.history.read', p.sessionId);
          return ctrl.readHistory(p.profileId, { ...p, sessionId: sid });
        },
      });
      ctx.registerRpc({
        method: 'browser.list',
        riskClass: 'admin',
        description: 'List open browser pages',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.list', p?.sessionId);
          return { pages: ctrl.list(sid) };
        },
      });
      ctx.registerRpc({
        method: 'browser.close',
        riskClass: 'admin',
        description: 'Close a browser page session',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.close', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return { closed: ctrl.close(p.pageId, sid) };
        },
      });

      ctx.registerTool?.({
        name: 'browser_open',
        description: 'Open a public web page in the agent\'s own browser, which starts when it is needed. The page can then be read, clicked and typed into by its page ID.',
        riskClass: 'network',
        inputSchema: z.object({ url: z.string().url() }),
        activityLabel: (input) => `Opening ${(input as { url?: string }).url ?? 'URL'}`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_open',
            'Refused browser_open: non-owner / peer-exposed session cannot access private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { url: string };
          const page = await resolved.ctrl.open(p.url, resolved.sessionId, toolCtx.signal);
          const readOnlyNote = page.backend === 'fetch'
            ? `\nThis page was read without a browser, so nothing on it can be clicked or typed into. ${resolved.ctrl.whyNoBrowser()}`
            : '';
          const length = page.textLength ?? 0;
          const restNote = length > page.textExcerpt.length
            ? `\n\n(The first ${page.textExcerpt.length} of ${length} characters. Read on with browser_snapshot and textOffset ${page.textExcerpt.length}, or find something on the page with its query.)`
            : '';
          return { output: `Page ID: ${page.pageId} (${page.backend})${readOnlyNote}\n# ${page.title}\nURL: ${page.url}\n\n${page.textExcerpt}${restNote}${describeActionReport({ box: resolved.ctrl.openBox(page.pageId, resolved.sessionId) })}`, detail: page.title || page.url };
        },
      });
      ctx.registerTool?.({
        name: 'browser_snapshot',
        description: 'Read an open browser page as it is now: its controls with their refs (`e1`, `e2`, ...), those on the screen first, and its text. Of a long page the first part comes, with how much there is; `offset` and `textOffset` go on, and `query` finds controls and text anywhere on the page. A control keeps its ref while it is on the page. Take a new one after the page changed.',
        riskClass: 'read',
        inputSchema: z.object({
          pageId: z.string().min(1),
          query: z.string().trim().min(1).optional().describe('Only controls and places of the text that contain this'),
          offset: z.number().int().nonnegative().optional().describe('Go on with the controls after this many'),
          textOffset: z.number().int().nonnegative().optional().describe('Go on with the text at this character'),
        }),
        activityLabel: (i) => {
          const { pageId, query } = i as { pageId?: string; query?: string };
          return query ? `Looking for “${query}” on ${pageId ?? 'page'}` : `Snapshotting controls on ${pageId ?? 'page'}`;
        },
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_snapshot',
            'Refused browser_snapshot: non-owner / peer-exposed session cannot read private owner data.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string } & PageView;
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          const { ctrl, sessionId } = resolved;
          const shown = await ctrl.showPage(p.pageId, p, sessionId, toolCtx.signal).catch((err: unknown) => {
            if (err instanceof PageBoxOpenError && ctrl.openBox(p.pageId)) return null;
            throw err;
          });
          if (!shown) {
            return {
              output: `URL: ${ctrl.getPageUrl(p.pageId) ?? ''}${describeActionReport({ ...(await ctrl.takeOpenedTabs(p.pageId)), box: ctrl.openBox(p.pageId, sessionId) })}`,
              detail: 'A box is open',
            };
          }
          return {
            output: `# ${shown.snap.title}\nURL: ${shown.snap.url}\n\n${shown.output}${describeActionReport(await ctrl.takeOpenedTabs(p.pageId))}`,
            detail: shown.detail,
          };
        },
      });
      ctx.registerTool?.({
        name: 'browser_act',
        description: 'Interact with a ref-indexed control (`e1`, `e2`, ...) via click, type, select, press, or scroll.',
        riskClass: 'write',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1),
          action: z.enum(['click', 'type', 'select', 'press', 'scroll']),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
        }),
        activityLabel: (i) => `Browser ${(i as { action?: string }).action ?? 'act'} on ${(i as { ref?: string }).ref ?? ''}`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_act',
            'Refused browser_act: non-owner / peer-exposed session cannot control private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string } & BrowserRefActionInput;
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          const res = await resolved.ctrl.actRef(p.pageId, p);
          return { output: `Performed ${res.action} on ${res.ref}${describeActionReport(res)}` };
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
        activityLabel: (i) => ((i as { accept?: boolean }).accept ? 'Answering a box on a page with OK' : 'Cancelling a box on a page'),
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_dialog',
            'Refused browser_dialog: non-owner / peer-exposed session cannot control private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string; accept: boolean; text?: string | undefined };
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          const res = await resolved.ctrl.answerBox(p.pageId, { accept: p.accept, text: p.text });
          return { output: `${p.accept ? 'Answered with OK' : 'Cancelled'}${describeActionReport(res)}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_click',
        description: 'Click an element on an open CDP browser page by CSS selector.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1) }),
        activityLabel: (input) => `Clicking ${(input as { selector?: string }).selector ?? ''}`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_click',
            'Refused browser_click: non-owner / peer-exposed session cannot control private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string; selector: string };
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          const res = await resolved.ctrl.click(p.pageId, p.selector);
          return { output: `Clicked ${p.selector} on ${p.pageId}${describeActionReport(res)}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_type',
        description: 'Type text into a DOM input on an open CDP browser page.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1), text: z.string() }),
        activityLabel: (input) => `Typing into ${(input as { selector?: string }).selector ?? ''}`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_type',
            'Refused browser_type: non-owner / peer-exposed session cannot control private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string; selector: string; text: string };
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          const res = await resolved.ctrl.type(p.pageId, p.selector, p.text);
          return { output: `Typed into ${p.selector} on ${p.pageId}${describeActionReport(res)}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_history_read',
        description: 'Read history entries from a local browser profile (records untrusted exposure on the session).',
        riskClass: 'admin',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(100).optional(),
          domain: z.string().min(1).optional(),
        }),
        activityLabel: (i) => `Reading browser history (${(i as { profileId?: string }).profileId ?? ''})`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_history_read',
            'Refused browser_history_read: non-owner / peer-exposed session cannot read private owner data.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { profileId: string; limit?: number; domain?: string };
          const res = resolved.ctrl.readHistory(p.profileId, { limit: p.limit ?? 30, domain: p.domain, sessionId: resolved.sessionId });
          const lines = res.items.map((it) => `- ${it.title} (${it.url}) [${it.source}]`);
          return { output: lines.join('\n') || 'No matching history items.', detail: `${res.items.length} entries` };
        },
      });
    },
    async dispose() {
      disposed = true;
      generation += 1;
      options?.onReady?.(null);
      const current = controller;
      if (typeof effectiveFactory === 'function') controller = null;
      await current?.clear();
    },
  });
}
