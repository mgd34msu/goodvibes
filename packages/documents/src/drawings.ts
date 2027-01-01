/** What the charts and SmartArt graphics of an Office file say. Each is a part of its own. */
import { DamagedDocument, type Archive } from './archive.ts';
import { BlockReader, type DocxBlock } from './docx-blocks.ts';
import { numberStyle, shownNumber } from './excel-number-format.ts';
import { linksOf, relationsOf, targetsOf, type Relation } from './office-parts.ts';
import { attribute, isOn, readXml, type XmlHandler } from './xml.ts';

// --- Charts ----------------------------------------------------------------------------------------

/** Some texts of a chart by their number, such as the names along an axis. They can stand in groups, which have names too. */
interface Points {
  /** The groups come after what is in them. Only the first of each group has its name. */
  readonly levels: Array<Map<number, string>>;
  format: string;
}

interface Series {
  name: string;
  categories: Points;
  values: Points;
  readonly labels: Points;
}

const noPoints = (): Points => ({ levels: [], format: '' });
/** Stands in a label for what the chart puts there itself. */
const PLACEHOLDER = /^\[[A-Z ]+\]$/;
/** Looks, and numbers that only draw something. */
const NO_TEXT: ReadonlySet<string> = new Set(['spPr', 'txPr', 'errBars', 'trendline', 'bubbleSize', 'externalData', 'printSettings', 'pivotFmts']);

class ChartReader implements XmlHandler {
  title = '';
  readonly axes: string[] = [];
  readonly series: Series[] = [];
  startsIn1904 = false;

  private readonly path: string[] = [];
  /** Newer kinds of charts keep their data apart. */
  private readonly data = new Map<string, Pick<Series, 'categories' | 'values'>>();
  private points: Points | undefined;
  private at = 0;
  /** What is being read; the texts of points go to `points`. */
  private reading: { readonly of: 'title' | 'axis' | 'name' | 'label' | 'point'; text: string } | undefined;

  get wantsText(): boolean {
    const last = this.path.at(-1);
    return last === 't' || last === 'v' || last === 'pt' || last === 'formatCode';
  }

  open(name: string, tag: string): boolean | void {
    if (NO_TEXT.has(name)) return false;
    const parent = this.path.at(-1);
    this.path.push(name);
    const series = this.series.at(-1);
    switch (name) {
      case 'date1904': this.startsIn1904 = isOn(tag); return;
      case 'title': this.reading = { of: parent === 'chart' ? 'title' : 'axis', text: '' }; return;
      case 'ser': case 'series': this.series.push({ name: '', categories: noPoints(), values: noPoints(), labels: noPoints() }); return;
      case 'tx': if (parent === 'ser' || parent === 'series') this.reading = { of: 'name', text: '' }; return;
      case 'cat': case 'xVal': this.points = series?.categories; return;
      case 'val': case 'yVal': this.points = series?.values; return;
      case 'datalabelsRange': this.points = series?.labels; return;
      case 'data': this.data.set(attribute(tag, 'id') ?? '', { categories: noPoints(), values: noPoints() }); return;
      case 'strDim': case 'numDim': this.points = [...this.data.values()].at(-1)?.[name === 'strDim' ? 'categories' : 'values']; return;
      case 'dataId': if (series) Object.assign(series, this.data.get(attribute(tag, 'val') ?? '')); return;
      case 'lvl':
        this.points?.levels.push(new Map());
        if (this.points) this.points.format += attribute(tag, 'formatCode') ?? '';
        return;
      case 'pt':
        this.at = Number(attribute(tag, 'idx')) || 0;
        if (this.points && !this.reading) this.reading = { of: 'point', text: '' };
        else this.apart(' ');
        return;
      case 'dLbl': this.reading = { of: 'label', text: '' }; return;
      case 'idx': if (parent === 'dLbl') this.at = Number(attribute(tag, 'val')) || 0; return;
      case 'p': this.apart('\n'); return;
      default:
    }
  }

