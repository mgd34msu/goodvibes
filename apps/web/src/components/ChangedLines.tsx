import { memo, useMemo } from 'react';
import { changeRows } from '@goodvibes/client-runtime';
import { DiffLine, DiffRows } from './DiffRows.tsx';

const COLORS = { context: '', added: 'add', removed: 'del', hunk: 'hunk', file: 'meta' } as const;

/** The lines a call has changed or is about to change, in a box that scrolls. `rest` says what is missing at their end. */
export const ChangedLines = memo(function ChangedLines({ text, maxHeight, rest }: {
  readonly text: string;
  readonly maxHeight: number;
  readonly rest?: string | undefined;
}) {
  const rows = useMemo(() => changeRows(text), [text]);
  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 'var(--radius-sm)', overflow: 'hidden', flexShrink: 0 }}>
      <DiffRows
        count={rows.length}
        maxHeight={maxHeight}
        row={(at) => {
          const { kind, sign, text: words } = rows[at]!;
          return <DiffLine key={at} kind={COLORS[kind]} sign={sign} text={words} />;
        }}
      >
        {rest && <DiffLine kind="meta" text={rest} />}
      </DiffRows>
    </div>
  );
});
