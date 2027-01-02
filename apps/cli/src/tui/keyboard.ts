/** What the keys are called that terminals send as a number in `CSI … u`. */
export const KITTY_KEYS: Readonly<Record<number, string>> = {
  57348: 'insert',
  57349: 'delete',
  57350: 'left',
  57351: 'right',
  57352: 'up',
  57353: 'down',
  57354: 'pageup',
  57355: 'pagedown',
  57356: 'home',
  57357: 'end',
  57364: 'f1',
  57365: 'f2',
  57366: 'f3',
  57367: 'f4',
  57368: 'f5',
  57369: 'f6',
  57370: 'f7',
  57371: 'f8',
  57372: 'f9',
  57373: 'f10',
  57374: 'f11',
  57375: 'f12',
  // The number pad without Num Lock
  57414: 'return',
  57417: 'left',
  57418: 'right',
  57419: 'up',
  57420: 'down',
  57421: 'pageup',
  57422: 'pagedown',
  57423: 'home',
  57424: 'end',
  57425: 'insert',
  57426: 'delete',
};

const FIRST_OF_NUMBER_PAD = 57399;
const ON_NUMBER_PAD = '0123456789./*-+';
const EQUALS_ON_NUMBER_PAD = 57415;

/** A digit or sign of the number pad is the same key as the separate one. */
export function withoutNumberPad(code: number): number {
  if (code === EQUALS_ON_NUMBER_PAD) return '='.charCodeAt(0);
  return ON_NUMBER_PAD[code - FIRST_OF_NUMBER_PAD]?.charCodeAt(0) ?? code;
}

/** What the keys are called that terminals send as a number in `CSI … ~`. */
export const TILDE_KEYS: Readonly<Record<number, string>> = {
  1: 'home',
  2: 'insert',
  3: 'delete',
  4: 'end',
  5: 'pageup',
  6: 'pagedown',
  7: 'home',
  8: 'end',
  11: 'f1',
  12: 'f2',
  13: 'f3',
  14: 'f4',
  15: 'f5',
  17: 'f6',
  18: 'f7',
  19: 'f8',
  20: 'f9',
  21: 'f10',
  23: 'f11',
  24: 'f12',
};

const KEY_NAMES: ReadonlySet<string> = new Set([...Object.values(KITTY_KEYS), 'tab', 'escape', 'backspace', 'space']);

const OTHER_KEY_NAMES: Readonly<Record<string, string>> = {
  enter: 'return',
  esc: 'escape',
  del: 'delete',
  ins: 'insert',
  pgup: 'pageup',
  'page-up': 'pageup',
  pgdn: 'pagedown',
  pgdown: 'pagedown',
  'page-down': 'pagedown',
  spacebar: 'space',
};

/** The name that a key pressed in a terminal has here. Undefined for a word that names none. */
export function keyNamed(word: string): string | undefined {
  const name = OTHER_KEY_NAMES[word] ?? word;
  return KEY_NAMES.has(name) || /^[^\p{C}\p{Z}]$/u.test(name) ? name : undefined;
}

const US_KEYS = 'qwertyuiop[]asdfghjkl;\'zxcvbnm,./';
/** What the same keys give with the layouts of other scripts. Where a letter stands on two keys, the first layout counts. */
const OTHER_LAYOUTS = [
  'йцукенгшщзхъфывапролджэячсмитьбю.',
  'йцукенгшщзхїфівапролджєячсмитьбю.',
  'йцукенгшўзх\'фывапролджэячсмітьбю.',
  'љњертзуиопшђасдфгхјклчћѕџцвбнм,./',
  ';ςερτυθιοπ[]ασδφγηξκλ;\'ζχψωβνμ,./',
  '/\'קראטוןםפ][שדגכעיחלךף,זסבהנמצתץ.',
  'ضصثقفغعهخحجدشسيبلاتنمكطئءؤر\uFEFBىةوزظ',
  'ضصثقفغعهخحجچشسیبلاتنمکگظطزرذدپو./',
  'ქწერტყუიოპ[]ასდფგჰჯკლ;\'ზხცვბნმ,./',
  'ๆไำพะัีรนยบลฟหกดเ้่าสวงผปแอิืทมใฝ',
  '\u094C\u0948\u093E\u0940\u0942बहगदजड\u093C\u094B\u0947\u094D\u093F\u0941परकतचट\u0946\u0902मनवलस,.य',
].map((keys) => [...keys]);

const US_KEY_OF: ReadonlyMap<string, string> = new Map(
  [...OTHER_LAYOUTS].reverse().flatMap((keys) => keys.map((letter, at) => [letter, US_KEYS[at] ?? letter] as const)),
);

/**
 * The key that a shortcut means. Letters of other scripts stand for the key they are on, so that the shortcuts
 * are in the same places with every layout; Latin ones and signs are what is written on the key.
 * `usKey` is the key on a US keyboard, where the terminal says it.
 */
export function shortcutKey(pressed: string, usKey?: string): string {
  const key = pressed.toLowerCase();
  // Where a sign stands on the key of a letter: Hebrew has "'" on W.
  if (usKey !== undefined && /^[a-z]$/.test(usKey) && OTHER_LAYOUTS.some((keys) => keys[US_KEYS.indexOf(usKey)] === key)) return usKey;
  if (/[\p{Script=Latin}\p{Script=Common}]/u.test(key)) return key;
  return usKey ?? US_KEY_OF.get(key) ?? key;
}
