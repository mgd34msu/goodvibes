/** Tells a postal address in a text by its form, without a decision model. */

const HOUSE_NUMBER = String.raw`(?<!\d[.,:])\b\d{1,6}[A-Ha-h]?(?:[-/]\d{1,4}[A-Ha-h]?)?,?`;
/** Words of ordinary sentences. In small letters they are no part of the name of a street. */
const ORDINARY_WORDS = [
  'an?|the|this|that|these|those|my|your|our|his|her|its|their|i|we|you|he|she|it|they',
  'and|or|but|if|than|as|so|not|no|when|while|who|which|where|is|are|was|were|be|been|have|has|had|do|does|did|live|lives|lived',
  'in|on|at|to|of|for|from|by|with|without|into|onto|off|out|over|under|up|down|along|across|near|around|through|towards?|about|per|since|until',
  'each|every|any|all|some|one|other|another|both|more|most|same|only',
  '[ap]m|times?|minutes?|mins?|hours?|hrs?|days?|nights?|weeks?|months?|years?|blocks?|lanes?|people',
  'km|kilomet(?:er|re)s?|m|met(?:er|re)s?|mi|miles?|feet|ft|percent|dollars?|euros?',
].join('|');
const TYPED_NAME = String.raw`\s+(?!(?:${ORDINARY_WORDS})\b)(?:[\p{L}\d'’-]{1,40}|\p{L}{1,3}\.)(?=\s)`;
const STREET = 'st|street|ave|avenue|rd|road|blvd|boulevard|ln|lane|pkwy|parkway|hwy|highway|terrace';
/** What a street can be called, too, but what is also said of other things: "a place", "the way", "to drive". */
const PLACE = 'dr|drive|ct|court|cir|circle|pl|place|way';
const inAnyCase = (words: string): string => words.split('|').map((word) => `[${word[0]!.toUpperCase()}${word[0]}]${word.slice(1)}|${word.toUpperCase()}`).join('|');
const inCapitals = (words: string): string => words.split('|').map((word) => `${word[0]!.toUpperCase()}${word.slice(1)}|${word.toUpperCase()}`).join('|');
const CAPITAL_NAME = String.raw`(?:\p{Lu}\p{L}{0,2}\.|\p{Lu}[\p{L}'’-]*|\d{1,3}(?:st|nd|rd|th|ST|ND|RD|TH))`;
/** After the number of a house no noun follows, as it does in "via Amtrak 5 days a week". */
const NO_NOUN = String.raw`(?!\s+(?!(?:in|near|and|is)\b)\p{Ll})`;

const ADDRESSES: readonly RegExp[] = [
  // 742 Evergreen Terrace, 12 St. James's Place, 15 West 42nd Street
  new RegExp(
    String.raw`${HOUSE_NUMBER}\s+(?![AP]M\b)${CAPITAL_NAME}(?:\s+(?:${CAPITAL_NAME}|of|the|de|la|le|van|von)){0,5}\s+(?:${inAnyCase(STREET)}|${inCapitals(PLACE)})\b`,
    'u',
  ),
  // All in small letters: 12 oak street, and with words that say where it is: at 5 maple drive
  new RegExp(String.raw`${HOUSE_NUMBER}(?:${TYPED_NAME}){1,4}\s+(?:${STREET})\b(?=\s*(?:$|[^\p{L}\s]|(?:in|near|at|on|and|but|is|apt|apartment|unit|suite|floor)\b))`, 'iu'),
  new RegExp(String.raw`${HOUSE_NUMBER}(?:${TYPED_NAME}){1,3}\s+(?:dr|drive|ct|court|cir|circle|pl)\b(?=\s*(?:$|[,;\n]))`, 'iu'),
  new RegExp(String.raw`(?:\b(?:at|address(?:\s+is)?|to)|:)\s*${HOUSE_NUMBER}(?:${TYPED_NAME}){1,3}\s+(?:${STREET}|${PLACE})\b`, 'iu'),
  /\b(?:P\.?\s*O\.?\s*Box|Postfach|Bo[îi]te\s+Postale|Apartado\s+Postal)\s+\d{1,12}\b/i,
  // 12 rue de Rivoli, calle Mayor 5
  /\b\d{1,5}[A-Ha-h]?[,\s]+(?:rue|avenue|boulevard|calle|carrer|viale|piazza|corso|avenida|rua)\s+[A-Za-zÀ-ÿ0-9.'-]{2,40}\b/i,
  /\b(?:rue|calle|carrer|viale|piazza|corso|avenida|travessa|rua|ul\.|ulica)\s+(?:de(?:l|la|s)?\s+|du\s+|d['’])?[A-Za-zÀ-ÿ0-9.'-]{2,40}(?:\s+[A-Za-zÀ-ÿ0-9.'-]{1,30}){0,4}[,\s]+\d{1,5}[A-Za-z]?\b/i,
  // These are English words as well, so the name has a capital: via Roma 12, avenue Foch 5
  new RegExp(
    String.raw`\b(?:[Vv]ia|[Aa]venue|[Bb]oulevard)\s+(?:(?:de(?:l|lla|i|gli|lle|s)?|du|la)\s+|d['’])*(?:\p{Lu}[\p{L}.'’-]*|\d{1,2}\s+\p{Lu}[\p{L}'’-]*)(?:\s+(?:\p{Lu}[\p{L}.'’-]*|de|di|da|du|des|la|e)){0,4}[,\s]+\d{1,5}[A-Za-z]?\b${NO_NOUN}`,
    'u',
  ),
  // Hauptstraße 5, Storgate 5
  /\b[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{2,40}(?:stra(?:ß|ss)e|gasse|platz|weg|allee|straat|laan|gatan|gränd|veien|dori|chome)\s+\d{1,5}[A-Za-z]?\b/i,
  new RegExp(String.raw`\b\p{Lu}[\p{L}'-]{2,40}gate\s+\d{1,5}[A-Za-z]?\b${NO_NOUN}`, 'u'),
  // Postcodes of the United Kingdom and of Canada
  /\b(?:[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?)\s+\d[ABD-HJLNP-UW-Z]{2}\b/,
  /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\s+\d[ABCEGHJ-NPRSTV-Z]\d\b/,
];

export function isPostalAddressText(text: string): boolean {
  return ADDRESSES.some((address) => address.test(text));
}
