/**
 * Signing in to an MCP server that is in Claude Code's own settings. The running program of the
 * conversation does it and keeps the sign-in.
 */
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { unrefTimer } from '@goodvibes/contracts';
import { checkedReturnAddress, orAborted, signInReturnOf, type SignInRun } from '@goodvibes/driver-core';
import { askClaude } from './claude-query.ts';

const LOOK_EVERY_MS = 1_000;

export interface ClaudeServerSignInInput {
  readonly query: Query;
  readonly name: string;
  /** The browser is on another device, which the page cannot lead back from. */
  readonly remote: boolean;
  /** Aborted when the program ends. */
  readonly over: AbortSignal;
}

function isUnknownRequest(err: unknown): boolean {
  return err instanceof Error && /unsupported control request|unknown (?:control )?request|unknown subtype/i.test(err.message);
}

export function claudeServerSignIn({ query, name, remote, over }: ClaudeServerSignInInput): SignInRun {
  return async (stage) => {
    const signal = AbortSignal.any([stage.signal, over]);
    const untilConnected = async (): Promise<void> => {
      for (;;) {
        await orAborted(new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, LOOK_EVERY_MS)); }), signal);
        const statuses = await orAborted(query.mcpServerStatus(), signal);
        if (statuses.some((status) => status.name === name && status.status === 'connected')) return;
      }
    };
    try {
      const { authUrl: page } = await orAborted(askClaude(query, { subtype: 'mcp_authenticate', serverName: name }), signal);
      // Without a page it is signed in already.
      if (typeof page === 'string' && page) {
        const back = remote && URL.canParse(page) ? signInReturnOf(page) : undefined;
        stage.show(
          { kind: 'page', url: page, ...(back ? { bringsBack: 'address' } : {}) },
          back
            ? 'Sign in on this page. The browser then ends on an address that does not load. Copy that address and paste it here.'
            : 'Sign in on this page. This goes on by itself then.',
        );
        const bringBack = async (expected: NonNullable<typeof back>): Promise<void> => {
          const address = await stage.answer((answer) => checkedReturnAddress(expected, answer.kind === 'text' ? answer.text : ''));
          stage.checking('Claude Code checks the sign-in…');
          await askClaude(query, { subtype: 'mcp_oauth_callback_url', serverName: name, callbackUrl: address.href });
        };
        await orAborted(back ? Promise.race([bringBack(back), untilConnected()]) : untilConnected(), signal);
      }
      stage.checking('Claude Code connects the server…');
      await orAborted(query.reconnectMcpServer(name), signal);
    } catch (err) {
      if (over.aborted && !stage.signal.aborted) throw new Error('Claude Code ended before the sign-in was finished. Send it a message, then start again.');
      throw isUnknownRequest(err) ? new Error('This version of Claude Code cannot sign in to its MCP servers from GoodVibes. Update Claude Code.') : err;
    }
  };
}
