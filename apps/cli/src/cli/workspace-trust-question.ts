import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { getAutonomyLevelSpec, type AutonomyLevel } from '@goodvibes/contracts';
import type { ParsedCliArgs } from '../cli-args.ts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
import { foldPaste, PASTE_FLOOD_WINDOW_MS } from '../tui/composer.ts';
import { PASTE_END, PASTE_START, type TypedAhead, type TypingStdin } from '../tui/key-input-buffer.ts';
import { hasLinesTogether, UnmarkedPastes } from '../tui/paste-detection.ts';
import { getDisplayWidth } from '../tui/width.ts';
import { GOES_TO_CHAT, isYes, isYesNo } from '../yes-no.ts';
import type { CliRunOptions } from './cmd-mcp.ts';
import { TypedLines } from './readline-paste.ts';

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
  if (client.getState().rights !== undefined) return { folder: path };
  const check = await client
    .call<{ path?: string; status?: FolderTrust['status'] }>('workspace.trust.status', { path, orProjectAbove: true })
    .catch(() => null);
  return { folder: check?.path ?? path, status: check?.status };
}

/** Whether the user has said that this folder is not trusted. */
export async function isFolderRefused(client: GoodVibesClient, path: string): Promise<boolean> {
  return (await trustOf(client, path)).status === 'untrusted';
}

type YesNoAnswer = { readonly answer: string } | 'interrupted' | 'ended';

/** On a slow computer an answer can come together with what is typed after it. */
const BEGINS_WITH_ANSWER = /^[ \t]*(y|yes|n|no)[ \t]*[\r\n]/i;
/** What was typed before the question came up comes together too. */
const HAS_ANSWER = new RegExp(BEGINS_WITH_ANSWER, 'im');

const joinLines = (...texts: readonly string[]): string => texts.filter(Boolean).join('\n');

/**
 * Asks for yes or no before the chat is open. What is typed or pasted for the chat is no answer: it reaches the chat, in the
 * order in which it was typed, and the question is asked again.
 */
function askYesNo(keys: TypedAhead | TypedLines, question: string, out: (text: string) => void): Promise<YesNoAnswer> {
  const { promise, resolve } = Promise.withResolvers<YesNoAnswer>();
  const lines = keys instanceof TypedLines ? keys : undefined;
  let line = '';
  let lineAsTyped = '';
  /** Messages with their Enter, for a chat that takes keys. */
  let forChat = '';
  /** Nobody has sent it yet. The next Enter does. */
  let pasted = '';
  /** Lines that come together. More of them may follow. */
  let coming: { readonly text: string; readonly end: ReturnType<typeof setTimeout> } | undefined;
  let rest = '';
  let answer: YesNoAnswer | undefined;
  let isAsked = false;
  let isToBeAskedAgain = false;
  const pastes = new UnmarkedPastes();
  const show = (text: string): void => { if (isAsked && !isToBeAskedAgain) keys.echo(text); };
  const erase = (text: string): void => show('\b \b'.repeat(getDisplayWidth(text)));
  const askAgain = (): void => {
    show('\n');
    isToBeAskedAgain = true;
  };
  const takeLinesTogether = (from: TypedLines, text: string): void => {
    clearTimeout(coming?.end);
    const soFar = `${coming?.text ?? ''}${text}`;
    const end = setTimeout(() => {
      coming = undefined;
      // Otherwise the answer would be written behind it, into the same line.
      const all = `${soFar}${from.takeLine()}`;
      pasted = joinLines(pasted, all.replace(/\n$/, ''));
      out(`${all.endsWith('\n') ? '' : '\n'}${GOES_TO_CHAT}\n${question}`);
    }, PASTE_FLOOD_WINDOW_MS);
    coming = { text: soFar, end };
  };
  const takePaste = (text: string): void => {
    pasted += `${lineAsTyped}${PASTE_START}${text}${PASTE_END}`;
    line = '';
    lineAsTyped = '';
    show(`${foldPaste(text, 1).shown.replace(/\s+/g, ' ')} `);
  };
  const take = (key: string, isAhead: boolean): void => {
    if (key === '\x03') {
      answer = 'interrupted';
    } else if (key === '\x04') {
      answer = 'ended';
    } else if (key.startsWith(PASTE_START)) {
      takePaste(key.slice(PASTE_START.length, -PASTE_END.length));
    } else if (/^[\r\n]/.test(key)) {
      const isAfterMessage = isAhead && (lines ? lines.messages.length > 0 : forChat !== '');
      const isForChat = line.trim() === '' ? pasted !== '' || isAfterMessage : !isYesNo(line);
      if (!isForChat) {
        answer = { answer: line };
        return;
      }
      const message = joinLines(pasted, line);
      if (!lines) forChat += `${pasted}${lineAsTyped}\r`;
      else if (message) lines.messages.push(message);
      pasted = '';
      line = '';
      lineAsTyped = '';
      if (!isAhead) askAgain();
    } else {
      lineAsTyped += key;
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
    clearTimeout(coming?.end);
    show('\n');
    if (lines) lines.pasted = joinLines(lines.pasted, pasted);
    else forChat += pasted;
    stop(forChat + rest);
    stop = undefined;
    resolve(answer);
  };
  const stopReading = keys.read((typed, isAhead) => {
    pastes.hasMarks ||= typed.includes(PASTE_START);
    if (lines && (coming || (hasLinesTogether(typed + lines.begun) && !(isAhead ? HAS_ANSWER : BEGINS_WITH_ANSWER).test(typed)))) {
      takeLinesTogether(lines, typed);
      return;
    }
    if (!lines && !isAhead && rest === '' && pastes.isPaste(typed) && !BEGINS_WITH_ANSWER.test(line + typed)) takePaste(typed);
    else rest += typed;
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
    if (isToBeAskedAgain) {
      isToBeAskedAgain = false;
      if (!answer) {
        out(`${GOES_TO_CHAT}\n${question}`);
        show(line);
      }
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
  /** Where nobody has taken the keyboard from the terminal. */
  readonly typedLines?: TypedLines | undefined;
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
    typed = await askYesNo(typedAhead ?? input.typedLines ?? new TypedLines(inputStream), question, out);
  }
  if (typed === 'interrupted') return { exitCode: 130 };
  // Ctrl+D ends the input, so no key could reach the app any more. Nothing was said about the folder.
  if (typed === 'ended') {
    if (!typedAhead) out('\n');
    return { exitCode: 0 };
  }
  const trusted = typed.answer.trim() === '' || isYes(typed.answer);
  await client.call('workspace.trust.set', { path: folder, trusted }).catch(() => {});
  if (!parsed.quiet) {
    out(
      trusted
        ? `GoodVibes trusts ${sanitizeDisplayText(folder)} now: its AGENTS.md or CLAUDE.md is read, its skills are on, and its Git hooks run when you commit.\n`
        : `GoodVibes doesn't trust ${sanitizeDisplayText(folder)}: its AGENTS.md or CLAUDE.md isn't read, its skills stay off, and its Git hooks don't run.\n`,
    );
  }
  return inputStream.readableEnded ? { exitCode: 0 } : { isRefused: !trusted };
}