  close(name: string): void {
    this.path.pop();
    const read = this.reading;
    const text = read?.text.trim() ?? '';
    const series = this.series.at(-1);
    if (name === 'title') {
      if (read?.of === 'title') this.title = text;
      else if (text !== '') this.axes.push(text);
    } else if (name === 'tx' && read?.of === 'name') {
      if (series) series.name = text;
    } else if (name === 'dLbl') {
      if (text !== '' && !PLACEHOLDER.test(text) && series) {
        if (series.labels.levels.length === 0) series.labels.levels.push(new Map());
        series.labels.levels[0]?.set(this.at, text);
      }
    } else if (name === 'pt' && read?.of === 'point') {
      if (this.points?.levels.length === 0) this.points.levels.push(new Map());
      this.points?.levels.at(-1)?.set(this.at, text);
    } else {
      if (['cat', 'xVal', 'val', 'yVal', 'datalabelsRange', 'strDim', 'numDim'].includes(name)) this.points = undefined;
      return;
    }
    this.reading = undefined;
  }

  text(text: string): void {
    if (this.path.at(-1) === 'formatCode') {
      if (this.points) this.points.format += text;
    } else if (this.reading && text.trim() !== '') this.reading.text += text;
  }

  private apart(sign: string): void {
    if (this.reading && this.reading.text !== '') this.reading.text += sign;
  }
}

/** The texts of the points with these numbers, each with the names of the groups it is in. */
function textsOf({ levels, format }: Points, numbers: readonly number[], startsIn1904: boolean): readonly string[] {
  const style = numberStyle(0, format);
  const now = levels.map(() => '');
  return numbers.map((number) => {
    for (const [i, level] of levels.entries()) now[i] = level.get(number) ?? (i === 0 ? '' : now[i] ?? '');
    const text = now.toReversed().filter(Boolean).join(', ');
    // Only numbers have a format.
    return format === '' ? text : shownNumber(text, style, startsIn1904);
  });
}

/** `hasData`: whether what it shows is to be told too. In an Excel file that is in the cells. */
function chartBlocks(xml: string, hasData: boolean): readonly DocxBlock[] {
  const chart = new ChartReader();
  readXml(xml, chart);
  const { title, axes, series, startsIn1904 } = chart;
  const names = series.map(({ name }) => name).filter(Boolean);
  const lines = [`Chart${title === '' ? '' : `: ${title}`}`, ...(axes.length > 0 ? [`Axes: ${axes.join(', ')}`] : [])];
  const levels = series.flatMap((one) => [one.categories, one.values, one.labels].flatMap((points) => points.levels));
  const numbers = [...new Set(levels.flatMap((level) => [...level.keys()]))].sort((a, b) => a - b);
  if (!hasData || numbers.length === 0) {
    if (names.length > 0) lines.push(`Series: ${names.join(', ')}`);
    const said = series.flatMap((one) => one.labels.levels.flatMap((level) => [...level.values()]));
    if (said.length > 0) lines.push(`Labels: ${said.join(', ')}`);
    return lines.length > 1 || title !== '' ? [{ kind: 'paragraph', text: lines.join('\n') }] : [];
  }
  if (numbers.length * series.length > 100_000 + 10 * levels.reduce((sum, level) => sum + level.size, 0)) throw new DamagedDocument('It has too many empty rows to be real.');
  const categories = series.map((one) => textsOf(one.categories, numbers, startsIn1904));
  const [first = []] = categories;
  const values = series.map((one) => textsOf(one.values, numbers, startsIn1904));
  const labels = series.map((one) => textsOf(one.labels, numbers, startsIn1904));
  // Each can have places of its own along the axis.
  const isApart = categories.map((own) => own.some((name, i) => name !== '' && name !== first[i]));
  const rows = numbers.map((number, i) => [
    first[i] || String(number + 1),
    ...series.map((_, n) => {
      const value = `${isApart[n] ? `${categories[n]?.[i] ?? ''}: ` : ''}${values[n]?.[i] ?? ''}`;
      const label = labels[n]?.[i] ?? '';
      return label === '' ? value : `${value} (${label})`;
    }),
  ]);
  return [
    { kind: 'paragraph', text: lines.join('\n') },
    { kind: 'table', rows: [...(names.length > 0 ? [['', ...series.map(({ name }) => name)]] : []), ...rows] },
  ];
}

