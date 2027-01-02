/** The panels of plugins, for the page of one, for Work and Places and for the list beside a conversation. */
import { useEffect, useRef, useState } from 'react';
import { folderOfChat, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { listedProjects } from '@goodvibes/contracts';
import { loadedRowsOf, PANEL_TABLE_ROWS, panelWithRows, type PanelRowsAnswer } from '@goodvibes/contracts/panel-table';
import { panelsNow, type PluginPanelsAnswer } from '@goodvibes/contracts/plugin-states';
import type { PluginPanelDescriptor, PluginPanelSlot, RenderedPluginPanel } from '../components/PluginPanelRenderer.tsx';
import { usePlaceState } from './page-state.ts';
import { errMsg, isRpcNotFound } from './rpc-helpers.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';
import { useOnChange } from './use-on-change.ts';

const SLOTS: ReadonlySet<string> = new Set<PluginPanelSlot>(['inspector', 'page', 'work', 'places']);
const NONE: readonly PluginPanelDescriptor[] = [];

interface ListedPanel {
  readonly pluginId: string;
  readonly panelId?: string | undefined;
  readonly id?: string | undefined;
  readonly title: string;
  readonly slot?: string | undefined;
  readonly pageSlot?: string | undefined;
  readonly description?: string | undefined;
  readonly hasActions?: boolean | undefined;
}

export const panelKeyOf = ({ pluginId, id }: Pick<PluginPanelDescriptor, 'pluginId' | 'id'>): string => `${pluginId}:${id}`;

const isPage = (panel: PluginPanelDescriptor): boolean => panel.slot === 'page' || panel.pageSlot === 'page';

function slotOf(raw: string | undefined): PluginPanelSlot | undefined {
  const slot = raw?.trim().toLowerCase();
  return slot !== undefined && SLOTS.has(slot) ? slot as PluginPanelSlot : undefined;
}

function panelOf(listed: ListedPanel): PluginPanelDescriptor {
  const slot = slotOf(listed.slot ?? listed.pageSlot);
  const pageSlot = slotOf(listed.pageSlot);
  return {
    pluginId: listed.pluginId,
    id: listed.panelId ?? listed.id ?? '',
    title: listed.title,
    ...(slot ? { slot } : {}),
    ...(pageSlot ? { pageSlot } : {}),
    ...(listed.description ? { description: listed.description } : {}),
    ...(listed.hasActions !== undefined ? { hasActions: listed.hasActions } : {}),
  };
}

async function loadPanels(client: GoodVibesClient): Promise<PluginPanelsAnswer<PluginPanelDescriptor>> {
  const { panels, stillLoading } = await client.call<PluginPanelsAnswer<ListedPanel>>('plugins.listPanels', {}).catch(async (err: unknown) => {
    if (!isRpcNotFound(err)) throw err;
    return (await unwrapStepUpRawClient(client).call<{ readonly surfaces?: PluginPanelsAnswer<ListedPanel> }>('plugins.list', {})).surfaces;
  }) ?? {};
  return { panels: Array.isArray(panels) ? panels.map(panelOf) : [], stillLoading };
}

/** Whether a message of the service says that this plugin is another one now. Without names it may be any. */
function changes(event: Readonly<Record<string, unknown>>, pluginId: string): boolean {
  const named = Array.isArray(event['pluginIds']) ? event['pluginIds'] : event['pluginId'] === undefined ? [] : [event['pluginId']];
  return named.length === 0 || named.includes(pluginId);
}

const withRows = (client: GoodVibesClient, panel: RenderedPluginPanel, count: number): Promise<RenderedPluginPanel | undefined> =>
  panelWithRows(panel, count, (request) => client.call<PanelRowsAnswer>('plugins.panelRows', { ...request }));

/** Where the panels are open. What they read and do is done there. */
export interface PluginPanelPlace {
  readonly folder: string;
  readonly sessionId?: string | undefined;
  /** Counts when there is no chat. */
  readonly projectId?: string | undefined;
}

/** That of the open chat, or else that of a project. */
export function panelPlaceOf({ sessions, projects, assistantProject }: ClientRuntimeState, open: Omit<PluginPanelPlace, 'folder'>): PluginPanelPlace {
  const chat = open.sessionId === undefined ? undefined : sessions.find(({ id }) => id === open.sessionId);
  const project = projects.find(({ id }) => id === (chat?.projectId ?? open.projectId)) ?? listedProjects(projects)[0];
  return { folder: folderOfChat(chat, { projects, assistantProject }) ?? project?.path ?? '', sessionId: chat?.id, projectId: project?.id };
}

/** The same panel in another project is another one. */
export const panelInPlace = ({ folder }: PluginPanelPlace, panelKey: string): string => `${folder} ${panelKey}`;

export interface PluginPanels {
  readonly place: PluginPanelPlace;
  /** `undefined` until they are loaded. */
  readonly panels: readonly PluginPanelDescriptor[] | undefined;
  /** The one that is open: the wanted one, or the first when that doesn't exist. */
  readonly openKey: string;
  /** As the plugin made it last. Missing until the open one is there. */
  readonly panel: RenderedPluginPanel | undefined;
  /** Counts how often the user asked for the open panel to be made again. */
  readonly remade: number;
  readonly isLoading: boolean;
  readonly error: string | undefined;
  /** What of the open panel runs now. */
  readonly runningActionId: string | null;
  readonly refresh: () => void;
  /** Reads on in the table of the open panel. */
  readonly loadMoreRows: () => void;
  /** Whether it was done. */
  readonly invoke: (panelKey: string, actionId: string, payload?: unknown) => Promise<boolean>;
}

/**
 * A panel is made once when it is opened, and again only when its plugin changed, the connection came back, one of its
 * own actions ran or the user asks. The one before stays until then. In another project it is made for that one. What arrives
 * for a panel that is no longer open is dropped.
 */
export function usePluginPanels(input: {
  readonly client: GoodVibesClient | null;
  /** They are on the screen and the service is there. */
  readonly isShown: boolean;
  /** Until then only the list is read. They are open when this isn't given. */
  readonly isOpen?: boolean | undefined;
  readonly place: PluginPanelPlace;
  /** Only the panels that their plugins made for this page. */
  readonly slot?: PluginPanelSlot | undefined;
  readonly wantedKey: string;
  /** The panels that fill a page come first. */
  readonly isPageFirst?: boolean | undefined;
  readonly width: number;
  readonly height: number;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}): PluginPanels {
  const { client, isShown, isOpen: isOneOpen = true, place, slot, wantedKey, isPageFirst, width, height, onNotify } = input;
  const [all, setPanels] = useState<readonly PluginPanelDescriptor[]>();
  const panels = slot === undefined ? all : all?.filter((panel) => panel.slot === slot);
  /** Under `inPlace`. */
  const [made, setMade] = useState<{ readonly key: string; readonly panel: RenderedPluginPanel }>();
  const [remade, setRemade] = useState<ReadonlyMap<string, number>>(new Map());
  const [isLoading, setLoading] = useState(false);
  const [listError, setListError] = useState<string>();
  const [panelError, setPanelError] = useState<string>();
  const [running, setRunning] = useState<ReadonlyMap<string, string>>(new Map());

  const known = panels ?? NONE;
  const inOrder = isPageFirst ? [...known.filter(isPage), ...known.filter((panel) => !isPage(panel))] : known;
  const isThere = known.some((panel) => panelKeyOf(panel) === wantedKey);
  const first = inOrder[0];
  const openKey = isThere || !first ? wantedKey : panelKeyOf(first);
  const inPlace = (key: string): string => panelInPlace(place, key);
  const shown = inPlace(openKey);

  /** What is on the screen now. Every answer is held against it. */
  const now = useRef({ client, isOneOpen, openKey, shown, made, asked: 0, listed: 0, isReadingRows: false });
  now.current.client = client;
  now.current.isOneOpen = isOneOpen;
  now.current.openKey = openKey;
  now.current.shown = shown;
  now.current.made = made;

  const list = async (): Promise<void> => {
    if (!client) return;
    const at = ++now.current.listed;
    const isCurrent = (): boolean => at === now.current.listed && client === now.current.client;
    try {
      const next = await loadPanels(client);
      if (!isCurrent()) return;
      setPanels((before = NONE) => panelsNow(before, next, panelKeyOf));
      setListError(undefined);
    } catch (err) {
      if (isCurrent()) setListError(errMsg(err));
    }
  };

  const make = async (key: string, isAskedFor = false): Promise<void> => {
    if (!client || !key) return;
    const at = ++now.current.asked;
    const own = inPlace(key);
    const isCurrent = (): boolean => at === now.current.asked && client === now.current.client && own === now.current.shown;
    setLoading(true);
    try {
      const { sessionId, projectId } = place;
      const panel = await client.call<RenderedPluginPanel>('plugins.renderPanel', { panelId: key, width, height, sessionId, projectId });
      if (!isCurrent()) return;
      const before = now.current.made;
      // Who has scrolled down in its table stays there
      const filled = before?.key === own ? await withRows(client, panel, loadedRowsOf(before.panel)) : panel;
      if (!isCurrent()) return;
      setMade({ key: own, panel: filled ?? panel });
      setPanelError(undefined);
      if (isAskedFor) setRemade((counts) => new Map(counts).set(own, (counts.get(own) ?? 0) + 1));
    } catch (err) {
      if (isCurrent()) setPanelError(errMsg(err));
    } finally {
      if (at === now.current.asked) setLoading(false);
    }
  };

  const loadMoreRows = async (): Promise<void> => {
    if (!client || made?.key !== shown || now.current.isReadingRows) return;
    const at = now.current.asked;
    now.current.isReadingRows = true;
    try {
      const panel = await withRows(client, made.panel, loadedRowsOf(made.panel) + PANEL_TABLE_ROWS);
      if (at !== now.current.asked) return;
      if (panel) setMade({ key: made.key, panel });
      else await make(openKey);
    } catch (err) {
      if (at === now.current.asked) setPanelError(errMsg(err));
    } finally {
      now.current.isReadingRows = false;
    }
  };

  useOnChange([client], () => {
    setPanels(undefined);
    setMade(undefined);
    setListError(undefined);
    setPanelError(undefined);
    setRunning(new Map());
  });
  useEffect(() => () => {
    now.current.listed += 1;
    now.current.asked += 1;
    setLoading(false);
  }, [client]);

  const latest = useRef({ list, make });
  latest.current = { list, make };

  useEffect(() => {
    if (!client || !isShown) return undefined;
    void latest.current.list();
    return client.subscribeEvents?.((envelope) => {
      const { event } = envelope as { readonly event?: Readonly<Record<string, unknown>> };
      if (event?.['type'] !== 'plugin.changed') return;
      void latest.current.list();
      const key = now.current.openKey;
      if (now.current.isOneOpen && changes(event, key.slice(0, key.lastIndexOf(':')))) void latest.current.make(key);
    });
  }, [client, isShown]);

  const isMade = isShown && isOneOpen;
  useEffect(() => {
    setPanelError(undefined);
    if (isMade) void latest.current.make(openKey);
  }, [client, isMade, shown]);

  const invoke = async (panelKey: string, actionId: string, payload?: unknown): Promise<boolean> => {
    const own = inPlace(panelKey);
    if (!client || !panelKey || !actionId || running.has(own)) return false;
    const isOpen = (): boolean => client === now.current.client && own === now.current.shown;
    setRunning((runs) => new Map(runs).set(own, actionId));
    setPanelError(undefined);
    try {
      const { sessionId, projectId } = place;
      const answer = await client.call<{ readonly message?: string | undefined }>('plugins.invokePanelAction', {
        panelId: panelKey,
        actionId,
        sessionId,
        projectId,
        ...(payload !== undefined ? { payload } : {}),
      });
      if (client !== now.current.client) return false;
      if (typeof answer?.message === 'string' && answer.message.trim()) onNotify(answer.message.trim(), 'info');
      if (isOpen()) await latest.current.make(panelKey);
      return true;
    } catch (err) {
      if (client === now.current.client) onNotify(errMsg(err), 'error');
      if (isOpen()) setPanelError(errMsg(err));
      return false;
    } finally {
      if (client === now.current.client) {
        setRunning((runs) => {
          const left = new Map(runs);
          left.delete(own);
          return left;
        });
      }
    }
  };

  return {
    place,
    panels: panels && inOrder,
    openKey,
    panel: made?.key === shown ? made.panel : undefined,
    remade: remade.get(shown) ?? 0,
    isLoading,
    error: panelError ?? listError,
    runningActionId: running.get(shown) ?? null,
    refresh: () => {
      void list();
      void make(openKey, true);
    },
    loadMoreRows: () => void loadMoreRows(),
    invoke,
  };
}

/** Those that their plugins made for Work or for Places. */
export function usePluginPanelsOf(slot: 'work' | 'places', input: {
  readonly client: GoodVibesClient | null;
  readonly isShown: boolean;
  readonly isOpen: boolean;
  readonly place: PluginPanelPlace;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}): PluginPanels & {
  /** Also while the page that was open there before looks for them. */
  readonly isThere: boolean;
  readonly select: (panelKey: string) => void;
} {
  const [wantedKey, select] = usePlaceState(`${slot}.plugins`, '');
  const plugins = usePluginPanels({ ...input, slot, wantedKey, width: 120, height: 40 });
  return { ...plugins, isThere: plugins.panels ? plugins.panels.length > 0 : input.isOpen, select };
}
