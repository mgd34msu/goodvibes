import { useEffect, useMemo, useState } from 'react';
import { Network, RefreshCw } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';

interface GraphNode {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly updatedAt: number;
}

interface GraphEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly relation: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildKnowledgeSvgDataUri(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  selectedId: string | null,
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
        `<line x1="${from.x.toFixed(1)}" y1="${from.y.toFixed(1)}" x2="${to.x.toFixed(1)}" y2="${to.y.toFixed(1)}" stroke="#33415a" stroke-width="1.5" />`,
        `<text x="${mx.toFixed(1)}" y="${(my - 4).toFixed(1)}" fill="#9aa7bd" font-size="9" font-family="sans-serif" text-anchor="middle">${rel}</text>`,
      ].join('');
    })
    .join('');

  const nodeCircles = nodes
    .map((node) => {
      const pos = positions.get(node.id)!;
      const active = node.id === selectedId;
      const label = escapeXml(node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title);
      return [
        `<circle cx="${pos.x.toFixed(1)}" cy="${pos.y.toFixed(1)}" r="${active ? 15 : 11}" fill="${active ? '#2dd4bf' : '#171d2a'}" stroke="${active ? '#e8edf5' : '#2dd4bf'}" stroke-width="2" />`,
        `<text x="${pos.x.toFixed(1)}" y="${(pos.y + 24).toFixed(1)}" fill="#e8edf5" font-size="11" font-family="sans-serif" text-anchor="middle">${label}</text>`,
      ].join('');
    })
    .join('');

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `<rect width="100%" height="100%" fill="#0b0e14" rx="8" />`,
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
  const [loading, setLoading] = useState(false);

  const loadGraph = async (): Promise<void> => {
    if (!client) return;
    setLoading(true);
    try {
      const res = await client.call<{ nodes: GraphNode[]; edges: GraphEdge[] }>('knowledge.graph', { limit: 60 });
      setNodes(res.nodes ?? []);
      setEdges(res.edges ?? []);
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadGraph();
  }, [client, refreshNonce]);

  const svgUri = useMemo(
    () => (nodes.length > 0 ? buildKnowledgeSvgDataUri(nodes, edges, selectedId) : ''),
    [nodes, edges, selectedId],
  );

  const selectedEdges = useMemo(
    () => (selectedId ? edges.filter((e) => e.fromId === selectedId || e.toId === selectedId) : []),
    [edges, selectedId],
  );

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong><Network size={14} /> Knowledge Map ({nodes.length} nodes · {edges.length} edges)</strong>
        <button type="button" className="gv-btn" disabled={loading} onClick={() => void loadGraph()}>
          <RefreshCw size={12} /> Refresh
        </button>
      </div>
      {nodes.length === 0 ? (
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Add knowledge nodes and link them to visualize your local knowledge graph.
        </div>
      ) : (
        <>
          <div className="gv-knowledge-svg-frame">
            <img
              src={svgUri}
              alt={`Knowledge graph with ${nodes.length} nodes and ${edges.length} edges`}
              className="gv-knowledge-svg-img"
            />
          </div>
          <div className="gv-row-wrap">
            {nodes.slice(0, 16).map((n) => (
              <button
                key={n.id}
                type="button"
                className={`gv-pill ${selectedId === n.id ? 'active' : ''}`}
                style={{ cursor: 'pointer' }}
                onClick={() => setSelectedId((prev) => (prev === n.id ? null : n.id))}
              >
                {n.title}
              </button>
            ))}
          </div>
          {selectedId && (
            <div className="gv-muted" style={{ fontSize: 12 }}>
              {selectedEdges.length === 0
                ? 'No linked edges for selected node.'
                : selectedEdges.map((e, i) => {
                    const from = nodes.find((n) => n.id === e.fromId)?.title ?? e.fromId;
                    const to = nodes.find((n) => n.id === e.toId)?.title ?? e.toId;
                    return <div key={i}>{from} <strong>{e.relation}</strong> {to}</div>;
                  })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
