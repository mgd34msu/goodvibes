import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Network, RefreshCw } from 'lucide-react';
import { whyNotLoaded, type GoodVibesClient } from '@goodvibes/client-runtime';
import { KnowledgeEntry } from './KnowledgeEntry.tsx';

/** Entries that are read and drawn at a time, in one ring each. More of them in a ring would stand on each other. */
const RING_ENTRIES = 60;
const MAX_ENTRIES_PER_CALL = 1_000;
const RING_WIDTH = 680;
/** How much further out the next ring is. */
const NEXT_RING = { x: 150, y: 95 };
const TYPING_PAUSE_MS = 150;

const ringsOf = (entries: number): number => Math.max(1, Math.ceil(entries / RING_ENTRIES));
const mapWidth = (entries: number): number => RING_WIDTH + (ringsOf(entries) - 1) * 2 * NEXT_RING.x;

export interface GraphNode {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly updatedAt: number;
  /** Always empty here: the map is read without the texts of the entries. */
  readonly body?: string | undefined;
}

export interface GraphEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly relation: string;
}

export interface KnowledgeSvgPalette {
  readonly bg: string;
  readonly nodeFill: string;
  readonly nodeActiveFill: string;
  readonly nodeStroke: string;
  readonly nodeActiveStroke: string;
  readonly edgeStroke: string;
  readonly text: string;
  readonly muted: string;
}

