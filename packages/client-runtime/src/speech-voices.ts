/** Choosing a voice among those of the speech services that are set up. The same in the web app and the terminal app. */
import { speechLanguage, speechLanguageName } from '@goodvibes/contracts/speech-language';
import { languageName, languageOfTag } from '@goodvibes/contracts/text-language';
import type { SpeechVoice, SpeechVoices } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';
import { speechServiceName, type SpeechService } from './speech-services.ts';

/** A chosen one, in the form in which the assistant's settings hold it. */
export interface ChosenVoice {
  readonly service: string;
  readonly voice: string;
  /** From 0.5 to 2; 1 is the voice's own speed. */
  readonly speed?: number | undefined;
}

export const VOICE_CHOICE_WORDS = {
  title: 'Voice',
  asOthers: 'The voice of all other chats',
  asOthersAbout: 'The one under Voice in Settings.',
  speed: 'Speed',
  language: 'Language',
  anyLanguage: 'All languages',
  search: 'Search by name',
  none: 'No voice fits this search.',
  noService: 'No speech service that reads aloud is set up. Until one is, the browser reads with its own voice.',
  hear: 'Hear It',
} as const;

export const VOICE_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export const speedName = (speed: number): string => (speed === 1 ? 'Normal' : `${speed}×`);

export const readVoicesOf = async (call: ProgramRpcCall, service: string): Promise<SpeechVoices> =>
  await call('voice.voices', { provider: service }) as SpeechVoices;

