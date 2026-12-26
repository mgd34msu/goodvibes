/** How the parts of an Office file refer to each other. Programs name them as they like, so only this says what is what. */
import type { Archive } from './archive.ts';
import { attribute, elementsIn } from './xml.ts';

export interface Relation {
  /** The last word of its type, such as `styles`. */
  readonly type: string;
  /** A part of the file, or where a link goes. */
  readonly target: string;
}

const LINK = 'hyperlink';

/** The files a part of the document refers to, by the id it uses for them; those of the archive itself for ''. */
export async function relationsOf(archive: Archive, path: string): Promise<ReadonlyMap<string, Relation>> {
  const at = path.lastIndexOf('/');
  const folder = path.slice(0, Math.max(at, 0));
  const xml = await archive.text(`${folder ? `${folder}/` : ''}_rels/${path.slice(at + 1)}.rels`);
  const relations = new Map<string, Relation>();
  for (const { tag } of elementsIn(xml, 'Relationship')) {
    const id = attribute(tag, 'Id');
    const target = attribute(tag, 'Target');
    const type = attribute(tag, 'Type')?.split('/').at(-1) ?? '';
    if (!id || !target) continue;
    if (type === LINK) {
      relations.set(id, { type, target });
      continue;
    }
    if (attribute(tag, 'TargetMode') === 'External') continue;
    const parts = /^[\\/]/.test(target) || !folder ? [] : folder.split('/');
    for (const part of target.split(/[\\/]/)) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    relations.set(id, { type, target: parts.join('/') });
  }
  return relations;
}

/** Where the links go, by the ids with which a part refers to them. */
export function linksOf(relations: ReadonlyMap<string, Relation>): ReadonlyMap<string, string> {
  return new Map([...relations].flatMap(([id, { type, target }]) => (type === LINK ? [[id, target] as const] : [])));
}

export function targetsOf(relations: ReadonlyMap<string, Relation>, type: string): readonly string[] {
  return [...relations.values()].filter((relation) => relation.type === type).map(({ target }) => target);
}

/** The part everything else hangs from. Word on the web gives it another name. */
export async function mainPart(archive: Archive, usual: string): Promise<string> {
  const [named] = targetsOf(await relationsOf(archive, ''), 'officeDocument');
  return named !== undefined && archive.has(named) ? named : usual;
}

/** The parts a file lists in the order they are shown, or else all of them by the number in their name. */
export function partsInOrder(archive: Archive, listed: readonly (string | undefined)[], numbered: RegExp): readonly string[] {
  const known = new Set(listed.filter((path): path is string => path !== undefined && archive.has(path)));
  if (known.size > 0) return [...known];
  const numberOf = (path: string): number => Number.parseInt(numbered.exec(path)?.[1] ?? '0', 10);
  return archive.names().filter((path) => numbered.test(path)).sort((a, b) => numberOf(a) - numberOf(b));
}
