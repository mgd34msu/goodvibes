/** The table of a plugin's panel, as an app gets it: a long one comes in parts, the next one when it is scrolled to. */
export interface PanelTablePart {
  readonly columns: readonly string[];
  /** The first rows, which can be all of them. */
  readonly rows: readonly (readonly string[])[];
  /** How many rows there are in all, for a table that comes in parts. */
  readonly rowCount?: number | undefined;
  /** What its other rows are asked for with. */
  readonly tableId?: string | undefined;
}

/** So many rows come with the panel, and with each part after that. */
export const PANEL_TABLE_ROWS = 200;
/** The most that one call brings. */
export const MAX_PANEL_ROWS_PER_CALL = 1_000;

/** What `plugins.panelRows` is asked with. */
export interface PanelRowsRequest {
  readonly tableId: string;
  readonly offset: number;
  readonly limit: number;
}

/** What it answers. Without rows, the panel has been made again since, or the service doesn't have the old table any more. */
export interface PanelRowsAnswer {
  readonly rows?: PanelTablePart['rows'] | undefined;
}

export const hasMoreRows = ({ rows, rowCount = 0 }: PanelTablePart): boolean => rows.length < rowCount;

/** A panel as the service answers with it. */
interface PanelWithTable {
  readonly structured?: { readonly table?: PanelTablePart | undefined } | undefined;
}

/** How many rows of its table have come so far. */
export const loadedRowsOf = (panel: PanelWithTable | null | undefined): number => panel?.structured?.table?.rows.length ?? 0;

/** The panel with the first `count` rows of its table. `undefined` when the service has no more of them: then it has to be made again. */
export async function panelWithRows<Panel extends PanelWithTable>(
  panel: Panel,
  count: number,
  readRows: (request: PanelRowsRequest) => Promise<PanelRowsAnswer>,
): Promise<Panel | undefined> {
  const { structured } = panel;
  if (!structured?.table) return panel;
  const { tableId, rowCount = 0 } = structured.table;
  const wanted = Math.min(count, rowCount);
  const rows = [...structured.table.rows];
  if (tableId === undefined || rows.length >= wanted) return panel;
  while (rows.length < wanted) {
    const limit = Math.min(MAX_PANEL_ROWS_PER_CALL, wanted - rows.length);
    const more = (await readRows({ tableId, offset: rows.length, limit })).rows;
    if (!more?.length) return undefined;
    rows.push(...more);
  }
  return { ...panel, structured: { ...structured, table: { ...structured.table, rows } } };
}
