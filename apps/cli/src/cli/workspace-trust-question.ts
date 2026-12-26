import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { getAutonomyLevelSpec, type AutonomyLevel } from '@goodvibes/contracts';
import type { ParsedCliArgs } from '../cli-args.ts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
import { PASTE_END, PASTE_START, type TypedAhead, type TypedKeys, type TypingStdin } from '../tui/typed-ahead.ts';
import { getDisplayWidth } from '../tui/width.ts';
import type { CliRunOptions } from './cmd-mcp.ts';

/** What the chat says when it opens without the YOLO that was typed. */
export function withoutYoloText(opensAt: AutonomyLevel): string {
  return `This folder is not trusted, so YOLO is not used. The chat opens at ${getAutonomyLevelSpec(opensAt).label}. Start with --trust --yolo to trust the folder and use YOLO.`;
}

export type WorkspaceTrustAnswer =
  /** The start ends here. */
  | { readonly exitCode: number }
  /** `isRefused`: the user has said now or earlier that the folder is not trusted. */
  | { readonly isRefused: boolean };

interface FolderTrust {
  /** What is trusted is the project, whichever folder in it the window was started in. */
  readonly folder: string;
  readonly status?: 'trusted' | 'untrusted' | 'unknown' | undefined;
}

async function trustOf(client: GoodVibesClient, path: string): Promise<FolderTrust> {
  const check = await client
    .call<{ path?: string; status?: FolderTrust['status'] }>('workspace.trust.status', { path, orProjectAbove: true })
    .catch(() => null);
  return { folder: check?.path ?? path, status: check?.status };
}

/** Whether the user has said that this folder is not trusted. */
export async function isFolderRefused(client: GoodVibesClient, path: string): Promise<boolean> {
  return (await trustOf(client, path)).status === 'untrusted';
}

/** The keyboard as the terminal gives it: whole lines, which it shows itself. */
function lineKeys(stdin: TypingStdin): TypedKeys {
  const ends = ['end', 'close', 'error'] as const;
  return {
    read: (take, onEnd) => {
      const decoder = new StringDecoder('utf8');
      const onData = (chunk: Buffer | string): void => take(typeof chunk === 'string' ? chunk : decoder.write(chunk), false);
      stdin.on('data', onData);
      for (const end of ends) stdin.once(end, onEnd);
      stdin.resume();
      return (rest) => {
        stdin.off('data', onData);
        for (const end of ends) stdin.off(end, onEnd);
        stdin.pause();
        if (rest) stdin.unshift(Buffer.from(rest));
      };
    },
    echo: () => {},
  };
}

const isYesNo = (line: string): boolean => /^(y|yes|n|no)?$/i.test(line.trim());

type YesNoAnswer = { readonly answer: string } | 'interrupted' | 'ended';

/**
 * Asks for yes or no before the chat is open. A message typed or pasted for the chat is no answer: it reaches the chat,
 * in the order in which it was typed.
 */
