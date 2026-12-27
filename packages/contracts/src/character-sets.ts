/** Reads bytes as text in every character set that mails and older files name. */

/**
 * The letters of one-byte sets that Bun's `TextDecoder` does not have. 128 letters stand for the bytes from 0x80 on, 96
 * for those from 0xa0 on.
 */
const LETTERS: Readonly<Record<string, string>> = {
  'iso-8859-2': '\xa0Ą˘Ł¤ĽŚ§¨ŠŞŤŹ\xadŽŻ°ą˛ł´ľśˇ¸šşťź˝žżŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢßŕáâăäĺćçčéęëěíîďđńňóôőö÷řůúűüýţ˙',
  'iso-8859-4': '\xa0ĄĸŖ¤ĨĻ§¨ŠĒĢŦ\xadŽ¯°ą˛ŗ´ĩļˇ¸šēģŧŊžŋĀÁÂÃÄÅÆĮČÉĘËĖÍÎĪĐŅŌĶÔÕÖ×ØŲÚÛÜŨŪßāáâãäåæįčéęëėíîīđņōķôõö÷øųúûüũū˙',
  'iso-8859-5': '\xa0ЁЂЃЄЅІЇЈЉЊЋЌ\xadЎЏАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя№ёђѓєѕіїјљњћќ§ўџ',
  'iso-8859-10': '\xa0ĄĒĢĪĨĶ§ĻĐŠŦŽ\xadŪŊ°ąēģīĩķ·ļđšŧž―ūŋĀÁÂÃÄÅÆĮČÉĘËĖÍÎÏÐŅŌÓÔÕÖŨØŲÚÛÜÝÞßāáâãäåæįčéęëėíîïðņōóôõöũøųúûüýþĸ',
  'iso-8859-13': '\xa0”¢£¤„¦§Ø©Ŗ«¬\xad®Æ°±²³“µ¶·ø¹ŗ»¼½¾æĄĮĀĆÄÅĘĒČÉŹĖĢĶĪĻŠŃŅÓŌÕÖ×ŲŁŚŪÜŻŽßąįāćäåęēčéźėģķīļšńņóōõö÷ųłśūüżž’',
  'iso-8859-14': '\xa0Ḃḃ£ĊċḊ§Ẁ©ẂḋỲ\xad®ŸḞḟĠġṀṁ¶ṖẁṗẃṠỳẄẅṡÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏŴÑÒÓÔÕÖṪØÙÚÛÜÝŶßàáâãäåæçèéêëìíîïŵñòóôõöṫøùúûüýŷÿ',
  'iso-8859-15': '\xa0¡¢£€¥Š§š©ª«¬\xad®¯°±²³Žµ¶·ž¹º»ŒœŸ¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ',
  'iso-8859-16': '\xa0ĄąŁ€„Š§š©Ș«Ź\xadźŻ°±ČłŽ”¶·žčș»ŒœŸżÀÁÂĂÄĆÆÇÈÉÊËÌÍÎÏĐŃÒÓÔŐÖŚŰÙÚÛÜĘȚßàáâăäćæçèéêëìíîïđńòóôőöśűùúûüęțÿ',
  'windows-1250': '€\x81‚\x83„…†‡\x88‰Š‹ŚŤŽŹ\x90‘’“”•–—\x98™š›śťžź\xa0ˇ˘Ł¤Ą¦§¨©Ş«¬\xad®Ż°±˛ł´µ¶·¸ąş»Ľ˝ľżŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢßŕáâăäĺćçčéęëěíîďđńňóôőö÷řůúűüýţ˙',
  'windows-1251': 'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\x98™љ›њќћџ\xa0ЎўЈ¤Ґ¦§Ё©Є«¬\xad®Ї°±Ііґµ¶·ё№є»јЅѕїАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя',
  'windows-1254': '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8d\x8e\x8f\x90‘’“”•–—˜™š›œ\x9d\x9eŸ\xa0¡¢£¤¥¦§¨©ª«¬\xad®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏĞÑÒÓÔÕÖ×ØÙÚÛÜİŞßàáâãäåæçèéêëìíîïğñòóôõö÷øùúûüışÿ',
  // Arabic, written with escapes because it would turn the direction of the line
  'windows-1256': '€\u067e‚ƒ„…†‡ˆ‰\u0679‹Œ\u0686\u0698\u0688\u06af‘’“”•–—\u06a9™\u0691›œ\u200c\u200d\u06ba\xa0\u060c¢£¤¥¦§¨©\u06be«¬\xad®¯°±²³´µ¶·¸¹\u061b»¼½¾\u061f\u06c1\u0621\u0622\u0623\u0624\u0625\u0626\u0627\u0628\u0629\u062a\u062b\u062c\u062d\u062e\u062f\u0630\u0631\u0632\u0633\u0634\u0635\u0636×\u0637\u0638\u0639\u063a\u0640\u0641\u0642\u0643à\u0644â\u0645\u0646\u0647\u0648çèéêë\u0649\u064aîï\u064b\u064c\u064d\u064eô\u064f\u0650÷\u0651ù\u0652ûü\u200e\u200f\u06d2',
  'windows-1258': '€\x81‚ƒ„…†‡ˆ‰\x8a‹Œ\x8d\x8e\x8f\x90‘’“”•–—˜™\x9a›œ\x9d\x9eŸ\xa0¡¢£¤¥¦§¨©ª«¬\xad®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂĂÄÅÆÇÈÉÊË\u0300ÍÎÏĐÑ\u0309ÓÔƠÖ×ØÙÚÛÜƯ\u0303ßàáâăäåæçèéêë\u0301íîïđñ\u0323óôơö÷øùúûüư₫ÿ',
  'koi8-r': '─│┌┐└┘├┤┬┴┼▀▄█▌▐░▒▓⌠■∙√≈≤≥\xa0⌡°²·÷═║╒ё╓╔╕╖╗╘╙╚╛╜╝╞╟╠╡Ё╢╣╤╥╦╧╨╩╪╫╬©юабцдефгхийклмнопярстужвьызшэщчъЮАБЦДЕФГХИЙКЛМНОПЯРСТУЖВЬЫЗШЭЩЧЪ',
  macintosh: 'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»…\xa0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\uf8ffÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ',
  'x-mac-cyrillic': 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ†°Ґ£§•¶І®©™Ђђ≠Ѓѓ∞±≤≥іµґЈЄєЇїЉљЊњјЅ¬√ƒ≈∆«»…\xa0ЋћЌќѕ–—“”‘’÷„ЎўЏџ№Ёёяабвгдежзийклмнопрстуфхцчшщъыьэю€',
  ibm437: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\xa0',
  ibm850: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\xad±‗¾¶§÷¸°¨·¹³²■\xa0',
  ibm852: 'ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´\xad˝˛ˇ˘§÷¸°¨˙űŘř■\xa0',
};

