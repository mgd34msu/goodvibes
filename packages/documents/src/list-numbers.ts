/** The numbers of lists in the ways Word and PowerPoint write them, by the names that ECMA-376 gives these (17.18.59). */

const signsOf = (first: number, last: number): readonly string[] => Array.from({ length: last - first + 1 }, (_, i) => String.fromCodePoint(first + i));
const lettersOf = (...codes: readonly number[]): readonly string[] => codes.map((code) => String.fromCodePoint(code));

const KATAKANA = [...'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン'];
const HALF_KATAKANA = [...signsOf(0xff71, 0xff9c), 'ｦ', 'ﾝ'];
const IROHA = [...'イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセスン'];
const STEMS = [...'甲乙丙丁戊己庚辛壬癸'];
const BRANCHES = [...'子丑寅卯辰巳午未申酉戌亥'];
const HEBREW = [...signsOf(0x5d0, 0x5d9), ...lettersOf(0x5db, 0x5dc, 0x5de, 0x5e0, 0x5e1, 0x5e2, 0x5e4), ...signsOf(0x5e6, 0x5ea)];

/** Behind the last one they come twice each, then three times: `z`, `aa`, `bb`. */
const LETTERS: ReadonlyMap<string, readonly string[]> = new Map([
  ['lowerLetter', signsOf(0x61, 0x7a)],
  ['upperLetter', signsOf(0x41, 0x5a)],
  ['lowerGreek', [...'αβγδεζηθικλμνξοπρστυφχψω']],
  ['upperGreek', [...'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ']],
  ['russianLower', [...'абвгдежзиклмнопрстуфхцчшщыэюя']],
  ['russianUpper', [...'АБВГДЕЖЗИКЛМНОПРСТУФХЦЧШЩЫЭЮЯ']],
  ['arabicAlpha', [...lettersOf(0x623, 0x628), ...signsOf(0x62a, 0x63a), ...signsOf(0x641, 0x648), '\u064a']],
  ['arabicAbjad', lettersOf(
    0x623, 0x628, 0x62c, 0x62f, 0x647, 0x648, 0x632, 0x62d, 0x637, 0x64a, 0x643, 0x644, 0x645, 0x646,
    0x633, 0x639, 0x641, 0x635, 0x642, 0x631, 0x634, 0x62a, 0x62b, 0x62e, 0x630, 0x636, 0x638, 0x63a,
  )],
  ['thaiLetters', [...lettersOf(0xe01, 0xe02, 0xe04), ...signsOf(0xe07, 0xe23), '\u0e25', ...signsOf(0xe27, 0xe2e)]],
  // The standard gives each of these two the letters of the other.
  ['hindiVowels', signsOf(0x915, 0x939)],
  ['hindiConsonants', [...signsOf(0x905, 0x914), '\u0905\u0902', '\u0905\u0903']],
  ['aiueo', HALF_KATAKANA],
  ['aiueoFullWidth', KATAKANA],
  ['ganada', [...'가나다라마바사아자차카타파하']],
  ['chosung', [...'ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ']],
  ['chicago', [...'*†‡§']],
]);

/** Behind the last one they begin again. */
const IN_ROUNDS: ReadonlyMap<string, readonly string[]> = new Map([
  // Two of them have no narrow form.
  ['iroha', IROHA.map((sign) => HALF_KATAKANA[KATAKANA.indexOf(sign)] ?? sign)],
  ['irohaFullWidth', IROHA],
  ['ideographZodiacTraditional', Array.from({ length: 60 }, (_, i) => `${STEMS[i % 10] ?? ''}${BRANCHES[i % 12] ?? ''}`)],
]);

/** Behind the last one come digits. */
const FEW: ReadonlyMap<string, readonly string[]> = new Map([
  ['decimalEnclosedCircle', signsOf(0x2460, 0x2473)],
  ['decimalEnclosedCircleChinese', signsOf(0x2460, 0x2473)],
  ['decimalEnclosedParen', signsOf(0x2474, 0x2487)],
  ['decimalEnclosedFullstop', signsOf(0x2488, 0x249b)],
  ['blackCircle', [...signsOf(0x2776, 0x277f), ...signsOf(0x24eb, 0x24f4)]],
  ['ideographEnclosedCircle', signsOf(0x3220, 0x3229)],
  ['ideographTraditional', STEMS],
  ['ideographZodiac', BRANCHES],
]);

/** Written like 10 and 11, with other digits. */
const DIGITS: ReadonlyMap<string, readonly string[]> = new Map([
  ['decimalFullWidth', signsOf(0xff10, 0xff19)],
  ['decimalFullWidth2', signsOf(0xff10, 0xff19)],
  ['hindiNumbers', signsOf(0x966, 0x96f)],
  ['thaiNumbers', signsOf(0xe50, 0xe59)],
  ['ideographDigital', [...'〇一二三四五六七八九']],
  ['japaneseDigitalTenThousand', [...'〇一二三四五六七八九']],
  ['taiwaneseDigital', [...'○一二三四五六七八九']],
  ['koreanDigital', [...'영일이삼사오육칠팔구']],
  ['koreanDigital2', [...'零一二三四五六七八九']],
]);

