import { describe, expect, test } from 'bun:test';
import type { DriverAuthFlowSnapshot, ProgramAccount, SignInTerminal } from '@goodvibes/driver-core';
import { AcpAccounts, AcpAgentDriver, type AcpSubprocessLike } from './index.ts';

type Message = Readonly<Record<string, unknown>>;

function fakeAgent(answer: (message: Message, send: (message: Message) => void) => void): AcpSubprocessLike {
  const out = new TransformStream<Uint8Array, Uint8Array>();
  const writer = out.writable.getWriter();
  const { promise: exited, resolve } = Promise.withResolvers<number>();
  const end = (): void => {
    void writer.close().catch(() => {});
    resolve(0);
  };
  const send = (message: Message): void => { void writer.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)).catch(() => {}); };
  return {
    stdin: { write: (data) => { for (const line of String(data).split('\n').filter(Boolean)) answer(JSON.parse(line) as Message, send); }, end },
    stdout: out.readable,
    exited,
    kill: end,
  };
}

const METHODS = [
  { id: 'console', name: 'In a terminal', type: 'terminal', args: ['--login'], env: { LOGIN: '1' } },
  { id: 'key', name: 'API key', type: 'env_var', vars: [{ name: 'AGENT_KEY', label: 'Key of the agent' }] },
  { id: 'browser', name: 'Browser' },
];

