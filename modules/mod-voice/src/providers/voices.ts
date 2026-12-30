import { speechLanguage } from '@goodvibes/contracts';
import { languageName, voiceForLanguage } from '@goodvibes/contracts/text-language';

/**
 * What a speech service is asked for when no voice is chosen: a voice for the language of the text. When the text doesn't
 * tell its language ("OK"), it is one for the language of the person.
 */

export type SpeechService = 'elevenlabs' | 'google' | 'azure' | 'openai';

export interface ServiceVoice {
  /** Without a name the service picks one, or speaks every language with the same one. */
  readonly name?: string | undefined;
  readonly languageCode?: string | undefined;
  readonly model?: string | undefined;
}

/** Nothing that may read a text has a voice for its language: `service`, or else none of those that are set up. */
export class NoVoiceError extends Error {
  /** By its name: "Persian". */
  readonly language: string;

  constructor(tag: string, service?: string) {
    const language = languageName(tag);
    super(service ? `${service} has no voice for ${language}` : `No speech service that is set up has a voice for ${language}`);
    this.language = language;
    this.name = 'NoVoiceError';
  }
}

/** Without a service the browser speaks and listens by itself where it can, so this isn't a fault of anything. */
export class NoSpeechServiceError extends Error {
  constructor(task: 'reading aloud' | 'dictation') {
    super(`No service for ${task} is set up`);
    this.name = 'NoSpeechServiceError';
  }
}

type Tagged = readonly (readonly [string, string])[];
const tagged = (entries: string, tagOf: (entry: string) => string): Tagged => entries.split(' ').map((entry) => [entry, tagOf(entry)] as const);
const find = (entries: Tagged, tag: string): string | undefined => voiceForLanguage(entries, ([, of]) => of, tag)?.[0];

/** The languages Google Cloud has voices for (docs.cloud.google.com/text-to-speech/docs/list-voices-and-types). It picks the voice itself. */
const GOOGLE_LANGUAGES = tagged(
  'af-ZA ar-XA bg-BG bn-IN ca-ES cmn-CN cmn-TW cs-CZ da-DK de-DE el-GR en-US en-AU en-GB en-IN es-ES es-US et-EE eu-ES fi-FI fil-PH fr-FR '
  + 'fr-CA gl-ES gu-IN he-IL hi-IN hr-HR hu-HU id-ID is-IS it-IT ja-JP kn-IN ko-KR lt-LT lv-LV ml-IN mr-IN ms-MY nb-NO nl-NL nl-BE pa-IN '
  + 'pl-PL pt-BR pt-PT ro-RO ru-RU sk-SK sl-SI sr-RS sv-SE sw-KE ta-IN te-IN th-TH tr-TR uk-UA ur-IN vi-VN yue-HK',
  (code) => speechLanguage(code) ?? code,
);

/** These have only the newest kind of voice there, which wants to be named. */
const GOOGLE_NAMED = new Set(['hr-HR', 'sl-SI', 'sw-KE']);

/** The voices of Gemini read these as well (aistudio.google.com/docs/speech-generation), and Google Cloud doesn't. */
const GEMINI_LANGUAGES = tagged('am hy az my ka kk km lo mk mn ne fa si sq uz', (code) => code);
export const GEMINI_SPEECH_MODEL = 'gemini-3.8-flash-tts';

