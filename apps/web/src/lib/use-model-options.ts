import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  chooseModelOption,
  lastProgramModels,
  loadProgramModels,
  modelOptionsView,
  type GoodVibesClient,
  type ModelOptionsView,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import type { AutonomyLevel, SessionRecord } from '@goodvibes/contracts';
import {
  programKey,
  THINKING_OPTION,
  withValue,
  type OptionValue,
  type ProgramModels,
  type ProgramRef,
} from '@goodvibes/contracts/programs';
import { evaluateThinkingKeydown } from './chat-keys.ts';
import { hasOpenModal } from './modal-stack-state.ts';

export interface ModelOptionsControl {
  readonly view: ModelOptionsView | undefined;
  /** Sets something for the conversation's model; `null` leaves it to the program. */
  readonly choose: (id: string, value: string | boolean | null) => void;
  /** Has the program asked for its list when it is due. */
  readonly refresh: () => void;
  /** Steps the thinking level when the key pressed is the one for it. */
  readonly onKey: (e: KeyboardEvent) => void;
}

/** What can be set for the model of a conversation that an outside program answers. */
export function useModelOptions(input: {
  readonly client: GoodVibesClient | null;
  readonly session: SessionRecord | undefined;
  readonly program: ProgramRef;
  readonly programName: string;
  readonly autonomyLevel: AutonomyLevel;
  /** What is in the message box. */
  readonly message: string;
  /** The last list is read again whenever this changes: a reply or a picker can have changed it. */
  readonly moment: string;
  readonly call: ProgramRpcCall;
  readonly onError: (err: unknown) => void;
}): ModelOptionsControl {
  const { client, session, programName, autonomyLevel, message, moment } = input;
  const { driverId, acpAgentId } = input.program;
  const program = programKey(driverId, acpAgentId);
  const [known, setKnown] = useState<{ readonly program: string; readonly list: ProgramModels }>();
  const list = known?.program === program ? known.list : undefined;
  const isShown = session !== undefined && driverId !== 'native';

  useEffect(() => {
    if (!client || !isShown) return;
    let last = 0;
    const read = (): void => {
      const at = ++last;
      lastProgramModels((method, params, options) => client.call(method, params, options), { driverId, acpAgentId }).then(
        (next) => { if (at === last) setKnown({ program, list: next }); },
        // The model picker says why a program gives no list.
        () => {},
      );
    };
    read();
    // It brings the thinking level that counts while the conversation has none of its own.
    const unsubscribe = client.subscribeEvents(({ event }) => { if (event.type === 'settings.updated') read(); });
    return () => {
      last = -1;
      unsubscribe();
    };
  }, [client, isShown, driverId, acpAgentId, program, moment]);

  const refresh = useCallback((): void => {
    if (!client) return;
    void loadProgramModels(
      (method, params, options) => client.call(method, params, options),
      { driverId, acpAgentId },
      (next) => setKnown({ program, list: next }),
    ).catch(() => {});
  }, [client, driverId, acpAgentId, program]);

  // What was picked shows at once; the service confirms it with the conversation it sends to every window.
  const [picked, setPicked] = useState<{ readonly sessionId: string; readonly options: readonly OptionValue[] }>();
  const pickedRef = useRef(picked);
  const options = picked && picked.sessionId === session?.id ? picked.options : session?.options;
  const latest = useRef({ ...input, options });
  latest.current = { ...input, options };

  const choose = useCallback((id: string, value: string | boolean | null): void => {
    const { session: answered, call, onError } = latest.current;
    if (!answered) return;
    const before = pickedRef.current?.sessionId === answered.id ? pickedRef.current.options : answered.options;
    const next = { sessionId: answered.id, options: withValue(before, id, value) };
    pickedRef.current = next;
    setPicked(next);
    chooseModelOption(call, answered.id, id, value).catch(onError).finally(() => {
      if (pickedRef.current !== next) return;
      pickedRef.current = undefined;
      setPicked(undefined);
    });
  }, []);

  const view = useMemo(
    () => session && modelOptionsView({
      list,
      conversation: { driverId, model: session.model, options },
      programName,
      autonomyLevel,
      message,
    }),
    [session, driverId, list, options, programName, autonomyLevel, message],
  );

  const stepsRef = useRef(view);
  stepsRef.current = view;
  const onKey = useCallback((e: KeyboardEvent): void => {
    const step = evaluateThinkingKeydown(e, hasOpenModal(), document);
    if (!step || !stepsRef.current) return;
    e.preventDefault();
    const next = step === 'up' ? stepsRef.current.thinkingUp : stepsRef.current.thinkingDown;
    if (next !== undefined) choose(THINKING_OPTION, next);
  }, [choose]);

  return { view, choose, refresh, onKey };
}
