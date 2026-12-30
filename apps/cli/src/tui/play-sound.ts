/** Plays a sound in front of the person, with a program that is on the computer of this terminal. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnContainedProcess } from '@goodvibes/sandbox';

interface Player {
  readonly program: string;
  readonly args: (file: string, speed: number) => readonly string[];
  /** The others play everything at its own speed. */
  readonly knowsSpeeds: boolean;
  readonly onlyWav?: boolean | undefined;
}

const PLAYERS: readonly Player[] = [
  { program: 'afplay', knowsSpeeds: true, args: (file, speed) => ['-q', '1', '-r', String(speed), file] },
  { program: 'mpv', knowsSpeeds: true, args: (file, speed) => ['--no-config', '--no-video', '--really-quiet', `--speed=${speed}`, '--', file] },
  { program: 'ffplay', knowsSpeeds: true, args: (file, speed) => ['-nodisp', '-autoexit', '-loglevel', 'quiet', '-af', `atempo=${speed}`, file] },
  { program: 'pw-play', knowsSpeeds: false, args: (file) => [file] },
  { program: 'paplay', knowsSpeeds: false, args: (file) => [file] },
  { program: 'aplay', knowsSpeeds: false, onlyWav: true, args: (file) => ['-q', file] },
];

const ENDINGS: Readonly<Record<string, string>> = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm', 'audio/flac': 'flac', 'audio/aac': 'aac' };

/** Until its end, or until `signal`. False when the speed was left out, because nothing here can change it. */
export async function playSound(
  { mimeType, audioBase64 }: { readonly mimeType: string; readonly audioBase64: string },
  speed: number,
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<boolean> {
  if (env['SSH_CONNECTION'] || env['SSH_TTY']) throw new Error('This terminal is connected over SSH, so a sound would only be heard at the other computer');
  const isWav = !(mimeType in ENDINGS);
  const players = PLAYERS.flatMap((player) => {
    const path = player.onlyWav && !isWav ? null : Bun.which(player.program);
    return path === null ? [] : [{ ...player, path }];
  }).sort((a, b) => (speed === 1 ? 0 : Number(b.knowsSpeeds) - Number(a.knowsSpeeds)));
  if (players.length === 0) throw new Error('No program that plays sounds was found on this computer. mpv is one.');
  const folder = mkdtempSync(join(tmpdir(), 'goodvibes-sound-'));
  const file = join(folder, `sound.${ENDINGS[mimeType] ?? 'wav'}`);
  try {
    writeFileSync(file, Buffer.from(audioBase64, 'base64'), { mode: 0o600 });
    for (const { path, args, knowsSpeeds } of players) {
      if (signal.aborted) return true;
      const child = spawnContainedProcess([path, ...args(file, speed)], { cwd: folder, sandboxPolicy: 'host', stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      const stop = (): void => child.kill('SIGTERM');
      signal.addEventListener('abort', stop, { once: true });
      const code = await child.exited.finally(() => signal.removeEventListener('abort', stop));
      if (code === 0 || signal.aborted) return knowsSpeeds || speed === 1;
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  throw new Error('The sound could not be played on this computer');
}
