import { speechLanguage } from '@goodvibes/contracts';
import { languageOfTag, voiceForLanguage } from '@goodvibes/contracts/text-language';
import type { ServiceVoice } from './voices.ts';

/** The voices a Piper server has. Each of them speaks one language. */
export interface PiperVoices {
  readonly voices: readonly PiperVoice[];
  /** The one it was started with. Servers before `/info` don't say. */
  readonly own?: PiperVoice | undefined;
}

interface PiperVoice {
  readonly name: string;
  /** "en-US" */
  readonly language: string | undefined;
}

const field = (raw: unknown, name: string): unknown => (raw && typeof raw === 'object' && name in raw ? raw[name as keyof typeof raw] : undefined);

/** `ofVoices` is the answer to `GET /voices`, the settings of each voice by its name, and `ofInfo` the one to `GET /info`. */
export function readPiperVoices(ofVoices: unknown, ofInfo: unknown): PiperVoices | undefined {
  if (!ofVoices || typeof ofVoices !== 'object' || Array.isArray(ofVoices)) return undefined;
  const voices = Object.entries(ofVoices).map(([name, settings]) => ({
    name,
    language: speechLanguage(field(field(settings, 'language'), 'code') ?? field(field(settings, 'espeak'), 'voice')),
  }));
  // Another kind of server, or one whose settings say nothing about languages
  if (!voices.some((voice) => voice.language)) return undefined;
  const own = field(field(ofInfo, 'voice'), 'name');
  return { voices, own: voices.find((voice) => voice.name === own) };
}

/** The voice for a language, without a name for the server's own one. Nothing when the server has none for it. */
export function piperVoiceFor({ voices, own }: PiperVoices, tag: string): ServiceVoice | undefined {
  const speaksIt = (voice: PiperVoice): boolean => voice.language !== undefined && languageOfTag(voice.language) === languageOfTag(tag);
  if (own ? speaksIt(own) : voices.every(speaksIt)) return {};
  const found = voiceForLanguage(voices, (voice) => voice.language, tag);
  return found && { name: found.name };
}