function askYesNo(keys: TypedKeys, question: string, out: (text: string) => void): Promise<YesNoAnswer> {
  const { promise, resolve } = Promise.withResolvers<YesNoAnswer>();
  let line = '';
  let lineAsTyped = '';
  let isLineAhead = false;
  let forChat = '';
  let rest = '';
  let answer: YesNoAnswer | undefined;
  let isAsked = false;
  const show = (text: string): void => { if (isAsked) keys.echo(text); };
  const erase = (text: string): void => show('\b \b'.repeat(getDisplayWidth(text)));
  const moveLineToChat = (): void => {
    forChat += lineAsTyped;
    erase(line);
    line = '';
    lineAsTyped = '';
    isLineAhead = false;
  };
  const take = (key: string, isAhead: boolean): void => {
    if (key === '\x03') {
      answer = 'interrupted';
    } else if (key === '\x04') {
      answer = 'ended';
    } else if (key.startsWith(PASTE_START)) {
      if (isLineAhead) moveLineToChat();
      forChat += key;
    } else if (/^[\r\n]/.test(key)) {
      const isForChat = isLineAhead ? !isYesNo(line) : isAhead && forChat !== '';
      if (!isForChat) {
        answer = { answer: line };
        return;
      }
      lineAsTyped += '\r';
      moveLineToChat();
    } else {
      lineAsTyped += key;
      if (isAhead) isLineAhead = true;
      if (key === '\x7f' || key === '\b') {
        const last = [...line].at(-1) ?? '';
        line = line.slice(0, line.length - last.length);
        erase(last);
      } else if (key === '\x15') {
        erase(line);
        line = '';
      } else if (key >= ' ' && !key.startsWith('\x1b')) {
        line += key;
        show(key);
      }
    }
  };
  let stop: ((rest: string) => void) | undefined;
  const finish = (): void => {
    if (!answer || !stop) return;
    show('\n');
    stop(forChat + rest);
    stop = undefined;
    resolve(answer);
  };
  const stopReading = keys.read((typed, isAhead) => {
    rest += typed;
    while (rest && !answer) {
      let length = /^(?:\x1b\[[0-9;?]*[ -/]*[@-~]|\x1bO.|\r\n|[^])/u.exec(rest)?.[0].length ?? 1;
      if (rest.startsWith(PASTE_START)) {
        const end = rest.indexOf(PASTE_END);
        if (end === -1) break;
        length = end + PASTE_END.length;
      }
      const key = rest.slice(0, length);
      rest = rest.slice(length);
      take(key, isAhead);
    }
    finish();
  }, () => {
    answer ??= 'ended';
    finish();
  });
  out(question);
  isAsked = true;
  show(line);
  stop = stopReading;
  finish();
  return promise;
}

/**
 * One-time interactive workspace folder trust prompt for unseen directories on real TTYs
 * (or whenever repo-local skills exist). Never blocks `--resume`, `--continue`, `--trust`,
 * SSH sessions, or piped/synthetic non-TTY streams without repo-local skills.
 *
 * Asked before anything is made for this start: closing the window at the question leaves no session and
 * no level behind.
 */
export async function askWorkspaceTrust(input: {
  readonly options: CliRunOptions;
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly client: GoodVibesClient;
  readonly typedAhead: TypedAhead | undefined;
  /** The folder is on another computer. With the window open already, nothing is asked. */
  readonly host?: { readonly label: string; readonly isWindowOpen: boolean } | undefined;
  readonly out: (s: string) => void;
}): Promise<WorkspaceTrustAnswer> {
  const { options, parsed, cwd, client, typedAhead, host, out } = input;
  const isInteractiveTty = options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const inputStream = (options.stdin ?? process.stdin) as TypingStdin & {
    isTTY?: boolean;
    readableEnded?: boolean;
  };
  const isRealTtyInput = options.stdin === undefined
    ? Boolean(process.stdin.isTTY && process.stdout.isTTY)
    : Boolean(inputStream.isTTY);

  if (!isInteractiveTty || parsed.sshTarget || parsed.trust || parsed.resumeSessionId || parsed.continueLast) {
    return { isRefused: false };
  }
  const { folder, status } = await trustOf(client, cwd);
  if (status !== 'unknown') return { isRefused: status === 'untrusted' };
  if (host?.isWindowOpen) return { isRefused: true };
  const hasRepoLocalSkills =
    existsSync(join(folder, '.goodvibes', 'skills'))
    || existsSync(join(folder, '.agents', 'skills'));
  if (!isRealTtyInput && !hasRepoLocalSkills) return { isRefused: false };

  const question = `Do you trust the folder ${sanitizeDisplayText(folder)}${host ? ` on ${sanitizeDisplayText(host.label)}` : ''}? [Y/n] `;
  let typed: YesNoAnswer;
  if (!typedAhead && inputStream.readableEnded) {
    out(question);
    typed = 'ended';
  } else {
    typed = await askYesNo(typedAhead ?? lineKeys(inputStream), question, out);
  }
  if (typed === 'interrupted') return { exitCode: 130 };
  // Ctrl+D ends the input: that is a No, and no key could reach the app any more.
  const hasEnded = typed === 'ended';
  const trusted = typed !== 'ended' && ['', 'y', 'yes'].includes(typed.answer.trim().toLowerCase());
  if (hasEnded && !typedAhead) out('\n');
  await client.call('workspace.trust.set', { path: folder, trusted }).catch(() => {});
  if (!parsed.quiet) {
    out(
      trusted
        ? `GoodVibes trusts ${sanitizeDisplayText(folder)} now: its skills are on, and its Git hooks run when you commit.\n`
        : `GoodVibes doesn't trust ${sanitizeDisplayText(folder)}: its skills stay off, and its Git hooks don't run.\n`,
    );
  }
  return hasEnded || inputStream.readableEnded ? { exitCode: 0 } : { isRefused: !trusted };
}
