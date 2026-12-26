import { attribute } from './xml.ts';

/** An element of a formula with what was read in it so far. */
interface Open {
  readonly name: string;
  /** What the elements in it say, one after the other. */
  text: string;
  /** The same by their names. */
  readonly parts: Array<readonly [name: string, text: string]>;
  /** The signs it is written with, such as its brackets. */
  readonly signs: Map<string, string>;
}

/** What is nested deeper than in any real formula is only written one after the other. */
const DEEPEST = 100;

/** In brackets when it could be misread without them. */
const asOne = (text: string): string => (/^[\p{L}\p{M}\p{N}.,]*$|^[([][^()[\]]*[)\]]$/u.test(text) ? text : `(${text})`);

function shown({ name, text, parts, signs }: Open): string {
  const all = (part: string): readonly string[] => parts.filter(([which]) => which === part).map(([, said]) => said);
  const one = (part: string): string => asOne(all(part).join(''));
  const raised = (part: string, sign: string): string => (all(part).join('') === '' ? '' : `${sign}${one(part)}`);
  switch (name) {
    case 'f': return `${one('num')}${signs.get('type') === 'noBar' ? '¦' : '/'}${one('den')}`;
    case 'sSup': case 'sSub': case 'sSubSup': return `${one('e')}${raised('sub', '_')}${raised('sup', '^')}`;
    case 'sPre': return `${raised('sub', '_')}${raised('sup', '^')}${one('e')}`;
    case 'rad': return `${all('deg').join('')}√${one('e')}`;
    case 'nary': return `${signs.get('chr') ?? '∫'}${raised('sub', '_')}${raised('sup', '^')} ${all('e').join('')}`;
    case 'd': return `${signs.get('begChr') ?? '('}${all('e').join(signs.get('sepChr') ?? '|')}${signs.get('endChr') ?? ')'}`;
    case 'm': return `[${all('mr').join('; ')}]`;
    case 'mr': return all('e').join(', ');
    case 'eqArr': return all('e').join('\n');
    case 'func': return `${all('fName').join('')} ${one('e')}`;
    case 'limLow': return `${one('e')}${raised('lim', '_')}`;
    case 'limUpp': return `${one('e')}${raised('lim', '^')}`;
    case 'acc': return `${one('e')}${signs.get('chr') ?? '\u0302'}`;
    default: return text;
  }
}

/** Writes a formula in one line, such as `x=(-b±√(b^2-4ac))/2a`. */
export class FormulaText {
  private readonly open: Open[] = [{ name: '', text: '', parts: [], signs: new Map() }];

  begin(name: string, tag: string): void {
    const value = attribute(tag, 'val');
    // They stand in the settings of the element: the last one of those that are open.
    if (value !== undefined) this.open.at(-2)?.signs.set(name, value);
    this.open.push({ name, text: '', parts: [], signs: new Map() });
  }

  add(text: string): void {
    const last = this.open.at(-1);
    if (last) last.text += text;
  }

  /** What the formula says, once it is over. */
  end(): string | undefined {
    const over = this.open.pop();
    const around = this.open.at(-1);
    if (!over || !around) return over?.text ?? '';
    const text = this.open.length > DEEPEST ? over.text : shown(over);
    around.text += text;
    around.parts.push([over.name, text]);
    return this.open.length === 1 ? around.text : undefined;
  }
}
