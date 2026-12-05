import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { captureOwnedJson } from '../gate/judgment-input.js';
import { resolveAndValidatePath } from '../utils/path-safety.js';
import { captureBrowserCheckoutRecovery, type BrowserCheckoutRecovery } from './browser-checkout-recovery-data.js';
import { BrowserControlIdentityWork } from './browser-control-identity.js';
import { BrowserControlSnapshotError } from './browser-control-snapshot-data.js';
import { createRefScope, type BrowserActionContext } from './browser-dom-actions.js';
import {
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_TEXT_LIMIT,
  boundedBrowserCall,
  deadlineFor,
  pageRead,
  readElementData,
  type BrowserActionLifetime,
  type BrowserExtractField,
  type BrowserTarget,
} from './browser-engine-contract.js';
import type { BrowserProvisionLifetime } from './browser-failure-reading.js';
import { assertCaptureAllowed, assertPageTextAllowed } from './browser-secret-fill.js';
import { BrowserSessionError, type RestoredBrowserPage } from './browser-sessions.js';
import {
  captureCredentialPage,
  captureNativeSnapshotControls,
  restoreControlSnapshot,
  snapshotWithheldFrames,
  StaleElementError,
  takeSnapshot,
  type BrowserControlAdmission,
} from './browser-snapshot.js';
import type { BrowserSnapshot } from './browser-types.js';
import { readMarketplaceListingFacts, type MarketplaceListingFacts } from './marketplace-listing-reader.js';

/** Names the embedded frames a read left out because of where they point. */
function withheldNote(origins: readonly string[]): { readonly withheldFrames?: readonly string[]; readonly withheldNote?: string } {
  if (origins.length === 0) return {};
  return {
    withheldFrames: [...new Set(origins)],
    withheldNote: 'Embedded frames on local, private or cloud-metadata addresses were left out. Ask the owner if their content is needed.',
  };
}

/** Host-owned attachment. The driver must bind snapshotId to every control
 * operation; assertCurrent retains the page/owner even after its submit clears
 * refs. A later snapshot can never supply replacement controls to that driver. */
export interface RestoredCheckoutPage extends RestoredBrowserPage {
  readonly snapshotId: string;
  /** Selected controls must still belong to the exact restored snapshot.
   * Separate from page lifetime, which must survive our own successful submit. */
  assertControlsCurrent(): void;
}

export async function takePageSnapshotAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly limit?: number | undefined } = {},
  controls?: BrowserControlAdmission,
): Promise<Record<string, unknown>> {
  target = { ...target }; args = { ...args };
  const work = new BrowserControlIdentityWork({});
  return ctx.withTarget(target, async ({ sessionId, pageId, page, current }) => {
    const prior = ctx.snapshots.get(sessionId, pageId);
    if (controls?.verifySnapshotId !== undefined && prior?.snapshotId !== controls.verifySnapshotId) throw new StaleElementError('The offered browser snapshot was replaced.', 'Read the page again.');
    await ctx.requireReadableAddress(sessionId, pageId, page.url()); current();
    // The guard goes IN rather than being applied to the result: the snapshot
    // is also stored for ref resolution, and a stored copy holding the card
    // would be the same leak one indirection further away.
    const snapshot = await takeSnapshot(page, sessionId, pageId, {
      ...args,
      work,
      admitFrame: (frameUrl) => ctx.frameReadable(sessionId, pageId, page.url(), frameUrl),
      ...(controls ? { controls } : {}),
      ...(ctx.cardGuard === null ? {} : { guard: ctx.cardGuard }),
    });
    current();
    if (controls?.verifySnapshotId !== undefined) {
      if (prior !== ctx.snapshots.get(sessionId, pageId)) throw new StaleElementError('The offered browser snapshot was replaced.', 'Read the page again.');
    } else ctx.snapshots.set(snapshot);
    // Element names and values are written by the page, so a snapshot is
    // untrusted content just as much as the body text is.
    const origin = ctx.recordPageIngest(
      snapshot.url,
      snapshot.elements.map((element) => `${element.name} ${element.value ?? ''}`).join('\n'),
    );
    return {
      sessionId,
      pageId,
      url: snapshot.url,
      title: snapshot.title,
      contentTrust: 'untrusted',
      origin,
      rule: ctx.untrusted.rule,
      snapshotId: controls?.verifySnapshotId ?? snapshot.snapshotId,
      elementCount: snapshot.elements.length,
      truncated: snapshot.truncated,
      ...ctx.takeBlockedOrigins(sessionId),
      ...withheldNote(snapshotWithheldFrames(snapshot).map(frameUrl => ctx.untrusted.originOf(frameUrl))),
      elements: snapshot.elements.map((element) => ({
        ref: element.ref,
        role: element.role,
        name: element.name,
        ...(element.value === undefined ? {} : { value: element.value }),
        ...(element.disabled === undefined ? {} : { disabled: element.disabled }),
        ...(element.checked === undefined ? {} : { checked: element.checked }),
      })),
    };
  }, work);
}

