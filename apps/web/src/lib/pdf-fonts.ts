/** Which letters the codes in a PDF's text stand for, by the tables of its fonts. */
import { isList, PdfName, PdfReader, PdfRef, PdfString, PdfWord, type PdfDict, type PdfFile, type PdfValue } from './pdf-file.ts';

export interface PdfGlyph {
  /** `undefined` when the file does not say which letter this is. */
  readonly text: string | undefined;
  /** In thousandths of the font size. */
  readonly width: number;
  readonly isSpaceCode: boolean;
}

export interface PdfFont {
  readonly read: (bytes: string) => readonly PdfGlyph[];
  /** The widths are estimated, because the file leaves them out. */
  readonly isRough: boolean;
}

const MAX_LETTERS = 0x20000;

// --- Names of letters ------------------------------------------------------------------------------

const NAMED = new Map<string, string>([['space', ' '], ['nbspace', ' '], ['nonbreakingspace', ' '], ['sfthyphen', '-']]);
const NAMES = `exclam ! quotedbl " numbersign # dollar $ percent % ampersand & quotesingle ' parenleft ( parenright ) asterisk * plus + comma ,
hyphen - period . slash / zero 0 one 1 two 2 three 3 four 4 five 5 six 6 seven 7 eight 8 nine 9 colon : semicolon ; less < equal = greater >
question ? at @ bracketleft [ backslash \\ bracketright ] asciicircum ^ underscore _ grave \` braceleft { bar | braceright } asciitilde ~
exclamdown ¡ cent ¢ sterling £ currency ¤ yen ¥ brokenbar ¦ section § dieresis ¨ copyright © ordfeminine ª guillemotleft « logicalnot ¬
registered ® macron ¯ degree ° plusminus ± twosuperior ² threesuperior ³ acute ´ mu µ paragraph ¶ periodcentered · middot · cedilla ¸
onesuperior ¹ ordmasculine º guillemotright » onequarter ¼ onehalf ½ threequarters ¾ questiondown ¿ AE Æ ae æ Eth Ð eth ð Thorn Þ thorn þ
Oslash Ø oslash ø germandbls ß multiply × divide ÷ dotlessi ı Lslash Ł lslash ł OE Œ oe œ Dcroat Đ dcroat đ
quoteleft ‘ quoteright ’ quotesinglbase ‚ quotedblleft “ quotedblright ” quotedblbase „ endash – emdash — dagger † daggerdbl ‡ bullet •
ellipsis … perthousand ‰ guilsinglleft ‹ guilsinglright › Euro € trademark ™ fraction ⁄ florin ƒ minus − ff ff fi fi fl fl ffi ffi ffl ffl
circumflex ˆ tilde ˜ breve ˘ dotaccent ˙ ring ˚ hungarumlaut ˝ ogonek ˛ caron ˇ infinity ∞ lessequal ≤ greaterequal ≥ notequal ≠
approxequal ≈ equivalence ≡ similar ∼ summation ∑ product ∏ integral ∫ radical √ partialdiff ∂ lozenge ◊ element ∈ existential ∃
universal ∀ asteriskmath ∗ arrowleft ← arrowup ↑ arrowright → arrowdown ↓ arrowdblright ⇒ numero №
alpha α beta β gamma γ delta δ epsilon ε epsilon1 ϵ zeta ζ eta η theta θ theta1 ϑ iota ι kappa κ lambda λ nu ν xi ξ omicron ο pi π rho ρ
sigma σ sigma1 ς tau τ upsilon υ phi φ phi1 ϕ chi χ psi ψ omega ω omega1 ϖ Alpha Α Beta Β Gamma Γ Delta Δ Epsilon Ε Zeta Ζ Eta Η Theta Θ
Iota Ι Kappa Κ Lambda Λ Mu Μ Nu Ν Xi Ξ Omicron Ο Pi Π Rho Ρ Sigma Σ Tau Τ Upsilon Υ Phi Φ Chi Χ Psi Ψ Omega Ω`.split(/\s+/);
for (let i = 0; i + 1 < NAMES.length; i += 2) NAMED.set(NAMES[i] ?? '', NAMES[i + 1] ?? '');

