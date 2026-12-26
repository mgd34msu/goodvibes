import { speechLanguage } from '@goodvibes/contracts/speech-language';
import { partIfThere } from '../lazy-part.ts';

type TextLanguage = typeof import('@goodvibes/contracts/text-language');

/** What is spoken at once. */
interface Piece {
  readonly text: string;
  /** Missing when it can't be read out. */
  readonly tag?: string | undefined;
  /** The text doesn't tell its language, so it is the one of the person. */
  readonly isAssumed: boolean;
}

/** Some voices of Chrome fall silent after 15 seconds of one text. */
export const PIECE_CHARS = 200;
/** So much of what was spoken last tells the language of the next sentence, when that doesn't by itself. */
const SPOKEN_BEFORE_CHARS = 2_000;

/** Reading out a language takes long lists of words, which nothing else in the web app needs. */
const loadTextLanguage = partIfThere(() => import('@goodvibes/contracts/text-language'));

/** The browser gives the list a moment after it is asked for the first time. */
export function askForVoices(): void {
  if ('speechSynthesis' in window) window.speechSynthesis.getVoices();
}

/** Neighbouring sentences of one language are spoken together, so that an abbreviation makes no pause. */
function* piecesOfOneLanguage(
  texts: TextLanguage | undefined,
  sentences: readonly string[],
  before: string,
  ofPerson: readonly string[],
): Generator<Piece> {
  let message = before;
  let piece: Piece | undefined;
  for (const sentence of sentences) {
    message = `${message} ${sentence}`.trimStart().slice(-SPOKEN_BEFORE_CHARS);
    const { tag, isAssumed } = texts?.spokenLanguage(sentence, message, ofPerson) ?? { tag: undefined, isAssumed: true };
    const isSameLanguage = piece?.tag === tag || (tag && piece?.tag && texts?.languageOfTag(piece.tag) === texts?.languageOfTag(tag));
    if (piece && isSameLanguage && piece.text.length + sentence.length < PIECE_CHARS) {
      piece = { text: `${piece.text} ${sentence}`, tag, isAssumed: piece.isAssumed && isAssumed };
    } else {
      if (piece) yield piece;
      piece = { text: sentence, tag, isAssumed };
    }
  }
  if (piece) yield piece;
}

/**
 * Speaks the sentences with the browser's voices for their languages. `before` was spoken just now, and `ofPerson` are
 * the languages the person uses, the chosen one first. False when the browser failed at one.
 */
export async function speakWithBrowserVoices(params: {
  readonly sentences: readonly string[];
  readonly before: string;
  readonly ofPerson: readonly string[];
  readonly isCurrent: () => boolean;
  readonly onSpeak: (utterance: SpeechSynthesisUtterance) => void;
  /** With the name of the language: "Persian". */
  readonly onNoVoice: (language: string) => void;
}): Promise<boolean> {
  const { isCurrent, onNoVoice } = params;
  // Without it the browser reads as it likes
  const texts = await loadTextLanguage().catch(() => undefined);
  const languageOf = (voice: SpeechSynthesisVoice): string | undefined => speechLanguage(voice.lang);
  for (const { text, tag, isAssumed } of piecesOfOneLanguage(texts, params.sentences, params.before, params.ofPerson)) {
    if (!isCurrent()) return true;
    const utterance = new SpeechSynthesisUtterance(text);
    if (texts && tag) {
      const voices = window.speechSynthesis.getVoices();
      const own = voices.find((voice) => voice.default);
      const ofOwn = own && languageOf(own);
      if (own && ofOwn && texts.languageOfTag(ofOwn) === texts.languageOfTag(tag)) {
        utterance.voice = own;
        utterance.lang = own.lang.replaceAll('_', '-');
      } else {
        const found = texts.voiceForLanguage(voices, languageOf, tag);
        if (!found && voices.length > 0 && !isAssumed) {
          onNoVoice(texts.languageName(tag));
          continue;
        }
        // The browser knows best which of its voices for a language is the good one.
        utterance.lang = found?.lang.replaceAll('_', '-') ?? tag;
      }
    }
    const outcome = await new Promise<string | undefined>((resolve) => {
      utterance.onend = () => resolve(undefined);
      utterance.onerror = ({ error }) => resolve(error || 'failed');
      params.onSpeak(utterance);
      window.speechSynthesis.speak(utterance);
    });
    if (outcome === 'language-unavailable' && texts && tag) onNoVoice(texts.languageName(tag));
    else if (outcome) return false;
  }
  return true;
}