// --- SmartArt --------------------------------------------------------------------------------------

class DiagramReader extends BlockReader {
  /** What stands below what. */
  readonly places: string[] = [];

  constructor(links: ReadonlyMap<string, string>) {
    super({ remarks: ['pt'], links });
  }

  override open(name: string, tag: string): boolean | void {
    if (name === 'cxn') this.places.push(tag);
    return super.open(name, tag);
  }
}

function diagramBlocks(xml: string, links: ReadonlyMap<string, string>): readonly DocxBlock[] {
  const reader = new DiagramReader(links);
  readXml(xml, reader);
  const texts = new Map<string, string>();
  const first: string[] = [];
  for (const { tag, text } of reader.takeRemarks()) {
    const id = attribute(tag, 'modelId') ?? '';
    if (attribute(tag, 'type') === 'doc') first.push(id);
    if (text !== '') texts.set(id, text);
  }
  const below = new Map<string, Array<{ readonly id: string; readonly place: number }>>();
  for (const tag of reader.places) {
    // The others say how it is drawn.
    if ((attribute(tag, 'type') ?? 'parOf') !== 'parOf') continue;
    const above = attribute(tag, 'srcId') ?? '';
    const others = below.get(above) ?? [];
    others.push({ id: attribute(tag, 'destId') ?? '', place: Number(attribute(tag, 'srcOrd')) || 0 });
    below.set(above, others);
  }
  const blocks: DocxBlock[] = [];
  const seen = new Set<string>();
  // What hangs on nothing comes at the end.
  const next = [...[...texts.keys()].reverse(), ...first].map((id) => ({ id, level: 0 }));
  for (let one = next.pop(); one; one = next.pop()) {
    const { id, level } = one;
    if (seen.has(id)) continue;
    seen.add(id);
    const text = texts.get(id);
    if (text !== undefined) blocks.push({ kind: 'paragraph', text, listLevel: Math.min(level, 8) });
    for (const inner of (below.get(id) ?? []).sort((a, b) => b.place - a.place)) next.push({ id: inner.id, level: text === undefined ? level : level + 1 });
  }
  return blocks;
}

// ---------------------------------------------------------------------------------------------------

async function blocksOfPart(archive: Archive, { type, target }: Relation, hasData: boolean): Promise<readonly DocxBlock[]> {
  switch (type) {
    case 'chart': case 'chartEx': {
      const blocks = [...chartBlocks(await archive.text(target), hasData)];
      for (const shapes of targetsOf(await relationsOf(archive, target), 'chartUserShapes')) {
        const reader = new BlockReader();
        readXml(await archive.text(shapes), reader);
        blocks.push(...reader.blocks);
      }
      return blocks;
    }
    case 'diagramData': return diagramBlocks(await archive.text(target), linksOf(await relationsOf(archive, target)));
    // Few files have one, and it takes much to read a page of the web.
    case 'aFChunk': return (await import('./docx-embedded.ts')).embeddedBlocks(archive, target);
    default: return [];
  }
}

/** What the charts, the SmartArt graphics and the like of a part say, by the ids with which it refers to them. */
export async function drawnIn(archive: Archive, relations: ReadonlyMap<string, Relation>, hasData = true): Promise<Map<string, readonly DocxBlock[]>> {
  const drawn = new Map<string, readonly DocxBlock[]>();
  for (const [id, relation] of relations) {
    const blocks = await archive.keepsOnly(() => blocksOfPart(archive, relation, hasData)).catch((err: unknown): readonly DocxBlock[] => {
      archive.throwIfAborted();
      const what = relation.type === 'aFChunk' ? `The document "${relation.target}", which stands here,` : 'A drawing here';
      return [{ kind: 'paragraph', text: `[${what} can't be read. ${err instanceof Error ? err.message : String(err)}]` }];
    });
    if (blocks.length > 0) drawn.set(id, blocks);
  }
  return drawn;
}
