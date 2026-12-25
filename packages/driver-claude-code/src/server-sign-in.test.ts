import { expect, test } from 'bun:test';
import type { SignInStep } from '@goodvibes/contracts';
import type { SignInStage } from '@goodvibes/driver-core';
import { claudeStandIn, type ClaudeStandIn } from './claude-stand-in.ts';
import { ClaudeCodeAgentDriver } from './index.ts';

test('a server of Claude Code\'s own settings that needs a sign-in is named, signed in to from another device, and left out when the user wants that', async () => {
  const link = `https://login.example.com/authorize?state=st-1&redirect_uri=${encodeURIComponent('http://localhost:3118/callback')}`;
  let claude: ClaudeStandIn | undefined;
  let flags: readonly string[] = [];
  const driver = new ClaudeCodeAgentDriver({
    binaryPath: 'claude',
    env: { HOME: '/nonexistent', PATH: '/usr/bin' },
    spawnImpl: (cmd) => {
      flags = cmd;
      claude = claudeStandIn({
        answers: {
          mcp_status: { mcpServers: [{ name: 'docs', status: 'needs-auth', scope: 'user' }, { name: 'Calendar', status: 'needs-auth', scope: 'claudeai' }] },
          mcp_authenticate: { requiresUserAction: true, authUrl: link },
          mcp_oauth_callback_url: {},
          mcp_reconnect: {},
        },
        onMessage: (message, self) => {
          if (message.type !== 'user') return;
          self.send({ type: 'system', subtype: 'init', session_id: 'sid', permissionMode: 'default', mcp_servers: [{ name: 'docs', status: 'needs-auth' }] });
          self.send({ type: 'result', subtype: 'success', result: 'done', session_id: 'sid', usage: {} });
        },
      });
      return claude;
    },
  });
  const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp', leftOutServers: ['tracker', 'with space'] });
  const named = Promise.withResolvers<string>();
  await session.sendTurn(
    'hello',
    { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false, onServerNeedsSignIn: named.resolve },
    new AbortController().signal,
  );
  expect(await named.promise).toBe('docs');
  // With one name it does not take, Claude Code would use all of them again.
  expect(flags.find((flag) => flag.includes('deniedMcpServers'))).toContain('"deniedMcpServers":[{"serverName":"tracker"}]');

  const steps: SignInStep[] = [];
  const stage: SignInStage = {
    signal: new AbortController().signal,
    show: (step) => { steps.push(step); },
    checking: () => {},
    answer: async (accept) => accept({ kind: 'text', text: 'localhost:3118/callback?code=c-1&state=st-1' }),
  };
  await session.signInToServer?.('docs', true)?.(stage);
  expect(steps).toEqual([{ kind: 'page', url: link, bringsBack: 'address' }]);
  const requests = claude?.received.flatMap(({ request }) => (request?.subtype?.startsWith('mcp_') && request.subtype !== 'mcp_status' ? [request] : []));
  expect(requests?.filter(({ subtype }) => subtype !== 'mcp_set_servers')).toEqual([
    { subtype: 'mcp_authenticate', serverName: 'docs' },
    { subtype: 'mcp_oauth_callback_url', serverName: 'docs', callbackUrl: 'http://localhost:3118/callback?code=c-1&state=st-1' },
    { subtype: 'mcp_reconnect', serverName: 'docs' },
  ]);
  await session.stop();
});