function readThemePalette(): KnowledgeSvgPalette {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return {
      bg: '#0b0e14',
      nodeFill: '#171d2a',
      nodeActiveFill: '#2dd4bf',
      nodeStroke: '#2dd4bf',
      nodeActiveStroke: '#e8edf5',
      edgeStroke: '#33415a',
      text: '#e8edf5',
      muted: '#9aa7bd',
    };
  }
  const styles = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string): string => styles.getPropertyValue(name).trim() || fallback;
  return {
    bg: v('--bg-canvas', '#0b0e14'),
    nodeFill: v('--bg-elevated', '#171d2a'),
    nodeActiveFill: v('--accent', '#2dd4bf'),
    nodeStroke: v('--accent', '#2dd4bf'),
    nodeActiveStroke: v('--text-primary', '#e8edf5'),
    edgeStroke: v('--border', '#33415a'),
    text: v('--text-primary', '#e8edf5'),
    muted: v('--text-muted', '#9aa7bd'),
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildKnowledgeSvgDataUri(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  selectedId: string | null,
  palette: KnowledgeSvgPalette = readThemePalette(),
): string {
  const ringHeight = Math.max(260, Math.min(460, 220 + nodes.length * 10));
  const width = mapWidth(nodes.length);
  const height = ringHeight + (ringsOf(nodes.length) - 1) * 2 * NEXT_RING.y;
  const cx = width / 2;
  const cy = height / 2;

  const positions = new Map<string, { x: number; y: number }>();
  nodes.forEach((node, idx) => {
    const ring = Math.floor(idx / RING_ENTRIES);
    const inRing = Math.min(RING_ENTRIES, nodes.length - ring * RING_ENTRIES);
    const angle = ((idx % RING_ENTRIES) / inRing) * Math.PI * 2 - Math.PI / 2;
    const rx = RING_WIDTH * 0.36 + ring * NEXT_RING.x;
    const ry = ringHeight * 0.34 + ring * NEXT_RING.y;
    const x = nodes.length === 1 ? cx : cx + Math.cos(angle) * rx;
    const y = nodes.length === 1 ? cy : cy + Math.sin(angle) * ry;
    positions.set(node.id, { x, y });
  });

  const edgeLines = edges
    .map((edge) => {
      const from = positions.get(edge.fromId);
      const to = positions.get(edge.toId);
      if (!from || !to) return '';
      const mx = (from.x + to.x) / 2;
      const my = (from.y + to.y) / 2;
      const rel = escapeXml(edge.relation.slice(0, 18));
      return [
        `<line x1="${from.x.toFixed(1)}" y1="${from.y.toFixed(1)}" x2="${to.x.toFixed(1)}" y2="${to.y.toFixed(1)}" stroke="${escapeXml(palette.edgeStroke)}" stroke-width="1.5" />`,
        `<text x="${mx.toFixed(1)}" y="${(my - 4).toFixed(1)}" fill="${escapeXml(palette.muted)}" font-size="9" font-family="sans-serif" text-anchor="middle">${rel}</text>`,
      ].join('');
    })
    .join('');

  const nodeCircles = nodes
    .map((node) => {
      const pos = positions.get(node.id)!;
      const active = node.id === selectedId;
      const label = escapeXml(node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title);
      return [
        `<circle cx="${pos.x.toFixed(1)}" cy="${pos.y.toFixed(1)}" r="${active ? 15 : 11}" fill="${escapeXml(active ? palette.nodeActiveFill : palette.nodeFill)}" stroke="${escapeXml(active ? palette.nodeActiveStroke : palette.nodeStroke)}" stroke-width="2" />`,
        `<text x="${pos.x.toFixed(1)}" y="${(pos.y + 24).toFixed(1)}" fill="${escapeXml(palette.text)}" font-size="11" font-family="sans-serif" text-anchor="middle">${label}</text>`,
      ].join('');
    })
    .join('');

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `<rect width="100%" height="100%" fill="${escapeXml(palette.bg)}" rx="8" />`,
    edgeLines,
    nodeCircles,
    '</svg>',
  ].join('');

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

interface ShownMap {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  /** The search that `nodes` belong to, and how many entries it has found in all. */
  readonly query: string;
  readonly total: number;
}

const EMPTY_MAP: ShownMap = { nodes: [], edges: [], query: '', total: 0 };

function withoutRepeats<T extends { readonly id: string }>(before: readonly T[], more: readonly T[]): readonly T[] {
  return [...new Map([...before, ...more].map((item) => [item.id, item])).values()];
}

export function KnowledgeMap(props: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly refreshNonce: number;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, isConnected, refreshNonce, onNotify } = props;
  const [found, setFound] = useState(EMPTY_MAP);
  const { nodes, edges } = found;
  const foundRef = useRef(found);
  foundRef.current = found;
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  /** `searchText` after a pause in typing. */
  const [searched, setSearched] = useState('');
  const [showRawJson, setShowRawJson] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [palette, setPalette] = useState<KnowledgeSvgPalette>(readThemePalette);
  const genRef = useRef(0);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      genRef.current += 1;
      setFound(EMPTY_MAP);
      setSearchText('');
      setSearched('');
      setSelectedId(null);
      setLoadError(null);
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const obs = new MutationObserver(() => setPalette(readThemePalette()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  /** Reads the map as far as it is shown, or one ring further out. */
  const loadGraph = useCallback(async (isMore = false): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    const gen = ++genRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const query = searched.trim();
      const { current: before } = foundRef;
      const isSameSearch = before.query === query;
      let next: ShownMap = isMore && isSameSearch ? before : { ...EMPTY_MAP, query };
      let read = next.nodes.length;
      const wanted = isMore ? read + RING_ENTRIES : Math.max(RING_ENTRIES, isSameSearch ? before.nodes.length : 0);
      do {
        const page = await reqClient.call<{ nodes: GraphNode[]; edges: GraphEdge[]; totalNodeCount: number }>(
          'knowledge.graph',
          { limit: Math.min(MAX_ENTRIES_PER_CALL, wanted - read), offset: read, ...(query ? { query } : {}) },
        );
        if (genRef.current !== gen || activeClientRef.current !== reqClient) return;
        read += page.nodes.length;
        next = {
          query,
          nodes: withoutRepeats(next.nodes, page.nodes),
          edges: withoutRepeats(next.edges, page.edges),
          total: page.nodes.length > 0 ? page.totalNodeCount : read,
        };
      } while (read < Math.min(wanted, next.total));
      setFound(next);
    } catch (err) {
      if (genRef.current !== gen || activeClientRef.current !== reqClient) return;
      const msg = whyNotLoaded(err);
      setLoadError(msg);
      onNotify(msg, 'error');
    } finally {
      if (genRef.current === gen && activeClientRef.current === reqClient) setLoading(false);
    }
  }, [client, onNotify, searched]);

  useEffect(() => {
    void loadGraph();
    return () => {
      genRef.current += 1;
    };
  }, [loadGraph, refreshNonce]);

  useEffect(() => {
    if (searchText === searched) return undefined;
    const typingPause = setTimeout(() => setSearched(searchText), TYPING_PAUSE_MS);
    return () => clearTimeout(typingPause);
  }, [searchText, searched]);

  // The first ring is in the middle
  const rings = ringsOf(nodes.length);
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    frame.scrollLeft = (frame.scrollWidth - frame.clientWidth) / 2;
    frame.scrollTop = (frame.scrollHeight - frame.clientHeight) / 2;
  }, [rings, showRawJson]);

  const svgUri = useMemo(
    () => (nodes.length > 0 ? buildKnowledgeSvgDataUri(nodes, edges, selectedId, palette) : ''),
    [nodes, edges, selectedId, palette],
  );

  const inAll = `${nodes.length < found.total ? `${nodes.length} of ${found.total}` : nodes.length} ${found.total === 1 ? 'entry' : 'entries'}${found.query && ' found'}`;

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong><Network size={14} /> Knowledge Map ({inAll} · {edges.length} link{edges.length === 1 ? '' : 's'})</strong>
        <div className="gv-row">
          <button type="button" className="gv-btn" onClick={() => setShowRawJson((v) => !v)}>
            <Code2 size={12} /> {showRawJson ? 'Map' : 'Raw JSON'}
          </button>
          <button type="button" className="gv-btn" disabled={loading} onClick={() => void loadGraph()}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
      </div>

      {loadError && (
        <div className="gv-banner-warn" role="alert">
          The map could not be loaded: {loadError}
        </div>
      )}

      {!loadError && nodes.length === 0 && !found.query && !searchText ? (
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Your entries and the links between them are drawn here.
        </div>
      ) : nodes.length > 0 || found.query || searchText ? (
        <>
          <input
            className="gv-input"
            aria-label="Search the map"
            placeholder="Search the map"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
          />
          {showRawJson ? (
            <pre className="gv-code" style={{ maxHeight: 320, overflow: 'auto' }}>
              {JSON.stringify({ nodes: nodes.map(({ body: _, ...entry }) => entry), edges }, null, 2)}
            </pre>
          ) : (
            <>
              {svgUri && (
                <div ref={frameRef} className="gv-knowledge-svg-frame" style={rings > 1 ? { maxHeight: '70vh' } : undefined}>
                  <img
                    src={svgUri}
                    alt={`Map of ${inAll} and ${edges.length} link${edges.length === 1 ? '' : 's'}`}
                    className="gv-knowledge-svg-img"
                    style={rings > 1 ? { width: `max(100%, ${mapWidth(nodes.length)}px)`, maxWidth: 'none' } : undefined}
                  />
                </div>
              )}
              {nodes.length < found.total && (
                <button type="button" className="gv-btn" disabled={loading} onClick={() => void loadGraph(true)}>
                  {loading ? 'Loading…' : `Show ${Math.min(RING_ENTRIES, found.total - nodes.length)} more`}
                </button>
              )}
              <div className="gv-row-wrap" style={{ maxHeight: 140, overflowY: 'auto' }}>
                {nodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className={`gv-pill gv-truncate ${selectedId === n.id ? 'active' : ''}`}
                    style={{ cursor: 'pointer', display: 'inline-block', maxWidth: '100%' }}
                    aria-pressed={selectedId === n.id}
                    onClick={() => setSelectedId((prev) => (prev === n.id ? null : n.id))}
                  >
                    {n.title}
                  </button>
                ))}
                {nodes.length === 0 && found.query && (
                  <span className="gv-muted" role="status" style={{ fontSize: 12 }}>No entries found for "{found.query}".</span>
                )}
              </div>
              {selectedId && <KnowledgeEntry client={client} isConnected={isConnected} id={selectedId} changes={refreshNonce} onOpen={setSelectedId} />}
            </>
          )}
        </>
      ) : null}
    </div>
  );
}
