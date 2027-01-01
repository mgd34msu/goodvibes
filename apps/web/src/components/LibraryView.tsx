import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, Bookmark, Brain, Eye, FileText, Link2, Network, Plus, Sparkles, Trash2, X } from 'lucide-react';
import {
  BOOKMARKS_MODULE,
  changeBookmark,
  deleteBookmark,
  listTemplates,
  loadBookmarks,
  NEW_BOOKMARK,
  readWholeList,
  saveBookmark,
  saveTemplate,
  type BookmarkItem,
  type ClientRuntimeState,
  type GoodVibesClient,
  type ProgramRpcCall,
  type SavedTemplate,
  type TemplateToSave,
} from '@goodvibes/client-runtime';
import { shortTitle } from '@goodvibes/contracts';
import { useAskedFor } from '../lib/use-navigation-target.ts';
import { useTypedPlace } from '../lib/use-form-state.ts';
import { emptiedSince, type Emptied } from '../lib/form-reset.ts';
import { lazy } from '../lib/lazy-part.ts';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { countOf, isRead, isUpToDate, useListReading, useReadingByItself, useReadings, type Reading, type WhyRead } from '../lib/use-readings.ts';
import { mayDoEverything, pageFor, pagesFor, type PageCalls } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { buttonOfRow, HIDDEN, useInPlaceOfList } from '../lib/use-list-overlay.ts';
import { useIsThere } from '../lib/use-on-change.ts';
import { useStableCallback, type PagedList } from '../lib/use-paged-list.ts';
import { ConsolidationReceipts } from './ConsolidationReceipts.tsx';
import { KnowledgeEntry } from './KnowledgeEntry.tsx';
import { KnowledgeMap } from './KnowledgeMap.tsx';
import { BrowserHistoryPanel } from './BrowserHistoryPanel.tsx';
import { KnowledgePacketPanel } from './KnowledgePacketPanel.tsx';
import { MemoryReview } from './MemoryReview.tsx';
import {
  bookmarkEditsAfter, BookmarkFields, BookmarkRows, editOfBookmark, isBookmarkTouched,
  type BookmarkEdit, type BookmarkEdits,
} from './BookmarkRows.tsx';
import {
  KnowledgeNodeOptions,
  KnowledgeNodeRows,
  LeftOutSkills,
  MemoryRows,
  NODE_PREVIEW_CHARS,
  type KnowledgeNode,
  type LeftOutSkill,
  type MemoryItem,
} from './LibraryLists.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SkillHistory } from './SkillHistory.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { Tab } from './Tab.tsx';
import { editOf, editsAfter, isTouched, TemplateRow, type TemplateEdit, type TemplateEdits } from './TemplateRow.tsx';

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
  /** Why some of its triggers don't bring it up. */
  readonly problem?: string | undefined;
}
/** A project can have a skill with the id of one for all projects. */
const skillKey = (skill: SkillItem): string => `${skill.project ?? ''}:${skill.id}`;

const TAB_MODULE: Record<LibraryTab, string> = {
  memory: 'mod-memory',
  knowledge: 'mod-knowledge',
  skills: 'mod-skills',
  templates: 'mod-templates',
  bookmarks: BOOKMARKS_MODULE,
};

const TAB_CALLS: PageCalls<LibraryTab> = {
  memory: 'memory.list',
  knowledge: 'knowledge.list',
  skills: 'full',
  templates: 'templates.list',
  bookmarks: 'full',
};

const WHEN_OFF: Record<LibraryTab, string> = {
  memory: 'The memory is switched off.',
  knowledge: 'Knowledge is switched off.',
  skills: 'Skills are switched off.',
  templates: 'Templates are switched off.',
  bookmarks: 'Bookmarks are switched off.',
};

