import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState } from '@goodvibes/client-runtime';
import { splitStreamingMarkdownBlocks } from '../components/MarkdownMessage.tsx';
import { ShortcutsModal } from '../components/Overlays.tsx';
import { evaluateChatSearchKeydown } from './chat-keys.ts';
import { ClientStore } from './client-store.ts';
import { evaluateAppGlobalShortcut, isTerminalKeyTarget } from './keyboard-shortcut-guards.ts';
import {
  SHORTCUT_REGISTRY,
  TERMINAL_SURFACE_SELECTOR,
  findShortcutCollisions,
} from './shortcut-registry.ts';

function fakeElement(matchesSelectors: readonly string[], tagName = 'DIV'): Record<string, unknown> {
  const matched = new Set(matchesSelectors);
  return {
    tagName,
    isContentEditable: false,
    getAttribute: () => null,
    closest(selector: string) {
      const parts = selector.split(',').map((s) => s.trim());
      return parts.some((p) => matched.has(p)) ? {} : null;
    },
  };
}

describe('shortcut-registry & terminal passthrough', () => {
  test('SHORTCUT_REGISTRY has zero chord collisions across overlapping scopes', () => {
    const collisions = findShortcutCollisions(SHORTCUT_REGISTRY);
    expect(collisions).toEqual([]);
    expect(SHORTCUT_REGISTRY.length).toBeGreaterThanOrEqual(12);
  });

  test('ShortcutsModal cheatsheet renders 100% of SHORTCUT_REGISTRY entries', () => {
    const html = renderToStaticMarkup(createElement(ShortcutsModal, { open: true, onClose: () => {} }))
      .replace(/&amp;/g, '&');
    for (const spec of SHORTCUT_REGISTRY) {
      expect(html).toContain(spec.displayKeys);
      expect(html).toContain(spec.description);
    }
  });

  test('blocks ALL non-escape global chords when .gv-xterm-host or [data-terminal-surface="true"] is active', () => {
    const xtermTarget = fakeElement(['.gv-xterm-host'], 'TEXTAREA');
    const attrTarget = fakeElement(['[data-terminal-surface="true"]'], 'TEXTAREA');
    expect(TERMINAL_SURFACE_SELECTOR).toContain('.gv-xterm-host');
    expect(TERMINAL_SURFACE_SELECTOR).toContain('[data-terminal-surface="true"]');
    expect(isTerminalKeyTarget(xtermTarget)).toBe(true);
    expect(isTerminalKeyTarget(attrTarget)).toBe(true);

    const terminalChords = [
      { key: 'b', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: 'k', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: 'p', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: 'j', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: ',', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: 'n', ctrlKey: false, metaKey: false, altKey: true, shiftKey: false },
      { key: 'a', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true },
      { key: '?', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true },
      { key: 'Escape', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false },
    ];

    for (const target of [xtermTarget, attrTarget]) {
      for (const chord of terminalChords) {
        expect(
          evaluateAppGlobalShortcut({
            ...chord,
            defaultPrevented: false,
            signedOut: false,
            modalOpen: false,
            target,
            activeElement: target,
            doc: null,
          }),
        ).toBe('ignore');
      }

      // Ctrl+F in-chat search is also blocked inside terminal surfaces
      expect(
        evaluateChatSearchKeydown({
          key: 'f',
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          defaultPrevented: false,
          searchOpen: false,
          modalOpen: false,
          target,
          activeElement: target,
          doc: null,
        }),
      ).toBe('ignore');
    }
  });

  test('dispatches all global shortcuts cleanly outside terminal surfaces', () => {
    const bodyTarget = fakeElement([], 'DIV');
    const base = {
      defaultPrevented: false,
      signedOut: false,
      modalOpen: false,
      target: bodyTarget,
      activeElement: bodyTarget,
      doc: null,
    };

    expect(evaluateAppGlobalShortcut({ ...base, key: 'k', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe('palette');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'p', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false })).toBe('palette');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'j', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe('inspector');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'b', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe('sidebar');
    expect(evaluateAppGlobalShortcut({ ...base, key: ',', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe('settings');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'n', ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe('new_chat');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'a', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })).toBe('artifacts');
    expect(evaluateAppGlobalShortcut({ ...base, key: '?', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true })).toBe('shortcuts');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'Escape', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBe('escape');
  });
});

describe('WebUI performance primitives (ClientStore & streaming markdown split)', () => {
  test('ClientStore coalesces streaming delta notifications via RAF while flushing structural changes immediately', () => {
    const initial = createInitialClientState();
    const store = new ClientStore(initial);
    const rafQueue: Array<() => void> = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(0));
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    try {
      let notifications = 0;
      const unsub = store.subscribe(() => {
        notifications += 1;
      });

      // Structural change (connection) flushes synchronously
      const connected = { ...initial, connection: 'connected' as const };
      store.setState(connected, false);
      expect(notifications).toBe(1);
      expect(rafQueue.length).toBe(0);

      // 5 rapid streaming cursor/message deltas coalesce into 1 RAF callback
      let cur = connected;
      for (let i = 1; i <= 5; i += 1) {
        cur = {
          ...cur,
          cursor: i,
          messagesBySession: { s1: [] },
        };
        store.setState(cur, false);
      }
      expect(notifications).toBe(1);
      expect(rafQueue.length).toBe(1);

      rafQueue.shift()!();
      expect(notifications).toBe(2);
      expect(store.getSnapshot().cursor).toBe(5);
      unsub();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      store.dispose();
    }
  });

  test('splitStreamingMarkdownBlocks keeps completed blocks stable and tracks open code fences', () => {
    const openFenceMd = 'Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;';
    const splitOpen = splitStreamingMarkdownBlocks(openFenceMd);
    expect(splitOpen.completed).toEqual(['Intro paragraph.']);
    expect(splitOpen.active).toBe('```ts\nconst a = 1;\n\nconst b = 2;');
    expect(splitOpen.hasOpenFence).toBe(true);

    const closedFenceMd = `${openFenceMd}\n\`\`\`\n\nTrailing paragraph`;
    const splitClosed = splitStreamingMarkdownBlocks(closedFenceMd);
    expect(splitClosed.completed).toEqual(['Intro paragraph.', '```ts\nconst a = 1;\n\nconst b = 2;\n```']);
    expect(splitClosed.active).toBe('Trailing paragraph');
    expect(splitClosed.hasOpenFence).toBe(false);
  });
});
