/**
 * The language somebody speaks to GoodVibes in: the one chosen in the voice settings, else the one of the browser or the
 * computer. Apart from the schemas, so the web app does not load those when it starts.
 */

/** Holds the chosen language, or nothing for the one of the browser or the computer. */
export const SPEECH_LANGUAGE_SETTING = 'voice.language';

/** What Google and Azure both understand. The first of a language stands for it when the country is another one. */
const SPEECH_LANGUAGES: readonly string[] = (
  'af-ZA am-ET ar-EG ar-AE ar-BH ar-DZ ar-IQ ar-JO ar-KW ar-LB ar-MA ar-OM ar-QA ar-SA ar-TN ar-YE az-AZ bg-BG bn-IN bs-BA ca-ES '
  + 'cs-CZ da-DK de-DE de-AT de-CH el-GR en-US en-AU en-CA en-GB en-GH en-HK en-IE en-IN en-KE en-NG en-NZ en-PH en-SG en-TZ '
  + 'en-ZA es-ES es-AR es-BO es-CL es-CO es-CR es-DO es-EC es-GT es-HN es-MX es-NI es-PA es-PE es-PR es-PY es-SV es-US es-UY '
  + 'es-VE et-EE eu-ES fa-IR fi-FI fil-PH fr-FR fr-BE fr-CA fr-CH gl-ES gu-IN he-IL hi-IN hr-HR hu-HU hy-AM id-ID is-IS it-IT '
  + 'it-CH ja-JP jv-ID ka-GE kk-KZ km-KH kn-IN ko-KR lo-LA lt-LT lv-LV mk-MK ml-IN mn-MN mr-IN ms-MY my-MM nb-NO ne-NP nl-NL '
  + 'nl-BE pa-IN pl-PL pt-BR pt-PT ro-RO ru-RU si-LK sk-SK sl-SI sq-AL sr-RS su-ID sv-SE sw-TZ sw-KE ta-IN te-IN th-TH tr-TR '
  + 'uk-UA ur-IN uz-UZ vi-VN xh-ZA zh-CN zh-HK zh-TW zu-ZA'
).split(' ');

const SAME_LANGUAGE: Readonly<Record<string, string>> = { no: 'nb', nn: 'nb', tl: 'fil', cmn: 'zh' };

function chineseOf(locale: Intl.Locale): string {
  const { script, region } = locale.maximize();
  if (locale.language === 'yue') return 'zh-HK';
  if (script === 'Hans') return 'zh-CN';
  return region === 'HK' || region === 'MO' ? 'zh-HK' : 'zh-TW';
}

/** The language behind a name such as "de", "de-AT" or "de_DE.UTF-8", as speech recognition wants it: with a country. */
export function speechLanguage(raw: unknown): string | undefined {
  const name = typeof raw === 'string' ? raw.trim().split(/[.@:]/, 1)[0]!.replaceAll('_', '-') : '';
  if (!name || name === 'C' || name === 'POSIX') return undefined;
  let locale: Intl.Locale;
  try {
    locale = new Intl.Locale(Intl.getCanonicalLocales(name)[0]!);
  } catch {
    return undefined;
  }
  const language = SAME_LANGUAGE[locale.language] ?? locale.language;
  if (language === 'zh' || language === 'yue') return chineseOf(locale);
  if (language === 'es' && locale.region === '419') return 'es-MX';
  const known = SPEECH_LANGUAGES.filter((tag) => tag.startsWith(`${language}-`));
  const own = `${language}-${locale.region ?? ''}`;
  if (known.length > 0) return known.includes(own) ? own : known[0];
  const { region } = locale.maximize();
  return region ? `${language}-${region}` : undefined;
}

export interface SpeechLanguageChoice {
  readonly tag: string;
  readonly name: string;
}

let choices: readonly SpeechLanguageChoice[] | undefined;

/** Every language to choose from, by name: "Polish", or "German (Austria)" where there is more than one. */
export function speechLanguageChoices(): readonly SpeechLanguageChoice[] {
  if (choices) return choices;
  const names = new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'standard' });
  const isOnlyOne = (language: string): boolean => SPEECH_LANGUAGES.filter((tag) => tag.startsWith(`${language}-`)).length === 1;
  choices = SPEECH_LANGUAGES.map((tag) => {
    const language = tag.split('-', 1)[0]!;
    return { tag, name: names.of(isOnlyOne(language) ? language : tag) ?? tag };
  }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return choices;
}

export function speechLanguageName(tag: string): string {
  return speechLanguageChoices().find((choice) => choice.tag === tag)?.name ?? tag;
}
