/** How many columns the terminal gives to signs that terminals count differently: it draws one of each and says where it stands then. */
export interface SignColumns {
  /** A letter with a vowel sign that stands beside it, as in Hindi, Tamil or Bengali. */
  readonly vowelSign: number;
  /** A letter with the vowel "am" of Thai and Lao. */
  readonly am: number;
  /** Two letters that are written as one. */
  readonly joinedLetters: number;
  /** Two emojis that are one together. */
  readonly joinedEmojis: number;
  readonly skinTone: number;
  readonly flag: number;
  /** A text sign that is marked to be an emoji. */
  readonly markedEmoji: number;
  readonly keycap: number;
  /** An emoji that is a text sign as long as it isn't marked. */
  readonly textSign: number;
}

const SAMPLES: ReadonlyArray<readonly [keyof SignColumns, string]> = [
  ['vowelSign', '\u0928\u093f'],
  ['am', '\u0e01\u0e33'],
  ['joinedLetters', '\u0915\u094d\u0937'],
  ['joinedEmojis', '\u{1f469}\u200d\u{1f4bb}'],
  ['skinTone', '\u{1f44d}\u{1f3fd}'],
  ['flag', '\u{1f1e9}\u{1f1ea}'],
  ['markedEmoji', '\u2764\ufe0f'],
  ['keycap', '1\ufe0f\u20e3'],
  ['textSign', '\u{1f5a5}'],
];

/** Where the samples are drawn. An F3 with Shift or Ctrl looks like an answer for the first row. */
export const SAMPLE_ROW = 2;
/** With less room a sample would not fit. */
export const SAMPLE_COLUMNS = 12;

/** As long as the terminal hasn't answered. */
let columns: SignColumns = {
  vowelSign: 1, am: 1, joinedLetters: 1, joinedEmojis: 2, skinTone: 2, flag: 2, markedEmoji: 2, keycap: 2, textSign: 1,
};
let areSplit = false;

export const signColumns = (): SignColumns => columns;

/** Whether some signs made of several characters are drawn beside each other. */
export const areSignsSplit = (): boolean => areSplit;

/** Goes into the key of what is kept as it was drawn. */
export const signColumnsKey = (): string => Object.values(columns).join();

/** Draws the samples over each other, unseen, and asks after each where the cursor is. */
export function askSignColumns(): string {
  const at = `\x1b[${SAMPLE_ROW};1H`;
  return `\x1b[8m${SAMPLES.map(([, sample]) => `${at}${sample}\x1b[6n`).join('')}\x1b[0m${at}\x1b[2K`;
}

/** Takes the answers in the order they were asked for. */
export class SignColumnAnswers {
  private readonly answers: number[] = [];

  /** The column that the cursor is in after a sample. Returns whether signs are to be drawn differently from now on. */
  take(column: number): boolean {
    if (this.answers.length === SAMPLES.length) return false;
    this.answers.push(column - 1);
    if (this.answers.length < SAMPLES.length || this.answers.some((n) => !(n >= 1 && n < SAMPLE_COLUMNS))) return false;
    const before = signColumnsKey();
    const answered = { ...columns };
    for (const [i, [name]] of SAMPLES.entries()) answered[name] = this.answers[i]!;
    columns = answered;
    const { vowelSign, am, joinedLetters, joinedEmojis, skinTone, flag } = columns;
    areSplit = vowelSign > 1 || am > 1 || joinedLetters > 1 || joinedEmojis > 2 || skinTone > 2 || flag > 2;
    return signColumnsKey() !== before;
  }
}