/**
 * What a per-seller marketplace page states about the listing it shows: the
 * sale format from the marketplace's own purchase controls and the seller's
 * figures from its seller widget, read by code (see
 * marketplace-listing-reader.ts). Read by the payments flow itself, so it is
 * not recorded as content the conversation read.
 */
export async function readMarketplaceListingAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  ownership?: BrowserActionLifetime,
): Promise<MarketplaceListingFacts> {
  target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  return ctx.withTarget(target, async ({ page }) => {
    const facts = await work.wait(() => pageRead(() => page.evaluate(readMarketplaceListingFacts)));
    return { url: page.url(), ...facts };
  }, work);
}

/** Complete checkout evidence without replacing snapshot refs or exporting field secrets. */
export async function observeCheckoutTermsAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  ownership: BrowserActionLifetime,
  submitTarget?: string,
): Promise<{
  readonly state: object; readonly assertCurrent: () => Promise<void>; readonly signal: AbortSignal;
}> {
  const sessionId = target.sessionId, pageId = target.pageId;
  if (!sessionId || !pageId) throw new BrowserSessionError('Checkout terms require an explicit session and page.');
  const work = new BrowserControlIdentityWork({ ...ownership });
  const guard = ctx.cardGuard;
  if (!guard) throw new BrowserSessionError('Checkout evidence requires the payment redactor.');
  const scrub = (text: string): string => {
    if (ctx.cardGuard !== guard) throw new BrowserSessionError('The original checkout redactor was replaced.');
    return guard.redact(sessionId, pageId, text);
  };
  const fail = (error: unknown): never => {
    work.assertCurrent();
    if (error instanceof BrowserSessionError || error instanceof StaleElementError) throw error;
    // Native evaluation failures may contain page-authored text or values.
    throw new BrowserSessionError('The complete current checkout could not be safely read.', 'Read the live checkout again before starting another purchase.');
  };
  try {
    return await ctx.sessions.withPage(sessionId, pageId, async (page, currentPage, signal) => {
      work.bindPage(currentPage, signal);
      const scope = submitTarget ? createRefScope(ctx, sessionId, pageId, page, work, ownership, undefined, undefined, true) : undefined;
      const current = (): void => {
        currentPage(); work.assertCurrent();
        scope?.current();
        if (ctx.cardGuard !== guard) throw new BrowserSessionError('The original checkout redactor was replaced.');
      };
      const selected = submitTarget && scope ? await scope.resolve(submitTarget) : undefined;
      if (selected) { await selected.revalidate(); current(); }
      const observation = await captureCredentialPage(page, work, current, text => {
        if (scrub(text) !== text) throw new BrowserSessionError('Checkout metadata contains live payment material.');
      }, { scrub });
      current();
      if (observation.password) throw new BrowserSessionError('Checkout terms cannot be verified on a credential-entry page.');
      if (selected) for (const text of [submitTarget, selected.element.selector, selected.element.name,
        selected.element.role, ...selected.element.frameChain]) {
        if (typeof text !== 'string' || scrub(text) !== text) throw new BrowserSessionError('Checkout submit metadata contains live payment material.');
      }
      const state = captureOwnedJson({
        ...observation.state, ...(selected ? {
          submitControl: {
            ref: submitTarget, selector: selected.element.selector, frameChain: selected.element.frameChain,
            name: selected.element.name, role: selected.element.role, submits: selected.element.submits,
          },
        } : {}),
      });
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new BrowserSessionError('Checkout evidence is incomplete.');
      // Not recorded as a page ingest. This observation is read by the payments
      // flow itself and never reaches the conversation; recording it would make
      // the flow's own reading count as content the turn read, and the final
      // submit would be refused for something the purchase did to itself. The
      // checkout is already bound by the flow's retained evidence and the
      // card-field guard.
      current();
      return {
        state, signal, assertCurrent: async () => {
          try {
            await ctx.sessions.withPage(sessionId, pageId, async (original, assertPage) => {
              if (original !== page) throw new BrowserSessionError('The original checkout page was replaced.');
              assertPage(); await observation.assertCurrent(); assertPage();
            });
          } catch (error) { fail(error); }
        },
      };
    });
  } catch (error) { return fail(error); }
}