/** Sets that go by the number of their Windows or DOS code page. */
const CODE_PAGES: Readonly<Record<string, string>> = {
  437: 'ibm437', 850: 'ibm850', 852: 'ibm852', 858: 'ibm850', 866: 'ibm866', 874: 'windows-874',
  932: 'shift_jis', 936: 'gb18030', 949: 'euc-kr', 950: 'big5', 943: 'shift_jis', 1200: 'utf-16le', 1201: 'utf-16be',
  10000: 'macintosh', 10007: 'x-mac-cyrillic', 20866: 'koi8-r', 21866: 'koi8-u', 20932: 'euc-jp', 51932: 'euc-jp',
  50220: 'iso-2022-jp', 50221: 'iso-2022-jp', 50222: 'iso-2022-jp', 50225: 'iso-2022-kr', 51949: 'euc-kr',
  51936: 'gb18030', 52936: 'hz-gb-2312', 54936: 'gb18030', 65000: 'utf-7', 65001: 'utf-8',
};
/** `latin5` is part 9 of ISO 8859, and so on. */
const LATIN_PARTS: readonly number[] = [0, 1, 2, 3, 4, 9, 10, 13, 14, 15, 16];

/** How sets are named that go by many names, looked for from the first to the last. */
const NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:unicode-[12]-[01]-)?utf-?7/, 'utf-7'],
  [/^(?:unicode-[12]-[01]-)?utf-?8/, 'utf-8'],
  [/^utf-?16-?be/, 'utf-16be'],
  [/^(?:utf-?16|ucs-?2|iso-10646-ucs-2)/, 'utf-16le'],
  [/^(?:utf-?32|ucs-?4)/, 'utf-32'],
  [/^iso-?2022-?jp/, 'iso-2022-jp'],
  [/^iso-?2022-?kr/, 'iso-2022-kr'],
  [/^iso-?2022-?cn/, 'iso-2022-cn'],
  [/^hz\b/, 'hz-gb-2312'],
  [/^(?:shift-?jis|s-?jis|ms-?kanji|windows-31j)/, 'shift_jis'],
  [/^(?:euc-?jp|ujis)/, 'euc-jp'],
  [/^(?:euc-?kr|ks-?c-?5601|uhc|wansung|korean)/, 'euc-kr'],
  [/^(?:gb-?18030|gb-?2312|gbk|euc-?cn|euc-?gb|chinese)/, 'gb18030'],
  [/^(?:big-?5|cn-?big5)/, 'big5'],
  [/^koi8?-?(?:u|ru)$/, 'koi8-u'],
  [/^koi/, 'koi8-r'],
  [/^mac-?(?:cyrillic|ukrain)/, 'x-mac-cyrillic'],
  [/^mac/, 'macintosh'],
  [/^(?:tis-?620|thai)/, 'windows-874'],
  [/^(?:iso-?latin-?)?cyrillic|^iso-ir-144$/, 'iso-8859-5'],
  [/^iso-ir-101$/, 'iso-8859-2'],
  [/^iso-ir-110$/, 'iso-8859-4'],
  [/^iso-ir-148$/, 'windows-1254'],
  [/^iso-ir-157$/, 'iso-8859-10'],
];

