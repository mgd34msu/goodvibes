import { useMemo, useState } from 'react';
import { Copy, Download, FileCode2, X } from 'lucide-react';
import type { MessageRecord } from '@goodvibes/contracts';
import { HighlightedCodeBlock } from '../lib/syntax.tsx';

export interface SessionArtifact {
  readonly id: string;
  readonly title: string;
  readonly language: string;
  readonly content: string;
  readonly messageId: string;
}

/** Extract fenced code/SVG/JSON/Markdown artifacts from assistant messages cleanly without unsafe HTML injection. */
export function extractSessionArtifacts(messages: readonly MessageRecord[]): SessionArtifact[] {
  const out: SessionArtifact[] = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)(?:[ \t]+([^\n]+))?\n([\s\S]*?)```/g;
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.content) continue;
    let match: RegExpExecArray | null;
    let idx = 0;
    while ((match = fenceRe.exec(msg.content)) !== null) {
      const lang = (match[1] ?? 'text').toLowerCase() || 'text';
      const hint = (match[2] ?? '').trim();
      const body = (match[3] ?? '').replace(/\n$/, '');
      if (body.trim().length < 8) continue;
      idx += 1;
      out.push({
        id: `${msg.id}_art_${idx}`,
        title: hint || `${lang.toUpperCase()} Artifact #${out.length + 1}`,
        language: lang,
        content: body,
        messageId: msg.id,
      });
    }
  }
  return out;
}

export function ArtifactsPanel(props: {
  readonly open: boolean;
  readonly messages: readonly MessageRecord[];
  readonly onClose: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { open, messages, onClose, onNotify } = props;
  const artifacts = useMemo(() => extractSessionArtifacts(messages), [messages]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  if (!open) return null;

  const active = artifacts.find((a) => a.id === selectedId) ?? artifacts[artifacts.length - 1];

  const downloadArtifact = (art: SessionArtifact): void => {
    const ext = art.language === 'typescript' || art.language === 'ts' ? 'ts'
      : art.language === 'javascript' || art.language === 'js' ? 'js'
      : art.language === 'python' || art.language === 'py' ? 'py'
      : art.language === 'rust' || art.language === 'rs' ? 'rs'
      : art.language === 'svg' ? 'svg'
      : art.language === 'json' ? 'json'
      : art.language === 'markdown' || art.language === 'md' ? 'md'
      : 'txt';
    const safeName = art.title.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[.-]+/, '').slice(0, 48) || 'artifact';
    const blob = new Blob([art.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName.endsWith(`.${ext}`) ? safeName : `${safeName}.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    onNotify(`Downloaded ${a.download}`, 'success');
  };

  const svgDataUri = active && active.language === 'svg' && active.content.trim().startsWith('<svg')
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(active.content)}`
    : null;

  return (
    <div className="gv-modal-backdrop" onClick={onClose}>
      <div
        className="gv-modal"
        role="dialog"
        aria-label="Session Artifacts"
        style={{ maxWidth: 920, width: '92vw', maxHeight: '84vh', display: 'flex', flexDirection: 'column', gap: 12, padding: 18 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between">
          <div className="gv-row">
            <FileCode2 size={16} />
            <strong>Session Artifacts ({artifacts.length})</strong>
          </div>
          <div className="gv-row">
            <kbd className="gv-kbd">Esc</kbd>
            <button type="button" className="gv-icon-btn" onClick={onClose}><X size={16} /></button>
          </div>
        </div>

        {artifacts.length === 0 ? (
          <div className="gv-muted" style={{ padding: '24px 8px' }}>
            No code, JSON, Markdown, or SVG artifacts generated in this chat yet.
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 12, minHeight: 0, flex: 1, overflow: 'hidden' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, overflowY: 'auto' }}>
              {artifacts.map((art) => (
                <button
                  key={art.id}
                  type="button"
                  className={`gv-nav-item ${active?.id === art.id ? 'active' : ''}`}
                  onClick={() => setSelectedId(art.id)}
                >
                  <span className="gv-truncate">{art.title}</span>
                  <span className="gv-pill">{art.language}</span>
                </button>
              ))}
            </div>
            {active && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, overflow: 'hidden' }}>
                <div className="gv-row-between">
                  <strong>{active.title}</strong>
                  <div className="gv-row">
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => {
                        void navigator.clipboard.writeText(active.content).catch(() => {});
                        onNotify('Copied artifact', 'info');
                      }}
                    >
                      <Copy size={12} /> Copy
                    </button>
                    <button type="button" className="gv-btn gv-btn-accent" onClick={() => downloadArtifact(active)}>
                      <Download size={12} /> Download
                    </button>
                  </div>
                </div>
                {svgDataUri && (
                  <div className="gv-card" style={{ alignItems: 'center', background: '#fff', padding: 12 }}>
                    <img src={svgDataUri} alt={active.title} style={{ maxHeight: 220, maxWidth: '100%' }} />
                  </div>
                )}
                <div style={{ overflow: 'auto', flex: 1 }}>
                  <HighlightedCodeBlock code={active.content} language={active.language} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