const ACCENTS: Readonly<Record<string, string>> = {
  grave: '\u0300', acute: '\u0301', circumflex: '\u0302', tilde: '\u0303', macron: '\u0304', breve: '\u0306', dotaccent: '\u0307',
  dieresis: '\u0308', ring: '\u030a', hungarumlaut: '\u030b', caron: '\u030c', commaaccent: '\u0326', cedilla: '\u0327', ogonek: '\u0328',
};
const ACCENTED = new RegExp(`^([A-Za-z])(${Object.keys(ACCENTS).join('|')})$`);

function letterOf(name: string): string | undefined {
  const plain = name.replace(/(.)\..*$/, '$1');
  const known = NAMED.get(plain) ?? (/^[A-Za-z]$/.test(plain) ? plain : undefined);
  if (known !== undefined) return known;
  if (plain.includes('_')) {
    const parts = plain.split('_').map(letterOf);
    return parts.includes(undefined) ? undefined : parts.join('');
  }
  const accented = ACCENTED.exec(plain);
  if (accented) return `${accented[1]}${ACCENTS[accented[2] ?? '']}`.normalize('NFC');
  const code = /^(?:uni([0-9A-F]{4})|u([0-9A-F]{4,6}))$/.exec(plain);
  if (code) return String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(code[1] ?? code[2] ?? '', 16)));
  const afii = Number(/^afii(\d{5})$/.exec(plain)?.[1] ?? 0);
  if (afii === 10023 || afii === 10071) return afii === 10023 ? 'Ё' : 'ё';
  if (afii >= 10017 && afii <= 10049) return String.fromCharCode(0x410 + afii - 10017 - (afii > 10023 ? 1 : 0));
  if (afii >= 10065 && afii <= 10097) return String.fromCharCode(0x430 + afii - 10065 - (afii > 10071 ? 1 : 0));
  return afii >= 57664 && afii <= 57690 ? String.fromCharCode(0x5d0 + afii - 57664) : undefined;
}

// --- Fixed tables ----------------------------------------------------------------------------------

type Letters = readonly (string | undefined)[];

/** `rows` holds what stands at each code from `first` on, with a blank where nothing does. */
function table(...rows: readonly (readonly [first: number, letters: string])[]): Letters {
  const letters: (string | undefined)[] = Array.from({ length: 256 });
  letters[32] = ' ';
  for (const [first, text] of rows) {
    for (const [i, letter] of [...text].entries()) if (letter !== ' ') letters[first + i] = letter;
  }
  return letters;
}

const ASCII = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).join('');
const STANDARD = table(
  [33, ASCII.replace("'", '’').replace('`', '‘')],
  [0xa1, '¡¢£⁄¥ƒ§¤\'“«‹›ﬁﬂ –†‡· ¶•‚„”»…‰ ¿ `´ˆ˜¯˘˙¨ ˚¸ ˝˛ˇ—'],
  [0xe1, 'Æ ª    ŁØŒº     æ   ı  łøœß'],
);
const SYMBOL = table(
  [33, '!∀#∃%&∋()∗+,−./0123456789:;<=>?≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_‾αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼'],
  [0xa0, '€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓°±″≥×∝∂•÷≠≡≈…⏐⎯↵ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊〈®©™∑⎛⎜⎝⎡⎢⎣⎧⎨⎩⎪ 〉∫⌠⎮⌡⎞⎟⎠⎤⎥⎦⎫⎬⎭'],
);
/** The signs of Zapf Dingbats have the same order in Unicode, but for these. */
const DINGBATS = table(
  [33, Array.from({ length: 94 }, (_, i) => String.fromCharCode(0x2701 + i)).join('')],
  [0x25, '☎'], [0x2a, '☛☞'], [0x48, '★'], [0x6c, '●'], [0x6e, '■'], [0x73, '▲▼◆'], [0x77, '◗'],
);
/** The marks Word puts before the points of a list. */
const WINGDINGS = table([0x6c, '●'], [0x6e, '■'], [0x71, '❑'], [0x76, '❖'], [0xa7, '▪'], [0xa8, '◻'], [0xd8, '➢'], [0xe0, '→'], [0xfb, '✗✓'], [0xfe, '☑']);

