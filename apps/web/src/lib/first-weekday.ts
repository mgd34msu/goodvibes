/** The day that calendars begin their week with where the person lives, as `Date` numbers it: 0 is Sunday. */
import { deviceTimeZone } from '@goodvibes/client-runtime';

const MONDAY = 1;
/** The countries in which it is another day. Firefox can't be asked for it. */
const OTHER_DAYS: ReadonlyArray<readonly [day: number, countries: string]> = [
  [0, 'AG AS BD BR BS BT BW BZ CA CO DM DO ET GT GU HK HN ID IL IN IS JM JP KE KH KR LA MH MM MO MT MX MZ NI NP PA PE PH PK PR PT PY SA SG SV TH TT TW UM US VE VI WS YE ZA ZW'],
  [5, 'MV'],
  [6, 'AF BH DJ DZ EG IQ IR JO KW LY OM QA SD SY'],
];

const dayWhere = (isIt: (country: string) => boolean): number =>
  OTHER_DAYS.find(([, countries]) => countries.split(' ').some(isIt))?.[0] ?? MONDAY;

/** Undefined in Firefox, which doesn't know them. */
function timeZonesOf(country: string): readonly string[] | undefined {
  const place: Intl.Locale & { readonly getTimeZones?: () => readonly string[] | undefined } = new Intl.Locale(`und-${country}`);
  return place.getTimeZones?.();
}

function find(): number {
  const [, named] = /^[a-z]{2,3}(?:-[a-z]{4})?-([a-z]{2})(?![a-z\d])/i.exec(navigator.language) ?? [];
  if (named) return dayWhere((country) => country === named.toUpperCase());
  // Arabic or the Spanish of Latin America is the language of many countries, and the clock tells which one it is
  const zone = deviceTimeZone();
  if (/^(?!Etc\/).+\//.test(zone) && timeZonesOf('US')) return dayWhere((country) => timeZonesOf(country)?.includes(zone) ?? false);
  const { region } = new Intl.Locale(new Intl.DateTimeFormat().resolvedOptions().locale).maximize();
  return dayWhere((country) => country === region);
}

let found: number | undefined;
export const firstWeekday = (): number => (found ??= find());
