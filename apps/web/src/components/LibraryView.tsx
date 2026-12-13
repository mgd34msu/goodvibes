import { useEffect, useRef, useState } from 'react';
import { BookOpen, Bookmark, Brain, Eye, FileText, Link2, Network, Plus, Sparkles, Trash2, X } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-bridge.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { ConsolidationReceipts } from './ConsolidationReceipts.tsx';
import { KnowledgeMap } from './KnowledgeMap.tsx';
import { KnowledgePacketPanel } from './KnowledgePacketPanel.tsx';

type LibraryTab = 'memory' | 'knowledge' | 'skills' | 'templates' | 'bookmarks';

interface MemoryItem { readonly id: string; readonly scope: string; readonly title: string; readonly content: string; readonly tags: readonly string[] }
interface KnowledgeNode { readonly id: string; readonly title: string; readonly body: string; readonly revision: number }
interface SkillItem { readonly id: string; readonly name: string; readonly description: string; readonly path: string }
interface TemplateItem { readonly id: string; readonly name: string; readonly body: string; readonly variables: readonly string[] }
interface BookmarkItem { readonly id: string; readonly title: string; readonly url: string; readonly tags: readonly string[] }

const TAB_MODULE: Record<LibraryTab, string> = {
  memory: 'mod-memory',
  knowledge: 'mod-knowledge',
  skills: 'mod-skills',
  templates: 'mod-templates',
  bookmarks: 'mod-bookmarks',
};