/** An agent that lets nobody in before a sign-in, and what it was sent. */
function signedOutAgent() {
  const sent: Message[] = [];
  const vault = new Map<string, string>();
  const state = { isSignedIn: false, isPageOpened: undefined as unknown };
  const driverFor = ({ acpAgentId }: ProgramAccount, extraEnv: Record<string, string>): AcpAgentDriver => new AcpAgentDriver({
    displayName: 'Agent',
    command: [`${acpAgentId}-program`, '--acp'],
    extraEnv,
    spawnImpl: (_cmd, { env }) => {
      let signingIn: unknown;
      return fakeAgent((message, send) => {
        sent.push(message);
        const { id, method } = message;
        if (method === 'initialize') {
          send({ id, result: { protocolVersion: 1, agentInfo: { name: 'agent', version: '1.0.0' }, authMethods: METHODS, agentCapabilities: { auth: { logout: {} } } } });
        } else if (method === 'session/new') {
          const isLetIn = state.isSignedIn || env['AGENT_KEY'] === 'the-right-key';
          send({ id, ...(isLetIn ? { result: { sessionId: 's' } } : { error: { code: -32000, message: `Authentication required for ${env['AGENT_KEY']}` } }) });
        } else if (method === 'authenticate') {
          signingIn = id;
          send({ id: 'page', method: 'elicitation/create', params: { mode: 'url', url: 'https://agent.example.com/sign-in', message: 'Sign in here', elicitationId: 'e' } });
        } else if (id === 'page') {
          state.isPageOpened = message['result'];
          state.isSignedIn = true;
          send({ id: signingIn, result: {} });
        } else if (method === 'logout') {
          state.isSignedIn = false;
          send({ id, result: {} });
        } else if (method) send({ id, result: {} });
      });
    },
  });
  const accounts = new AcpAccounts({
    driverFor,
    secrets: { get: (key) => vault.get(key), set: (key, value) => vault.set(key, value), delete: (key) => vault.delete(key) },
    onChanged: () => {},
  });
  const until = async (flowId: string, status: string): Promise<DriverAuthFlowSnapshot> => {
    for (;;) {
      const flow = accounts.getFlow(flowId);
      if (flow?.status === status) return flow;
      if (flow?.status === 'failed') throw new Error(flow.error);
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  };
  return { accounts, driverFor, sent, vault, state, until };
}

describe('signing in to ACP agents', () => {
  test('a conversation that meets a missing sign-in ends and begins none itself', async () => {
    const { driverFor, sent } = signedOutAgent();
    await expect(driverFor({ acpAgentId: 'one' }, {}).startSession({ sessionId: 's', cwd: '/tmp' })).rejects.toThrow(/^Agent needs a sign-in\. /);
    expect(sent.map(({ method }) => method)).toEqual(['initialize', 'session/new']);
  });

  test('the agent hears that its page is opened only after the user agreed, and counts as signed in once it opens a conversation', async () => {
    const { accounts, state, until } = signedOutAgent();
    const account = { acpAgentId: 'one' };
    expect((await accounts.signInMethods(account)).map(({ id }) => id)).toEqual(['browser', 'console', 'key']);
    expect(await accounts.authStatus(account)).toMatchObject({ loggedIn: false, isUnknown: true });

    const { flowId } = await accounts.start(account);
    expect((await until(flowId, 'waiting')).step).toEqual({ kind: 'page', url: 'https://agent.example.com/sign-in', needsConsent: true });
    expect(state.isPageOpened).toBeUndefined();
    await accounts.answer(flowId, { kind: 'consent', agrees: true });
    await until(flowId, 'signed-in');
    expect(state.isPageOpened).toEqual({ action: 'accept' });
    expect(await accounts.authStatus(account)).toMatchObject({ loggedIn: true, canSignOut: true });

    expect(await accounts.signOut(account)).toEqual({ ok: true });
    expect(await accounts.authStatus(account)).toMatchObject({ loggedIn: false, isUnknown: false });
  });

  test('a value is stored once the agent works with it, for this agent alone, and no error repeats it', async () => {
    const { accounts, vault, until } = signedOutAgent();
    const account = { acpAgentId: 'one' };
    const { flowId } = await accounts.start({ ...account, method: 'key' });
    await until(flowId, 'waiting');
    const refused = await accounts.answer(flowId, { kind: 'form', values: { AGENT_KEY: 'the-wrong-key' } }).then(() => '', (err: unknown) => String(err));
    expect(refused).toContain('still not signed in');
    expect(refused).not.toContain('the-wrong-key');
    expect(vault.size).toBe(0);

    const enterKey = async (id: string): Promise<void> => {
      await until(id, 'waiting');
      await accounts.answer(id, { kind: 'form', values: { AGENT_KEY: 'the-right-key' } });
      await until(id, 'signed-in');
      expect(accounts.driver(account).ownVariables()).toEqual({ AGENT_KEY: 'the-right-key' });
      expect(accounts.driver({ acpAgentId: 'two' }).ownVariables()).toEqual({});
    };
    await enterKey(flowId);
    await accounts.signOut(account);
    expect(vault.size).toBe(0);
    await enterKey((await accounts.start({ ...account, method: 'key' })).flowId);

    // Signed in another way, the agent must not go on with the account of the key.
    const other = await accounts.start({ ...account, method: 'browser' });
    await until(other.flowId, 'waiting');
    await accounts.answer(other.flowId, { kind: 'consent', agrees: true });
    await until(other.flowId, 'signed-in');
    expect(accounts.driver(account).ownVariables()).toEqual({});
    expect(vault.size).toBe(0);
  });

  test('in a terminal the agent gets the arguments and variables of the method and what the user answers, and its last lines say why it failed', async () => {
    const { accounts, state, until } = signedOutAgent();
    const opened: Array<{ readonly argv: readonly string[]; readonly login: string | undefined }> = [];
    const typed: string[] = [];
    const terminal = (exitCode: number): SignInTerminal => {
      const { promise: exited, resolve } = Promise.withResolvers<number>();
      return {
        ptyId: 'pty',
        exited,
        printed: () => 'Starting\n\nWrong code\n',
        write: (text) => { if (typed.push(text) % 2 === 0) resolve(exitCode); },
        close: async () => {},
      };
    };
    const run = async (exitCode: number): Promise<DriverAuthFlowSnapshot | undefined> => {
      const { flowId } = await accounts.start({
        acpAgentId: 'one',
        method: 'console',
        openTerminal: ({ argv, env }) => {
          opened.push({ argv, login: env['LOGIN'] });
          return terminal(exitCode);
        },
      });
      await until(flowId, 'waiting');
      for (const text of ['someone', '12-34']) await accounts.answer(flowId, { kind: 'text', text });
      for (;;) {
        const flow = accounts.getFlow(flowId);
        if (flow?.status === 'failed' || flow?.status === 'signed-in') return flow;
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    };
    expect(await run(1)).toMatchObject({ status: 'failed', error: 'Starting\nWrong code' });
    state.isSignedIn = true;
    expect(await run(0)).toMatchObject({ status: 'signed-in' });
    expect(opened[0]).toEqual({ argv: ['one-program', '--acp', '--login'], login: '1' });
    expect(typed).toEqual(['someone\r', '12-34\r', 'someone\r', '12-34\r']);
  });
});
