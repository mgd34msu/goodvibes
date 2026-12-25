/** Signing in to an MCP server that is in Codex's own settings. Codex does it and keeps the sign-in. */
import { unrefTimer } from '@goodvibes/contracts';
import { checkedReturnAddress, deliverReturn, orAborted, signInReturnOf, type SignInStage } from '@goodvibes/driver-core';
import { codexErrorText, type CodexAppServer } from './app-server.ts';
import { record, words, type Fields } from './fields.ts';
import { isTooOld } from './sign-in.ts';

/** How long Codex has to say that it took the answer of the page. */
const NOTICE_LIMIT_MS = 30_000;
/** The same when it no longer listened for that answer, so that it has said so already or never will. */
const LATE_NOTICE_LIMIT_MS = 2_000;

/** The server a notice says needs a sign-in. */
export function serverNeedingSignIn({ name, status, failureReason, error }: Fields): string | undefined {
  // Before it gave a reason, Codex only named the command that signs in.
  const isMissing = failureReason === 'reauthenticationRequired' || (typeof error === 'string' && error.includes('mcp login'));
  return status === 'failed' && isMissing ? words(name) : undefined;
}

/** What Codex says when the sign-in to a server is over. */
export class ServerSignInEnds {
  private readonly waiting = new Map<string, (end: Fields) => void>();

  note(params: Fields): void {
    const name = words(params['name']);
    if (name) this.waiting.get(name)?.(params);
  }

  next(name: string): Promise<Fields> {
    return new Promise((resolve) => { this.waiting.set(name, resolve); });
  }
}

export interface CodexServerSignInInput {
  readonly server: CodexAppServer;
  readonly ends: ServerSignInEnds;
  readonly name: string;
  /** The conversation that uses the server. Codex connects it by itself then. */
  readonly threadId?: string | undefined;
  /** The browser is on another device, which the page cannot lead back from. */
  readonly remote: boolean;
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  const late = new Promise<never>((_resolve, reject) => {
    unrefTimer(setTimeout(() => reject(new Error('Codex did not say that the sign-in worked. Start it again.')), ms));
  });
  return Promise.race([work, late]);
}

export async function signInToCodexServer({ server, ends, name, threadId, remote }: CodexServerSignInInput, stage: SignInStage): Promise<void> {
  const { signal } = stage;
  const thread = threadId ? { threadId } : {};
  const ask = async (method: string, params: Fields): Promise<Fields> => record(await orAborted(server.request(method, params), signal)) ?? {};
  try {
    const { data } = await ask('mcpServerStatus/list', { serverName: name, ...thread, detail: 'toolsAndAuthOnly' });
    const listed = Array.isArray(data) ? data.map(record).find((entry) => entry?.['name'] === name) : undefined;
    if (listed?.['runtimeStatus'] === 'connected') return;

    const end = ends.next(name);
    const page = words((await ask('mcpServer/oauth/login', { name, ...thread }))['authorizationUrl']);
    if (!page || !URL.canParse(page)) throw new Error('Codex gave no page for the sign-in.');
    const back = remote ? signInReturnOf(page) : undefined;
    stage.show(
      { kind: 'page', url: page, ...(back ? { bringsBack: 'address' } : {}) },
      back
        ? 'Sign in on this page. The browser then ends on an address that does not load. Copy that address and paste it here.'
        : 'Sign in on this page. This goes on by itself then.',
    );
    const bringBack = async (expected: NonNullable<typeof back>): Promise<Fields> => {
      const address = await stage.answer((answer) => checkedReturnAddress(expected, answer.kind === 'text' ? answer.text : ''));
      stage.checking('Codex checks the sign-in…');
      return within(end, await deliverReturn(address, signal) ? NOTICE_LIMIT_MS : LATE_NOTICE_LIMIT_MS);
    };
    const { success, error } = await orAborted(back ? Promise.race([end, bringBack(back)]) : end, signal);
    if (success !== true) throw new Error(error ? codexErrorText(error) : `"${name}" did not accept the sign-in.`);
  } catch (err) {
    throw isTooOld(err) ? new Error('This version of Codex cannot sign in to its MCP servers from GoodVibes. Update Codex.') : err;
  }
}
