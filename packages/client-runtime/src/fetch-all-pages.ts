/** Reads a list that the daemon hands out page by page, up to its end. */
export async function readWholeList<T extends { readonly id: string }>(
  readPage: (offset: number) => Promise<{ readonly items: readonly T[]; readonly total: number }>,
): Promise<T[]> {
  // By id: a row can come twice when something is added in between
  const rows = new Map<string, T>();
  let offset = 0;
  for (;;) {
    const page = await readPage(offset);
    for (const item of page.items) rows.set(item.id, item);
    offset += page.items.length;
    if (page.items.length === 0 || offset >= page.total) return [...rows.values()];
  }
}
