import { randomUUID } from 'node:crypto';
import { PANEL_TABLE_ROWS, type PanelTablePart } from '@goodvibes/contracts';

/** So many long tables are kept. The largest a plugin can give at once has about 4 MB. */
const MAX_KEPT_TABLES = 16;

interface KeptTable {
  readonly pluginId: string;
  readonly rows: PanelTablePart['rows'];
}

/** The rows of long tables in plugins' panels. An app gets the first ones with the panel, and the others while the table is scrolled. */
export class PanelTables {
  /** The one that was looked at last comes last. */
  private readonly kept = new Map<string, KeptTable>();

  /** What an app gets with the panel. */
  firstPart(pluginId: string, { columns, rows }: PanelTablePart): PanelTablePart {
    if (rows.length <= PANEL_TABLE_ROWS) return { columns, rows };
    const tableId = randomUUID();
    this.kept.set(tableId, { pluginId, rows });
    for (const longestAgo of this.kept.keys()) {
      if (this.kept.size <= MAX_KEPT_TABLES) break;
      this.kept.delete(longestAgo);
    }
    return { columns, rows: rows.slice(0, PANEL_TABLE_ROWS), rowCount: rows.length, tableId };
  }

  /** `undefined` for a table that is no longer kept. */
  rowsOf(tableId: string, offset: number, limit: number): PanelTablePart['rows'] | undefined {
    const table = this.kept.get(tableId);
    if (!table) return undefined;
    this.kept.delete(tableId);
    this.kept.set(tableId, table);
    return table.rows.slice(offset, offset + limit);
  }

  /** The plugin is gone, or all of them. */
  drop(pluginId?: string): void {
    for (const [tableId, table] of this.kept) {
      if (pluginId === undefined || table.pluginId === pluginId) this.kept.delete(tableId);
    }
  }
}
