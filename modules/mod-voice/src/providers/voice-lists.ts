/** What the services say of the voices they have, made one list of. What doesn't look like a voice is left out. */
import { speechLanguage, type SpeechVoice } from '@goodvibes/contracts';
import { z } from 'zod';

const text = z.string().trim().min(1);

/** Those of a list that are what they should be. */
function each<S extends z.ZodTypeAny>(raw: unknown, schema: S): z.output<S>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((one: unknown) => schema.safeParse(one)).filter(({ success }) => success).map(({ data }) => data as z.output<S>);
}

export const listIn = (answer: unknown, name: string): unknown =>
  (answer && typeof answer === 'object' && name in answer ? answer[name as keyof typeof answer] : undefined);

const languagesOf = (raw: readonly (string | null | undefined)[]): string[] =>
  [...new Set(raw.map((tag) => speechLanguage(tag)).filter((tag) => tag !== undefined))];

const aboutOf = (...words: readonly (string | null | undefined)[]): { readonly about?: string } => {
  const about = words.map((word) => word?.trim().replaceAll('_', ' ')).filter(Boolean).join(', ');
  return about ? { about } : {};
};

const ElevenLabsVoice = z.object({
  voice_id: text,
  name: text,
  labels: z.record(z.string(), z.string().nullish()).nullish().catch(undefined),
  verified_languages: z.array(z.object({ language: text, locale: text.nullish() })).nullish().catch(undefined),
});

/** The answer to `GET /v2/voices`. All its voices read every language its models know. */
export const elevenLabsVoices = (answer: unknown): SpeechVoice[] => each(listIn(answer, 'voices'), ElevenLabsVoice)
  .map(({ voice_id: voice, name, labels, verified_languages: verified }) => ({
    voice,
    name,
    languages: languagesOf([labels?.['language'], ...(verified ?? []).map(({ language, locale }) => locale ?? language)]),
    isForAll: true,
    ...aboutOf(labels?.['gender'], labels?.['accent'], labels?.['descriptive']),
  }));

const GoogleVoice = z.object({ name: text, languageCodes: z.array(text), ssmlGender: z.string().nullish().catch(undefined) });
const GOOGLE_NAME_RE = /^[a-z]{2,3}(?:-[A-Za-z]{4})?-(?:[A-Za-z]{2}|\d{3})-(.+)$/i;
const NEWEST = 'Chirp3-HD-';

/** The answer to `GET /v1/voices`, the newest kind first. A name without a language is one of Gemini, which this service doesn't take alone. */
export const googleVoices = (answer: unknown): SpeechVoice[] => each(listIn(answer, 'voices'), GoogleVoice)
  .flatMap(({ name: voice, languageCodes, ssmlGender }) => {
    const own = GOOGLE_NAME_RE.exec(voice)?.[1];
    if (!own) return [];
    const isNewest = own.startsWith(NEWEST);
    const gender = /^(?:fe)?male$/i.test(ssmlGender ?? '') ? ssmlGender?.toLowerCase() : undefined;
    return [{
      voice,
      name: isNewest ? own.slice(NEWEST.length) : own.replaceAll('-', ' '),
      languages: languagesOf(languageCodes),
      ...aboutOf(gender, isNewest ? 'Chirp 3 HD' : undefined),
    }];
  })
  .sort((a, b) => Number(b.voice.includes(NEWEST)) - Number(a.voice.includes(NEWEST)));

const AzureVoice = z.object({
  ShortName: text,
  DisplayName: text,
  LocalName: text.nullish().catch(undefined),
  Gender: z.string().nullish().catch(undefined),
  Locale: text,
  SecondaryLocaleList: z.array(text).nullish().catch(undefined),
});

/** The answer to `GET /cognitiveservices/voices/list` */
export const azureVoices = (answer: unknown): SpeechVoice[] => each(answer, AzureVoice)
  .map(({ ShortName: voice, DisplayName, LocalName, Gender, Locale, SecondaryLocaleList }) => ({
    voice,
    name: LocalName && LocalName !== DisplayName ? `${DisplayName} (${LocalName})` : DisplayName,
    languages: languagesOf([Locale, ...(SecondaryLocaleList ?? [])]),
    ...aboutOf(Gender?.toLowerCase()),
  }));

const ServerVoice = z.union([text.transform((id) => ({ id })), z.object({ id: text }).passthrough(), z.object({ name: text }).passthrough()]);

/** The voices of Kokoro tell their language and gender by their first two letters: "bf_emma". */
const KOKORO_RE = /^([abefhijpz])([fm])_([a-z]+)$/;
const KOKORO_LANGUAGES: Readonly<Record<string, string>> = {
  a: 'en-US', b: 'en-GB', e: 'es-ES', f: 'fr-FR', h: 'hi-IN', i: 'it-IT', j: 'ja-JP', p: 'pt-BR', z: 'zh-CN',
};

/** What some of the servers that are like OpenAI's answer to `GET /audio/voices`: names, or more than that. */
export const voicesOfServer = (answer: unknown): SpeechVoice[] =>
  [...each(listIn(answer, 'voices') ?? answer, ServerVoice), ...each(listIn(answer, 'uploaded_voices'), ServerVoice)].flatMap((one) => {
    const said = (field: string): string | undefined => {
      const value = listIn(one, field);
      return typeof value === 'string' && value.trim() ? value.trim() : undefined;
    };
    const voice = said('id') ?? said('name');
    if (voice === undefined) return [];
    const [, language, gender, own] = KOKORO_RE.exec(voice) ?? [];
    const languages = languagesOf([said('language') ?? (language && KOKORO_LANGUAGES[language])]);
    const name = said('name');
    return [{
      voice,
      name: own === undefined ? name ?? voice : capitalized(own),
      languages,
      ...(languages.length === 0 ? { isForAll: true } : {}),
      ...aboutOf(said('gender') ?? (gender && (gender === 'f' ? 'female' : 'male'))),
    }];
  });

/** By their plain names: "marin" is "Marin". */
export const voicesByName = (names: Iterable<string>): SpeechVoice[] =>
  [...names].map((voice) => ({ voice, name: capitalized(voice), languages: [], isForAll: true }));

const capitalized = (name: string): string => name.replace(/(?:^|\s)\p{Ll}/gu, (letter) => letter.toUpperCase());

/** A voice of Piper is a file: "de_DE-thorsten-medium". */
export function piperVoice({ name: voice, language }: { readonly name: string; readonly language: string | undefined }): SpeechVoice {
  const [, name, quality] = /^[a-z]{2,3}[_-][A-Za-z]{2,4}-(.+?)(?:-(x_low|low|medium|high))?$/.exec(voice) ?? [];
  return {
    voice,
    name: capitalized((name ?? voice).replaceAll('_', ' ')),
    languages: language ? [language] : [],
    ...aboutOf(quality && `${quality.replace('x_low', 'very low')} quality`),
  };
}