/** The name a character set is known by here; undefined for one that is not known, and for plain ASCII. */
function characterSet(name: string): string | undefined {
  const plain = name.trim().toLowerCase().replace(/^["']+|["']+$/g, '').replace(/[\s_]+/g, '-').replace(/^(?:x-)+|^cs(?=[a-z])/, '');
  const part = Number(/^(?:iso-?)?8859-?(\d{1,2})(?!\d)/.exec(plain)?.[1] ?? LATIN_PARTS[Number(/^(?:iso)?l(?:atin)?-?(\d{1,2})$/.exec(plain)?.[1] ?? 0)]);
  if (part === 9) return 'windows-1254';
  if (part > 0) return `iso-8859-${part}`;
  const page = /^(?:cp|ms|win|windows|ibm|dos|oem|code-?page)-?0*(\d{3,5})(?!\d)/.exec(plain)?.[1];
  if (page) return CODE_PAGES[page] ?? (/^125\d$/.test(page) ? `windows-${page}` : /^2859\d$/.test(page) ? characterSet(`iso-8859-${page.slice(4)}`) : undefined);
  return NAMES.find(([names]) => names.test(plain))?.[1];
}

function readSingleBytes(bytes: Uint8Array, letters: string): string {
  const first = 256 - letters.length;
  const units = new Uint16Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    units[i] = byte < first ? byte : letters.charCodeAt(byte - first);
  }
  return new TextDecoder('utf-16le').decode(units);
}

/** The bytes as ASCII text, for sets that write everything with ASCII. */
const asAscii = (bytes: Uint8Array): string => new TextDecoder('windows-1252').decode(bytes);

/** ASCII in which `+…-` holds other letters as base64 of UTF-16. */
function readUtf7(bytes: Uint8Array): string {
  return asAscii(bytes).replace(/\+([A-Za-z0-9+/]*)-?/g, (_all, coded: string) => {
    if (!coded) return '+';
    const units = Uint8Array.from(atob(coded.slice(0, coded.length - (coded.length % 4 === 1 ? 1 : 0))), (c) => c.charCodeAt(0));
    return new TextDecoder('utf-16be').decode(units.subarray(0, units.length - (units.length % 2)));
  });
}

/** ASCII in which `~{…~}` holds Chinese letters. */
function readHz(bytes: Uint8Array): string {
  return asAscii(bytes).replace(/~(?:\{([^\n]*?)(?:~\}|(?=\n)|$)|~|\r?\n)/g, (all, letters: string | undefined) => (
    letters === undefined ? (all === '~~' ? '~' : '') : new TextDecoder('gb18030').decode(Uint8Array.from(letters, (c) => c.charCodeAt(0) | 0x80))
  ));
}

/** ASCII in which the letters of another set stand between two shift marks, without their highest bit. */
function readShifted(bytes: Uint8Array, set: string): string {
  const out: number[] = [];
  let isShifted = false;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    if (byte === 0x0e) isShifted = true;
    else if (byte === 0x0f) isShifted = false;
    // `ESC $ ) C` only says which letters follow
    else if (byte === 0x1b && bytes[i + 1] === 0x24) i += 3;
    else out.push(isShifted && byte > 0x20 ? byte | 0x80 : byte);
  }
  return new TextDecoder(set).decode(Uint8Array.from(out));
}

