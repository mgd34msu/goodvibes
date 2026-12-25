import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { getAutonomyLevelSpec, type AutonomyLevel } from '@goodvibes/contracts';
import type { ParsedCliArgs } from '../cli-args.ts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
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

async function trustOf(client: GoodVibesClient, path: string): Promise<'trusted' | 'untrusted' | 'unknown' | undefined> {
  const check = await client
    .call<{ status?: 'trusted' | 'untrusted' | 'unknown' }>('workspace.trust.status', { path })
    .catch(() => null);
  return check?.status;
}

/** Whether the user has said that this folder is not trusted. */
export async function isFolderRefused(client: GoodVibesClient, path: string): Promise<boolean> {
  return await trustOf(client, path) === 'untrusted';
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
  readonly out: (s: string) => void;
}): Promise<WorkspaceTrustAnswer> {
  const { options, parsed, cwd, client, out } = input;
  const isInteractiveTty = options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const inputStream = (options.stdin ?? process.stdin) as NodeJS.ReadableStream & {
    isTTY?: boolean;
    readableEnded?: boolean;
    pause?: () => void;
    resume?: () => void;
    unshift?: (chunk: Buffer | string) => void;
  };
  const isRealTtyInput = options.stdin === undefined
    ? Boolean(process.stdin.isTTY && process.stdout.isTTY)
    : Boolean(inputStream.isTTY);
  const hasRepoLocalSkills =
    existsSync(join(cwd, '.goodvibes', 'skills'))
    || existsSync(join(cwd, '.agents', 'skills'));

  if (
    !isInteractiveTty
    || parsed.sshTarget
    || parsed.trust
    || parsed.resumeSessionId
    || parsed.continueLast
    || !(isRealTtyInput || hasRepoLocalSkills)
  ) {
    return { isRefused: false };
  }
  const known = await trustOf(client, cwd);
  if (known !== 'unknown') return { isRefused: known === 'untrusted' };

  out(`Trust workspace ${sanitizeDisplayText(cwd)}? [Y/n] `);
  let interrupted = false;
  // Ctrl+D ends the input: that is a No, and no key could reach the app any more.
  let ended = Boolean(inputStream.readableEnded);
  const answer = ended
    ? ''
    : await new Promise<string>((resolveAns) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const cleanup = (val: string): void => {
          if (settled) return;
          settled = true;
          inputStream.off('data', onData);
          inputStream.off('end', onEnd);
          inputStream.off('close', onEnd);
          inputStream.off('error', onEnd);
          try { inputStream.pause?.(); } catch { /* ignore */ }
          resolveAns(val);
        };
        const onEnd = (): void => {
          ended = true;
          cleanup('');
        };
        const onData = (rawChunk: Buffer | string): void => {
          const buf = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
          if (buf.includes(0x03)) {
            interrupted = true;
            cleanup('');
            return;
          }
          if (buf.includes(0x04)) {
            onEnd();
            return;
          }
          const lfIdx = buf.indexOf(0x0a);
          const crIdx = buf.indexOf(0x0d);
          const nlIdx = lfIdx === -1 ? crIdx : crIdx === -1 ? lfIdx : Math.min(lfIdx, crIdx);
          if (nlIdx !== -1) {
            chunks.push(buf.subarray(0, nlIdx));
            const skipBytes = buf[nlIdx] === 0x0d && buf[nlIdx + 1] === 0x0a ? 2 : 1;
            const rest = buf.subarray(nlIdx + skipBytes);
            cleanup(Buffer.concat(chunks).toString('utf8'));
            if (rest.byteLength > 0 && typeof inputStream.unshift === 'function') {
              inputStream.unshift(rest);
            }
            return;
          }
          chunks.push(buf);
        };
        inputStream.on('data', onData);
        inputStream.once('end', onEnd);
        inputStream.once('close', onEnd);
        inputStream.once('error', onEnd);
        inputStream.resume?.();
      });
  if (interrupted) return { exitCode: 130 };
  const normAns = answer.trim().toLowerCase();
  const trusted = !ended && (normAns === '' || normAns === 'y' || normAns === 'yes');
  if (ended) out('\n');
  await client.call('workspace.trust.set', { path: cwd, trusted }).catch(() => {});
  if (!parsed.quiet) {
    out(
      trusted
        ? `Trusted workspace ${sanitizeDisplayText(cwd)} (repo-local skills enabled).\n`
        : `Kept workspace ${sanitizeDisplayText(cwd)} restricted (repo-local skills inactive).\n`,
    );
  }
  return ended || inputStream.readableEnded ? { exitCode: 0 } : { isRefused: !trusted };
}
