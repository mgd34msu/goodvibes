import { describe, expect, test } from 'bun:test';
import type { DriverOwnTurn, DriverSessionOptions, DriverTurnCallbacks } from '@goodvibes/driver-core';
import { claudeStandIn, type ClaudeStandIn, type StandInMessage } from './claude-stand-in.ts';
import { ClaudeCodeAgentDriver } from './index.ts';

interface Start {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly claude: ClaudeStandIn;
}

const quiet: DriverTurnCallbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };
const never = new AbortController().signal;

function result(text: string, more: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'sid', ...more };
}

/** A conversation whose programs are stand-ins; `onMessage` gets the number of the program too. */
async function conversation(
  options: Partial<DriverSessionOptions>,
  onMessage: (message: StandInMessage, claude: ClaudeStandIn, start: number) => void,
  answers?: Readonly<Record<string, unknown>>,
  onKill?: (signal: number | NodeJS.Signals | undefined, claude: ClaudeStandIn) => void,
) {
  const starts: Start[] = [];
  const driver = new ClaudeCodeAgentDriver({
    binaryPath: 'claude',
    env: { HOME: '/nonexistent', PATH: '/usr/bin' },
    spawnImpl: (cmd, { env }) => {
      const index = starts.length;
      const claude = claudeStandIn({ onMessage: (message, self) => onMessage(message, self, index), answers, onKill });
      starts.push({ args: cmd.slice(1), env, claude });
      return claude;
    },
  });
  const session = await driver.startSession({ sessionId: 'gv-1', cwd: '/tmp', ...options });
  return { driver, session, starts };
}

const asked = (claude: ClaudeStandIn | undefined, subtype: string): StandInMessage['request'][] =>
  (claude?.received ?? []).filter((message) => message.request?.subtype === subtype).map((message) => message.request);
const prompts = (claude: ClaudeStandIn | undefined): string[] =>
  (claude?.received ?? []).filter((message) => message.type === 'user').map((message) => JSON.stringify(message['message']));