function decoder(label: string): TextDecoder {
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder('windows-1252');
  }
}

function tableOf(label: string): Letters {
  const text = decoder(label).decode(Uint8Array.from({ length: 256 }, (_, i) => i));
  return [...text].map((letter) => (/[\0-\x1f\x7f-\x9f]/.test(letter) ? undefined : letter));
}

/** How a font for Chinese, Japanese or Korean writes its letters when it uses one of the well-known ways. */
function longTableOf(name: string): string | undefined {
  if (/UCS2|UTF16/.test(name)) return 'utf-16be';
  if (/RKSJ/.test(name)) return 'shift_jis';
  if (/^EUC-/.test(name)) return 'euc-jp';
  if (/^GB/.test(name)) return 'gb18030';
  if (/B5/.test(name)) return 'big5';
  return /^KSC/.test(name) ? 'euc-kr' : undefined;
}

// --- Tables in the file ----------------------------------------------------------------------------

interface CodeTable {
  readonly letters: ReadonlyMap<number, string>;
  /** The codes there are, by how many bytes they take. */
  readonly spaces: readonly { readonly length: number; readonly low: number; readonly high: number }[];
}

function numberOf(bytes: string): number {
  let number = 0;
  for (let i = 0; i < bytes.length; i += 1) number = number * 256 + bytes.charCodeAt(i);
  return number;
}

function textOfCodes(value: PdfValue | undefined): string | undefined {
  if (value instanceof PdfName) return letterOf(value.name);
  if (!(value instanceof PdfString)) return undefined;
  if (value.bytes.length < 2) return value.bytes;
  let text = '';
  for (let i = 0; i + 1 < value.bytes.length; i += 2) text += String.fromCharCode(numberOf(value.bytes.slice(i, i + 2)));
  return text;
}

function readCodeTable(source: string): CodeTable {
  const letters = new Map<number, string>();
  const spaces: { length: number; low: number; high: number }[] = [];
  const reader = new PdfReader(source);
  let values: PdfValue[] = [];
  for (let value = reader.next(); value !== undefined && letters.size < MAX_LETTERS; value = reader.next()) {
    if (!(value instanceof PdfWord)) {
      values.push(value);
      continue;
    }
    const step = value.word === 'endbfchar' || value.word === 'endcodespacerange' ? 2 : value.word === 'endbfrange' ? 3 : 0;
    for (let i = 0; step > 0 && i + step <= values.length; i += step) {
      const [low, high, target] = [values[i], values[i + 1], values[i + 2]];
      if (!(low instanceof PdfString)) continue;
      const first = numberOf(low.bytes);
      if (value.word === 'endbfchar') {
        const text = textOfCodes(high);
        if (text) letters.set(first, text);
      } else if (high instanceof PdfString) {
        const last = numberOf(high.bytes);
        if (step === 2) spaces.push({ length: low.bytes.length, low: first, high: last });
        const start = textOfCodes(target);
        for (let code = first; step === 3 && code <= last && code - first <= 0xffff && letters.size < MAX_LETTERS; code += 1) {
          const text = isList(target)
            ? textOfCodes(target[code - first])
            : start && start.slice(0, -1) + String.fromCharCode(start.charCodeAt(start.length - 1) + code - first);
          if (text) letters.set(code, text);
        }
      }
    }
    values = [];
  }
  return { letters, spaces };
}