/** Retain selected original native control identities alongside the actual
 * connection observation. Do not adopt a snapshot produced during an await. */
export async function captureCheckoutRecoveryAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  refs: readonly string[],
  owner: BrowserProvisionLifetime,
): Promise<BrowserCheckoutRecovery | null> {
  const { sessionId, pageId } = target;
  if (!sessionId || !pageId) throw new BrowserControlSnapshotError();
  const snapshot = ctx.snapshots.get(sessionId, pageId);
  const selected = [...refs];
  const signal = owner.signal, check = owner.assertCurrent?.bind(owner);
  const current = () => {
    signal?.throwIfAborted(); check?.();
    if (ctx.snapshots.get(sessionId, pageId) !== snapshot) throw new BrowserControlSnapshotError();
  };
  current();
  const controls = snapshot ? captureNativeSnapshotControls(snapshot, selected) : null;
  const connection = await ctx.sessions.pageConnection(sessionId, pageId, { signal, assertCurrent: current });
  current();
  if (!connection) return null;
  if (!controls) throw new BrowserControlSnapshotError();
  return captureBrowserCheckoutRecovery({ connection, controls });
}

/** Composition-only restoration; no public browser verb accepts this data.
 * The host supplies independently restored payment authority, while the
 * session manager reconnects only the original endpoint/tab/documents. */
export async function restoreCheckoutRecoveryAction(
  ctx: BrowserActionContext,
  value: BrowserCheckoutRecovery,
  owner: BrowserProvisionLifetime,
): Promise<RestoredCheckoutPage> {
  const retained = captureBrowserCheckoutRecovery(value);
  const page = await ctx.sessions.restorePage(retained.connection, owner);
  const { sessionId, pageId } = page;
  let published: BrowserSnapshot | undefined;
  try {
    page.assertCurrent();
    const snapshot = await ctx.sessions.withPage(sessionId, pageId, async (native, current) => {
      current(); page.assertCurrent();
      if (ctx.snapshots.get(sessionId, pageId) || native.url() !== retained.controls.url) throw new BrowserControlSnapshotError();
      const restored = restoreControlSnapshot(retained.controls, sessionId, pageId, ctx.cardGuard);
      current(); page.assertCurrent(); ctx.snapshots.set(restored); published = restored;
      return restored;
    });
    page.assertCurrent();
    if (ctx.snapshots.get(sessionId, pageId) !== snapshot) throw new BrowserControlSnapshotError();
    const original = snapshot;
    let closing: Promise<void> | undefined;
    return Object.freeze({
      sessionId, pageId, snapshotId: original.snapshotId, assertCurrent: page.assertCurrent,
      assertControlsCurrent: () => { page.assertCurrent(); if (ctx.snapshots.get(sessionId, pageId) !== original) throw new BrowserControlSnapshotError(); },
      release: () => {
        if (closing) return closing;
        if (ctx.snapshots.get(sessionId, pageId) === original) ctx.snapshots.clear(sessionId, pageId);
        closing = page.release(); return closing;
      },
    });
  } catch {
    if (published && ctx.snapshots.get(sessionId, pageId) === published) ctx.snapshots.clear(sessionId, pageId);
    try { await page.release(); } finally { throw new BrowserControlSnapshotError(); }
  }
}