function readUtf32(bytes: Uint8Array, name: string): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isLittle = bytes[0] === 0xff && bytes[1] === 0xfe ? true : bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe ? false : /le\b/i.test(name);
  let text = '';
  for (let at = 0; at + 4 <= bytes.length; at += 4) {
    const point = view.getUint32(at, isLittle);
    if (at > 0 || point !== 0xfeff) text += point <= 0x10ffff ? String.fromCodePoint(point) : '\ufffd';
  }
  return text;
}

/** The bytes as UTF-8 text; undefined when they are none. */
function readUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { /* perhaps only cut off in the middle of its last letter */ }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    // Other letters before the cut show that this is UTF-8, and not another set with a letter such as "é" at the end.
    return /[^\0-\x7f]/.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Without a name that says something: UTF-8, and where it is none, the letters of western Windows. */
function readUnnamed(bytes: Uint8Array): string {
  return readUtf8(bytes) ?? new TextDecoder('windows-1252').decode(bytes);
}

/** Whether a set writes its letters with nothing but ASCII, so that such a text looks like UTF-8. */
export function isWrittenInAscii(name: string): boolean {
  return /^(?:iso-2022-|hz-|utf-7$)/.test(characterSet(name) ?? '');
}

/** The text of bytes that can have been turned into UTF-8 since they were given the name of their character set. */
export function readUtf8Or(bytes: Uint8Array, name?: string): string {
  const text = readUtf8(bytes);
  // Only ASCII, with the marks behind which such a set writes other letters: nobody has turned it into UTF-8.
  const isStillWritten = text !== undefined && name !== undefined && isWrittenInAscii(name)
    && /^[\0-\x7f]*$/.test(text) && /\x1b|\x0e|~\{|\+[A-Za-z0-9+/]{3}/.test(text);
  return text === undefined || isStillWritten ? readCharacters(bytes, name) : text;
}

/** The text that bytes are in the character set with this name. */
export function readCharacters(bytes: Uint8Array, name = ''): string {
  const set = characterSet(name);
  if (set === undefined) {
    // Plain ASCII is what a program says that did not look; any other name is asked for as it is.
    if (!name.trim() || /ascii|^ansi|^(?:iso-?)?646|^us$/i.test(name.trim())) return readUnnamed(bytes);
    try {
      return new TextDecoder(name.trim()).decode(bytes);
    } catch {
      return readUnnamed(bytes);
    }
  }
  if (set === 'utf-7') return readUtf7(bytes);
  if (set === 'utf-32') return readUtf32(bytes, name);
  if (set === 'hz-gb-2312') return readHz(bytes);
  if (set === 'iso-2022-kr') return readShifted(bytes, 'euc-kr');
  if (set === 'iso-2022-cn') return readShifted(bytes, 'gb18030');
  // The mark at the beginning says more than the name.
  if (set === 'utf-16le' && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const letters = LETTERS[set];
  // Vietnamese is written there with the accents behind their letters.
  if (letters) return set === 'windows-1258' ? readSingleBytes(bytes, letters).normalize('NFC') : readSingleBytes(bytes, letters);
  try {
    return new TextDecoder(set).decode(bytes);
  } catch {
    return readUnnamed(bytes);
  }
}

/** So much is read in one go, which takes a few milliseconds. */
const BYTES_AT_ONCE = 256 * 1024;
const SPACE = 0x20;
const LINE_END = 0x0a;

/** Reads the characters of a long text in small steps, for `doInSteps`. `read` is what reads a piece of it. */
export function* charactersInSteps(
  bytes: Uint8Array, name = '', read: (bytes: Uint8Array, name: string) => string = readCharacters,
): Generator<void, string> {
  // Every set begins anew with a line, and most do behind a space. In these two a letter can hold the byte of either.
  const isWhole = /^utf-(?:16|32)/.test(characterSet(name) ?? '');
  const gap = isWrittenInAscii(name) ? LINE_END : SPACE;
  const pieces: string[] = [];
  for (let at = 0; at < bytes.length;) {
    let end = isWhole ? bytes.length : at + BYTES_AT_ONCE;
    while (end < bytes.length && bytes[end - 1] !== LINE_END && bytes[end - 1] !== gap) end += 1;
    pieces.push(read(bytes.subarray(at, end), name));
    at = end;
    yield;
  }
  return pieces.join('');
}