/** A voice of Azure for each language it has (learn.microsoft.com/azure/ai-services/speech-service/language-support). */
const AZURE_VOICES = tagged(
  'af-ZA-AdriNeural am-ET-MekdesNeural ar-EG-SalmaNeural ar-AE-FatimaNeural ar-BH-LailaNeural ar-DZ-AminaNeural ar-IQ-RanaNeural ar-JO-SanaNeural '
  + 'ar-KW-NouraNeural ar-LB-LaylaNeural ar-MA-MounaNeural ar-OM-AyshaNeural ar-QA-AmalNeural ar-SA-ZariyahNeural ar-TN-ReemNeural ar-YE-MaryamNeural '
  + 'az-AZ-BanuNeural bg-BG-KalinaNeural bn-IN-TanishaaNeural bs-BA-VesnaNeural ca-ES-JoanaNeural cs-CZ-VlastaNeural da-DK-ChristelNeural '
  + 'de-DE-KatjaNeural de-AT-IngridNeural de-CH-LeniNeural el-GR-AthinaNeural en-US-JennyNeural en-AU-NatashaNeural en-CA-ClaraNeural en-GB-SoniaNeural '
  + 'en-HK-YanNeural en-IE-EmilyNeural en-IN-NeerjaNeural en-KE-AsiliaNeural en-NG-EzinneNeural en-NZ-MollyNeural en-PH-RosaNeural en-SG-LunaNeural '
  + 'en-TZ-ImaniNeural en-ZA-LeahNeural es-ES-ElviraNeural es-AR-ElenaNeural es-BO-SofiaNeural es-CL-CatalinaNeural es-CO-SalomeNeural es-CR-MariaNeural '
  + 'es-DO-RamonaNeural es-EC-AndreaNeural es-GT-MartaNeural es-HN-KarlaNeural es-MX-DaliaNeural es-NI-YolandaNeural es-PA-MargaritaNeural '
  + 'es-PE-CamilaNeural es-PR-KarinaNeural es-PY-TaniaNeural es-SV-LorenaNeural es-US-PalomaNeural es-UY-ValentinaNeural es-VE-PaolaNeural '
  + 'et-EE-AnuNeural eu-ES-AinhoaNeural fa-IR-DilaraNeural fi-FI-SelmaNeural fil-PH-BlessicaNeural fr-FR-DeniseNeural fr-BE-CharlineNeural '
  + 'fr-CA-SylvieNeural fr-CH-ArianeNeural gl-ES-SabelaNeural gu-IN-DhwaniNeural he-IL-HilaNeural hi-IN-SwaraNeural hr-HR-GabrijelaNeural '
  + 'hu-HU-NoemiNeural hy-AM-AnahitNeural id-ID-GadisNeural is-IS-GudrunNeural it-IT-ElsaNeural ja-JP-NanamiNeural jv-ID-SitiNeural ka-GE-EkaNeural '
  + 'kk-KZ-AigulNeural km-KH-SreymomNeural kn-IN-SapnaNeural ko-KR-SunHiNeural lo-LA-KeomanyNeural lt-LT-OnaNeural lv-LV-EveritaNeural mk-MK-MarijaNeural '
  + 'ml-IN-SobhanaNeural mn-MN-YesuiNeural mr-IN-AarohiNeural ms-MY-YasminNeural my-MM-NilarNeural nb-NO-PernilleNeural ne-NP-HemkalaNeural '
  + 'nl-NL-FennaNeural nl-BE-DenaNeural pa-IN-VaaniNeural pl-PL-AgnieszkaNeural pt-BR-FranciscaNeural pt-PT-RaquelNeural ro-RO-AlinaNeural '
  + 'ru-RU-SvetlanaNeural si-LK-ThiliniNeural sk-SK-ViktoriaNeural sl-SI-PetraNeural sq-AL-AnilaNeural sr-RS-SophieNeural su-ID-TutiNeural '
  + 'sv-SE-SofieNeural sw-TZ-RehemaNeural sw-KE-ZuriNeural ta-IN-PallaviNeural te-IN-ShrutiNeural th-TH-PremwadeeNeural tr-TR-EmelNeural '
  + 'uk-UA-PolinaNeural ur-IN-GulNeural uz-UZ-MadinaNeural vi-VN-HoaiMyNeural zh-CN-XiaoxiaoNeural zh-HK-HiuMaanNeural zh-TW-HsiaoChenNeural '
  + 'zu-ZA-ThandoNeural',
  (voice) => voice.split('-', 2).join('-'),
);

/** Models of ElevenLabs with the languages they read (elevenlabs.io/docs/overview/models), the quickest first. */
const ELEVENLABS_MODELS: readonly (readonly [string, Tagged])[] = [
  ['eleven_flash_v2_5', tagged('ar bg cs da de el en es fi fil fr hi hr hu id it ja ko ms nb nl pl pt ro ru sk sv ta tr uk vi zh', (code) => code)],
  ['eleven_v4', tagged('af am az bn bs ca et eu fa gl gu he hy is jv ka kk km kn lo lt lv mk ml mn mr my ne pa si sl sr su sw te th ur uz zu', (code) => code)],
];

/**
 * The models to choose from where a service has several, looked up on 2026-12-29: developers.openai.com/api/docs/guides/speech-to-text
 * (the older ones are switched off on February 26, 2027), developers.deepgram.com/docs/models-languages-overview,
 * elevenlabs.io/docs/overview/models.
 */
export const MODELS_TO_CHOOSE = {
  writing: { openai: ['gpt-transcribe'], deepgram: ['nova-3', 'nova-2'] },
  speaking: {
    elevenlabs: [
      'eleven_flash_v2_5', 'eleven_v4_turbo', 'eleven_v4', 'eleven_v3_conversational', 'eleven_v3', 'eleven_multilingual_v2', 'eleven_flash_v2',
    ],
  },
} as const;

/** What the voices of OpenAI read (developers.openai.com/api/docs/guides/text-to-speech). */
const OPENAI_LANGUAGES = tagged(
  'af ar az bg bs ca cs da de el en es et fa fi fil fr gl he hi hr hu hy id is it ja kk kn ko lt lv mk mr ms nb ne nl pl pt ro ru sk sl sr sv sw '
  + 'ta th tr uk ur vi zh',
  (code) => code,
);

/** What to ask a service for so that it reads a language, or nothing when it has no voice for it. */
export function serviceVoice(service: SpeechService, language: string): ServiceVoice | undefined {
  switch (service) {
    case 'google': {
      const languageCode = find(GOOGLE_LANGUAGES, language);
      if (languageCode) return GOOGLE_NAMED.has(languageCode) ? { languageCode, name: `${languageCode}-Chirp3-HD-Kore` } : { languageCode };
      return find(GEMINI_LANGUAGES, language) ? { model: GEMINI_SPEECH_MODEL } : undefined;
    }
    case 'azure': {
      const name = find(AZURE_VOICES, language);
      return name ? { name } : undefined;
    }
    case 'elevenlabs': {
      const model = ELEVENLABS_MODELS.find(([, languages]) => find(languages, language))?.[0];
      return model ? { model } : undefined;
    }
    case 'openai':
      return find(OPENAI_LANGUAGES, language) ? {} : undefined;
  }
}
