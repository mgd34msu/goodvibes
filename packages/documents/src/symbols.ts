/**
 * What the characters of Word's symbol fonts look like. Each of these fonts has pictures of its own where others have
 * letters. The tables begin at 0x20, and a blank stands where there is nothing to write.
 */
const FONTS: Readonly<Record<string, string>> = {
  symbol: ' !∀#∃%&∋()∗+,−./0123456789:;<=>?≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_‾αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼'
    + ' '.repeat(33) + '€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓°±″≥×∝∂•÷≠≡≈…⏐⎯↵ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊〈®©™∑⎛⎜⎝⎡⎢⎣⎧⎨⎩⎪ 〉∫⌠⎮⌡⎞⎟⎠⎤⎥⎦⎫⎬⎭ ',
  wingdings: ' ✏✂✁👓🕭🕮🕯☎✆🖂🖃📪📫📬📭📁📂🗎🗏🗐🗄⌛🖮🖰🖲🖳🖴🖫🖬✇✍🖎✌👌👍👎☜☞☝☟🖐☺😐☹💣☠🏳🏱✈☼💧❄🕆✞🕈✠✡☪☯ॐ☸♈♉♊♋♌♍♎♏♐♑♒♓🙰🙵●❍■□❐❑❒⬧⧫◆❖⬥⌧⍓⌘❀✿❝❞▯'
    + '⓪①②③④⑤⑥⑦⑧⑨⑩⓿❶❷❸❹❺❻❼❽❾❿🙢🙠🙡🙣🙞🙜🙝🙟·•▪○🞆🞈◉◎🔿▪◻🟂✦★✶✴✹✵⯐⌖⟡⌑⯑✪✰🕐🕑🕒🕓🕔🕕🕖🕗🕘🕙🕚🕛⮰⮱⮲⮳⮴⮵⮶⮷🙪🙫🙕🙔🙗🙖🙐🙑🙒🙓⌫⌦'
    + '⮘➢⮙⮛⮈⮊⮉⮋←→↑↓↖↗↙↘←➔↑↓↖↗↙↘⇦⇨⇧⇩⬄⇳⬀⬁⬃⬂▭▫✗✓☒☑ ',
  'wingdings 2': `${' '.repeat(47)}✗✓☒☑☒${' '.repeat(79)}☐`,
  webdings: `${' '.repeat(65)}✓${' '.repeat(16)}✗`,
};
const TABLES: ReadonlyMap<string, readonly string[]> = new Map(Object.entries(FONTS).map(([font, signs]) => [font, [...signs]]));

const FIRST = 0x20;
/** Word keeps the characters of these fonts here, where no others are. */
const KEPT_FROM = 0xf000;

/** The sign that this character is in this font, as far as there is one in ordinary fonts. */
function signOf(font: string, code: number): string | undefined {
  const place = (code >= KEPT_FROM ? code - KEPT_FROM : code) - FIRST;
  const sign = TABLES.get(font.toLowerCase())?.[place];
  return sign === ' ' && place > 0 ? undefined : sign;
}

/** A symbol that was put into a text by its number in a font. */
export function symbolText(font: string, char: string): string {
  const code = Number.parseInt(char, 16);
  if (!(code > 0) || code > 0xffff) return '';
  return signOf(font, code) ?? (code < KEPT_FROM && !TABLES.has(font.toLowerCase()) ? String.fromCharCode(code) : `[symbol ${char.toUpperCase()} of ${font || 'an unknown font'}]`);
}

/** A text that is written in this font. */
export function inFont(font: string, text: string): string {
  return /[\uf020-\uf0ff]/.test(text) ? text.replace(/[\uf020-\uf0ff]/g, (char) => signOf(font, char.charCodeAt(0)) ?? char) : text;
}
