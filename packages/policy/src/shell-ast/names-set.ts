/**
 * Which names a command and its scripts could set, or ask about before they use them. Any other one that isn't in the environment holds
 * nothing for certain: `rm -rf "/$X"` deletes everything then.
 */

/** Lines that are only a comment, values that are asked for, and all other words. `${X=…}` and `${X?…}` do more than ask for a value. */
const WORDS_RE = /^[ \t]*#.*|\$(?:\w+|\{\w+(?!\w|:?[?=]))|([A-Za-z_]\w*)/gm;
/** In a test, a value by itself. `-d "$X/"` doesn't ask whether there is one. */
const TESTED_RE = new RegExp([
  String.raw`(?:-[nz]|\[|\btest|\bcase|[!=]=?|&&|\|\|)\s+["']?\w?\$\{?([A-Za-z_]\w*)[^\s"'/]{0,100}["']?(?=\s|$)`,
  String.raw`\$\{?([A-Za-z_]\w*)[^\s"'/]{0,100}["']?\s+(?:[!=]=?|-(?:eq|ne|[gl][te]))\s`,
].join('|'), 'gm');
const RECKONS_RE = /^.*(?:\(\(|\blet\s).*$/gm;
const RECKONED_RE = /([A-Za-z_]\w*)(?:\[[^\]]{0,100}\])?\s*(?:(?:[-+*/%&^|]|<<|>>)?=(?!=)|\+\+|--)|(?:\+\+|--)\s*([A-Za-z_]\w*)/g;
const HAS_TO_BE_SET_RE = /\$\{([A-Za-z_]\w*):?[?=]/g;
/** With `set -u` a script ends where it asks for one that isn't set. */
const ENDS_WITHOUT_RE = /^#!.*\s-\w*u|\bset\s+(?:[-+\w]+\s+){0,9}(?:-[A-Za-z]*u|nounset\b)/m;
/** These lines can set a name that is put together from others. */
const SETS_RE = /^.*\b(?:eval|declare|typeset|export|readonly|local|read|env|printf\s+-v)\b.*$/gm;
const PUT_TOGETHER_RE = /(?<!\w)(\w*)\$[\w${}]{0,200}?(?:\}(\w{0,100}))?\+?=(?!=)|\b(?:declare|typeset|export|readonly|local|read|env|-v)\s+(?:-\w+\s+){0,9}["']?(?:(\w*)\$|`)/g;
/** The shell sets them, in one version or another. */
const OWN_NAMES_RE = /^(?:BASH\w*|COMP_\w*|COPROC|COLUMNS|LINES|DIRSTACK|EPOCH\w+|E?UID|E?GID|USERNAME|FUNCNAME|GROUPS|HIST\w+|HOST\w*|IFS|LINENO|MACHTYPE|MAPFILE|OLDPWD|OPT(?:ARG|ERR|IND)|OSTYPE|PATH|PIPESTATUS|PPID|PS\d|PWD|RANDOM|READLINE_\w+|REPLY|SECONDS|SHELL\w*|SHLVL|SRANDOM|TERM|TIMEFORMAT|ZSH\w*|_)$/;

export class NamesSet {
  /** Something is carried out that can't be known, so it can set anything. */
  canBeAny = false;
  private readonly unread = new Set<string>();
  private readonly words = new Set<string>();
  private readonly askedFor = new Set<string>();
  private readonly putTogether: Array<readonly [start: string, end: string]> = [];

  /** It is only read when a name is asked for. */
  add(text: string): void {
    this.unread.add(text);
  }

  /** `isYet`: it is certain that it isn't set so far, so that it makes no difference whether it is later. */
  isNowhere(name: string, isYet = false): boolean {
    for (const text of this.canBeAny ? [] : this.unread) this.read(text);
    this.unread.clear();
    if (this.canBeAny || OWN_NAMES_RE.test(name) || this.askedFor.has(name)) return false;
    return isYet || (!this.words.has(name) && !this.putTogether.some(([start, end]) => name.startsWith(start) && name.endsWith(end)));
  }

  private read(text: string): void {
    this.canBeAny ||= ENDS_WITHOUT_RE.test(text);
    if (this.canBeAny) return;
    for (const [, word] of text.matchAll(WORDS_RE)) if (word !== undefined) this.words.add(word);
    for (const re of [TESTED_RE, HAS_TO_BE_SET_RE]) for (const [, before, behind] of text.matchAll(re)) this.askedFor.add(before ?? behind ?? '');
    // What is reckoned isn't followed, so what such a name comes to isn't known.
    for (const [line] of text.matchAll(RECKONS_RE)) for (const [, before, behind] of line.matchAll(RECKONED_RE)) this.askedFor.add(before ?? behind ?? '');
    for (const [line] of text.matchAll(SETS_RE)) {
      for (const [, before = '', end = '', itself = ''] of line.matchAll(PUT_TOGETHER_RE)) {
        const start = before || itself;
        this.canBeAny ||= start === '' && end === '';
        if (this.canBeAny) return;
        this.putTogether.push([start, end]);
      }
    }
  }
}
