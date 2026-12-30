import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import type { BrowserSight } from '@goodvibes/contracts/browser-view';
import { ExposureTracker } from '@goodvibes/policy';
import { BrowserController, createBrowserModule } from './index.ts';

type Tool = Parameters<NonNullable<ModuleContext['registerTool']>>[0];
type StepContext = Parameters<Tool['execute']>[1];

/** The module with two open pages of the chat `orders`, and a stand-in for the click in the page that counts. */
async function browserOfAChat() {
  const ctrl = new BrowserController(new ExposureTracker(), async () => new Response('<html><head><title>Shop</title></head><body>Order now</body></html>'));
  const calls = new Map<string, (params: unknown) => Promise<unknown>>();
  const tools = new Map<string, Tool>();
  const goesOn: string[] = [];
  let device = 'laptop';
  let isAgent = false;
  const module = createBrowserModule(() => ctrl, {
    device: () => device,
    onHandedBack: (chat, told) => { goesOn.push(`${chat}: ${told}`); },
    whileAsked: (_chat, _request, wait) => (isAgent ? wait() : undefined),
  });
  await module.setup({
    registerRpc: (def) => { calls.set(def.method, async (params) => def.handler((def.inputSchema ? def.inputSchema.parse(params) : params) as never)); },
    registerTool: (tool) => { tools.set(tool.name, tool); },
    publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
  } as ModuleContext);
  const first = await ctrl.open('https://shop.example.com/cart', 'orders');
  const second = await ctrl.open('https://shop.example.com/help', 'orders');
  let clicks = 0;
  let pageAnswers = Promise.resolve();
  ctrl.click = async () => {
    await pageAnswers;
    await ctrl.views.untilAgents();
    clicks += 1;
    return { clicked: true } as unknown as Awaited<ReturnType<typeof ctrl.click>>;
  };
  return {
    ctrl, first, second, goesOn, module,
    clicks: () => clicks,
    /** The page is at work until this is called, so a click that has begun waits for it. */
    busyPage: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      pageAnswers = promise;
      return resolve;
    },
    on: (name: string) => { device = name; },
    isAnAgent: () => { isAgent = true; },
    call: async <T,>(method: string, params: unknown): Promise<T> => await calls.get(method)!(params) as T,
    /** A step of the agent. `waits` settles once it is told that the user has the browser. */
    step: (name: string, input: unknown) => {
      const waiting = Promise.withResolvers<void>();
      const toolCtx = { sessionId: 'orders', onProgress: (said: string) => { if (said) waiting.resolve(); } } as unknown as StepContext;
      return { waits: waiting.promise, answer: Promise.resolve(tools.get(name)!.execute(input, toolCtx)) };
    },
  };
}

