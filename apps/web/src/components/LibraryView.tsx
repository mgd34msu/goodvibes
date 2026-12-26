import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, Bookmark, Brain, Eye, FileText, Link2, Network, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { readWholeList, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { buttonOfRow, HIDDEN, useInPlaceOfList } from '../lib/use-in-place-of-list.ts';
import { usePagedList, useStableCallback, type PagedList } from '../lib/use-paged-list.ts';
import { ConsolidationReceipts } from './ConsolidationReceipts.tsx';
import { KnowledgeEntry } from './KnowledgeEntry.tsx';
import { KnowledgeMap } from './KnowledgeMap.tsx';
import { KnowledgePacketPanel } from './KnowledgePacketPanel.tsx';
import {
  BookmarkRows,
  KnowledgeNodeOptions,
  KnowledgeNodeRows,
  MemoryRows,
  NODE_PREVIEW_CHARS,
  type BookmarkItem,
  type KnowledgeNode,
  type MemoryItem,
} from './LibraryLists.tsx';
import { ListEnd } from './ListEnd.tsx';
import { ConfirmDialog } from './Overlays.tsx';

const EcosystemOpsPanel = lazy(() =>
  import('./EcosystemOpsPanel.tsx').then((m) => ({ default: m.EcosystemOpsPanel })),
);

type LibraryTab = 'memory' | 'knowledge' | 'skills' | 'templates' | 'bookmarks';

interface SkillItem {
  readonly id: string;
  /** The folder of the only project that has it. */
  readonly project?: string | undefined;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly enabled?: boolean | undefined;
  readonly reviewState?: 'draft' | 'approved' | 'rejected' | undefined;
  readonly sourceTier?: string | undefined;
}
/** A project can have a skill with the id of one for all projects. */
const skillKey = (skill: SkillItem): string => `${skill.project ?? ''}:${skill.id}`;
interface SkillLedgerItem {
  readonly entryId: string;
  readonly seq: number;
  readonly skillId: string;
  readonly action: string;
  readonly prevSha256: string | null;
  readonly nextSha256: string | null;
  readonly sourceTier?: string | null | undefined;
  readonly sourcePath?: string | null | undefined;
  readonly actor: string;
  readonly reason?: string | undefined;
  readonly rollbackOfEntryId?: string | undefined;
  readonly createdAt: number;
}
interface TemplateItem {
  readonly id: string;
  readonly name: string;
  readonly scope?: 'global' | 'project' | undefined;
  readonly projectId?: string | undefined;
  readonly body: string;
  readonly variables: readonly string[];
}

const TAB_MODULE: Record<LibraryTab, string> = {
  memory: 'mod-memory',
  knowledge: 'mod-knowledge',
  skills: 'mod-skills',
  templates: 'mod-templates',
  bookmarks: 'mod-bookmarks',
};

/** Says that a list has nothing to show, or that a search found nothing. */
function EmptyList({ list, isRead, of }: { readonly list: PagedList<{ readonly id: string }>; readonly isRead: boolean; readonly of: string }) {
  if (list.items.length > 0 || (!list.shownQuery && !isRead)) return null;
  return <div className="gv-muted" role="status">{list.shownQuery ? `No ${of} found for "${list.shownQuery}".` : `No ${of} saved yet.`}</div>;
}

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
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');

  const [nodeTitles, setNodeTitles] = useState<readonly KnowledgeNode[]>([]);
  const [knowledgeNonce, setKnowledgeNonce] = useState(0);
  const [nodeTitle, setNodeTitle] = useState('');
  const [nodeBody, setNodeBody] = useState('');
  /** The entry open in the place of the list, after those it was reached through. */
  const [openedEntries, setOpenedEntries] = useState<readonly string[]>([]);
  const openedEntry = openedEntries.at(-1);
  const entriesRef = useRef<HTMLDivElement | null>(null);
  const { columnRef, backRef, comeFrom } = useInPlaceOfList(openedEntry, (id) => buttonOfRow(entriesRef.current, id));
  const openEntry = useStableCallback((id: string) => {
    comeFrom(id);
    setOpenedEntries([id]);
  });
  const [linkFromId, setLinkFromId] = useState('');
  const [linkToId, setLinkToId] = useState('');
  const [linkRelation, setLinkRelation] = useState('relates_to');

  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [skillPreview, setSkillPreview] = useState<{ id: string; name: string; content: string } | null>(null);
  const [historySkillId, setHistorySkillId] = useState<string | null>(null);
  const [skillLedgerEntries, setSkillLedgerEntries] = useState<SkillLedgerItem[]>([]);
  const [skillLedgerLoading, setSkillLedgerLoading] = useState(false);

  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [tplName, setTplName] = useState('');
  const [tplBody, setTplBody] = useState('');
  const [renderModalTpl, setRenderModalTpl] = useState<TemplateItem | null>(null);
  const [renderVars, setRenderVars] = useState<Record<string, string>>({});

  const [bmTitle, setBmTitle] = useState('');
  const [bmUrl, setBmUrl] = useState('');
  const [renderingTpl, setRenderingTpl] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);
  const portalTarget = useModalPortalTarget();
  const renderModalBackdropRef = useRef<HTMLDivElement | null>(null);
  const renderModalDialogRef = useRef<HTMLDivElement | null>(null);
  const closeRenderModal = (): void => {
    renderModalGenRef.current += 1;
    renderingTplRef.current = false;
    setRenderingTpl(false);
    setRenderModalTpl(null);
  };
  useModalFocusTrap({
    open: renderModalTpl !== null,
    backdropRef: renderModalBackdropRef,
    dialogRef: renderModalDialogRef,
    portalTarget,
    layer: 'default',
    onEscape: closeRenderModal,
  });
  const loadGenRef = useRef(0);
  const skillReadGenRef = useRef(0);
  const skillLedgerGenRef = useRef(0);
  const renderModalGenRef = useRef(0);
  const renderingTplRef = useRef(false);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeTabRef = useRef<LibraryTab>(tab);
  activeTabRef.current = tab;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const memoryList = usePagedList<MemoryItem>(client, async (c, { query, ...page }) => {
    const res = query
      ? await c.call<{ memories: MemoryItem[]; total?: number }>('memory.search', { query, ...page })
      : await c.call<{ memories: MemoryItem[]; total?: number }>('memory.list', page);
    // A daemon up to 4.4.0 gives no total: of the list always the first 500, of a search the 100 best
    return { items: res.memories, total: res.total ?? res.memories.length };
  }, notifyRpcErr);
  const nodeList = usePagedList<KnowledgeNode>(client, async (c, page) => {
    const res = await c.call<{ nodes: KnowledgeNode[]; total: number }>('knowledge.list', { ...page, bodyChars: NODE_PREVIEW_CHARS });
    return { items: res.nodes, total: res.total };
  }, notifyRpcErr);
  const bookmarkList = usePagedList<BookmarkItem>(client, async (c, { query, ...page }) => {
    const res = query
      ? await c.call<{ bookmarks: BookmarkItem[]; total: number }>('bookmarks.search', { query, ...page })
      : await c.call<{ bookmarks: BookmarkItem[]; total: number }>('bookmarks.list', page);
    return { items: res.bookmarks, total: res.total };
  }, notifyRpcErr);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      skillReadGenRef.current += 1;
      skillLedgerGenRef.current += 1;
      renderModalGenRef.current += 1;
      renderingTplRef.current = false;
    };
  }, []);

  const runGuardedMutation = async <T = unknown>(
    fn: (reqClient: GoodVibesClient) => Promise<T>,
    onSuccess?: (result: T) => void | Promise<void>,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      const res = await fn(reqClient);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (onSuccess) await onSuccess(res);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      skillReadGenRef.current += 1;
      skillLedgerGenRef.current += 1;
      renderModalGenRef.current += 1;
      renderingTplRef.current = false;
      setRenderingTpl(false);
      setConfirmAction(null);
      setDisabledMod(null);
      setReadyTab(null);
      setNodeTitles([]);
      setOpenedEntries([]);
      setSkills([]);
      setSkillPreview(null);
      setHistorySkillId(null);
      setSkillLedgerEntries([]);
      setSkillLedgerLoading(false);
      setTemplates([]);
      setRenderModalTpl(null);
      setRenderVars({});
      setLinkFromId('');
      setLinkToId('');
    }
  }, [client]);

  const loadActive = async (expectedTab: LibraryTab = tab): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    if (activeTabRef.current !== expectedTab) return;
    const reqHostGen = hostGenRef.current;
    const targetTab = expectedTab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    setReadyTab(null);
    try {
      if (targetTab === 'memory') {
        const wanted = memQuery.trim();
        await (wanted === memoryList.shownQuery ? memoryList.reload() : memoryList.search(wanted));
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setReadyTab('memory');
      } else if (targetTab === 'knowledge') {
        await nodeList.reload();
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setReadyTab('knowledge');
        // Any two notes can be linked, whatever the list shows at the moment
        const titles = await readWholeList(async (offset) => {
          const page = await reqClient.call<{ nodes: KnowledgeNode[]; total: number }>('knowledge.list', { limit: 1_000, offset, bodyChars: 0 });
          return { items: page.nodes, total: page.total };
        });
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setNodeTitles(titles);
        setLinkFromId((prev) => (titles.some((n) => n.id === prev) ? prev : ''));
        setLinkToId((prev) => (titles.some((n) => n.id === prev) ? prev : ''));
      } else if (targetTab === 'skills') {
        const project = activeCwd && activeCwd !== '.' ? activeCwd : undefined;
        await reqClient.call('skills.discover', project ? { projectRoot: project } : {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        const res = await reqClient.call<{ skills: SkillItem[] }>('skills.list', project ? { project } : {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setSkills(res.skills ?? []);
        setReadyTab('skills');
      } else if (targetTab === 'templates') {
        const res = await reqClient.call<{ templates: TemplateItem[] }>('templates.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setTemplates(res.templates ?? []);
        setReadyTab('templates');
      } else if (targetTab === 'bookmarks') {
        await bookmarkList.reload();
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setReadyTab('bookmarks');
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
      if (isRpcNotFound(err)) setDisabledMod(TAB_MODULE[targetTab]);
      else notifyRpcErr(err);
    }
  };

  useEffect(() => {
    setConfirmAction(null);
    skillReadGenRef.current += 1;
    skillLedgerGenRef.current += 1;
    if (tab !== 'skills') {
      setHistorySkillId(null);
      setSkillLedgerEntries([]);
      setSkillLedgerLoading(false);
    }
    if (state.connection === 'connected') void loadActive();
    return () => {
      loadGenRef.current += 1;
    };
  }, [tab, state.connection, activeCwd, client]);

  const loadSkillLedger = async (skill: SkillItem): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++skillLedgerGenRef.current;
    setSkillLedgerLoading(true);
    try {
      const res = await reqClient.call<{ entries?: SkillLedgerItem[] }>('skills.ledger', { skillId: skill.id, project: skill.project ?? '', limit: 20 });
      if (reqGen !== skillLedgerGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'skills') return;
      setSkillLedgerEntries(Array.isArray(res?.entries) ? res.entries : []);
    } catch (err) {
      if (reqGen === skillLedgerGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    } finally {
      if (reqGen === skillLedgerGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeTabRef.current === 'skills') {
        setSkillLedgerLoading(false);
      }
    }
  };

  // Escape dismissal for render modal is routed centrally via `useModalFocusTrap({ onEscape: closeRenderModal })`

  const enableModule = async (modId: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await reqClient.call('modules.setEnabled', { moduleId: modId, enabled: true });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(`Enabled ${modId}`, 'success');
      await loadActive();
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  const confirmDeleteMemory = useStableCallback((m: MemoryItem) => setConfirmAction({
    title: 'Delete Durable Memory?',
    message: `Permanently delete memory "${m.title}" (${m.scope})?`,
    confirmLabel: 'Delete Memory',
    danger: true,
    run: () => runGuardedMutation(
      (c) => c.call('memory.delete', { id: m.id }),
      () => loadActive(),
    ),
  }));
  const confirmDeleteNode = useStableCallback((n: KnowledgeNode) => setConfirmAction({
    title: 'Delete Entry?',
    message: `Permanently delete "${n.title}" and its links?`,
    confirmLabel: 'Delete Entry',
    danger: true,
    run: () => runGuardedMutation(
      (c) => c.call('knowledge.deleteNode', { id: n.id }),
      async () => {
        setKnowledgeNonce((nVal) => nVal + 1);
        await loadActive();
      },
    ),
  }));
  const confirmDeleteBookmark = useStableCallback((b: BookmarkItem) => setConfirmAction({
    title: 'Delete Bookmark?',
    message: `Remove saved bookmark "${b.title}"?`,
    confirmLabel: 'Delete Bookmark',
    danger: true,
    run: () => runGuardedMutation(
      (c) => c.call('bookmarks.delete', { id: b.id }),
      () => loadActive(),
    ),
  }));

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
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('memory.save', { title: memTitle.trim(), content: memContent.trim() }),
                    async () => {
                      setMemTitle('');
                      setMemContent('');
                      await loadActive();
                      onNotify('Saved memory', 'success');
                    },
                  )}
                >
                  <Plus size={13} /> Save Memory
                </button>
              </div>

              <div className="gv-card">
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} placeholder="Search memories..." value={memQuery} onChange={(e) => setMemQuery(e.target.value)} />
                  <button type="button" className="gv-btn" onClick={() => void loadActive()}>Search</button>
                </div>
                <div className="gv-long-list">
                  <EmptyList list={memoryList} isRead={readyTab === 'memory'} of="memories" />
                  <MemoryRows memories={memoryList.items} onDelete={confirmDeleteMemory} />
                  <ListEnd shown={memoryList.items.length} hasMore={memoryList.hasMore} onMore={memoryList.loadMore} />
                </div>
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
                <strong>Write an Entry</strong>
                <div className="gv-muted" style={{ fontSize: 12 }}>The agent finds it when it needs it. With the title of an entry you have, this replaces its text.</div>
                <input className="gv-input" placeholder="Title" aria-label="Title" value={nodeTitle} onChange={(e) => setNodeTitle(e.target.value)} />
                <textarea className="gv-input" rows={4} placeholder="Text" aria-label="Text" value={nodeBody} onChange={(e) => setNodeBody(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!nodeTitle.trim() || !nodeBody.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('knowledge.upsertNode', { title: nodeTitle.trim(), body: nodeBody.trim() }),
                    async () => {
                      setNodeTitle('');
                      setNodeBody('');
                      nodeList.setQuery('');
                      setKnowledgeNonce((n) => n + 1);
                      await loadActive();
                      onNotify('Saved the entry', 'success');
                    },
                  )}
                >
                  Save Entry
                </button>

                {nodeTitles.length >= 2 && (
                  <>
                    <div className="gv-section-label">Link Two Entries</div>
                    <select className="gv-select" aria-label="Link from" value={linkFromId} onChange={(e) => setLinkFromId(e.target.value)}>
                      <option value="">From…</option>
                      <KnowledgeNodeOptions titles={nodeTitles} />
                    </select>
                    <input className="gv-input" placeholder="How they belong together, such as depends_on" aria-label="How they belong together" value={linkRelation} onChange={(e) => setLinkRelation(e.target.value)} />
                    <select className="gv-select" aria-label="Link to" value={linkToId} onChange={(e) => setLinkToId(e.target.value)}>
                      <option value="">To…</option>
                      <KnowledgeNodeOptions titles={nodeTitles} />
                    </select>
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={!linkFromId || !linkToId || !linkRelation.trim() || linkFromId === linkToId}
                      onClick={() => void runGuardedMutation(
                        (c) => c.call('knowledge.link', { fromId: linkFromId, toId: linkToId, relation: linkRelation.trim() }),
                        () => {
                          setKnowledgeNonce((n) => n + 1);
                          onNotify('Linked the entries', 'success');
                        },
                      )}
                    >
                      <Link2 size={13} /> Link Entries
                    </button>
                  </>
                )}
              </div>
              <div ref={columnRef} className="gv-card">
                {openedEntry !== undefined && (
                  <>
                    <div className="gv-row">
                      <button ref={backRef} type="button" className="gv-btn" onClick={() => setOpenedEntries((ids) => ids.slice(0, -1))}>
                        <ArrowLeft size={13} /> Back
                      </button>
                    </div>
                    <KnowledgeEntry client={client} id={openedEntry} changes={knowledgeNonce} onOpen={(id) => setOpenedEntries((ids) => [...ids, id])} />
                  </>
                )}
                <div className="gv-dest-stack" style={openedEntry === undefined ? undefined : HIDDEN}>
                  <div className="gv-row-between">
                    <strong>Knowledge ({nodeList.total}{nodeList.shownQuery && ' found'})</strong>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => void runGuardedMutation(
                        (c) => c.call<{ merged: number; tooLong?: number }>('knowledge.consolidate', {}),
                        async (res) => {
                          setKnowledgeNonce((n) => n + 1);
                          await loadActive();
                          const tooLong = res.tooLong ?? 0;
                          onNotify([
                            ...(res.merged > 0 ? [`Merged ${res.merged} duplicate${res.merged === 1 ? '' : 's'}`] : []),
                            ...(tooLong > 0 ? [`${tooLong} left as they are: too long to merge into one entry`] : []),
                          ].join('. ') || 'No duplicates found', 'info');
                        },
                      )}
                    >
                      Merge Duplicates
                    </button>
                  </div>
                  <input
                    className="gv-input"
                    placeholder="Search these entries"
                    aria-label="Search these entries"
                    value={nodeList.query}
                    onChange={(e) => nodeList.setQuery(e.target.value)}
                  />
                  <div ref={entriesRef} className="gv-long-list">
                    <EmptyList list={nodeList} isRead={readyTab === 'knowledge'} of="entries" />
                    <KnowledgeNodeRows nodes={nodeList.items} onOpen={openEntry} onDelete={confirmDeleteNode} />
                    <ListEnd shown={nodeList.items.length} hasMore={nodeList.hasMore} onMore={nodeList.loadMore} />
                  </div>
                </div>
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
                  skills.map((s) => {
                    const reviewState = s.reviewState ?? 'approved';
                    const isEnabled = s.enabled !== false;
                    const isDbBacked = s.sourceTier === 'db' || (typeof s.path === 'string' && s.path.startsWith('db://'));
                    const key = skillKey(s);
                    const project = s.project ?? '';
                    const isHistoryOpen = historySkillId === key;
                    const reviewTone = reviewState === 'approved'
                      ? 'gv-pill-ok'
                      : reviewState === 'rejected'
                        ? 'gv-pill-danger'
                        : 'gv-pill-warn';
                    const reviewLabel = reviewState === 'approved'
                      ? 'Approved'
                      : reviewState === 'rejected'
                        ? 'Rejected'
                        : 'Draft';
                    return (
                      <div key={key} className="gv-card">
                        <div className="gv-row-between">
                          <div>
                            <div className="gv-row-wrap" style={{ gap: 6, alignItems: 'center' }}>
                              <strong>{s.name}</strong>
                              <span className={`gv-pill ${reviewTone}`}>{reviewLabel}</span>
                              {!isEnabled && <span className="gv-pill gv-pill-warn">Disabled</span>}
                              {s.sourceTier && <span className="gv-pill">{s.sourceTier}</span>}
                              <span className="gv-pill" title={s.project}>
                                {project ? `Only ${state.projects.find((p) => p.path === project)?.name ?? project}` : 'All projects'}
                              </span>
                            </div>
                            <div className="gv-muted" style={{ fontSize: 12 }}>{s.description}</div>
                            <code style={{ fontSize: 11 }}>{s.path}</code>
                          </div>
                          <div className="gv-row-wrap" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="gv-btn"
                              onClick={async () => {
                                const reqClient = client;
                                if (!reqClient) return;
                                const reqHostGen = hostGenRef.current;
                                const reqGen = ++skillReadGenRef.current;
                                try {
                                  const res = await reqClient.call<{ skill: { name: string }; content: string }>(
                                    'skills.read',
                                    { id: s.id, project, allowUnapproved: true },
                                  );
                                  if (
                                    reqGen === skillReadGenRef.current
                                    && isCurrentHost(reqClient, reqHostGen)
                                    && activeTabRef.current === 'skills'
                                  ) {
                                    setSkillPreview({ id: key, name: res.skill?.name ?? s.name, content: res.content ?? '' });
                                  }
                                } catch (err) {
                                  if (reqGen === skillReadGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                                }
                              }}
                            >
                              <Eye size={13} /> Preview
                            </button>
                            <button
                              type="button"
                              className={`gv-btn ${isHistoryOpen ? 'gv-btn-accent' : ''}`}
                              aria-label={`History for skill ${s.name}`}
                              onClick={() => {
                                if (isHistoryOpen) {
                                  skillLedgerGenRef.current += 1;
                                  setHistorySkillId(null);
                                  setSkillLedgerEntries([]);
                                  setSkillLedgerLoading(false);
                                } else {
                                  setHistorySkillId(key);
                                  setSkillLedgerEntries([]);
                                  void loadSkillLedger(s);
                                }
                              }}
                            >
                              History
                            </button>
                            <button
                              type="button"
                              className="gv-btn"
                              aria-label={`${isEnabled ? 'Disable' : 'Enable'} skill ${s.name}`}
                              onClick={() => void runGuardedMutation(
                                (c) => c.call('skills.governance', { id: s.id, project, enabled: !isEnabled }),
                                async () => {
                                  await loadActive('skills');
                                  onNotify(`${isEnabled ? 'Disabled' : 'Enabled'} skill ${s.name}`, 'success');
                                },
                              )}
                            >
                              {isEnabled ? 'Disable' : 'Enable'}
                            </button>
                            {reviewState !== 'approved' && (
                              <button
                                type="button"
                                className="gv-btn gv-btn-accent"
                                aria-label={`Approve skill ${s.name}`}
                                onClick={() => void runGuardedMutation(
                                  (c) => c.call('skills.governance', { id: s.id, project, reviewState: 'approved' }),
                                  async () => {
                                    await loadActive('skills');
                                    onNotify(`Approved skill ${s.name}`, 'success');
                                  },
                                )}
                              >
                                Approve
                              </button>
                            )}
                            {reviewState !== 'rejected' && (
                              <button
                                type="button"
                                className="gv-btn"
                                aria-label={`Reject skill ${s.name}`}
                                onClick={() => void runGuardedMutation(
                                  (c) => c.call('skills.governance', { id: s.id, project, reviewState: 'rejected' }),
                                  async () => {
                                    await loadActive('skills');
                                    onNotify(`Rejected skill ${s.name}`, 'success');
                                  },
                                )}
                              >
                                Reject
                              </button>
                            )}
                            {isDbBacked && (
                              <button
                                type="button"
                                className="gv-btn gv-btn-danger"
                                aria-label={`Delete skill ${s.name}`}
                                onClick={() => setConfirmAction({
                                  title: 'Delete Skill?',
                                  message: `Permanently delete DB-backed skill "${s.name}" (${s.id})?`,
                                  confirmLabel: 'Delete Skill',
                                  danger: true,
                                  run: () => runGuardedMutation(
                                    (c) => c.call('skills.delete', { id: s.id, project }),
                                    async () => {
                                      setSkillPreview((prev) => (prev?.id === key ? null : prev));
                                      if (historySkillId === key) {
                                        skillLedgerGenRef.current += 1;
                                        setHistorySkillId(null);
                                        setSkillLedgerEntries([]);
                                      }
                                      await loadActive('skills');
                                      onNotify(`Deleted skill ${s.name}`, 'info');
                                    },
                                  ),
                                })}
                              >
                                <Trash2 size={12} /> Delete
                              </button>
                            )}
                          </div>
                        </div>
                        {isHistoryOpen && (
                          <div className="gv-dest-stack" style={{ gap: 6, marginTop: 8 }} data-testid={`skill-ledger-panel-${s.id}`}>
                            <div className="gv-row-between">
                              <span className="gv-section-label">Skill Audit Ledger ({skillLedgerEntries.length})</span>
                              <button type="button" className="gv-btn" onClick={() => void loadSkillLedger(s)}>Refresh</button>
                            </div>
                            {skillLedgerLoading ? (
                              <div className="gv-muted" style={{ fontSize: 12 }}>Loading ledger…</div>
                            ) : skillLedgerEntries.length === 0 ? (
                              <div className="gv-muted" style={{ fontSize: 12 }}>No ledger entries recorded for this skill.</div>
                            ) : (
                              skillLedgerEntries.map((entry) => {
                                const canRollback = (isDbBacked || entry.sourceTier === 'db') && entry.action !== 'pre-rollback';
                                return (
                                  <div key={entry.entryId} className="gv-row-between" style={{ fontSize: 12, gap: 8 }}>
                                    <div style={{ minWidth: 0 }}>
                                      <span className="gv-pill">#{entry.seq}</span>{' '}
                                      <strong>{entry.action}</strong>{' '}
                                      <span className="gv-muted">by {entry.actor} · {new Date(entry.createdAt).toLocaleString()}</span>
                                      {entry.reason ? <div className="gv-muted" style={{ fontSize: 11 }}>{entry.reason}</div> : null}
                                      <div className="gv-muted gv-mono" style={{ fontSize: 10 }}>
                                        {entry.entryId} · {entry.prevSha256 ? entry.prevSha256.slice(0, 8) : '∅'} → {entry.nextSha256 ? entry.nextSha256.slice(0, 8) : '∅'}
                                      </div>
                                    </div>
                                    {canRollback && (
                                      <button
                                        type="button"
                                        className="gv-btn"
                                        aria-label={`Rollback skill ${s.name} to entry ${entry.entryId}`}
                                        onClick={() => setConfirmAction({
                                          title: 'Rollback Skill?',
                                          message: `Rollback "${s.name}" to the state prior to ledger entry #${entry.seq} (${entry.action}, ${entry.entryId})? Restored skills return in draft review state.`,
                                          confirmLabel: 'Rollback',
                                          danger: true,
                                          run: () => runGuardedMutation(
                                            (c) => c.call('skills.rollback', { entryId: entry.entryId, actor: 'webui' }),
                                            async () => {
                                              await loadActive('skills');
                                              await loadSkillLedger(s);
                                              onNotify(`Rolled back skill ${s.name} (${entry.entryId})`, 'success');
                                            },
                                          ),
                                        })}
                                      >
                                        Rollback
                                      </button>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
              {skillPreview && (
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Skill Preview: {skillPreview.name}</strong>
                    <button type="button" className="gv-icon-btn" aria-label="Close skill preview" onClick={() => setSkillPreview(null)}><X size={14} /></button>
                  </div>
                  <pre className="gv-code" style={{ maxHeight: 340, overflowY: 'auto' }}>{skillPreview.content}</pre>
                </div>
              )}
              <Suspense fallback={<div className="gv-card gv-muted">Loading Skill Proposals Queue…</div>}>
                <EcosystemOpsPanel client={client} initialSection="proposals" onNotify={onNotify} />
              </Suspense>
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
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('templates.save', { name: tplName.trim(), body: tplBody.trim() }),
                    async () => {
                      setTplName('');
                      setTplBody('');
                      await loadActive();
                      onNotify('Saved template', 'success');
                    },
                  )}
                >
                  Save Template
                </button>
              </div>
              <div className="gv-card">
                <strong>Saved Templates ({templates.length})</strong>
                {templates.map((t) => (
                  <div key={t.id} className="gv-card">
                    <div className="gv-row-between">
                      <div className="gv-row" style={{ gap: 6, minWidth: 0 }}>
                        <strong className="gv-truncate">{t.name}</strong>
                        {t.scope === 'project' && <span className="gv-pill">project</span>}
                      </div>
                      <div className="gv-row">
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={() => {
                            if (t.variables && t.variables.length > 0) {
                              const init: Record<string, string> = {};
                              for (const v of t.variables) init[v] = '';
                              renderModalGenRef.current += 1;
                              renderingTplRef.current = false;
                              setRenderingTpl(false);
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
                          aria-label={`Delete template ${t.name}`}
                          onClick={() => setConfirmAction({
                            title: 'Delete Prompt Template?',
                            message: `Permanently delete prompt template "${t.name}"?`,
                            confirmLabel: 'Delete Template',
                            danger: true,
                            run: () => runGuardedMutation(
                              (c) => c.call('templates.delete', { id: t.id }),
                              () => loadActive(),
                            ),
                          })}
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
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('bookmarks.save', { title: bmTitle.trim(), url: bmUrl.trim() }),
                    async () => {
                      setBmTitle('');
                      setBmUrl('');
                      bookmarkList.setQuery('');
                      await loadActive();
                      onNotify('Added bookmark', 'success');
                    },
                  )}
                >
                  Add Bookmark
                </button>
              </div>
              <div className="gv-card">
                <strong>Saved Bookmarks ({bookmarkList.total}{bookmarkList.shownQuery && ' found'})</strong>
                <input
                  className="gv-input"
                  placeholder="Search bookmarks..."
                  aria-label="Search bookmarks"
                  value={bookmarkList.query}
                  onChange={(e) => bookmarkList.setQuery(e.target.value)}
                />
                <div className="gv-long-list">
                  <EmptyList list={bookmarkList} isRead={readyTab === 'bookmarks'} of="bookmarks" />
                  <BookmarkRows bookmarks={bookmarkList.items} onDelete={confirmDeleteBookmark} />
                  <ListEnd shown={bookmarkList.items.length} hasMore={bookmarkList.hasMore} onMore={bookmarkList.loadMore} />
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {renderModalTpl && renderInModalPortal(
        <div
          ref={renderModalBackdropRef}
          className="gv-modal-backdrop"
          onClick={closeRenderModal}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (e.defaultPrevented || !isTopmostModal(renderModalDialogRef.current)) return;
              e.preventDefault();
              e.stopPropagation();
              closeRenderModal();
            }
          }}
        >
          <div ref={renderModalDialogRef} tabIndex={-1} className="gv-modal" role="dialog" aria-modal="true" aria-label={`Render Template: ${renderModalTpl.name}`} style={{ maxWidth: 480, padding: 18 }} onClick={(e) => e.stopPropagation()}>
            <div className="gv-row-between" style={{ marginBottom: 10 }}>
              <strong>Render Template: {renderModalTpl.name}</strong>
              <button type="button" className="gv-icon-btn" aria-label="Close render template dialog" onClick={closeRenderModal}><X size={15} /></button>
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
                <button type="button" className="gv-btn" onClick={closeRenderModal}>Cancel</button>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={renderingTpl}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient || renderingTplRef.current) return;
                    const reqHostGen = hostGenRef.current;
                    const reqRenderGen = ++renderModalGenRef.current;
                    const tplId = renderModalTpl.id;
                    const tplProjectId = renderModalTpl.projectId?.trim() || undefined;
                    renderingTplRef.current = true;
                    setRenderingTpl(true);
                    try {
                      const res = await reqClient.call<{ rendered: string }>('templates.render', {
                        nameOrId: tplId,
                        values: renderVars,
                        ...(tplProjectId ? { projectId: tplProjectId } : {}),
                      });
                      if (!isCurrentHost(reqClient, reqHostGen) || renderModalGenRef.current !== reqRenderGen) return;
                      closeRenderModal();
                      onInsertPrompt(res.rendered);
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen) && renderModalGenRef.current === reqRenderGen) notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen) && renderModalGenRef.current === reqRenderGen) {
                        renderingTplRef.current = false;
                        setRenderingTpl(false);
                      }
                    }
                  }}
                >
                  {renderingTpl ? 'Sending…' : 'Send Rendered Prompt'}
                </button>
              </div>
            </div>
          </div>
        </div>,
        portalTarget,
      )}

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.title ?? ''}
        message={confirmAction?.message ?? ''}
        confirmLabel={confirmAction?.confirmLabel ?? 'Confirm'}
        danger={confirmAction?.danger}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const pending = confirmAction;
          setConfirmAction(null);
          if (pending) void pending.run();
        }}
      />
    </div>
  );
}