/** The languages of all these voices, by name. */
export function languagesOfVoices(voices: readonly SpeechVoice[]): readonly { readonly language: string; readonly name: string }[] {
  const languages = new Set(voices.flatMap((voice) => voice.languages.map(languageOfTag)));
  return [...languages].map((language) => ({ language, name: languageName(language) })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

const speaks = (voice: SpeechVoice, language: string): boolean => voice.languages.some((tag) => languageOfTag(tag) === language);

/** What stands beside its name: "German (Austria), female". */
export function voiceAbout({ languages, isForAll, about }: SpeechVoice, language: string): string {
  const own = languages.find((tag) => languageOfTag(tag) === language) ?? languages[0];
  const others = languages.length - 1;
  const spoken = isForAll && (own === undefined || others > 0) ? 'All languages'
    : own === undefined ? undefined
      : `${speechLanguageName(own)}${others > 0 ? ` and ${others} more` : ''}`;
  return [spoken, about].filter(Boolean).join(', ');
}

/**
 * Those that speak a language and whose name or description has all the words that are typed. The ones made for the
 * language come first, and among them those of the person's country.
 * @param language without its country, or empty for any
 */
export function findVoices(voices: readonly SpeechVoice[], language: string, typed: string, ofPerson: string): readonly SpeechVoice[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const own = speechLanguage(ofPerson);
  const rank = (voice: SpeechVoice): number => {
    if (!language) return 0;
    if (!speaks(voice, language)) return 2;
    return own === undefined || languageOfTag(own) !== language || voice.languages.includes(own) ? 0 : 1;
  };
  return voices
    .filter((voice) => {
      if (language && !voice.isForAll && !speaks(voice, language)) return false;
      const about = [voice.name, voice.voice, voice.about, ...voice.languages.map(speechLanguageName)].join(' ').toLowerCase();
      return words.every((word) => about.includes(word));
    })
    .sort((a, b) => rank(a) - rank(b));
}

/** One that isn't among those a service has told of. It may have it all the same. */
export const unlistedVoice = (voice: string): SpeechVoice => ({ voice, name: voice, languages: [], about: 'not on its list' });

/** How a chosen voice is named where only its service and the name the service has for it are known. */
export const chosenVoiceName = ({ service, voice }: ChosenVoice, voices: readonly SpeechVoice[] | undefined, services?: readonly SpeechService[]): string =>
  `${voices?.find((one) => one.voice === voice)?.name ?? voice} of ${speechServiceName(service, services)}`;

/** The same sentence in the person's language, for hearing whatever would read it. */
export function ownSample(ofPerson: string): { readonly text: string; readonly language: string } {
  const { text, language } = voiceSample('', { ...unlistedVoice(''), isForAll: true }, '', ofPerson);
  return { text, language };
}

/** What `voice.synthesize` is told for a preview. It says it in the language looked for, else in the person's, when the voice speaks that. */
export function voiceSample(service: string, voice: SpeechVoice, language: string, ofPerson: string): {
  readonly provider: string;
  readonly voice: string;
  readonly text: string;
  readonly language: string;
} {
  const own = languageOfTag(speechLanguage(ofPerson) ?? 'en-US');
  const wanted = [language, own].find((one) => one && (voice.isForAll || speaks(voice, one)));
  const tag = voice.languages.find((one) => !wanted || languageOfTag(one) === wanted) ?? speechLanguage(wanted) ?? 'en-US';
  const text = tag === 'zh-TW' || tag === 'zh-HK' ? '你好！這就是我的聲音。' : SAMPLES[languageOfTag(tag)];
  return { provider: service, voice: voice.voice, text: text ?? SAMPLES['en']!, language: text ? tag : 'en-US' };
}

const SAMPLES: Readonly<Record<string, string>> = {
  en: 'Hello! This is what my voice sounds like.',
  af: 'Hallo! So klink my stem.',
  am: 'ሰላም! ድምፄ ይህን ይመስላል።',
  ar: 'مرحبًا! هكذا يبدو صوتي.',
  az: 'Salam! Mənim səsim belədir.',
  bg: 'Здравей! Така звучи гласът ми.',
  bn: 'নমস্কার! আমার গলা এরকম শোনায়।',
  bs: 'Zdravo! Ovako zvuči moj glas.',
  ca: 'Hola! Així sona la meva veu.',
  cs: 'Ahoj! Takhle zní můj hlas.',
  cy: "Helo! Fel hyn mae fy llais i'n swnio.",
  da: 'Hej! Sådan lyder min stemme.',
  de: 'Hallo! So klingt meine Stimme.',
  el: 'Γεια σου! Έτσι ακούγεται η φωνή μου.',
  es: '¡Hola! Así suena mi voz.',
  et: 'Tere! Selline on minu hääl.',
  eu: 'Kaixo! Horrelakoa da nire ahotsa.',
  fa: 'سلام! صدای من این‌طور است.',
  fi: 'Hei! Tältä ääneni kuulostaa.',
  fil: 'Kumusta! Ganito ang boses ko.',
  fr: 'Bonjour ! Voici comment sonne ma voix.',
  ga: 'Dia duit! Seo é mo ghuth.',
  gl: 'Ola! Así soa a miña voz.',
  gu: 'નમસ્તે! મારો અવાજ આવો છે.',
  he: 'שלום! ככה נשמע הקול שלי.',
  hi: 'नमस्ते! मेरी आवाज़ ऐसी है।',
  hr: 'Bok! Ovako zvuči moj glas.',
  hu: 'Szia! Így szól a hangom.',
  hy: 'Բարև։ Այսպիսին է իմ ձայնը։',
  id: 'Halo! Beginilah suara saya.',
  is: 'Halló! Svona hljómar röddin mín.',
  it: 'Ciao! Questa è la mia voce.',
  ja: 'こんにちは。私の声はこんな感じです。',
  jv: 'Halo! Kaya ngene swaraku.',
  ka: 'გამარჯობა! ასეთია ჩემი ხმა.',
  kk: 'Сәлем! Менің дауысым осындай.',
  km: 'សួស្តី! នេះជាសំឡេងរបស់ខ្ញុំ។',
  kn: 'ನಮಸ್ಕಾರ! ನನ್ನ ಧ್ವನಿ ಹೀಗಿದೆ.',
  ko: '안녕하세요! 제 목소리는 이렇습니다.',
  lo: 'ສະບາຍດີ! ນີ້ແມ່ນສຽງຂອງຂ້ອຍ.',
  lt: 'Labas! Taip skamba mano balsas.',
  lv: 'Sveiki! Šādi skan mana balss.',
  mk: 'Здраво! Вака звучи мојот глас.',
  ml: 'നമസ്കാരം! എന്റെ ശബ്ദം ഇങ്ങനെയാണ്.',
  mn: 'Сайн уу! Миний хоолой ийм байна.',
  mr: 'नमस्कार! माझा आवाज असा आहे.',
  ms: 'Helo! Beginilah suara saya.',
  my: 'မင်္ဂလာပါ။ ဒါက ကျွန်ုပ်ရဲ့ အသံပါ။',
  nb: 'Hei! Slik høres stemmen min ut.',
  ne: 'नमस्ते! मेरो आवाज यस्तो छ।',
  nl: 'Hallo! Zo klinkt mijn stem.',
  pa: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ! ਮੇਰੀ ਆਵਾਜ਼ ਇਹੋ ਜਿਹੀ ਹੈ।',
  pl: 'Cześć! Tak brzmi mój głos.',
  pt: 'Olá! É assim que soa a minha voz.',
  ro: 'Salut! Așa sună vocea mea.',
  ru: 'Привет! Вот так звучит мой голос.',
  si: 'ආයුබෝවන්! මගේ හඬ මෙහෙමයි.',
  sk: 'Ahoj! Takto znie môj hlas.',
  sl: 'Živijo! Tako zveni moj glas.',
  sq: 'Përshëndetje! Kështu tingëllon zëri im.',
  sr: 'Здраво! Овако звучи мој глас.',
  su: 'Halo! Kieu sora kuring.',
  sv: 'Hej! Så här låter min röst.',
  sw: 'Habari! Hivi ndivyo sauti yangu inavyosikika.',
  ta: 'வணக்கம்! என் குரல் இப்படித்தான் இருக்கும்.',
  te: 'నమస్కారం! నా గొంతు ఇలా ఉంటుంది.',
  th: 'สวัสดี! เสียงของฉันเป็นแบบนี้',
  tr: 'Merhaba! Benim sesim böyle.',
  uk: 'Привіт! Ось так звучить мій голос.',
  ur: 'السلام علیکم! میری آواز ایسی ہے۔',
  uz: 'Salom! Mening ovozim shunday.',
  vi: 'Xin chào! Giọng của tôi nghe như thế này.',
  zh: '你好！这就是我的声音。',
  zu: 'Sawubona! Lizwakala kanje izwi lami.',
};