/** Numbers that say how many tens, hundreds and so on there are. */
interface Counting {
  readonly digits: readonly string[];
  /** For a thousand, a hundred and ten. */
  readonly powers: readonly string[];
  readonly tenThousand: string;
  /** Stands where a power is left out; none where nobody says that. */
  readonly zero: string;
  /** Before which powers a single one is said: always, never, or only not at the beginning of 10 to 19. */
  readonly one: 'always' | 'never' | 'but in 10';
}

const HAN = [...'零一二三四五六七八九'];
const COUNTED: ReadonlyMap<string, Counting> = new Map<string, Counting>([
  ['japaneseCounting', { digits: [...'〇一二三四五六七八九'], powers: [...'千百十'], tenThousand: '万', zero: '', one: 'never' }],
  ['japaneseLegal', { digits: [...'零壱弐参四伍六七八九'], powers: [...'阡百拾'], tenThousand: '萬', zero: '', one: 'always' }],
  ['koreanCounting', { digits: [...'영일이삼사오육칠팔구'], powers: [...'천백십'], tenThousand: '만', zero: '', one: 'never' }],
  ['chineseCountingThousand', { digits: HAN, powers: [...'千百十'], tenThousand: '万', zero: '零', one: 'but in 10' }],
  ['taiwaneseCountingThousand', { digits: HAN, powers: [...'千百十'], tenThousand: '萬', zero: '零', one: 'but in 10' }],
  ['chineseLegalSimplified', { digits: [...'零壹贰叁肆伍陆柒捌玖'], powers: [...'仟佰拾'], tenThousand: '万', zero: '零', one: 'always' }],
  ['ideographLegalTraditional', { digits: [...'零壹貳參肆伍陸柒捌玖'], powers: [...'仟佰拾'], tenThousand: '萬', zero: '零', one: 'always' }],
]);

function counted(number: number, how: Counting): string {
  const { digits, powers, tenThousand, zero, one } = how;
  if (number === 0) return digits[0] ?? '';
  const high = Math.floor(number / 10_000);
  let said = high === 0 ? '' : `${counted(high, how)}${tenThousand}`;
  let isGap = false;
  for (const [i, unit] of [1_000, 100, 10, 1].entries()) {
    const digit = Math.floor(number / unit) % 10;
    if (digit === 0) {
      isGap = said !== '';
      continue;
    }
    if (isGap) said += zero;
    isGap = false;
    const isSilent = digit === 1 && unit > 1 && (one === 'never' || (one === 'but in 10' && unit === 10 && said === ''));
    said += `${isSilent ? '' : digits[digit] ?? ''}${powers[i] ?? ''}`;
  }
  return said;
}

/** Up to 99 with a word for ten, further on digit by digit. */
function countedShort(number: number, digits: readonly string[]): string {
  if (number < 10 || number > 99) return inDigits(number, digits);
  const tens = Math.floor(number / 10);
  return `${tens === 1 ? '' : digits[tens] ?? ''}十${number % 10 === 0 ? '' : digits[number % 10] ?? ''}`;
}

const inDigits = (number: number, digits: readonly string[]): string => Array.from(String(number), (digit) => digits[Number(digit)] ?? '').join('');

const ROMAN: ReadonlyArray<readonly [number, string]> = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
];

function inRoman(number: number): string {
  let rest = number;
  let said = '';
  for (const [value, sign] of ROMAN) {
    said += sign.repeat(Math.floor(rest / value));
    rest %= value;
  }
  return said;
}

/** Numbers made of letters that stand for hundreds, tens and ones, but for 15 and 16, which would be a name of God. */
function inHebrew(number: number): string {
  const ones = lettersOf(...Array.from({ length: 9 }, (_, i) => 0x5d0 + i));
  const tens = lettersOf(0x5d9, 0x5db, 0x5dc, 0x5de, 0x5e0, 0x5e1, 0x5e2, 0x5e4, 0x5e6);
  const hundreds = lettersOf(0x5e7, 0x5e8, 0x5e9, 0x5ea, 0x5da, 0x5dd, 0x5df, 0x5e3, 0x5e5);
  const last = number % 100;
  const [ten, one] = last === 15 || last === 16 ? [ones[8], ones[last - 10]] : [tens[Math.floor(last / 10) - 1], ones[(last % 10) - 1]];
  return [ones[Math.floor(number / 1_000) - 1], hundreds[(Math.floor(number / 100) % 10) - 1], ten, one].join('');
}

const KOREAN_ONES = ['', '하나', '둘', '셋', '넷', '다섯', '여섯', '일곱', '여덟', '아홉'];
const KOREAN_TENS = ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔'];

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function inWords(number: number): string {
  if (number === 0) return 'zero';
  const under100 = (rest: number): string => ONES[rest] ?? [TENS[Math.floor(rest / 10)], ONES[rest % 10]].filter(Boolean).join('-');
  const under1000 = (rest: number): string => [rest >= 100 ? `${ONES[Math.floor(rest / 100)] ?? ''} hundred` : '', under100(rest % 100)].filter(Boolean).join(' ');
  return [number >= 1_000 ? `${under1000(Math.floor(number / 1_000))} thousand` : '', under1000(number % 1_000)].filter(Boolean).join(' ');
}