/**
 * The page a submitted checkout landed on, read by the daemon's own code (payments/checkout-landing.ts) for the
 * order number the shop gave it, never handed to a model or a person.
 */
export async function readCheckoutLandingTextAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly maxChars?: number | undefined } = {},
): Promise<{ readonly title: string; readonly content: string }> {
  target = { ...target }; args = { ...args };
  return ctx.withTarget(target, async ({ sessionId, pageId, page, current, signal }) => {
    const limit = Math.max(200, Math.min(200_000, args.maxChars ?? DEFAULT_TEXT_LIMIT));
    await ctx.requireReadableAddress(sessionId, pageId, page.url()); current();
    const body = await boundedBrowserCall({
      action: 'read_text', deadlineMs: deadlineFor(undefined, DEFAULT_ACTION_TIMEOUT_MS), signal, next: 'The landing page is not answering.',
    }, () => page.evaluate(() => document.body?.innerText ?? ''));
    current();
    const content = ctx.scrub(sessionId, pageId, body.replace(/\n{3,}/g, '\n\n').trim()).slice(0, limit);
    const title = ctx.scrub(sessionId, pageId, await page.title().catch(() => '')); current();
    return { title, content };
  });
}

export async function readPageTextAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly maxChars?: number | undefined; readonly timeoutMs?: number | undefined } = {},
): Promise<Record<string, unknown>> {
  target = { ...target }; args = { ...args };
  return ctx.withTarget(target, async ({ sessionId, pageId, page, current, signal }) => {
    assertPageTextAllowed(ctx.cardGuard, sessionId, pageId);
    const limit = Math.max(200, Math.min(200_000, args.maxChars ?? DEFAULT_TEXT_LIMIT));
    await ctx.requireReadableAddress(sessionId, pageId, page.url()); current();
    const read = <T>(run: () => Promise<T>) => boundedBrowserCall({
      action: 'read_text', deadlineMs: deadlineFor(args.timeoutMs, DEFAULT_ACTION_TIMEOUT_MS), signal, next: 'The page is not answering; call action:"screenshot" or navigate again.',
    }, run);
    // innerText ignores shadow DOM, so a page that renders its content inside a
    // component would read as empty. Open shadow roots are walked and appended.
    const text = await read(() => page.evaluate(() => {
      const collectShadowText = (root: Document | ShadowRoot): string[] => {
        const parts: string[] = [];
        for (const element of Array.from(root.querySelectorAll('*'))) {
          const shadow = element.shadowRoot;
          if (!shadow) continue;
          const inner = (shadow as unknown as { readonly textContent?: string }).textContent ?? '';
          if (inner.trim()) parts.push(inner.replace(/\s+/g, ' ').trim());
          parts.push(...collectShadowText(shadow));
        }
        return parts;
      };
      const body = document.body?.innerText ?? '';
      const shadow = collectShadowText(document);
      return shadow.length > 0 ? `${body}\n${shadow.join('\n')}` : body;
    }));
    current();
    // Embedded frames carry their own content from their own origin. Leaving
    // them out means reading a page and missing the part that mattered, and
    // each frame's origin is recorded separately because a frame is a
    // different author with the same access to this page.
    const frameTexts: string[] = [];
    const frameUrls: string[] = [];
    const withheld: string[] = [];
    for (const frame of page.frames()) {
      // The main frame is already read above. Identity comparison is not enough
      // for a host-backed page, whose frame objects are created per call, so the
      // main frame is the one with no parent.
      if (frame === page.mainFrame() || frame.parentFrame() === null) continue;
      current();
      // A frame is judged on its own address: a public page may embed a
      // private or metadata address, and that content is not returned.
      if (!(await ctx.frameReadable(sessionId, pageId, page.url(), frame.url()))) { withheld.push(ctx.untrusted.originOf(frame.url())); current(); continue; }
      current();
      const frameText = await read(() => frame.evaluate(() => document.body?.innerText ?? '')).catch(() => { signal.throwIfAborted(); return ''; }); current();
      if (!frameText.trim()) continue;
      frameUrls.push(frame.url());
      frameTexts.push(`\n\n[embedded frame ${ctx.untrusted.originOf(frame.url())}]\n${frameText.trim()}`);
    }
    // Scrubbed before it is labelled, recorded, or returned. A page is free to
    // render what was typed into it as ordinary body text, and this is the path
    // that would hand that straight back.
    const normalized = ctx.scrub(
      sessionId,
      pageId,
      `${text}${frameTexts.join('')}`.replace(/\n{3,}/g, '\n\n').trim(),
    );
    const title = ctx.scrub(sessionId, pageId, await page.title().catch(() => '')); current();
    // The ledger is told what the model is given (the returned slice), each
    // part under its own author: the page's text, then each frame's block.
    const given = normalized.slice(0, limit);
    const marks = frameUrls.map((url) => ({ url, at: given.indexOf(`[embedded frame ${ctx.untrusted.originOf(url)}]\n`) }))
      .filter((mark) => mark.at >= 0).sort((a, b) => a.at - b.at);
    const own = (marks.length > 0 ? given.slice(0, marks[0]!.at) : given).trim();
    // A page whose words are all in its frames is recorded through them.
    const origin = own || marks.length === 0 ? ctx.recordPageIngest(page.url(), own) : ctx.untrusted.originOf(page.url()); current();
    marks.forEach((mark, index) => {
      const start = mark.at + `[embedded frame ${ctx.untrusted.originOf(mark.url)}]\n`.length;
      const block = given.slice(start, marks[index + 1]?.at ?? given.length).trim();
      if (block) ctx.recordPageIngest(mark.url, block);
    });
    current();
    return {
      sessionId,
      pageId,
      url: page.url(),
      title,
      // The page's words, labelled as the page's words. The envelope carries
      // the origin and the standing rule with the text wherever it goes next.
      content: ctx.untrusted.label({
        origin,
        text: normalized.slice(0, limit),
        truncated: normalized.length > limit,
      }),
      truncated: normalized.length > limit,
      ...withheldNote(withheld),
    };
  });
}

