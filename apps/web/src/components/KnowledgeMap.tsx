import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Network, RefreshCw } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { KnowledgeEntry } from './KnowledgeEntry.tsx';

/** More of them would stand on each other. The search finds the others. */
const MAP_ENTRIES = 60;
const TYPING_PAUSE_MS = 150;

export interface GraphNode {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly updatedAt: number;
}

export interface GraphEdge {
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
  const width = 680;
  const height = Math.max(260, Math.min(460, 220 + nodes.length * 10));
  const cx = width / 2;
  const cy = height / 2;
  const rx = Math.max(120, width * 0.36);
  const ry = Math.max(80, height * 0.34);

  const positions = new Map<string, { x: number; y: number }>();
  nodes.forEach((node, idx) => {
    const angle = (idx / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2;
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

export function KnowledgeMap(props: {
  readonly client: GoodVibesClient | null;
  readonly refreshNonce: number;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, refreshNonce, onNotify } = props;
  const [nodes, setNodes] = useState<GraphNode[]>([]);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  /** `searchText` after a pause in typing. */
  const [searched, setSearched] = useState('');
  /** The search that `nodes` belong to, and how many entries it has found in all. */
  const [found, setFound] = useState({ query: '', total: 0 });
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
      setNodes([]);
      setEdges([]);
      setFound({ query: '', total: 0 });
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

  const loadGraph = useCallback(async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    const gen = ++genRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const query = searched.trim();
      const res = await reqClient.call<{ nodes: GraphNode[]; edges: GraphEdge[]; totalNodeCount: number }>(
        'knowledge.graph',
        { limit: MAP_ENTRIES, ...(query ? { query } : {}) },
      );
      if (genRef.current !== gen || activeClientRef.current !== reqClient) return;
      setNodes(res.nodes ?? []);
      setEdges(res.edges ?? []);
      setFound({ query, total: res.totalNodeCount });
    } catch (err) {
      if (genRef.current !== gen || activeClientRef.current !== reqClient) return;
      const msg = errMsg(err);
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
              {JSON.stringify({ nodes, edges }, null, 2)}
            </pre>
          ) : (
            <>
              {svgUri && (
                <div className="gv-knowledge-svg-frame">
                  <img
                    src={svgUri}
                    alt={`Map of ${inAll} and ${edges.length} link${edges.length === 1 ? '' : 's'}`}
                    className="gv-knowledge-svg-img"
                  />
                </div>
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
              {selectedId && <KnowledgeEntry client={client} id={selectedId} changes={refreshNonce} onOpen={setSelectedId} />}
            </>
          )}
        </>
      ) : null}
    </div>
  );
}
