import { memo } from 'react';
import { hasMoreRows, type PanelTablePart } from '@goodvibes/contracts/panel-table';
import { LoadMore } from './LoadMore.tsx';

const HEAD_CELL = { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--line)', fontWeight: 600 } as const;
const CELL = { padding: '5px 8px', borderBottom: '1px solid var(--border-subtle, rgba(255,255,255,0.06))' } as const;

/** The table of a plugin's panel. The rows of a long one come while it is scrolled. */
export function PanelTable({ table, onMoreRows }: {
  readonly table: PanelTablePart;
  readonly onMoreRows?: (() => void) | undefined;
}) {
  const { columns, rows, rowCount = rows.length, tableId } = table;
  const hasMore = hasMoreRows(table);
  return (
    <div>
      <div style={{ overflowX: 'auto' }} data-plugin-panel-table="true">
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>{columns.map((column, i) => <th key={i} style={HEAD_CELL}>{column}</th>)}</tr>
          </thead>
          <tbody>{rows.map((cells, i) => <Row key={i} cells={cells} />)}</tbody>
        </table>
      </div>
      {hasMore && (
        <div className="gv-row-between" style={{ marginTop: 6 }}>
          <span className="gv-muted" style={{ fontSize: 12 }}>
            {rows.length.toLocaleString()} of {rowCount.toLocaleString()} rows
          </span>
          {onMoreRows && <LoadMore key={tableId} shown={rows.length} hasMore onMore={onMoreRows} />}
        </div>
      )}
    </div>
  );
}

const Row = memo(function Row({ cells }: { readonly cells: readonly string[] }) {
  return <tr>{cells.map((cell, i) => <td key={i} style={CELL}>{cell}</td>)}</tr>;
});