/** Like Helvetica: enough to tell a space between words from none. */
function roughWidth(text: string | undefined): number {
  if (!text) return 500;
  if (/^[iljtfrI.,;:'’‘|!()[\]\- ]$/.test(text)) return 290;
  if (/^[mwMW@%—]$/.test(text)) return 870;
  return /^[A-Z]$/.test(text) ? 690 : 540;
}

/** A fixed letter for a sign of a font that keeps its own, which the file gives as a private code. */
function publicLetter(text: string | undefined, fontName: string): string | undefined {
  if (!text || text === '\0' || text === '\ufffd') return undefined;
  const code = text.charCodeAt(0);
  if (text.length === 1 && code >= 0xe000 && code <= 0xf8ff) {
    const own = /wingdings/i.test(fontName) ? WINGDINGS : /symbol/i.test(fontName) ? SYMBOL : undefined;
    return own?.[code & 0xff];
  }
  if (code === 0xad) return '-';
  // Joined letters, the shapes Arabic letters take in a word, and the parts of Chinese signs that look like whole ones.
  return /[\u2e80-\u2fdf\ufb00-\ufdff\ufe70-\ufefc]/.test(text) ? text.normalize('NFKC') : text;
}

function letterReader(glyph: (code: number) => PdfGlyph, codeLength: (bytes: string, at: number) => number): PdfFont['read'] {
  const known = new Map<number, PdfGlyph>();
  return (bytes) => {
    const glyphs: PdfGlyph[] = [];
    for (let at = 0; at < bytes.length;) {
      const length = codeLength(bytes, at);
      const code = length === 1 ? bytes.charCodeAt(at) : numberOf(bytes.slice(at, at + length));
      at += length;
      let found = known.get(code);
      if (!found) {
        found = glyph(code);
        known.set(code, found);
      }
      glyphs.push(found);
    }
    return glyphs;
  };
}

/** What stands in for a font the file does not hold. */
export const UNKNOWN_FONT: PdfFont = {
  read: letterReader((code) => ({ text: STANDARD[code], width: roughWidth(STANDARD[code]), isSpaceCode: code === 32 }), () => 1),
  isRough: true,
};

export async function readFont(file: PdfFile, value: PdfValue | undefined): Promise<PdfFont> {
  const font = file.dict(value);
  if (!font) return UNKNOWN_FONT;
  const stream = await file.stream(font.get('ToUnicode'));
  const stated = stream ? readCodeTable(stream.text).letters : new Map<number, string>();
  const name = file.name(font.get('BaseFont')) ?? '';
  return file.name(font.get('Subtype')) === 'Type0' ? longFont(file, font, stated, name) : shortFont(file, font, stated, name);
}

/** A font with more than 256 letters, whose codes take two bytes or more. */
async function longFont(file: PdfFile, font: PdfDict, stated: ReadonlyMap<number, string>, name: string): Promise<PdfFont> {
  const encoding = font.get('Encoding');
  const encodingName = file.name(encoding) ?? '';
  const label = longTableOf(encodingName);
  if (label && stated.size === 0) {
    const letters = decoder(label);
    return {
      read: (bytes) => [...letters.decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0)))].map((text) => ({
        text: text === '\ufffd' ? undefined : text, width: text.charCodeAt(0) < 0x80 ? 500 : 1000, isSpaceCode: false,
      })),
      isRough: true,
    };
  }
  const own = await file.stream(encoding);
  const spaces = own ? readCodeTable(own.text).spaces : [];
  const inner = file.dict(file.list(font.get('DescendantFonts'))?.[0]);
  const usual = file.number(inner?.get('DW')) ?? 1000;
  const widths = new Map<number, number>();
  const ranges: { readonly first: number; readonly last: number; readonly width: number }[] = [];
  const list = file.list(inner?.get('W')) ?? [];
  for (let i = 0; i + 1 < list.length;) {
    const first = file.number(list[i]) ?? 0;
    const each = file.list(list[i + 1]);
    if (each) {
      each.forEach((width, n) => widths.set(first + n, file.number(width) ?? usual));
      i += 2;
    } else {
      ranges.push({ first, last: file.number(list[i + 1]) ?? first, width: file.number(list[i + 2]) ?? usual });
      i += 3;
    }
  }
  const widthOf = (code: number): number => widths.get(code) ?? ranges.find((range) => code >= range.first && code <= range.last)?.width ?? usual;
  return {
    read: letterReader(
      (code) => ({ text: publicLetter(stated.get(code), name), width: widthOf(code), isSpaceCode: false }),
      (bytes, at) => {
        for (let length = 1; length <= 4 && spaces.length > 0; length += 1) {
          const code = numberOf(bytes.slice(at, at + length));
          if (spaces.some((space) => space.length === length && code >= space.low && code <= space.high)) return length;
        }
        return 2;
      },
    ),
    isRough: false,
  };
}