export function LibraryView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeCwd: string;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onInsertPrompt: (text: string) => void;
}) {
  const { client, state, activeCwd, onNotify, onInsertPrompt } = props;
  const [tab, setTab] = useState<LibraryTab>('memory');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);
  const [readyTab, setReadyTab] = useState<LibraryTab | null>(null);

  const [memQuery, setMemQuery] = useState('');
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');

  const [nodes, setNodes] = useState<KnowledgeNode[]>([]);
  const [knowledgeNonce, setKnowledgeNonce] = useState(0);
  const [nodeTitle, setNodeTitle] = useState('');
  const [nodeBody, setNodeBody] = useState('');
  const [linkFromId, setLinkFromId] = useState('');
  const [linkToId, setLinkToId] = useState('');
  const [linkRelation, setLinkRelation] = useState('relates_to');

  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [skillPreview, setSkillPreview] = useState<{ name: string; content: string } | null>(null);

  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [tplName, setTplName] = useState('');
  const [tplBody, setTplBody] = useState('');
  const [renderModalTpl, setRenderModalTpl] = useState<TemplateItem | null>(null);
  const [renderVars, setRenderVars] = useState<Record<string, string>>({});

  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [bmTitle, setBmTitle] = useState('');
  const [bmUrl, setBmUrl] = useState('');
  const loadGenRef = useRef(0);

  const loadActive = async (): Promise<void> => {
    if (!client) return;
    const targetTab = tab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    setReadyTab(null);
    try {
      if (targetTab === 'memory') {
        const res = memQuery.trim()
          ? await client.call<{ memories: MemoryItem[] }>('memory.search', { query: memQuery.trim() })
          : await client.call<{ memories: MemoryItem[] }>('memory.list', {});
        if (reqGen !== loadGenRef.current) return;
        setMemories(res.memories ?? []);
        setReadyTab('memory');
      } else if (targetTab === 'knowledge') {
        const res = await client.call<{ nodes: KnowledgeNode[] }>('knowledge.search', { query: '' });
        if (reqGen !== loadGenRef.current) return;
        setNodes(res.nodes ?? []);
        setReadyTab('knowledge');
      } else if (targetTab === 'skills') {
        await client.call('skills.discover', { rootDir: activeCwd || '.' });
        if (reqGen !== loadGenRef.current) return;
        const res = await client.call<{ skills: SkillItem[] }>('skills.list', {});
        if (reqGen !== loadGenRef.current) return;
        setSkills(res.skills ?? []);
        setReadyTab('skills');
      } else if (targetTab === 'templates') {
        const res = await client.call<{ templates: TemplateItem[] }>('templates.list', {});
        if (reqGen !== loadGenRef.current) return;
        setTemplates(res.templates ?? []);
        setReadyTab('templates');
      } else if (targetTab === 'bookmarks') {
        const res = await client.call<{ bookmarks: BookmarkItem[] }>('bookmarks.list', {});
        if (reqGen !== loadGenRef.current) return;
        setBookmarks(res.bookmarks ?? []);
        setReadyTab('bookmarks');
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current) return;
      if (isRpcNotFound(err)) setDisabledMod(TAB_MODULE[targetTab]);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (state.connection === 'connected') void loadActive();
    return () => {
      loadGenRef.current += 1;
    };
  }, [tab, state.connection, activeCwd, client]);

  useEffect(() => {
    if (!renderModalTpl) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setRenderModalTpl(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [renderModalTpl]);

  const enableModule = async (modId: string): Promise<void> => {
    if (!client) return;
    try {
      await client.call('modules.setEnabled', { moduleId: modId, enabled: true });
      onNotify(`Enabled ${modId}`, 'success');
      await loadActive();
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><BookOpen size={18} /> Library</h2>
          <div className="gv-muted">Persistent memory, knowledge graph, skills, prompt templates, and bookmarks.</div>
        </div>
        <div className="gv-row-wrap">
          {([
            ['memory', 'Memory', Brain],
            ['knowledge', 'Knowledge', Network],
            ['skills', 'Skills', Sparkles],
            ['templates', 'Templates', FileText],
            ['bookmarks', 'Bookmarks', Bookmark],
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} onClick={() => setTab(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      </div>

      {disabledMod ? (
        <div className="gv-card">
          <strong>Module <code>{disabledMod}</code> is not enabled yet.</strong>
          <p className="gv-muted">Enable this opt-in module live to activate it across WebUI, Desktop, CLI, and agent tools.</p>
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableModule(disabledMod)}>
            Enable {disabledMod}
          </button>
        </div>
      ) : (
        <>
          {tab === 'memory' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Save Durable Memory</strong>
                <input className="gv-input" placeholder="Title" value={memTitle} onChange={(e) => setMemTitle(e.target.value)} />
                <textarea className="gv-input" rows={3} placeholder="Preference, convention, or decision..." value={memContent} onChange={(e) => setMemContent(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!memTitle.trim() || !memContent.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('memory.save', { title: memTitle.trim(), content: memContent.trim() });
                      setMemTitle('');
                      setMemContent('');
                      await loadActive();
                      onNotify('Saved memory', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  <Plus size={13} /> Save Memory
                </button>
              </div>

              <div className="gv-card">
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} placeholder="Search memories..." value={memQuery} onChange={(e) => setMemQuery(e.target.value)} />
                  <button type="button" className="gv-btn" onClick={() => void loadActive()}>Search</button>
                </div>
                {memories.map((m) => (
                  <div key={m.id} className="gv-card">
                    <div className="gv-row-between">
                      <strong>{m.title}</strong>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        onClick={async () => {
                          if (!client) return;
                          try {
                            await client.call('memory.delete', { id: m.id });
                            await loadActive();
                          } catch (err) {
                            onNotify(errMsg(err), 'error');
                          }
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 13 }}>{m.content}</div>
                  </div>
                ))}
              </div>
              {readyTab === 'memory' && (
                <ConsolidationReceipts
                  client={client}
                  onChanged={() => void loadActive()}
                  onNotify={onNotify}
                />
              )}
            </div>
          )}

          {tab === 'knowledge' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Upsert Knowledge Node</strong>
                <input className="gv-input" placeholder="Node title" value={nodeTitle} onChange={(e) => setNodeTitle(e.target.value)} />
                <textarea className="gv-input" rows={4} placeholder="Markdown knowledge content..." value={nodeBody} onChange={(e) => setNodeBody(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!nodeTitle.trim() || !nodeBody.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('knowledge.upsertNode', { title: nodeTitle.trim(), body: nodeBody.trim() });
                      setNodeTitle('');
                      setNodeBody('');
                      setKnowledgeNonce((n) => n + 1);
                      await loadActive();
                      onNotify('Saved knowledge node', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Save Node
                </button>

                {nodes.length >= 2 && (
                  <>
                    <div className="gv-section-label">Link Knowledge Nodes</div>
                    <select className="gv-select" value={linkFromId} onChange={(e) => setLinkFromId(e.target.value)}>
                      <option value="">From node...</option>
                      {nodes.map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
                    </select>
                    <input className="gv-input" placeholder="Relation (e.g. depends_on, relates_to)" value={linkRelation} onChange={(e) => setLinkRelation(e.target.value)} />
                    <select className="gv-select" value={linkToId} onChange={(e) => setLinkToId(e.target.value)}>
                      <option value="">To node...</option>
                      {nodes.map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
                    </select>
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={!linkFromId || !linkToId || !linkRelation.trim() || linkFromId === linkToId}
                      onClick={async () => {
                        if (!client) return;
                        try {
                          await client.call('knowledge.link', { fromId: linkFromId, toId: linkToId, relation: linkRelation.trim() });
                          setKnowledgeNonce((n) => n + 1);
                          onNotify('Linked knowledge nodes', 'success');
                        } catch (err) { onNotify(errMsg(err), 'error'); }
                      }}
                    >
                      <Link2 size={13} /> Link Nodes
                    </button>
                  </>
                )}
              </div>
              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Knowledge Nodes ({nodes.length})</strong>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={async () => {
                      if (!client) return;
                      try {
                        const res = await client.call<{ merged: number }>('knowledge.consolidate', {});
                        setKnowledgeNonce((n) => n + 1);
                        await loadActive();
                        onNotify(res.merged > 0 ? `Consolidated ${res.merged} duplicate node(s)` : 'No duplicate knowledge nodes found', 'info');
                      } catch (err) {
                        onNotify(errMsg(err), 'error');
                      }
                    }}
                  >
                    Consolidate Duplicates
                  </button>
                </div>
                {nodes.map((n) => (
                  <div key={n.id} className="gv-card">
                    <div className="gv-row-between">
                      <strong>{n.title}</strong>
                      <div className="gv-row">
                        <span className="gv-pill">rev {n.revision}</span>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Delete node"
                          onClick={async () => {
                            if (!client) return;
                            try {
                              await client.call('knowledge.deleteNode', { id: n.id });
                              setKnowledgeNonce((n) => n + 1);
                              await loadActive();
                            } catch (err) { onNotify(errMsg(err), 'error'); }
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 13 }}>{(n.body ?? '').slice(0, 220)}</div>
                  </div>
                ))}
              </div>
              {readyTab === 'knowledge' && (
                <>
                  <KnowledgeMap
                    client={client}
                    refreshNonce={knowledgeNonce}
                    onNotify={onNotify}
                  />
                  <KnowledgePacketPanel
                    client={client}
                    onInsertPrompt={onInsertPrompt}
                    onNotify={onNotify}
                  />
                </>
              )}
            </div>
          )}

          {tab === 'skills' && (
            <div className="gv-dest-stack">
              <div className="gv-card">
                <strong>Discovered Workspace Skills ({skills.length})</strong>
                {skills.length === 0 ? (
                  <div className="gv-muted">No SKILL.md files found under the active workspace.</div>
                ) : (
                  skills.map((s) => (
                    <div key={s.id} className="gv-card">
                      <div className="gv-row-between">
                        <div>
                          <strong>{s.name}</strong>
                          <div className="gv-muted" style={{ fontSize: 12 }}>{s.description}</div>
                          <code style={{ fontSize: 11 }}>{s.path}</code>
                        </div>
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={async () => {
                            if (!client) return;
                            try {
                              const res = await client.call<{ skill: { name: string }; content: string }>('skills.read', { id: s.id });
                              setSkillPreview({ name: res.skill?.name ?? s.name, content: res.content ?? '' });
                            } catch (err) { onNotify(errMsg(err), 'error'); }
                          }}
                        >
                          <Eye size={13} /> Preview
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
              {skillPreview && (
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Skill Preview: {skillPreview.name}</strong>
                    <button type="button" className="gv-icon-btn" onClick={() => setSkillPreview(null)}><X size={14} /></button>
                  </div>
                  <pre className="gv-code" style={{ maxHeight: 340, overflowY: 'auto' }}>{skillPreview.content}</pre>
                </div>
              )}
            </div>
          )}

          {tab === 'templates' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Create Prompt Template</strong>
                <input className="gv-input" placeholder="Template name" value={tplName} onChange={(e) => setTplName(e.target.value)} />
                <textarea className="gv-input" rows={4} placeholder="Use {{variable}} placeholders..." value={tplBody} onChange={(e) => setTplBody(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!tplName.trim() || !tplBody.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('templates.save', { name: tplName.trim(), body: tplBody.trim() });
                      setTplName('');
                      setTplBody('');
                      await loadActive();
                      onNotify('Saved template', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Save Template
                </button>
              </div>
              <div className="gv-card">
                <strong>Saved Templates ({templates.length})</strong>
                {templates.map((t) => (
                  <div key={t.id} className="gv-card">
                    <div className="gv-row-between">
                      <strong>{t.name}</strong>
                      <div className="gv-row">
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={() => {
                            if (t.variables && t.variables.length > 0) {
                              const init: Record<string, string> = {};
                              for (const v of t.variables) init[v] = '';
                              setRenderVars(init);
                              setRenderModalTpl(t);
                            } else {
                              onInsertPrompt(t.body);
                            }
                          }}
                        >
                          {t.variables?.length ? 'Render & Use' : 'Use in Chat'}
                        </button>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Delete template"
                          onClick={() => void client?.call('templates.delete', { id: t.id }).then(loadActive).catch((e) => onNotify(errMsg(e), 'error'))}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                    <pre className="gv-code">{t.body}</pre>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'bookmarks' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Add Bookmark</strong>
                <input className="gv-input" placeholder="Title" value={bmTitle} onChange={(e) => setBmTitle(e.target.value)} />
                <input className="gv-input" placeholder="https://..." value={bmUrl} onChange={(e) => setBmUrl(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!bmTitle.trim() || !bmUrl.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('bookmarks.save', { title: bmTitle.trim(), url: bmUrl.trim() });
                      setBmTitle('');
                      setBmUrl('');
                      await loadActive();
                      onNotify('Added bookmark', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Add Bookmark
                </button>
              </div>
              <div className="gv-card">
                <strong>Saved Bookmarks ({bookmarks.length})</strong>
                {bookmarks.map((b) => (
                  <div key={b.id} className="gv-row-between">
                    <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(b.url)}>
                      <span>{b.title}</span>
                      <span className="gv-muted" style={{ fontSize: 11 }}>{b.url}</span>
                    </button>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Delete bookmark"
                      onClick={() => void client?.call('bookmarks.delete', { id: b.id }).then(loadActive).catch((e) => onNotify(errMsg(e), 'error'))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {renderModalTpl && (
        <div
          className="gv-modal-backdrop"
          onClick={() => setRenderModalTpl(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setRenderModalTpl(null);
            }
          }}
        >
          <div className="gv-modal" style={{ maxWidth: 480, padding: 18 }} onClick={(e) => e.stopPropagation()}>
            <div className="gv-row-between" style={{ marginBottom: 10 }}>
              <strong>Render Template: {renderModalTpl.name}</strong>
              <button type="button" className="gv-icon-btn" onClick={() => setRenderModalTpl(null)}><X size={15} /></button>
            </div>
            <div className="gv-dest-stack">
              {renderModalTpl.variables.map((v) => (
                <label key={v} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  <span><code>{`{{${v}}}`}</code></span>
                  <input
                    className="gv-input"
                    value={renderVars[v] ?? ''}
                    onChange={(e) => setRenderVars((prev) => ({ ...prev, [v]: e.target.value }))}
                  />
                </label>
              ))}
              <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="gv-btn" onClick={() => setRenderModalTpl(null)}>Cancel</button>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const res = await client.call<{ rendered: string }>('templates.render', {
                        nameOrId: renderModalTpl.id,
                        values: renderVars,
                      });
                      setRenderModalTpl(null);
                      onInsertPrompt(res.rendered);
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Send Rendered Prompt
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