const ORDINALS: Readonly<Record<string, string>> = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
const inOrdinalWords = (number: number): string => inWords(number).replace(/[a-z]+$/, (last) => ORDINALS[last] ?? (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : `${last}th`));

function inOrdinal(number: number): string {
  const last = number % 100;
  return `${number}${last > 10 && last < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][last % 10] ?? 'th'}`;
}

const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

const THAI_ONES = ['ศูนย์', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
const THAI_POWERS = ['แสน', 'หมื่น', 'พัน', 'ร้อย', 'สิบ', ''];

function inThai(number: number): string {
  if (number === 0) return THAI_ONES[0] ?? '';
  return Array.from(String(number).padStart(6, '0'), (sign, i) => {
    const digit = Number(sign);
    if (digit === 0) return '';
    if (i === 4 && digit < 3) return `${digit === 1 ? '' : 'ยี่'}สิบ`;
    return `${i === 5 && digit === 1 && number > 10 ? 'เอ็ด' : THAI_ONES[digit] ?? ''}${THAI_POWERS[i] ?? ''}`;
  }).join('');
}

const VIETNAMESE_ONES = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];

function inVietnamese(number: number): string {
  if (number < 10) return VIETNAMESE_ONES[number] ?? '';
  const [tens, ones] = [Math.floor(number / 10), number % 10];
  const last = ones === 0 ? '' : ones === 1 && tens > 1 ? 'mốt' : ones === 5 ? 'lăm' : VIETNAMESE_ONES[ones] ?? '';
  return [tens === 1 ? 'mười' : `${VIETNAMESE_ONES[tens] ?? ''} mươi`, last].filter(Boolean).join(' ');
}

/** The other ways, each up to the largest number that it can say. */
const OTHERS: ReadonlyMap<string, readonly [most: number, say: (number: number) => string]> = new Map<string, readonly [number, (number: number) => string]>([
  ['lowerRoman', [32_767, inRoman]],
  ['upperRoman', [32_767, (number) => inRoman(number).toUpperCase()]],
  ['chineseCounting', [Infinity, (number) => countedShort(number, [...'〇一二三四五六七八九'])]],
  ['taiwaneseCounting', [Infinity, (number) => countedShort(number, [...'○一二三四五六七八九'])]],
  ['koreanLegal', [99, (number) => `${KOREAN_TENS[Math.floor(number / 10)] ?? ''}${KOREAN_ONES[number % 10] ?? ''}`]],
  ['hebrew1', [9_999, inHebrew]],
  // Each further round through the alphabet is one more Taw.
  ['hebrew2', [22 * 30, (number) => (number === 0 ? '' : `${HEBREW[(number - 1) % 22] ?? ''}${'\u05ea'.repeat(Math.ceil(number / 22) - 1)}`)]],
  ['hex', [Infinity, (number) => number.toString(16).toUpperCase()]],
  ['decimalZero', [Infinity, (number) => String(number).padStart(2, '0')]],
  ['numberInDash', [Infinity, (number) => `- ${number} -`]],
  ['ordinal', [Infinity, inOrdinal]],
  ['cardinalText', [999_999, (number) => capital(inWords(number))]],
  ['ordinalText', [999_999, (number) => capital(inOrdinalWords(number))]],
  ['dollarText', [999_999, (number) => `${capital(inWords(number))} and 00/100`]],
  ['thaiCounting', [999_999, inThai]],
  ['bahtText', [999_999, (number) => `${inThai(number)}บาทถ้วน`]],
  ['vietnameseCounting', [99, inVietnamese]],
]);

/** Ways that are words of a language, of which only the English ones are known here. */
const IN_ENGLISH: ReadonlySet<string> = new Set(['ordinal', 'cardinalText', 'ordinalText', 'dollarText']);

/** A letter stands there no more often. Nobody can count so many of them. */
const MOST_REPEATED = 30;

/** A number from 0 on in the way with this name; in digits where that isn't known, or can't say so large a number. */
export function listNumber(number: number, way: string, language = 'en'): string {
  const letters = LETTERS.get(way);
  if (letters) {
    const times = Math.ceil(number / letters.length);
    return times > MOST_REPEATED ? String(number) : (letters[(number - 1) % letters.length] ?? '').repeat(times);
  }
  const inRounds = IN_ROUNDS.get(way);
  if (inRounds) return inRounds[(number - 1) % inRounds.length] ?? '';
  const few = FEW.get(way);
  if (few) return few[number - 1] ?? String(number);
  const digits = DIGITS.get(way);
  if (digits) return inDigits(number, digits);
  const counting = COUNTED.get(way);
  if (counting) return number < 100_000_000 ? counted(number, counting) : String(number);
  const [most, say] = OTHERS.get(way) ?? [0, String];
  return number > most || (IN_ENGLISH.has(way) && !/^en\b/i.test(language)) ? String(number) : say(number);
}
