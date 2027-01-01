/** For a speech server that reads only WAV: other recordings are made into that by ffmpeg, where this computer has it. */
import { PCM_RATE, wavHeader } from '@goodvibes/contracts/wav';
import { ensurePrivateSafeTmpCwd, runContained } from '@goodvibes/sandbox';

/** What browsers record and chat programs send. A playlist, which leads to other files, is not among it. */
const READS = 'ogg,matroska,webm,mov,mp4,m4a,caf,mp3,flac,aac,amr,wav';

/** The server answers, but can't read this recording. It reads others, so nothing is wrong with it. */
export class UnreadSoundError extends Error {
  constructor(who: string) {
    super(Bun.which('ffmpeg')
      ? `${who} can't read this recording, and neither can ffmpeg`
      : `${who} reads only WAV recordings. Start it with --convert, or install ffmpeg on the computer GoodVibes runs on.`);
    this.name = 'UnreadSoundError';
  }
}

/** The name its sender gives a sound can be wrong, so its beginning counts. */
export const isWav = (sound: Buffer): boolean => sound.toString('latin1', 0, 4) === 'RIFF';

/** Nothing when ffmpeg isn't there, or can't read it. */
export async function asWav(sound: Buffer<ArrayBuffer>, signal: AbortSignal): Promise<Buffer<ArrayBuffer> | undefined> {
  const ffmpeg = Bun.which('ffmpeg');
  if (!ffmpeg) return undefined;
  const pieces: Uint8Array[] = [];
  const { exitCode } = await runContained([
    // Some files say only at their end how to read them, and `cache` lets ffmpeg go back from there
    ffmpeg, '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'cache,pipe', '-format_whitelist', READS, '-i', 'cache:pipe:0',
    '-vn', '-ar', String(PCM_RATE), '-ac', '1', '-f', 's16le', 'pipe:1',
  ], {
    cwd: ensurePrivateSafeTmpCwd('goodvibes-voice'),
    readOnlyCwd: true,
    useBubblewrap: true,
    input: sound,
    onOutput: (piece) => { pieces.push(piece); },
    signal,
  });
  signal.throwIfAborted();
  const samples = Buffer.concat(pieces);
  return exitCode === 0 && samples.length > 0 ? Buffer.concat([wavHeader(samples.length, PCM_RATE), samples]) : undefined;
}
