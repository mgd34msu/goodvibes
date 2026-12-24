import { memo, useMemo, useState } from 'react';
import { foldSearchText, foldedSearchTerms, holdsEveryTerm } from '@goodvibes/contracts/search-text';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';

export interface HaEntity {
  readonly entity_id: string;
  readonly state: string;
  readonly attributes?: { readonly friendly_name?: unknown } | undefined;
}

export const HaEntityList = memo(function HaEntityList(props: { readonly entities: readonly HaEntity[] }) {
  const [query, setQuery] = useState('');
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const rows = useMemo(() => props.entities.map((entity) => {
    const name = typeof entity.attributes?.friendly_name === 'string' ? entity.attributes.friendly_name : '';
    return { id: entity.entity_id, state: entity.state, name, searchText: foldSearchText(`${entity.entity_id} ${name}`) };
  }), [props.entities]);
  const found = useMemo(() => {
    const terms = foldedSearchTerms(query);
    return terms.length > 0 ? rows.filter((row) => holdsEveryTerm(row.searchText, terms)) : rows;
  }, [rows, query]);
  return (
    <div className="gv-card">
      <strong>Home Assistant Entities ({found.length}{query.trim() && ' found'})</strong>
      <input
        className="gv-input"
        placeholder="Search entities..."
        aria-label="Search Home Assistant entities"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setDrawn(LIST_PAGE_ROWS);
        }}
      />
      <div className="gv-long-list">
        {found.slice(0, drawn).map((row) => (
          <div key={row.id} className="gv-row-between" style={{ fontSize: 12 }}>
            <span><code>{row.id}</code> <span className="gv-muted">{row.name}</span></span>
            <span className="gv-pill gv-truncate" style={{ display: 'inline-block', maxWidth: '50%' }} title={row.state}>{row.state}</span>
          </div>
        ))}
        <ListEnd shown={drawn} hasMore={drawn < found.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
      </div>
    </div>
  );
});