export async function takePageScreenshotAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: { readonly fullPage?: boolean | undefined; readonly path?: string | undefined; readonly timeoutMs?: number | undefined } = {},
): Promise<Record<string, unknown>> {
  target = { ...target }; args = { ...args };
  return ctx.withTarget(target, async ({ sessionId, pageId, page, current, signal }) => {
    assertCaptureAllowed(ctx.cardGuard, sessionId, pageId);
    // An image cannot leave a frame out, so every frame's address must be readable.
    const mainUrl = page.url();
    for (const address of new Set([mainUrl, ...page.frames().map(frame => frame.url())])) {
      await ctx.requireReadableAddress(sessionId, pageId, address, mainUrl); current();
    }
    const fileName = `${sessionId}-${pageId}-${String(Date.now())}.png`;
    mkdirSync(ctx.options.screenshotDirectory, { recursive: true });
    // Resolved once, so the path written, the path recorded, and the path
    // returned to the model are the same string. The ledger matches on exact
    // spelling and deliberately does not guess a working directory at read
    // time, so an unresolved relative path here would record one spelling and
    // hand back another. A caller's path must stay inside the screenshot
    // directory: this is a file write the write tool's checks never see.
    let path: string;
    try {
      path = args.path === undefined
        ? resolve(join(ctx.options.screenshotDirectory, fileName))
        : resolveAndValidatePath(args.path, ctx.options.screenshotDirectory);
    } catch {
      throw new BrowserSessionError(
        `Screenshots are saved inside ${ctx.options.screenshotDirectory}; ${args.path ?? ''} is outside it.`,
        'Omit path to use the default location, or give a file name inside that directory.',
      );
    }
    let buffer: Awaited<ReturnType<Page['screenshot']>>;
    try {
      const deadlineMs = deadlineFor(args.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS);
      buffer = await boundedBrowserCall({ action: 'screenshot', deadlineMs, signal, next: 'Try again with fullPage off, or call action:"read_text".' },
        () => page.screenshot({ fullPage: args.fullPage === true, timeout: deadlineMs }));
    } catch (error) {
      current();
      if (error instanceof BrowserSessionError) throw error;
      throw new BrowserSessionError('The page could not be captured.', 'Read the current page before trying another capture.');
    }
    current(); assertCaptureAllowed(ctx.cardGuard, sessionId, pageId); current();
    mkdirSync(dirname(path), { recursive: true });
    try { writeFileSync(path, buffer, { flag: 'wx' }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new BrowserSessionError(`A file already exists at ${path}, so the screenshot was not written.`, 'Choose a file name that does not exist yet, or omit path.');
    }
    // Recorded as written by this session, which is what lets the agent open
    // the file it just made even though it lives under a dotted storage root.
    ctx.options.recordSessionWrite?.(path);
    return {
      sessionId,
      pageId,
      url: page.url(),
      path,
      bytes: buffer.byteLength,
      next: `Open it with read path:"${path}".`,
    };
  });
}

/**
 * Reads data out of the page using a fixed DOM property extractor, never
 * running caller-supplied JavaScript.
 */
export async function extractPageDataAction(
  ctx: BrowserActionContext,
  target: BrowserTarget,
  args: {
    readonly ref?: string | undefined;
    readonly selector?: string | undefined;
    readonly fields?: readonly BrowserExtractField[] | undefined;
    readonly all?: boolean | undefined;
    readonly limit?: number | undefined;
  },
  ownership?: BrowserActionLifetime,
): Promise<Record<string, unknown>> {
  args = { ...args, ...(args.fields ? { fields: [...args.fields] } : {}) }; target = { ...target }; ownership = ownership && { ...ownership };
  const work = new BrowserControlIdentityWork(ownership);
  return ctx.withTarget(target, async ({ sessionId, pageId, page }) => {
    assertPageTextAllowed(ctx.cardGuard, sessionId, pageId);
    await ctx.requireReadableAddress(sessionId, pageId, page.url());
    const scope = createRefScope(ctx, sessionId, pageId, page, work, ownership);
    const fields = args.fields && args.fields.length > 0 ? args.fields : (['text'] as const);
    const limit = Math.max(1, Math.min(200, args.limit ?? (args.all === true ? 50 : 1)));

    let matched: number;
    const extracted: unknown[] = [];
    if (args.ref) {
      const { locator, revalidate, assertCurrent } = await scope.resolve(args.ref);
      await revalidate(); assertCurrent();
      matched = 1;
      extracted.push(await work.wait(() => pageRead(() => locator.evaluate(readElementData, [...fields]))));
      assertCurrent();
    } else {
      const selector = args.selector?.trim() || 'body';
      const all = page.locator(selector);
      matched = await work.wait(() => pageRead(() => all.count().catch(() => 0)));
      if (matched === 0) {
        throw new BrowserSessionError(
          `Nothing on this page matches ${selector}.`,
          'Call action:"snapshot" to see what is on the page, then extract by ref or by a selector that matches.',
        );
      }
      const take = args.all === true ? Math.min(matched, limit) : 1;
      for (let index = 0; index < take; index += 1) {
        extracted.push(await work.wait(() => pageRead(() => all.nth(index).evaluate(readElementData, [...fields]))));
      }
    }

    // Extracted field values are page-written text exactly as body text is,
    // scrubbed as one serialized blob before recording or returning.
    const payload = ctx.scrub(sessionId, pageId, JSON.stringify(extracted));
    const origin = ctx.recordPageIngest(page.url(), payload);
    return {
      sessionId,
      pageId,
      url: page.url(),
      matched,
      returned: extracted.length,
      ...(matched > extracted.length
        ? { note: `Showing ${String(extracted.length)} of ${String(matched)} matches. Pass all:true with a limit to read more.` }
        : {}),
      // Whatever the page holds is still the page's own words.
      data: ctx.untrusted.label({
        origin,
        text: payload,
      }),
    };
  }, work);
}
