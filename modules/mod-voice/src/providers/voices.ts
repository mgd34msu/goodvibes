import { speechLanguage } from '@goodvibes/contracts';
import { isLatinLanguage, textLanguage } from '../text-language.ts';

/**
 * The voice a speech service uses when none is chosen: one for the language of the text. When the text doesn't tell its
 * language ("OK"), it is one for the language of the person.
 */

/** The languages Google Cloud has voices for (cloud.google.com/text-to-speech/docs/list-voices-and-types). It picks the voice itself. */
const GOOGLE_VOICE_LANGUAGES: readonly string[] = (
  'af-ZA ar-XA bg-BG bn-IN ca-ES cmn-CN cmn-TW cs-CZ da-DK de-DE el-GR en-US en-AU en-GB en-IN es-ES es-US et-EE eu-ES fi-FI fil-PH fr-FR '
  + 'fr-CA gl-ES gu-IN he-IL hi-IN hr-HR hu-HU id-ID is-IS it-IT ja-JP kn-IN ko-KR lt-LT lv-LV ml-IN mr-IN ms-MY nb-NO nl-NL nl-BE pa-IN '
  + 'pl-PL pt-BR pt-PT ro-RO ru-RU sk-SK sl-SI sr-RS sv-SE ta-IN te-IN th-TH tr-TR uk-UA ur-IN vi-VN yue-HK'
).split(' ');

/** Languages under another name there, and Bosnian, which a Croatian voice reads. */
const GOOGLE_NAMES: Readonly<Record<string, string>> = { 'zh-CN': 'cmn-CN', 'zh-TW': 'cmn-TW', 'zh-HK': 'yue-HK', 'bs-BA': 'hr-HR' };

/** A voice of Azure for each language it has (learn.microsoft.com/azure/ai-services/speech-service/language-support). */
const AZURE_VOICES: readonly string[] = (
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
  + 'zu-ZA-ThandoNeural'
).split(' ');

function languageOf(tag: string): string {
  return tag.split('-', 1)[0]!;
}

/** The entry for a language: that of its country, else the first one of the language. */
function forLanguage(entries: readonly string[], tag: string): string | undefined {
  return entries.find((entry) => entry === tag || entry.startsWith(`${tag}-`)) ?? entries.find((entry) => entry.startsWith(`${languageOf(tag)}-`));
}

/** So long a sentence tells its language by itself, whatever stands around it. */
const TELLING_CHARS = 60;

/**
 * The language to speak a piece of a message in, with a country ("de-AT"). `message` is what is spoken up to the end of
 * the piece, so that the voice doesn't change with every short sentence. `ofPerson` are the languages the person uses,
 * first the chosen one: they give the country, and the language when the text doesn't tell.
 */
export function spokenLanguage(text: string, message: string, ofPerson: readonly string[]): string {
  const used = ofPerson.map(languageOf);
  // What `spokenText` puts in place of code says nothing about the message
  const read = (part: string, known: readonly string[]): string | undefined => textLanguage(part.replace(/\((?:code|key) omitted\)/g, ' '), known);
  const ofMessage = read(message, used);
  const ofText = message === text ? ofMessage : read(text, ofMessage ? [ofMessage, ...used] : used);
  const isTelling = ofText !== undefined && (text.length >= TELLING_CHARS || !isLatinLanguage(ofText));
  const language = isTelling ? ofText : ofMessage ?? ofText;
  if (!language) return ofPerson[0] ?? 'en-US';
  return ofPerson.find((tag) => languageOf(tag) === language) ?? speechLanguage(language) ?? 'en-US';
}

export function googleVoiceLanguage(tag: string): string {
  return GOOGLE_NAMES[tag] ?? forLanguage(GOOGLE_VOICE_LANGUAGES, tag) ?? 'en-US';
}

export function azureVoice(tag: string): string {
  return forLanguage(AZURE_VOICES, tag) ?? 'en-US-JennyNeural';
}