describe('a conversation with Claude Code', () => {
  test('starts with the session\'s settings, keeps the instructions off the command line, and goes on where a rewind left it', async () => {
    let replies = 0;
    const { session, starts } = await conversation(
      {
        model: 'anthropic/claude-sonnet-5-6',
        reasoningEffort: 'high',
        maxTurns: 5,
        autonomyLevel: 'max',
        additionalWorkspaceRoots: ['/workspace/repo-b'],
        attachmentsDir: '/workspace/attachments',
      },
      (message, claude) => {
        if (message.type !== 'user') return;
        replies += 1;
        claude.send({ type: 'system', subtype: 'init', session_id: 'sid', permissionMode: 'bypassPermissions' });
        claude.send({ type: 'assistant', uuid: `reply-${replies}`, message: { content: [{ type: 'text', text: 'done' }] } });
        claude.send(result('done', { total_cost_usd: replies }));
      },
    );
    await session.sendTurn('one', { ...quiet, userMessageId: 'm1', title: 'Fix the parser' }, never);
    const second = await session.sendTurn('two', { ...quiet, userMessageId: 'm2', title: 'Fix the lexer' }, never);
    expect(second.usage?.costUsd).toBe(1);

    const [first] = starts;
    expect(starts).toHaveLength(1);
    for (const arg of [
      '--model=claude-sonnet-5-6',
      '--effort=high',
      '--max-turns=5',
      '--permission-mode=bypassPermissions',
      '--add-dir=/workspace/repo-b',
      '--add-dir=/workspace/attachments',
    ]) expect(first?.args).toContain(arg);
    expect(first?.env['CLAUDE_CODE_TASK_LIST_ID']).toBe('gv-1');
    expect(first?.env['MCP_CONNECTION_NONBLOCKING']).toBeUndefined();
    const [introduction] = asked(first?.claude, 'initialize');
    expect(introduction?.['title']).toBe('Fix the parser');
    expect(JSON.stringify(introduction)).toContain('so that you can read a new message');
    expect(first?.args.join('\n')).not.toContain('so that you can read a new message');
    expect(asked(first?.claude, 'rename_session').map((request) => request?.['title'])).toEqual(['Fix the lexer']);

    expect(await session.rollback?.(1, 'm2')).toBe(true);
    await session.sendTurn('three', { ...quiet, userMessageId: 'm3', title: 'Fix the lexer' }, never);
    expect(starts[1]?.args).toContain('--resume=sid');
    expect(starts[1]?.args).toContain('--resume-session-at=reply-1');
    expect(starts[1]?.env['MCP_CONNECTION_NONBLOCKING']).toBe('0');
    expect(session.resumeState?.()?.turns?.map((turn) => turn.messageId)).toEqual(['m1', 'm3']);
    await session.stop();
  });

  test('a stopped reply is over once its program is gone, with all that was written, and what it still asks is refused', async () => {
    const say = (said: string) => ({ type: 'stream_event', session_id: 'sid', event: { delta: { type: 'text_delta', text: said } } });
    const refusals: unknown[] = [];
    let isGone = false;
    const { session, starts } = await conversation({}, (message, claude, start) => {
      if (message.type === 'control_response') {
        refusals.push(message.response?.response);
        claude.send(say(' two'));
        claude.send(result('', { is_error: true, terminal_reason: 'aborted_tools', usage: { input_tokens: 7, output_tokens: 2 } }));
      }
      if (message.type !== 'user') return;
      if (start === 1) return claude.send(result('answer two'));
      claude.send(say('one'));
      claude.send({
        type: 'control_request',
        request_id: 'open',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'make' }, tool_use_id: 'tu' },
      });
    }, { interrupt: { still_queued: [] } });
    const stop = new AbortController();
    const first = await session.sendTurn('one', {
      ...quiet,
      onApproval: () => {
        void starts[0]?.claude.exited.then(() => { isGone = true; });
        stop.abort();
        // One Stop comes both ways.
        void session.interrupt();
        return new Promise(() => {});
      },
    }, stop.signal);
    expect(isGone).toBe(true);
    // Without a cost in Claude Code's own words, what it is for is told.
    expect(first).toMatchObject({
      content: 'one two',
      cancelled: true,
      usage: { inputTokens: 7, outputTokens: 2, withoutCost: [{ inputTokens: 7, outputTokens: 2 }] },
    });
    expect(refusals).toMatchObject([{ behavior: 'deny', interrupt: true, toolUseID: 'tu' }]);
    expect(asked(starts[0]?.claude, 'interrupt')).toHaveLength(1);

    expect((await session.sendTurn('two', quiet, never)).content).toBe('answer two');
    expect(starts[1]?.args).toContain('--resume=sid');
    await session.stop();
  });

  test('takes other options of the model while it runs, starts again to think or not, and says once why a reply was not fast', async () => {
    const { session, starts } = await conversation(
      { model: 'claude-opus-5-6', reasoningEffort: 'high', options: [{ id: 'speed', value: true }] },
      (message, claude) => {
        if (message.type !== 'user') return;
        claude.send(result('ok', { fast_mode_state: 'off', fast_mode_disabled_reason: 'free', usage: { speed: 'standard' } }));
      },
      { set_model: {}, apply_flag_settings: {} },
    );
    const notes: string[] = [];
    const send = (): Promise<unknown> => session.sendTurn('go', {
      ...quiet,
      onToolCall: ({ toolName, label }) => { if (toolName === 'sandbox_warning') notes.push(label); },
    }, never);
    const settings = (start: number): unknown => {
      const args = starts[start]?.args ?? [];
      return JSON.parse(args[args.indexOf('--settings') + 1] ?? '');
    };
    await send();
    await send();
    expect(starts[0]?.args).toContain('--effort=high');
    expect(settings(0)).toMatchObject({ fastMode: true });
    expect(notes).toHaveLength(1);

    await session.setOptions?.({ options: [{ id: 'contextWindow', value: '1m' }, { id: 'ultracode', value: true }] });
    await send();
    expect(starts).toHaveLength(1);
    expect(asked(starts[0]?.claude, 'set_model').at(-1)?.['model']).toBe('claude-opus-5-6[1m]');
    expect(asked(starts[0]?.claude, 'apply_flag_settings').at(-1)?.['settings']).toEqual({ effortLevel: 'xhigh', fastMode: false, ultracode: true });

    await session.setOptions?.({ options: [{ id: 'thinks', value: false }] });
    await send();
    expect(starts).toHaveLength(2);
    expect(starts[1]?.args.join(' ')).not.toContain('--thinking');
    expect(settings(1)).toMatchObject({ alwaysThinkingEnabled: false });
    await session.stop();
  });

  test('Stop between two replies ends the work Claude left running, and pressed again it does not wait for the program', async () => {
    const signals: unknown[] = [];
    const { session, starts } = await conversation({}, (message, claude) => {
      if (message.type !== 'user') return;
      if (starts.length === 1) claude.send({ type: 'system', subtype: 'task_started', task_id: 'b7', task_type: 'local_agent', description: 'Read the tests' });
      claude.send(result('ok'));
    }, undefined, (signal, claude) => {
      signals.push(signal);
      if (signal === 'SIGKILL') claude.end(137);
    });
    await session.sendTurn('one', quiet, never);
    expect(session.backgroundWork?.()).toEqual([{ id: 'b7', kind: 'subagent', label: 'Read the tests' }]);
    const stopped = session.interrupt();
    // The daemon goes on by itself with what is listed here.
    expect(session.resumeState?.()?.backgroundWork).toEqual([]);
    await session.interrupt({ isForced: true });
    await stopped;
    expect(signals.at(-1)).toBe('SIGKILL');
    expect(session.hasBackgroundWork?.()).toBe(false);

    await session.sendTurn('two', quiet, never);
    expect(prompts(starts[1]?.claude).join()).toContain("SendMessage with 'b7'");
    void session.stop();
    await session.interrupt({ isForced: true });
  });

  test('a Stop while Claude Code starts ends that program, and the next one gets the earlier conversation', async () => {
    const isStarting = Promise.withResolvers<void>();
    const { session, starts } = await conversation(
      { history: [{ role: 'user', content: 'EARLIER' }] },
      (message, claude, start) => {
        isStarting.resolve();
        if (start === 0) return;
        if (message.type === 'control_request' && message.request?.subtype === 'initialize') {
          claude.send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], models: [], account: {} } } });
        }
        if (message.type === 'user') claude.send(result('ok'));
      },
      { initialize: undefined },
    );
    const stop = new AbortController();
    const first = session.sendTurn('one', quiet, stop.signal);
    await isStarting.promise;
    stop.abort();
    expect((await first).cancelled).toBe(true);
    expect((await session.sendTurn('two', quiet, never)).content).toBe('ok');
    expect(starts).toHaveLength(2);
    expect(prompts(starts[1]?.claude).join()).toContain('EARLIER');
    await session.stop();
  });

  test('sends a message to a running reply only once Claude names the messages it answers, and again when Claude dropped it', async () => {
    const steers: StandInMessage[] = [];
    const { session, starts } = await conversation({}, (message, claude) => {
      if (message.type !== 'user') return;
      if (prompts(claude).length === 1) {
        claude.send({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'working' } }, user_message_uuid: message['uuid'] });
        return;
      }
      steers.push(message);
      if (steers.length === 1) claude.send({ type: 'command_lifecycle', command_uuid: message['uuid'], state: 'discarded' });
      else claude.send(result('both answered', { user_message_uuids: [message['uuid']] }));
    });
    const started = Promise.withResolvers<void>();
    const turn = session.sendTurn('one', { ...quiet, onDelta: () => started.resolve() }, never);
    await expect(session.steer?.('too early')).rejects.toThrow('no active turn');
    await started.promise;
    await session.steer?.('/tmp/notes.txt says more', undefined, true);
    expect((await turn).content).toBe('working');
    expect(steers.map((message) => [message['priority'], message['client_composed']])).toEqual([['next', true], [undefined, undefined]]);
    expect(steers[0]?.['uuid']).not.toBe(steers[1]?.['uuid']);
    expect(starts).toHaveLength(1);
    await session.stop();
  });

  test('a stored conversation that is gone is begun anew from the history, in the same turn', async () => {
    const complaint = 'No conversation found with session ID: old';
    for (const refuse of [
      (claude: ClaudeStandIn) => claude.send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [complaint] }),
      (claude: ClaudeStandIn) => claude.end(1, complaint),
    ]) {
      let isAnew = false;
      const { session, starts } = await conversation(
        { resumeSessionId: 'old', history: [{ role: 'user', content: 'EARLIER' }] },
        (message, claude, start) => {
          if (message.type !== 'user') return;
          if (start === 0) refuse(claude);
          else claude.send(result('ok'));
        },
      );
      const turn = await session.sendTurn('go on', { ...quiet, onStartedAnew: () => { isAnew = true; } }, never);
      expect(turn.content).toBe('ok');
      expect(isAnew).toBe(true);
      expect(starts[1]?.args.some((arg) => arg.startsWith('--resume'))).toBe(false);
      expect(prompts(starts[1]?.claude).join()).toContain('EARLIER');
      await session.stop();
    }
  });

  test('a model Claude Code does not switch to starts it again, but never while it works on something of its own', async () => {
    const { session, starts } = await conversation({ model: 'claude-sonnet-5-6' }, (message, claude) => {
      if (message.request?.subtype === 'set_model') {
        claude.send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'no' } });
      }
      if (message.type !== 'user') return;
      const isFirst = prompts(claude).length === 1 && starts.length === 1;
      if (isFirst) claude.send({ type: 'system', subtype: 'task_started', task_id: 'server' });
      else claude.send({ type: 'system', subtype: 'task_notification', task_id: 'server' });
      claude.send(result('ok'));
    });
    await session.sendTurn('one', quiet, never);
    expect(session.hasBackgroundWork?.()).toBe(true);
    await expect(session.setModel?.('claude-opus-5-6')).rejects.toThrow('or press Stop');
    await session.sendTurn('two', quiet, never);
    await session.setModel?.('claude-opus-5-6');
    await session.sendTurn('three', quiet, never);
    expect(starts.map((start) => start.args.find((arg) => arg.startsWith('--model')))).toEqual(['--model=claude-sonnet-5-6', '--model=claude-opus-5-6']);
    await session.stop();
  });

  test('says once which MCP server did not start, and follows a conversation that /clear began', async () => {
    const said: string[] = [];
    const { session, starts } = await conversation(
      { mcpServers: [{ id: 'files', command: ['files-server'], env: { KEY: 'server-value' } }] },
      (message, claude) => {
        if (message.type !== 'user') return;
        const isCleared = prompts(claude).length === 2;
        claude.send({ type: 'system', subtype: 'init', session_id: isCleared ? 'cleared' : 'sid', mcp_servers: [{ name: 'files', status: 'failed' }] });
        claude.send(result('ok', { session_id: isCleared ? 'cleared' : 'sid' }));
      },
      { mcp_status: { mcpServers: [{ name: 'files', status: 'failed', error: 'server-value was refused' }] } },
    );
    const callbacks: DriverTurnCallbacks = { ...quiet, onToolResult: (_callId, _status, detail) => { said.push(detail ?? ''); } };
    await session.sendTurn('one', { ...callbacks, userMessageId: 'm1' }, never);
    await session.sendTurn('/clear', { ...callbacks, userMessageId: 'm2' }, never);
    expect(said).toEqual(['The MCP server "files" did not start, so Claude Code works without it.']);
    expect(session.resumeState?.()).toMatchObject({ sessionId: 'cleared', turns: [{ messageId: 'm2' }] });
    // The servers are given over the program's input, before the first message.
    const kinds = starts[0]?.claude.received.map((message) => message.request?.subtype ?? message.type) ?? [];
    expect(kinds.indexOf('mcp_set_servers')).toBeGreaterThan(-1);
    expect(kinds.indexOf('mcp_set_servers')).toBeLessThan(kinds.indexOf('user'));
    await session.stop();
  });

  test('a reply Claude begins by itself is kept for a turn of its own, and a message sent meanwhile gets only its answer', async () => {
    const say = (said: string, more: Record<string, unknown> = {}) => ({
      type: 'assistant', session_id: 'sid', message: { content: [{ type: 'text', text: said }] }, ...more,
    });
    const own = { origin: { kind: 'task-notification' } };
    const { promise: isAsked, resolve: ask } = Promise.withResolvers<DriverOwnTurn>();
    const { session, starts } = await conversation({ onOwnTurn: ask }, (message, claude) => {
      if (message.type !== 'user') return;
      const answers = { user_message_uuid: message['uuid'] };
      if (prompts(claude).length === 1) {
        claude.send({ type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'c1', task_type: 'local_bash', description: 'bun run build' });
        claude.send(say('started', answers));
        claude.send(result('started', { ...answers, total_cost_usd: 1, num_turns: 1 }));
        claude.send({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'failed', summary: 'failed with exit code 2' });
        claude.send({ type: 'system', subtype: 'init', session_id: 'sid' });
        claude.send(say('The build failed.'));
        return;
      }
      claude.send(say('I fix it.'));
      claude.send(result('I fix it.', { ...own, total_cost_usd: 3, num_turns: 1, usage: { input_tokens: 5, output_tokens: 6 } }));
      claude.send(result('', { ...own, total_cost_usd: 3, num_turns: 0 }));
      claude.send(say('Hello.', answers));
      claude.send(result('Hello.', { ...answers, total_cost_usd: 3.5, num_turns: 1 }));
    });
    await session.sendTurn('one', { ...quiet, userMessageId: 'm1' }, never);
    const waiting = await isAsked;
    expect(waiting.now()?.reason).toEqual({ isHeld: true, causes: [{ kind: 'command', result: 'failed', name: 'bun run build', exitCode: 2 }] });
    expect(await session.sendTurn('two', { ...quiet, userMessageId: 'm2' }, never)).toMatchObject({ content: 'Hello.', usage: { costUsd: 0.5 } });

    const said: string[] = [];
    const shown = await session.showOwnTurn?.({ ...quiet, userMessageId: 'own', onDelta: (delta) => { said.push(delta); } }, never);
    expect(said.join('')).toContain('I fix it.');
    expect(shown).toMatchObject({ cancelled: false, usage: { inputTokens: 5, outputTokens: 6, costUsd: 2 } });
    expect(prompts(starts[0]?.claude)).toHaveLength(2);
    expect(waiting.now()).toBeUndefined();
    expect(session.resumeState?.()?.turns?.map((turn) => turn.messageId)).toEqual(['m1', 'm2', 'own']);
    await session.stop();
  });

  test('a callback that throws ends neither the reply nor the program', async () => {
    const fail = (): never => { throw new Error('boom'); };
    const { session, starts } = await conversation({}, (message, claude) => {
      if (message.type !== 'user') return;
      claude.send({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.25 } });
      claude.send({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tc1', name: 'Read' } } });
      claude.send({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'hmm' } } });
      claude.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'done' }] } });
      claude.send(result('reply', { usage: { input_tokens: 10, output_tokens: 5 } }));
    });
    const throwing: DriverTurnCallbacks = {
      onDelta: fail, onThinkingDelta: fail, onToolCall: fail, onToolResult: fail, onUsage: fail, onUsageLimitsUpdate: fail, onApproval: async () => true,
    };
    expect(await session.sendTurn('one', throwing, never)).toMatchObject({ content: 'reply', usage: { inputTokens: 10 } });
    expect((await session.sendTurn('two', quiet, never)).content).toBe('reply');
    expect(starts).toHaveLength(1);
    await session.stop();
  });
});
