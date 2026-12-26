/** What a person and a model are told about the pages of a file. */

/** Stands in the place of a page that can't be shown. */
export interface LostPage {
  readonly problem: string;
}

export const isLost = (page: object): page is LostPage => 'problem' in page;

/** "page 3", "pages 1 and 2", "pages 2, 5 to 9 and 12" */
export function namedPages(numbers: readonly number[]): string {
  const runs: Array<{ readonly from: number; to: number }> = [];
  for (const number of numbers) {
    const run = runs.at(-1);
    if (run?.to === number - 1) run.to = number;
    else runs.push({ from: number, to: number });
  }
  const names = runs.flatMap(({ from, to }) => (from === to ? [`${from}`] : to === from + 1 ? [`${from}`, `${to}`] : [`${from} to ${to}`]));
  const shown = names.length > 12 ? [...names.slice(0, 11), `${names.length - 11} more`] : names;
  const list = shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown.join('');
  return `${numbers.length === 1 ? 'page' : 'pages'} ${list}`;
}

/** "Page 2 of "scan.tif" can't be shown: It is damaged.", a sentence for each reason there is. */
export function notesOnLostPages(name: string, pages: readonly object[]): readonly string[] {
  const lost = new Map<string, number[]>();
  pages.forEach((page, i) => { if (isLost(page)) lost.set(page.problem, [...lost.get(page.problem) ?? [], i + 1]); });
  return [...lost].map(([problem, numbers]) => `P${namedPages(numbers).slice(1)} of "${name}" can't be shown: ${problem}`);
}
