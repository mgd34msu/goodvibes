import { useEffect, useState } from 'react';
import { BookOpen, Bookmark, Brain, FileText, Network, Plus, Sparkles, Trash2 } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-bridge.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';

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

  const [memQuery, setMemQuery] = useState('');
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');

  const [nodes, setNodes] = useState<KnowledgeNode[]>([]);
  const [nodeTitle, setNodeTitle] = useState('');
  const [nodeBody, setNodeBody] = useState('');

  const [skills, setSkills] = useState<SkillItem[]>([]);

  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [tplName, setTplName] = useState('');
  const [tplBody, setTplBody] = useState('');

  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [bmTitle, setBmTitle] = useState('');
  const [bmUrl, setBmUrl] = useState('');

  const loadActive = async (): Promise<void> => {
    if (!client) return;
    setDisabledMod(null);
    try {
      if (tab === 'memory') {
        const res = memQuery.trim()
          ? await client.call<{ memories: MemoryItem[] }>('memory.search', { query: memQuery.trim() })
          : await client.call<{ memories: MemoryItem[] }>('memory.list', {});
        setMemories(res.memories ?? []);
      } else if (tab === 'knowledge') {
        const res = await client.call<{ nodes: KnowledgeNode[] }>('knowledge.search', { query: '' });
        setNodes(res.nodes ?? []);
      } else if (tab === 'skills') {
        await client.call('skills.discover', { rootDir: activeCwd || '.' });
        const res = await client.call<{ skills: SkillItem[] }>('skills.list', {});
        setSkills(res.skills ?? []);
      } else if (tab === 'templates') {
        const res = await client.call<{ templates: TemplateItem[] }>('templates.list', {});
        setTemplates(res.templates ?? []);
      } else if (tab === 'bookmarks') {
        const res = await client.call<{ bookmarks: BookmarkItem[] }>('bookmarks.list', {});
        setBookmarks(res.bookmarks ?? []);
      }
    } catch (err) {
      if (isRpcNotFound(err)) setDisabledMod(TAB_MODULE[tab]);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (state.connection === 'connected') void loadActive();
  }, [tab, state.connection, activeCwd]);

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
                      await loadActive();
                      onNotify('Saved knowledge node', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Save Node
                </button>
              </div>
              <div className="gv-card">
                <strong>Knowledge Nodes ({nodes.length})</strong>
                {nodes.map((n) => (
                  <div key={n.id} className="gv-card">
                    <div className="gv-row-between">
                      <strong>{n.title}</strong>
                      <span className="gv-pill">rev {n.revision}</span>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 13 }}>{(n.body ?? '').slice(0, 220)}</div>
                  </div>
                ))}
              </div>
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
                      <strong>{s.name}</strong>
                      <div className="gv-muted" style={{ fontSize: 12 }}>{s.description}</div>
                      <code style={{ fontSize: 11 }}>{s.path}</code>
                    </div>
                  ))
                )}
              </div>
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
                      <button type="button" className="gv-btn" onClick={() => onInsertPrompt(t.body)}>
                        Use in Chat
                      </button>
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
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
