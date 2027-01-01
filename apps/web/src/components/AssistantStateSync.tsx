/** Reads the assistant, and again whenever something about it changes, for every part of the page that shows it. Shows nothing itself. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { changeAssistant, chatNotHere, findAgentChat, loadAssistant, loadAssistantPicture, withSettings, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { AssistantAbout, AssistantSettings, AssistantState } from '@goodvibes/contracts';
import { ASSISTANT_MODULE, ASSISTANT_NAME, FIRST_LOOK } from '@goodvibes/contracts/assistant-calls';
import { askFor } from '../lib/navigation-target.ts';
import { moduleBehind } from '../lib/page-modules.ts';
import { isSwitchedOff } from '../lib/rights.ts';
import { callOf } from '../lib/sequential-passkey.ts';
import { showAssistant } from '../lib/assistant-state.ts';
import { useActiveClientStore, useClientStore, type ClientStore } from '../lib/client-store.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import { beginCall } from '../lib/voice/call-launcher.ts';
import type { Destination } from '../app/routes-and-cluster.ts';

interface KeeperProps {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onNavigate: (page: Destination) => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onOpenSettings: (section: 'assistant' | 'modules') => void;
  readonly onNotify: Notify;
}

function Keeper({ store, client, isConnected, onNavigate, onOpenSession, onOpenSettings, onNotify }: KeeperProps & { readonly store: ClientStore }) {
  const [state, setState] = useState<AssistantState>();
  const [picture, setPicture] = useState<{ readonly id: string; readonly address: string }>();
  const changes = useClientStore(store, (now) => now.listChanges?.assistant);
  const { readings, load } = useReadings(client);
  const { run } = useClientCalls(client, onNotify);
  /** Counts what the user changes, so that an answer from before doesn't go over it. */
  const changed = useRef(0);
  /** What the service said last, while changes are on their way to it. */
  const saved = useRef<AssistantState>(undefined);
  useOnChange([client], () => {
    changed.current += 1;
    saved.current = undefined;
    setState(undefined);
    setPicture(undefined);
  });

  const read = (why: WhyRead): Promise<void> => load('assistant', async (from, isNewest) => {
    const before = changed.current;
    const next = await loadAssistant(callOf(from));
    if (!isNewest() || before !== changed.current) return false;
    setState(next);
    return true;
  }, why);
  useReadingByItself(client, isConnected, changes, (why) => void read(why));

  const look = state?.settings.look;
  const wanted = look?.kind === 'picture' ? look.picture : undefined;
  useEffect(() => {
    if (!client || !isConnected || wanted === undefined || picture?.id === wanted) return undefined;
    let isLeft = false;
    loadAssistantPicture(callOf(unwrapStepUpRawClient(client))).then((there) => {
      if (there && !isLeft) setPicture({ id: wanted, address: `data:${there.type};base64,${there.base64}` });
    }, () => { /* The name stands there, and it is asked for again with the next connection */ });
    return () => { isLeft = true; };
  }, [client, isConnected, wanted, picture?.id]);

  const change = useStableCallback(async (settings: Partial<AssistantSettings>): Promise<boolean> => {
    if (!state) return false;
    saved.current ??= state;
    changed.current += 1;
    const turn = changed.current;
    setState((now) => now && withSettings(now, settings));
    const isSaved = await run((c) => changeAssistant(callOf(c), settings), (answer) => {
      if (saved.current) saved.current = answer;
    });
    if (turn === changed.current) {
      setState(saved.current);
      saved.current = undefined;
    }
    return isSaved;
  });
  const put = useStableCallback((next: AssistantState): void => {
    changed.current += 1;
    saved.current = undefined;
    setState(next);
  });
  const readNow = useStableCallback((): void => { void read({ isByPerson: true }); });
  const reading = readings['assistant'];
  const isOff = reading?.isOff === true;
  /** Its project is there from when it was set up, also while it is switched off. */
  const nameThere = useClientStore(store, ({ assistantProject }) => assistantProject?.name);
  const [isSwitchingOn, setSwitchingOn] = useState(false);
  const begins = !isOff || nameThere !== undefined ? undefined : isSwitchingOn ? 'switchingOn' : 'new';
  /** On a fresh installation somebody who goes there wants to have it, so there is nothing to switch on first. */
  const openList = useStableCallback((): void => {
    onNavigate('assistant');
    if (begins !== 'new') return;
    setSwitchingOn(true);
    void run((c) => c.call('modules.setEnabled', { moduleId: ASSISTANT_MODULE, enabled: true }), () => read({ isByPerson: true })).finally(() => setSwitchingOn(false));
  });
  const open = useStableCallback((): void => {
    if (state?.chat) onOpenSession(state.chat.sessionId);
    else openList();
  });
  const call = useStableCallback((): void => {
    if (!client || !state?.chat) return;
    beginCall({ client, sessionId: state.chat.sessionId });
    onOpenSession(state.chat.sessionId);
  });
  const openSettings = useStableCallback((): void => onOpenSettings('assistant'));
  const openTab = (page: Destination, tab: string, id?: string): void => {
    if (isSwitchedOff(store.getSnapshot(), moduleBehind(page, tab))) {
      onOpenSettings('modules');
      return;
    }
    onNavigate(page);
    askFor({ page, tab, id });
  };
  const openMemory = useStableCallback((): void => openTab('library', 'memory'));
  const openChannels = useStableCallback((): void => openTab('places', 'channels'));
  const openAbout = useStableCallback(({ source, id }: AssistantAbout): void => {
    const show = (page: Destination, tab: string): void => openTab(page, tab, id);
    const isChat = id !== undefined && store.getSnapshot().sessions.some((session) => session.id === id);
    switch (source) {
      case 'mail': return show('personal', 'mail');
      case 'calendar':
      case 'briefing': return show('personal', 'calendar');
      case 'date': return show('personal', 'occasions');
      case 'check': return show('work', 'ci');
      case 'machine': return show('places', 'infra');
      case 'agent':
        // One on another machine opens once this window has it, unless the user has gone elsewhere meanwhile
        if (id !== undefined) {
          const from = location.hash;
          void run(async (c) => {
            const chat = await findAgentChat(c, id);
            if (chat !== id || !isChat) await c.loadBeside(chat);
            return chat;
          }, (chat) => { if (location.hash === from) onOpenSession(chat); });
        }
        return;
      default:
        if (isChat) onOpenSession(id);
        else if (source === 'chat') open();
        else if (id !== undefined) onNotify(chatNotHere(source));
        else show('work', 'schedules');
    }
  });

  const address = picture?.id === wanted ? picture?.address : undefined;
  const shown = isOff ? undefined : state;
  const name = shown?.settings.name ?? nameThere ?? ASSISTANT_NAME;
  const looksLike = shown?.settings.look ?? (begins ? FIRST_LOOK : undefined);
  useLayoutEffect(() => {
    showAssistant({
      state: shown, name, look: looksLike, picture: address, reading, begins, change, put, load: readNow, open, call, openList, openSettings, openMemory, openChannels, openAbout,
    });
  }, [shown, name, looksLike, address, reading, begins, change, put, readNow, open, call, openList, openSettings, openMemory, openChannels, openAbout]);
  useEffect(() => () => showAssistant(undefined), []);
  return null;
}

export function AssistantStateSync(props: KeeperProps) {
  const store = useActiveClientStore();
  return store && <Keeper {...props} store={store} />;
}