async function shortFont(file: PdfFile, font: PdfDict, stated: ReadonlyMap<number, string>, name: string): Promise<PdfFont> {
  const encoding = file.dict(font.get('Encoding'));
  const descriptor = file.dict(font.get('FontDescriptor'));
  const base = file.name(font.get('Encoding')) ?? file.name(encoding?.get('BaseEncoding'));
  let letters: Letters = STANDARD;
  // Without a table of its own, an embedded font may number its letters in any way.
  let isGuess = false;
  if (base === 'WinAnsiEncoding') letters = tableOf('windows-1252');
  else if (base === 'MacRomanEncoding') letters = tableOf('macintosh');
  else if (/^(?:[A-Z]{6}\+)?Symbol/.test(name)) letters = SYMBOL;
  else if (/Dingbats/.test(name)) letters = DINGBATS;
  else if (/wingdings/i.test(name)) letters = WINGDINGS;
  else if (base === undefined) {
    const program = stated.size > 0 ? '' : (await file.stream(descriptor?.get('FontFile')))?.text.slice(0, 0x8000) ?? '';
    const own = [...program.matchAll(/dup\s+(\d+)\s*\/(\S+)\s+put/g)];
    if (own.length > 0) letters = differences([], own.map((m) => [Number(m[1]), m[2] ?? '']));
    else isGuess = descriptor?.has('FontFile2') || descriptor?.has('FontFile3') || file.name(font.get('Subtype')) === 'Type3';
  }
  const changes: (readonly [number, string])[] = [];
  let next = 0;
  for (const entry of file.list(encoding?.get('Differences')) ?? []) {
    const value = file.resolve(entry);
    if (typeof value === 'number') next = value;
    else if (value instanceof PdfName) {
      changes.push([next, value.name]);
      next += 1;
    }
  }
  if (changes.length > 0) {
    letters = differences(letters, changes);
    isGuess = false;
  }

  const first = file.number(font.get('FirstChar')) ?? 0;
  const widths = file.list(font.get('Widths'));
  const scale = (file.number(file.list(font.get('FontMatrix'))?.[0]) ?? 0.001) * 1000;
  const missing = file.number(descriptor?.get('MissingWidth')) ?? 0;
  const widthOf = (code: number, text: string | undefined): number => {
    if (widths) return (file.number(widths[code - first]) ?? missing) * scale;
    return /courier/i.test(name) ? 600 : roughWidth(text);
  };
  return {
    read: letterReader((code) => {
      const own = letters[code];
      const text = publicLetter(stated.get(code), name) ?? publicLetter(isGuess && !/[\p{L}\p{N}\s]/u.test(own ?? '') ? undefined : own, name);
      return { text, width: widthOf(code, text), isSpaceCode: code === 32 };
    }, () => 1),
    isRough: !widths,
  };
}

function differences(base: Letters, changes: readonly (readonly [code: number, name: string])[]): Letters {
  const letters = Array.from({ length: 256 }, (_, code) => base[code]);
  for (const [code, name] of changes) if (code < 256) letters[code] = name === '.notdef' ? undefined : letterOf(name);
  return letters;
}

/** Fonts are shared by most pages of a file, so each is read once. */
export function fontsOf(file: PdfFile): (value: PdfValue | undefined) => Promise<PdfFont> {
  const read = new Map<number, Promise<PdfFont>>();
  return (value) => {
    if (!(value instanceof PdfRef)) return readFont(file, value);
    const font = read.get(value.id) ?? readFont(file, value);
    read.set(value.id, font);
    return font;
  };
}
