import { useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Network } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { usePlaceState } from '../lib/page-state.ts';
import { isRead, isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { KnowledgeEntry } from './KnowledgeEntry.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

/** Entries that are read at a time. */
const ENTRIES_AT_A_TIME = 60;
const MAX_ENTRIES_PER_CALL = 1_000;
/** So many have room for their names below them. More stand in rings, with their names turned outward. */
const FEW_ENTRIES = 12;
const FEW_WIDTH = 680;
const FIRST_RING = 134;
/** The room a name takes along its ring, and out to the next one. */
const NAME_ROOM = { along: 14, out: 160 };
const TYPING_PAUSE_MS = 150;

interface Ring {
  readonly radius: number;
  readonly entries: number;
}

function ringsOf(entries: number): readonly Ring[] {
  const rings: Ring[] = [];
  for (let left = entries, radius = FIRST_RING; left > 0; radius += NAME_ROOM.out) {
    const inRing = Math.min(left, Math.floor((2 * Math.PI * radius) / NAME_ROOM.along));
    rings.push({ radius, entries: inRing });
    left -= inRing;
  }
  return rings;
}

interface Place {
  readonly x: number;
  readonly y: number;
  /** Where the name is turned to. Missing where it stands below. */
  readonly angle?: number;
}

function layOut(entries: number): { readonly width: number; readonly height: number; readonly places: readonly Place[] } {
  if (entries <= FEW_ENTRIES) {
    const height = Math.max(260, 220 + entries * 10);
    const center = { x: FEW_WIDTH / 2, y: height / 2 };
    return {
      width: FEW_WIDTH,
      height,
      places: entries === 1 ? [center] : Array.from({ length: entries }, (_, i) => {
        const angle = (i / entries) * Math.PI * 2 - Math.PI / 2;
        return { x: center.x + Math.cos(angle) * FEW_WIDTH * 0.36, y: center.y + Math.sin(angle) * height * 0.34 };
      }),
    };
  }
  const rings = ringsOf(entries);
  const center = rings.at(-1)!.radius + NAME_ROOM.out;
  return {
    width: center * 2,
    height: center * 2,
    places: rings.flatMap((ring) => Array.from({ length: ring.entries }, (_, i) => {
      const angle = (i / ring.entries) * Math.PI * 2 - Math.PI / 2;
      return { x: center + Math.cos(angle) * ring.radius, y: center + Math.sin(angle) * ring.radius, angle };
    })),
  };
}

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

/** Without the characters that XML can't hold: with one of them in a title no browser would draw the picture. */
function escapeXml(value: string): string {
  return value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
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
  const { width, height, places } = layOut(nodes.length);
  const isFew = nodes.length <= FEW_ENTRIES;
  const positions = new Map(nodes.map((node, i) => [node.id, places[i]!]));

  const edgeLines = edges
    .map((edge) => {
      const from = positions.get(edge.fromId);
      const to = positions.get(edge.toId);
      if (!from || !to) return '';
      const isOfSelected = edge.fromId === selectedId || edge.toId === selectedId;
      const mx = (from.x + to.x) / 2;
      const my = (from.y + to.y) / 2;
      return [
        `<line x1="${from.x.toFixed(1)}" y1="${from.y.toFixed(1)}" x2="${to.x.toFixed(1)}" y2="${to.y.toFixed(1)}" stroke="${escapeXml(isOfSelected ? palette.nodeStroke : palette.edgeStroke)}" stroke-width="1.5" />`,
        // The words on many links would cover each other
        isFew || isOfSelected
          ? `<text x="${mx.toFixed(1)}" y="${(my - 4).toFixed(1)}" fill="${escapeXml(palette.muted)}" font-size="9" font-family="sans-serif" text-anchor="middle">${escapeXml(firstChars(edge.relation.replaceAll('_', ' '), 18))}</text>`
          : '',
      ].join('');
    })
    .join('');

  const size = isFew ? 11 : 4;
  const nodeCircles = nodes
    .map((node) => {
      const { x, y, angle } = positions.get(node.id)!;
      const active = node.id === selectedId;
      const label = escapeXml(node.title.length > 22 ? `${firstChars(node.title, 21)}…` : node.title);
      // Turned around on the left half, where it would stand on its head
      const isTurned = angle !== undefined && Math.cos(angle) < -1e-6;
      const nameAt = angle === undefined
        ? `x="${x.toFixed(1)}" y="${(y + 24).toFixed(1)}" text-anchor="middle"`
        : `x="${(x + (isTurned ? -10 : 10)).toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="${isTurned ? 'end' : 'start'}" transform="rotate(${((angle * 180) / Math.PI + (isTurned ? 180 : 0)).toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)})"`;
      return [
        `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${active ? size + 4 : size}" fill="${escapeXml(active ? palette.nodeActiveFill : palette.nodeFill)}" stroke="${escapeXml(active ? palette.nodeActiveStroke : palette.nodeStroke)}" stroke-width="2" />`,
        `<text ${nameAt} fill="${escapeXml(palette.text)}" font-size="11"${active ? ' font-weight="bold"' : ''} font-family="sans-serif">${label}</text>`,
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
}) {
  const { client, isConnected, refreshNonce } = props;
  const [found, setFound] = useState(EMPTY_MAP);
  const { nodes, edges } = found;
  const foundRef = useRef(found);
  foundRef.current = found;
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [selectedId, setSelectedId] = usePlaceState<string | null>('knowledge.selected', null);
  const [searchText, setSearchText] = useState('');
  /** `searchText` after a pause in typing. */
  const [searched, setSearched] = useState('');
  const [showRawJson, setShowRawJson] = usePlaceState('knowledge.asText', false);
  const { readings, load } = useReadings(client);
  const [loading, setLoading] = useState(false);
  const [palette, setPalette] = useState<KnowledgeSvgPalette>(readThemePalette);
  const genRef = useRef(0);
  const prevClientRef = useRef<GoodVibesClient | null>(client);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      const isFirst = !prevClientRef.current;
      prevClientRef.current = client;
      genRef.current += 1;
      if (isFirst) return;
      setFound(EMPTY_MAP);
      setSearchText('');
      setSearched('');
      setSelectedId(null);
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const obs = new MutationObserver(() => setPalette(readThemePalette()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  /** Reads the map as far as it is shown, or further. */
  const loadGraph = (why: WhyRead, isMore = false): Promise<void> => load('map', async (from) => {
    // Counted here, for a reading that waits for the answer to a press must not make that answer an old one
    const gen = ++genRef.current;
    setLoading(true);
    try {
      const query = searched.trim();
      const { current: before } = foundRef;
      const isSameSearch = before.query === query;
      let next: ShownMap = isMore && isSameSearch ? before : { ...EMPTY_MAP, query };
      let read = next.nodes.length;
      const wanted = isMore ? read + ENTRIES_AT_A_TIME : Math.max(ENTRIES_AT_A_TIME, isSameSearch ? before.nodes.length : 0);
      do {
        const page = await from.call<{ nodes: GraphNode[]; edges: GraphEdge[]; totalNodeCount: number }>(
          'knowledge.graph',
          { limit: Math.min(MAX_ENTRIES_PER_CALL, wanted - read), offset: read, ...(query ? { query } : {}) },
        );
        if (genRef.current !== gen) return false;
        read += page.nodes.length;
        next = {
          query,
          nodes: withoutRepeats(next.nodes, page.nodes),
          edges: withoutRepeats(next.edges, page.edges),
          total: page.nodes.length > 0 ? page.totalNodeCount : read,
        };
      } while (read < Math.min(wanted, next.total));
      // The reading that waited for this one begins before it is drawn
      foundRef.current = next;
      setFound(next);
      return true;
    } finally {
      if (genRef.current === gen) setLoading(false);
    }
  }, why);
  useReadingByItself(client, isConnected, refreshNonce, (why) => void loadGraph(why), searched);

  useEffect(() => {
    if (searchText === searched) return undefined;
    const typingPause = setTimeout(() => setSearched(searchText), TYPING_PAUSE_MS);
    return () => clearTimeout(typingPause);
  }, [searchText, searched]);

  // The first ring is in the middle
  const { width } = useMemo(() => layOut(nodes.length), [nodes.length]);
  const hasRings = nodes.length > FEW_ENTRIES;
  useOnChange([width, showRawJson], () => {
    const frame = frameRef.current;
    if (!frame) return;
    frame.scrollLeft = (frame.scrollWidth - frame.clientWidth) / 2;
    frame.scrollTop = (frame.scrollHeight - frame.clientHeight) / 2;
  });

  const svgUri = useMemo(
    () => (nodes.length > 0 ? buildKnowledgeSvgDataUri(nodes, edges, selectedId, palette) : ''),
    [nodes, edges, selectedId, palette],
  );

  const inAll = `${nodes.length < found.total ? `${nodes.length} of ${found.total}` : nodes.length} ${found.total === 1 ? 'entry' : 'entries'}${found.query && ' found'}`;

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong><Network size={14} /> Knowledge Map{isRead(readings['map']) && ` (${inAll} · ${edges.length} link${edges.length === 1 ? '' : 's'})`}</strong>
        <button type="button" className="gv-btn" style={{ flex: 'none' }} onClick={() => setShowRawJson((v) => !v)}>
          <Code2 size={12} /> {showRawJson ? 'As a Map' : 'As Text'}
        </button>
      </div>

      <LoadStatusLine reading={readings['map']} what="The entries of the map" onLoad={() => void loadGraph({ isByPerson: true })} />

      {isUpToDate(readings['map']) && nodes.length === 0 && !found.query && !searchText ? (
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
                <div ref={frameRef} className="gv-knowledge-svg-frame" style={hasRings ? { maxHeight: '70vh' } : undefined}>
                  <img
                    src={svgUri}
                    alt={`Map of ${inAll} and ${edges.length} link${edges.length === 1 ? '' : 's'}`}
                    className="gv-knowledge-svg-img"
                    style={hasRings ? { width, maxWidth: 'none', margin: '0 auto' } : undefined}
                  />
                </div>
              )}
              {nodes.length < found.total && (
                <button type="button" className="gv-btn" disabled={loading} onClick={() => void loadGraph({ isByPerson: true }, true)}>
                  {loading ? 'Loading…' : `Show ${Math.min(ENTRIES_AT_A_TIME, found.total - nodes.length)} More`}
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
              {selectedId && <KnowledgeEntry key={selectedId} client={client} isConnected={isConnected} id={selectedId} changes={refreshNonce} onOpen={setSelectedId} />}
            </>
          )}
        </>
      ) : null}
    </div>
  );
}