/** Says that a list has nothing to show, or that a search found nothing. */
function EmptyList({ list, reading, of }: { readonly list: Pick<PagedList<unknown>, 'items' | 'shownQuery'>; readonly reading: Reading | undefined; readonly of: string }) {
  if (list.items.length > 0 || (!list.shownQuery && !isUpToDate(reading))) return null;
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
  const [wantedTab, setTab] = usePlaceState<LibraryTab>('library', 'memory');
  useAskedFor('library', () => setTab('memory'));
  const isHere = pagesFor(state.rights, TAB_CALLS);
  const tab = pageFor(state.rights, TAB_CALLS, wantedTab);

  /** The search whose similar memories were asked for with a press. What is only typed is looked for by its words, which asks no model. */
  const [similarTo, setSimilarTo] = usePlaceState('typed.memory.similarTo', '');
  const similarToRef = useRef(similarTo);
  const lookForSimilar = (query: string): void => {
    similarToRef.current = query;
    setSimilarTo(query);
  };
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');

  const [nodeTitles, setNodeTitles] = useState<readonly KnowledgeNode[]>([]);
  const [knowledgeNonce, setKnowledgeNonce] = useState(0);
  const [nodeTitle, setNodeTitle] = useState('');
  const [nodeBody, setNodeBody] = useState('');
  /** The entry open in the place of the list, after those it was reached through. */
  const [openedEntries, setOpenedEntries] = usePlaceState<readonly string[]>('knowledge.opened', []);
  const openedEntry = openedEntries.at(-1);
  const entriesRef = useRef<HTMLDivElement | null>(null);
  const { columnRef, backRef, comeFrom } = useInPlaceOfList(openedEntry, (id) => buttonOfRow(entriesRef.current, id));
  const openEntry = useStableCallback((id: string) => {
    comeFrom(id);
    setOpenedEntries([id]);
  });
  const [linkFromId, setLinkFromId] = usePlaceState('typed.knowledge.linkFrom', '');
  const [linkToId, setLinkToId] = usePlaceState('typed.knowledge.linkTo', '');
  const [linkRelation, setLinkRelation] = useState('relates to');

  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [leftOutSkills, setLeftOutSkills] = useState<readonly LeftOutSkill[]>([]);
  const [skillPreview, setSkillPreview] = usePlaceState<{ id: string; name: string; content: string } | null>('skills.preview', null);
  const [historySkillId, setHistorySkillId] = usePlaceState<string | null>('skills.history', null);

  const [templates, setTemplates] = useState<readonly SavedTemplate[]>([]);
  const [tplName, setTplName] = useState('');
  const [tplBody, setTplBody] = useState('');
  const [tplEdits, setTplEdits] = usePlaceState<TemplateEdits>('typed.templates.edits', {});
  /** The one whose form was opened with the last press on Edit. */
  const [begunTpl, setBegunTpl] = useState<string>();
  /** What is being saved: the ID of a template, or `new`. */
  const [savingTpl, setSavingTpl] = useState<string>();
  const [renderModalTpl, setRenderModalTpl] = usePlaceState<SavedTemplate | null>('templates.filling', null);
  const [renderVars, setRenderVars] = useTypedPlace<Readonly<Record<string, string>>>(
    'typed.templates.values', {}, (now) => Object.fromEntries(Object.keys(now).map((name) => [name, ''])),
  );

  const [newBookmark, setNewBookmark] = useState(NEW_BOOKMARK);
  const [bookmarkEdits, setBookmarkEdits] = usePlaceState<BookmarkEdits>('typed.bookmarks.edits', {});
  /** The one whose form was opened with the last press, and the one that is being saved. */
  const [begunBookmark, setBegunBookmark] = useState<string>();
  const [savingBookmark, setSavingBookmark] = useState<string>();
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
  const skillReadGenRef = useRef(0);
  const renderModalGenRef = useRef(0);
  const renderingTplRef = useRef(false);
  const isThere = useIsThere(() => {
    hostGenRef.current += 1;
    skillReadGenRef.current += 1;
    renderModalGenRef.current += 1;
  });
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeTabRef = useRef<LibraryTab>(tab);
  activeTabRef.current = tab;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    isThere.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const isConnected = state.connection === 'connected';
  /** For each list another number whenever the agent, another app or the service changed something in it. */
  const news: NonNullable<ClientRuntimeState['listChanges']> = state.listChanges ?? {};
  const knowledgeChanges = knowledgeNonce + (news.knowledge ?? 0);
  const memories = useListReading<MemoryItem, { readonly similarTo: string }>(client, isConnected && tab === 'memory', news.memory, async (call, { query, ...page }) => {
    const isSimilar = query === similarToRef.current;
    const res = await (query
      ? call('memory.search', { query, ...page, ...(isSimilar ? {} : { mode: 'lexical' }) })
      : call('memory.list', page)) as { readonly memories: readonly MemoryItem[]; readonly total?: number };
    // A daemon up to 4.4.0 gives no total: of the list always the first 500, of a search the 100 best
    return { items: res.memories, total: res.total ?? res.memories.length, about: { similarTo: isSimilar ? query : '' } };
  });
  const memoryList = memories.list;
  const isSearchingSimilar = similarTo !== '' && similarTo === memoryList.query.trim() && memoryList.about?.similarTo !== similarTo && isRead(memories.reading) && !memories.reading?.waits;
  const entries = useListReading<KnowledgeNode>(client, isConnected && tab === 'knowledge', news.knowledge, async (call, page) => {
    const res = await call('knowledge.list', { ...page, bodyChars: NODE_PREVIEW_CHARS }) as { readonly nodes: readonly KnowledgeNode[]; readonly total: number };
    return { items: res.nodes, total: res.total };
  });
  const nodeList = entries.list;
  const bookmarks = useListReading<BookmarkItem>(
    client,
    isConnected && tab === 'bookmarks',
    news.bookmarks,
    loadBookmarks,
  );
  const bookmarkList = bookmarks.list;
  /** First those with changes that aren't saved, where the list doesn't show them, such as in a search for something else. */
  const bookmarkRows = useMemo(() => [
    ...Object.values(bookmarkEdits).filter((edit) => isBookmarkTouched(edit) && bookmarkList.items.every(({ id }) => id !== edit.bookmark.id)).map(({ bookmark }) => bookmark),
    ...bookmarkList.items,
  ], [bookmarkEdits, bookmarkList.items]);
  const { readings, load } = useReadings(client);
  const isTabOff = { memory: memories.reading, knowledge: entries.reading, bookmarks: bookmarks.reading, skills: readings['skills'], templates: readings['templates'] }[tab]?.isOff;
  const shown = client && isTabOff ? undefined : tab;

  const runGuardedMutation = async <T = unknown>(
    fn: (reqClient: GoodVibesClient, call: ProgramRpcCall) => Promise<T>,
    onSuccess?: (result: T, emptied: Emptied) => void | Promise<void>,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    const emptied = emptiedSince();
    try {
      const res = await fn(reqClient, (method, params, options) => reqClient.call(method, params, options));
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (onSuccess) await onSuccess(res, emptied);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  useEffect(() => {
    if (prevClientRef.current !== client) {
      const isFirst = !prevClientRef.current;
      prevClientRef.current = client;
      hostGenRef.current += 1;
      skillReadGenRef.current += 1;
      renderModalGenRef.current += 1;
      if (isFirst) return;
      renderingTplRef.current = false;
      setRenderingTpl(false);
      setConfirmAction(null);
      setNodeTitles([]);
      setOpenedEntries([]);
      setSkills([]);
      setLeftOutSkills([]);
      setSkillPreview(null);
      setHistorySkillId(null);
      setTemplates([]);
      setTplEdits({});
      setBookmarkEdits({});
      setRenderModalTpl(null);
      setRenderVars({});
      setLinkFromId('');
      setLinkToId('');
    }
  }, [client]);

  /** The skills need the passkey over some connections, so they are read quietly unless the person asks for them. */
  const loadSkills = (why: WhyRead = { isChanged: true }): Promise<void> => {
    const reqHostGen = hostGenRef.current;
    const project = activeCwd && activeCwd !== '.' ? activeCwd : undefined;
    const isWanted = (isNewest: () => boolean): boolean => isNewest() && isCurrentHost(client, reqHostGen);
    return load('skills', async (from, isNewest) => {
      await from.call('skills.discover', project ? { projectRoot: project } : {});
      if (!isWanted(isNewest)) return false;
      const res = await from.call<{ skills: SkillItem[]; leftOut?: readonly LeftOutSkill[] }>('skills.list', project ? { project } : {});
      if (!isWanted(isNewest)) return false;
      setSkills(res.skills ?? []);
      setLeftOutSkills(res.leftOut ?? []);
      return true;
    }, why);
  };

  const readTemplates = (why: WhyRead): Promise<void> => load('templates', async (from, isNewest) => {
    const all = await listTemplates((method, params, options) => from.call(method, params, options));
    if (!isNewest()) return false;
    setTemplates(all);
    return true;
  }, why);
  /** Any two entries can be linked, whatever the list shows at the moment. */
  const readTitles = (why: WhyRead): Promise<void> => load('titles', async (from, isNewest) => {
    const titles = await readWholeList(async (offset) => {
      const page = await from.call<{ nodes: KnowledgeNode[]; total: number }>('knowledge.list', { limit: 1_000, offset, bodyChars: 0 });
      return { items: page.nodes, total: page.total };
    });
    if (!isNewest()) return false;
    setNodeTitles(titles);
    setLinkFromId((prev) => (titles.some((n) => n.id === prev) ? prev : ''));
    setLinkToId((prev) => (titles.some((n) => n.id === prev) ? prev : ''));
    return true;
  }, why);

  /** One after the other, so that the passkey is asked for once. */
  const loadEntries = async (why: WhyRead): Promise<void> => {
    if (await entries.load(why)) await readTitles(why);
  };

  /** Reads again what the open tab shows, after a press of the person. */
  const loadActive = async (): Promise<void> => {
    const why: WhyRead = { isByPerson: true, isChanged: true };
    if (tab === 'skills') await loadSkills();
    else if (tab === 'templates') await readTemplates(why);
    else if (tab === 'bookmarks') await bookmarks.load({ isChanged: true });
    else if (tab === 'knowledge') await loadEntries(why);
    else await memories.load(why);
  };

  useEffect(() => {
    skillReadGenRef.current += 1;
    if (tab !== 'skills') setHistorySkillId(null);
    // A question ends when its tab or the page is left
    return () => setConfirmAction(null);
  }, [tab, state.connection, activeCwd, client]);
  // The other tabs show one list, which reads itself
  useReadingByItself(client, isConnected, news[tab], (why) => {
    if (tab === 'skills') void loadSkills(why);
    else if (tab === 'templates') void readTemplates(why);
    else if (tab === 'knowledge') void readTitles(why);
  }, `${tab} ${activeCwd}`);

  // Escape dismissal for render modal is routed centrally via `useModalFocusTrap({ onEscape: closeRenderModal })`

  /** Where another text would be replaced, the person is asked first. */
  const saveTpl = async (template: TemplateToSave, onSaved: (saved: SavedTemplate, emptied: Emptied) => void): Promise<void> => {
    setSavingTpl(template.id ?? 'new');
    await runGuardedMutation(
      (_, call) => saveTemplate(call, template),
      async (answer, emptied) => {
        if ('question' in answer) {
          setConfirmAction({
            title: 'Replace Template?',
            message: `${answer.why} ${answer.question}`,
            confirmLabel: 'Replace',
            danger: true,
            run: () => saveTpl(answer.agreed, onSaved),
          });
          return;
        }
        onSaved(answer.saved, emptied);
        await loadActive();
        onNotify('Saved template', 'success');
      },
    );
    setSavingTpl(undefined);
  };
  const saveEdit = useStableCallback((edit: TemplateEdit) => {
    const { template: { id, projectId, updatedAt }, name, body } = edit;
    void saveTpl({ id, projectId, updatedAt, name: name.trim(), body }, (saved) => setTplEdits((all) => editsAfter(all, edit, saved)));
  });
  const changeEdit = useStableCallback((edit: TemplateEdit) => setTplEdits((all) => ({ ...all, [edit.template.id]: edit })));
  const closeEdit = useStableCallback((id: string) => setTplEdits(({ [id]: _, ...others }) => others));
  const beginEdit = useStableCallback((template: SavedTemplate) => {
    setBegunTpl(template.id);
    changeEdit(editOf(template));
  });
  /** Sends it, once what is to be filled in was asked. */
  const sendTpl = useStableCallback((template: SavedTemplate) => {
    const { id, variables, projectId } = template;
    if (variables.length > 0) {
      renderModalGenRef.current += 1;
      renderingTplRef.current = false;
      setRenderingTpl(false);
      setRenderVars(Object.fromEntries(variables.map((variable) => [variable, ''])));
      setRenderModalTpl(template);
      return;
    }
    // The text as it is saved can have a head, and take in other templates.
    void runGuardedMutation(
      (c) => c.call<{ rendered: string }>('templates.render', { nameOrId: id, values: {}, ...(projectId ? { projectId } : {}) }),
      ({ rendered }) => onInsertPrompt(rendered),
    );
  });
  const confirmDeleteTpl = useStableCallback(({ id, name }: SavedTemplate) => setConfirmAction({
    title: 'Delete Template?',
    message: `The template "${name}" is deleted for good.`,
    confirmLabel: 'Delete Template',
    danger: true,
    run: () => runGuardedMutation(
      (c) => c.call('templates.delete', { id }),
      () => {
        closeEdit(id);
        return loadActive();
      },
    ),
  }));
  /** Those with changes that were typed before they were deleted elsewhere. */
  const deletedTpls = isRead(readings['templates'])
    ? Object.values(tplEdits).filter((edit) => isTouched(edit) && templates.every(({ id }) => id !== edit.template.id)).map(({ template }) => template)
    : [];

  const confirmDeleteMemory = useStableCallback((m: MemoryItem) => setConfirmAction({
    title: 'Delete Memory?',
    message: `"${m.title}" is deleted for good.`,
    confirmLabel: 'Delete Memory',
    danger: true,
    run: () => runGuardedMutation(
      (c) => c.call('memory.delete', { id: m.id }),
      () => loadActive(),
    ),
  }));
  const confirmDeleteNode = useStableCallback((n: KnowledgeNode) => setConfirmAction({
    title: 'Delete Entry?',
    message: `"${n.title}" and its links are deleted for good.`,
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
    message: `The bookmark "${shortTitle(b.title, 200)}" is deleted for good.`,
    confirmLabel: 'Delete Bookmark',
    danger: true,
    run: () => runGuardedMutation(
      (_, call) => deleteBookmark(call, b),
      () => {
        closeBookmarkEdit(b.id);
        return loadActive();
      },
    ),
  }));
  const addBookmark = (): Promise<void> => {
    const { title, url, notes, tags } = newBookmark;
    return runGuardedMutation(
      (_, call) => saveBookmark(call, newBookmark),
      async (_, emptied) => {
        setNewBookmark((now) => ({ title: emptied(title)(now.title), url: emptied(url)(now.url), notes: emptied(notes)(now.notes), tags: emptied(tags)(now.tags) }));
        bookmarkList.setQuery(emptied(bookmarkList.query));
        await loadActive();
        onNotify('Added bookmark', 'success');
      },
    );
  };
  const changeBookmarkEdit = useStableCallback((edit: BookmarkEdit) => setBookmarkEdits((all) => ({ ...all, [edit.bookmark.id]: edit })));
  const closeBookmarkEdit = useStableCallback((id: string) => setBookmarkEdits(({ [id]: _, ...others }) => others));
  const beginBookmarkEdit = useStableCallback((bookmark: BookmarkItem) => {
    setBegunBookmark(bookmark.id);
    changeBookmarkEdit(editOfBookmark(bookmark));
  });
  const saveBookmarkEdit = useStableCallback(async (edit: BookmarkEdit): Promise<void> => {
    const { id } = edit.bookmark;
    setSavingBookmark(id);
    await runGuardedMutation(
      (_, call) => changeBookmark(call, edit.bookmark, edit.typed),
      async (saved) => {
        setBookmarkEdits((all) => bookmarkEditsAfter(all, edit, saved));
        await loadActive();
        onNotify('Saved bookmark', 'success');
      },
    );
    setSavingBookmark(undefined);
  });

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><BookOpen size={18} /> Library</h2>
          <div className="gv-muted">
            {mayDoEverything(state.rights)
              ? 'What GoodVibes remembers and knows, skills, prompts you use again, and bookmarks.'
              : 'What GoodVibes remembers and knows, and prompts you use again.'}
          </div>
        </div>
        <div className="gv-row-wrap">
          {([
            ['memory', 'Memory', Brain],
            ['knowledge', 'Knowledge', Network],
            ['skills', 'Skills', Sparkles],
            ['templates', 'Templates', FileText],
            ['bookmarks', 'Bookmarks', Bookmark],
          ] as const).filter(([id]) => isHere(id)).map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} aria-pressed={tab === id} onClick={() => setTab(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      </div>

      {client && isTabOff && (
        <ModuleOffNotice
          key={tab}
          client={client}
          call={(method, params) => client.call(method, params)}
          moduleId={TAB_MODULE[tab]}
          onOn={() => void loadActive()}
          onError={notifyRpcErr}
        >
          {WHEN_OFF[tab]}
        </ModuleOffNotice>
      )}
        <>
          <Tab id="memory" shown={shown}>{shown === 'memory' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Save a Memory</strong>
                <input className="gv-input" placeholder="Title" value={memTitle} onChange={(e) => setMemTitle(e.target.value)} />
                <textarea className="gv-input" rows={3} placeholder="What GoodVibes should remember in every chat" value={memContent} onChange={(e) => setMemContent(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!memTitle.trim() || !memContent.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('memory.save', { title: memTitle.trim(), content: memContent.trim() }),
                    async (_, emptied) => {
                      setMemTitle(emptied(memTitle));
                      setMemContent(emptied(memContent));
                      memoryList.setQuery(emptied(memoryList.query));
                      await loadActive();
                      onNotify('Saved memory', 'success');
                    },
                  )}
                >
                  <Plus size={13} /> Save Memory
                </button>
              </div>

              <div className="gv-card">
                <strong>Memories{countOf(memoryList.total, memoryList.shownQuery && ' found')}</strong>
                <form
                  className="gv-row-wrap"
                  onSubmit={(e) => {
                    e.preventDefault();
                    lookForSimilar(memoryList.query.trim());
                    void memories.load(undefined, () => memoryList.search(memoryList.query));
                  }}
                >
                  <input
                    className="gv-input"
                    style={{ flex: '1 1 180px', minWidth: 0 }}
                    placeholder="Search the memories"
                    aria-label="Search the memories"
                    value={memoryList.query}
                    onChange={(e) => {
                      // The same words are put back after the page was loaded again
                      if (e.target.value.trim() !== similarTo) lookForSimilar('');
                      memoryList.setQuery(e.target.value);
                    }}
                  />
                  <button
                    type="submit"
                    className="gv-btn"
                    title="Finds the memories that have any of these words or are similar, best match first"
                    disabled={!memoryList.query.trim() || similarTo === memoryList.query.trim()}
                  >
                    {isSearchingSimilar ? 'Searching…' : 'Find Similar'}
                  </button>
                </form>
                <LoadStatusLine reading={memories.reading} what="The memories" onLoad={memories.load} />
                <div className="gv-long-list">
                  <EmptyList list={memoryList} reading={memories.reading} of="memories" />
                  <MemoryRows memories={memoryList.items} onDelete={confirmDeleteMemory} />
                  <LoadMore shown={memoryList.items.length} hasMore={memoryList.hasMore} onMore={memoryList.loadMore} />
                </div>
              </div>
              {memories.reading?.isShown && (
                <MemoryReview client={client} isConnected={isConnected} changes={news.memory} onDelete={confirmDeleteMemory} onNotify={onNotify} />
              )}
              {memories.reading?.isShown && (
                <ConsolidationReceipts
                  client={client}
                  isConnected={isConnected}
                  changes={news.memory}
                  onChanged={() => void loadActive()}
                  onNotify={onNotify}
                />
              )}
            </div>
          )}</Tab>

          <Tab id="knowledge" shown={shown}>{shown === 'knowledge' && (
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
                    async (_, emptied) => {
                      setNodeTitle(emptied(nodeTitle));
                      setNodeBody(emptied(nodeBody));
                      nodeList.setQuery(emptied(nodeList.query));
                      setKnowledgeNonce((n) => n + 1);
                      await loadActive();
                      onNotify('Saved the entry', 'success');
                    },
                  )}
                >
                  Save Entry
                </button>

                {isRead(entries.reading) && readings['titles']?.problem !== undefined && (
                  <LoadStatusLine reading={readings['titles']} what="The entries you can link" />
                )}
                {nodeTitles.length >= 2 && (
                  <>
                    <div className="gv-section-label">Link Two Entries</div>
                    <select className="gv-select" aria-label="Link from" value={linkFromId} onChange={(e) => setLinkFromId(e.target.value)}>
                      <option value="">From…</option>
                      <KnowledgeNodeOptions titles={nodeTitles} />
                    </select>
                    <input className="gv-input" placeholder="How, such as depends on" aria-label="How they belong together" value={linkRelation} onChange={(e) => setLinkRelation(e.target.value)} />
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
                    <KnowledgeEntry key={openedEntry} client={client} isConnected={isConnected} id={openedEntry} changes={knowledgeChanges} onOpen={(id) => setOpenedEntries((ids) => [...ids, id])} />
                  </>
                )}
                <div className="gv-dest-stack" style={openedEntry === undefined ? undefined : HIDDEN}>
                  <div className="gv-row-between">
                    <strong>Knowledge{countOf(nodeList.total, nodeList.shownQuery && ' found')}</strong>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => void runGuardedMutation(
                        (c) => c.call<{ merged: number }>('knowledge.consolidate', {}),
                        async ({ merged }) => {
                          setKnowledgeNonce((n) => n + 1);
                          await loadActive();
                          onNotify(merged > 0 ? `Merged ${merged} duplicate${merged === 1 ? '' : 's'}` : 'No duplicates found', 'info');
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
                  <LoadStatusLine reading={entries.reading} what="The entries" onLoad={() => void loadEntries({ isByPerson: true })} />
                  <div ref={entriesRef} className="gv-long-list">
                    <EmptyList list={nodeList} reading={entries.reading} of="entries" />
                    <KnowledgeNodeRows nodes={nodeList.items} onOpen={openEntry} onDelete={confirmDeleteNode} />
                    <LoadMore shown={nodeList.items.length} hasMore={nodeList.hasMore} onMore={nodeList.loadMore} />
                  </div>
                </div>
              </div>
              {entries.reading?.isShown && (
                <>
                  <KnowledgeMap
                    client={client}
                    isConnected={isConnected}
                    refreshNonce={knowledgeChanges}
                  />
                  <KnowledgePacketPanel
                    client={client}
                    onInsertPrompt={onInsertPrompt}
                    onNotify={onNotify}
                  />
                  {mayDoEverything(state.rights) && <BrowserHistoryPanel client={client} isConnected={isConnected} onNotify={onNotify} />}
                </>
              )}
            </div>
          )}</Tab>

          <Tab id="skills" shown={shown}>{shown === 'skills' && (
            <div className="gv-dest-stack">
              <div className="gv-card">
                <strong>Skills{readings['skills']?.isShown ? ` (${skills.length})` : ''}</strong>
                <LoadStatusLine reading={readings['skills']} what="The skills" onLoad={() => void loadSkills({ isByPerson: true })} />
                {skills.length === 0 ? (
                  isUpToDate(readings['skills']) && <div className="gv-muted">There are none yet. A skill is a folder with a file named SKILL.md.</div>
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
                      <div key={key} className="gv-card" data-row={key}>
                        <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
                          <div style={{ flex: '1 1 260px', minWidth: 0, overflowWrap: 'anywhere' }}>
                            <div className="gv-row-wrap" style={{ gap: 6, alignItems: 'center' }}>
                              <strong>{s.name}</strong>
                              <span className={`gv-pill ${reviewTone}`}>{reviewLabel}</span>
                              {!isEnabled && <span className="gv-pill gv-pill-warn">Disabled</span>}
                              <span className="gv-pill" title={s.project}>
                                {project ? `Only ${state.projects.find((p) => p.path === project)?.name ?? project}` : 'All projects'}
                              </span>
                            </div>
                            <div className="gv-muted" style={{ fontSize: 12 }}>{s.description}</div>
                            {s.problem && <div style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{s.problem}</div>}
                            {isDbBacked ? <div className="gv-muted" style={{ fontSize: 12 }}>Kept in GoodVibes</div> : <code style={{ fontSize: 11 }}>{s.path}</code>}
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
                              aria-expanded={isHistoryOpen}
                              onClick={() => setHistorySkillId(isHistoryOpen ? null : key)}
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
                                  await loadSkills();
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
                                    await loadSkills();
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
                                    await loadSkills();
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
                                  message: `The skill "${s.name}" is deleted for good.`,
                                  confirmLabel: 'Delete Skill',
                                  danger: true,
                                  run: () => runGuardedMutation(
                                    (c) => c.call('skills.delete', { id: s.id, project }),
                                    async () => {
                                      setSkillPreview((prev) => (prev?.id === key ? null : prev));
                                      if (historySkillId === key) setHistorySkillId(null);
                                      await loadSkills();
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
                          <SkillHistory
                            client={client}
                            news={news.skills}
                            skillId={s.id}
                            project={project}
                            name={s.name}
                            isDbBacked={isDbBacked}
                            onRolledBack={() => loadSkills()}
                            onNotify={onNotify}
                          />
                        )}
                      </div>
                    );
                  })
                )}
                <LeftOutSkills entries={leftOutSkills} />
              </div>
              {skillPreview && (
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>{skillPreview.name}</strong>
                    <button type="button" className="gv-icon-btn" aria-label="Close skill preview" onClick={() => setSkillPreview(null)}><X size={14} /></button>
                  </div>
                  <pre className="gv-code" style={{ maxHeight: 340, overflowY: 'auto' }}>{skillPreview.content}</pre>
                </div>
              )}
              <Suspense fallback={<div className="gv-card gv-muted">Loading…</div>}>
                <EcosystemOpsPanel client={client} state={state} isOnlySkills onNotify={onNotify} />
              </Suspense>
            </div>
          )}</Tab>

          <Tab id="templates" shown={shown}>{shown === 'templates' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Save a Prompt to Use Again</strong>
                <input className="gv-input" placeholder="Template name" value={tplName} onChange={(e) => setTplName(e.target.value)} />
                <textarea className="gv-input" rows={4} placeholder="The prompt. You are asked for whatever stands in double braces, such as {{name}}." value={tplBody} onChange={(e) => setTplBody(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={savingTpl === 'new' || !tplName.trim() || !tplBody.trim()}
                  onClick={() => void saveTpl({ name: tplName.trim(), body: tplBody.trim() }, (_, emptied) => {
                    setTplName(emptied(tplName));
                    setTplBody(emptied(tplBody));
                  })}
                >
                  {savingTpl === 'new' ? 'Saving…' : 'Save Template'}
                </button>
              </div>
              <div className="gv-card">
                <strong>Saved Templates{countOf(templates.length)}</strong>
                <LoadStatusLine reading={readings['templates']} what="The templates" onLoad={() => void readTemplates({ isByPerson: true })} />
                {isUpToDate(readings['templates']) && templates.length === 0 && <div className="gv-muted">No templates saved yet.</div>}
                {[...deletedTpls, ...templates].map((t, at) => {
                  const kept = tplEdits[t.id];
                  return (
                    <TemplateRow
                      key={t.id}
                      template={t}
                      projectName={t.projectId && state.projects.find(({ id }) => id === t.projectId)?.name}
                      // Until something is typed, the form shows the template as it is now
                      edit={kept && !isTouched(kept) ? editOf(t) : kept}
                      isDeleted={at < deletedTpls.length}
                      isBegun={begunTpl === t.id}
                      isSaving={savingTpl === t.id}
                      onSend={sendTpl}
                      onEdit={beginEdit}
                      onDelete={confirmDeleteTpl}
                      onChange={changeEdit}
                      onSave={saveEdit}
                      onCancel={closeEdit}
                    />
                  );
                })}
              </div>
            </div>
          )}</Tab>

          <Tab id="bookmarks" shown={shown}>{shown === 'bookmarks' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Add Bookmark</strong>
                <BookmarkFields typed={newBookmark} onType={setNewBookmark} />
                <button type="button" className="gv-btn gv-btn-accent" disabled={!newBookmark.title.trim() || !newBookmark.url.trim()} onClick={() => void addBookmark()}>
                  Add Bookmark
                </button>
              </div>
              <div className="gv-card">
                <strong>Saved Bookmarks{bookmarks.reading?.isShown ? ` (${bookmarkList.total}${bookmarkList.shownQuery && ' found'})` : ''}</strong>
                <input
                  className="gv-input"
                  placeholder="Search the bookmarks"
                  aria-label="Search bookmarks"
                  value={bookmarkList.query}
                  onChange={(e) => bookmarkList.setQuery(e.target.value)}
                />
                <LoadStatusLine reading={bookmarks.reading} what="The bookmarks" onLoad={bookmarks.load} />
                <div className="gv-long-list">
                  <EmptyList list={bookmarkList} reading={bookmarks.reading} of="bookmarks" />
                  <BookmarkRows
                    bookmarks={bookmarkRows}
                    edits={bookmarkEdits}
                    begun={begunBookmark}
                    saving={savingBookmark}
                    onEdit={beginBookmarkEdit}
                    onDelete={confirmDeleteBookmark}
                    onChange={changeBookmarkEdit}
                    onSave={saveBookmarkEdit}
                    onCancel={closeBookmarkEdit}
                  />
                  <LoadMore shown={bookmarkList.items.length} hasMore={bookmarkList.hasMore} onMore={bookmarkList.loadMore} />
                </div>
              </div>
            </div>
          )}</Tab>
        </>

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
          <div ref={renderModalDialogRef} tabIndex={-1} className="gv-modal" role="dialog" aria-modal="true" aria-label={`Fill In: ${renderModalTpl.name}`} style={{ maxWidth: 480, padding: 18 }} onClick={(e) => e.stopPropagation()}>
            <div className="gv-row-between" style={{ marginBottom: 10 }}>
              <strong>Fill In: {renderModalTpl.name}</strong>
              <button type="button" className="gv-icon-btn" aria-label="Close" onClick={closeRenderModal}><X size={15} /></button>
            </div>
            <div className="gv-dest-stack">
              {renderModalTpl.variables.map((v) => (
                <label key={v} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  <span>{v}</span>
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
                  {renderingTpl ? 'Sending…' : 'Send in Chat'}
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
