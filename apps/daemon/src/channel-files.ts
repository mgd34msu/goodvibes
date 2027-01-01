/** Gets the files of a message from its chat service, and writes down what is said in a voice message. */
import { readFile } from 'node:fs/promises';
import type { ArrivedFile, ChannelManager } from '@goodvibes/mod-channels';
import type { VoiceService } from '@goodvibes/mod-voice';
import { writeLoose } from './file-upload-chunks.ts';
import { plainName, plainType, removeFiles, type ReadyFile } from './program-messages.ts';

export interface GotFiles {
  readonly files: readonly ReadyFile[];
  /** What is said in the voice messages. */
  readonly spoken: string;
  /** Which ones could not be got and why, a sentence for each. */
  readonly missing: readonly string[];
  /** Which voice messages are not written down and why. */
  readonly notWritten: readonly string[];
}

const whyOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, '');

/** Fails only when `stop` ends it. */
export async function getFiles(channelId: string, arrived: readonly ArrivedFile[], { dataDir, channels, voice, stop }: {
  readonly dataDir: string;
  readonly channels: Pick<ChannelManager, 'fetchFile'>;
  readonly voice: Pick<VoiceService, 'transcribe'> | null;
  readonly stop: AbortSignal;
}): Promise<GotFiles> {
  const got = await Promise.allSettled(arrived.map(async (file): Promise<ReadyFile> => {
    const loose = await channels.fetchFile(channelId, file, (content) => writeLoose(dataDir, file.name, content), stop);
    const mimeType = loose.mediaType ?? plainType(file.mimeType?.split(';', 1)[0]) ?? 'application/octet-stream';
    return { ...loose, name: plainName(file.name), mimeType };
  }));
  const files = got.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  const spoken: string[] = [];
  const missing: string[] = [];
  const notWritten: string[] = [];
  try {
    stop.throwIfAborted();
    for (const [i, result] of got.entries()) {
      const { name, isVoice, mimeType } = arrived[i]!;
      if (result.status === 'rejected') {
        missing.push(`"${plainName(name)}" did not arrive: ${whyOf(result.reason)}.`);
      } else if (isVoice) {
        try {
          if (!voice) throw new Error('The voice module is turned off');
          const sound = await readFile(result.value.path, 'base64');
          spoken.push((await voice.transcribe({ audioBase64: sound, mimeType: mimeType ?? 'audio/ogg', signal: stop })).text);
        } catch (err) {
          stop.throwIfAborted();
          notWritten.push(`"${result.value.name}" is not written down: ${whyOf(err)}.`);
        }
      }
    }
  } catch (err) {
    await removeFiles(files);
    throw err;
  }
  return { files, spoken: spoken.join('\n').trim(), missing, notWritten };
}