describe('taking over the browser of an agent', () => {
  test('a click of the agent waits, and is left out when the user has used the browser meanwhile', async () => {
    const { first, second, clicks, call, step, module } = await browserOfAChat();
    await call('browser.view.takeOver', { viewId: 'window', chat: 'orders' });
    const { waits, answer } = step('browser_click', { pageId: first.pageId, selector: '#order' });
    await waits;
    expect(clicks()).toBe(0);
    await call('browser.view.act', { viewId: 'window', chat: 'orders', pageId: second.pageId, number: 1, acts: [{ kind: 'closeTab', pageId: second.pageId }] });
    await call('browser.view.handBack', { chat: 'orders' });
    expect((await answer).output).toContain('this step was not done');
    expect(clicks()).toBe(0);

    // The next one is done, once
    expect((await step('browser_click', { pageId: first.pageId, selector: '#order' }).answer).output).not.toContain('The user was in the browser');
    expect(clicks()).toBe(1);
    await module.dispose?.();
  });

  test('a click that has begun before the user takes over is not done while they have the browser', async () => {
    const { first, clicks, busyPage, call, step, module } = await browserOfAChat();
    for (const isUsed of [false, true]) {
      const before = clicks();
      const answers = busyPage();
      const { waits, answer } = step('browser_click', { pageId: first.pageId, selector: '#order' });
      await call('browser.view.takeOver', { viewId: 'window', chat: 'orders' });
      answers();
      await waits;
      expect(clicks()).toBe(before);
      // A page that was read without a browser takes no key, but the user has tried
      if (isUsed) await call('browser.view.act', { viewId: 'window', chat: 'orders', pageId: first.pageId, number: 1, acts: [{ kind: 'text', text: 'abc' }] }).catch(() => {});
      await call('browser.view.handBack', { chat: 'orders' });
      const { output } = await answer;
      expect(output).toContain('The user was in the browser');
      expect(output.includes('this step was not done')).toBe(isUsed);
      expect(clicks()).toBe(isUsed ? before : before + 1);
    }
    await module.dispose?.();
  });

  test('closing the last window that has the browser lets the agent go on, and what waited is done once', async () => {
    const { first, clicks, call, step, module } = await browserOfAChat();
    await call('browser.view.takeOver', { viewId: 'laptop', chat: 'orders' });
    await call('browser.view.takeOver', { viewId: 'phone', chat: 'orders' });
    const { waits, answer } = step('browser_click', { pageId: first.pageId, selector: '#order' });
    await waits;
    await call('browser.view.leave', { viewId: 'laptop' });
    const seen = await call<BrowserSight>('browser.view.next', { viewId: 'phone', chat: 'orders', width: 390, height: 700, density: 3 });
    expect(seen.state?.control).toMatchObject({ who: 'here', isAgentWaiting: true });
    expect(clicks()).toBe(0);
    await call('browser.view.leave', { viewId: 'phone' });
    expect((await answer).output).toContain('The user was in the browser');
    expect(clicks()).toBe(1);
    await module.dispose?.();
  });

  test('the chat goes on by itself after the user has done what the agent asked for', async () => {
    const { first, goesOn, call, step, module } = await browserOfAChat();
    await step('browser_ask_user', { pageId: first.pageId, request: 'Please sign in.' }).answer;
    await call('browser.view.takeOver', { viewId: 'window', chat: 'orders' });
    expect(goesOn).toEqual([]);
    await call('browser.view.handBack', { chat: 'orders' });
    await call('browser.view.handBack', { chat: 'orders' });
    expect(goesOn).toHaveLength(1);
    expect(goesOn[0]).toContain('Please sign in.');
    await module.dispose?.();
  });

  test('an agent whose end others wait for goes on in the same reply once the user has done what it asked for', async () => {
    const { first, goesOn, isAnAgent, call, step, module } = await browserOfAChat();
    isAnAgent();
    const { waits, answer } = step('browser_ask_user', { pageId: first.pageId, request: 'Please sign in.' });
    await waits;
    // It looks at the page at the same time, and still asks
    await step('browser_snapshot', { pageId: first.pageId }).answer;
    expect(await call('browser.view.chats', {})).toMatchObject({ chats: [{ sessionId: 'orders', asks: 'Please sign in.' }] });
    await call('browser.view.takeOver', { viewId: 'window', chat: 'orders' });
    expect(await Promise.race([answer, Promise.resolve('waits')])).toBe('waits');
    await call('browser.view.handBack', { chat: 'orders' });
    expect((await answer).output).toContain('The user has handed the browser back');
    expect(goesOn).toEqual([]);
    await module.dispose?.();
  });

  test('only a window that has taken over can click and type, and only the device it was confirmed on goes without the passkey', async () => {
    const { ctrl, first, on, call, module } = await browserOfAChat();
    const type = (viewId: string): Promise<unknown> => call('browser.view.act', { viewId, chat: 'orders', pageId: first.pageId, number: 1, acts: [{ kind: 'text', text: 'abc' }] });
    await expect(type('window')).rejects.toMatchObject({ code: 'NOT_IN_CONTROL' });
    on('phone');
    await call('browser.view.takeOver', { viewId: 'window', chat: 'orders' });
    await expect(type('another')).rejects.toMatchObject({ code: 'NOT_IN_CONTROL' });
    expect(ctrl.views.covers('window', 'phone')).toBe(true);
    expect(ctrl.views.covers('window', 'tablet')).toBe(false);
    expect(ctrl.views.covers('another', 'phone')).toBe(false);
    // The phone was signed out
    ctrl.views.forgetDevices((device) => device === 'phone');
    expect(ctrl.views.covers('window', 'phone')).toBe(false);
    await module.dispose?.();
  });
});
