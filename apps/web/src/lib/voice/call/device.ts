/** What a call asks of the device it is on, so that it goes on while nobody touches it. Each part is there where the browser has it. */

/** Some phones play a call through the loudspeaker, and go on with it when the ring is off, only when they are told. */
interface AudioSession {
  type: string;
}
/** Newer than the list of those that TypeScript knows. */
type CallAction = 'hangup' | 'togglemicrophone';

export interface DeviceButtons {
  readonly onHangUp: () => void;
  readonly onMute: () => void;
  /** The button of a headset. */
  readonly onPress: () => void;
}

/** Holds the screen awake, answers the buttons of a headset, and tells the browser that this is a call. Gives back what ends that. */
export function holdDevice({ onHangUp, onMute, onPress }: DeviceButtons): () => void {
  const session: AudioSession | undefined = Reflect.get(navigator, 'audioSession') as AudioSession | undefined;
  if (session) session.type = 'play-and-record';

  let lock: WakeLockSentinel | undefined;
  let isOver = false;
  const stayAwake = (): void => {
    if (isOver || document.visibilityState !== 'visible' || !('wakeLock' in navigator) || (lock && !lock.released)) return;
    // A phone that saves its battery says no
    void navigator.wakeLock.request('screen').then((held) => {
      if (isOver) void held.release();
      else lock = held;
    }).catch(() => {});
  };
  document.addEventListener('visibilitychange', stayAwake);
  stayAwake();

  const actions = new Map<MediaSessionAction | CallAction, () => void>([
    ['hangup', onHangUp], ['togglemicrophone', onMute], ['play', onPress], ['pause', onPress], ['stop', onHangUp],
  ]);
  const setActions = (isOn: boolean): void => {
    if (!('mediaSession' in navigator)) return;
    for (const [action, run] of actions) {
      try {
        navigator.mediaSession.setActionHandler(action as MediaSessionAction, isOn ? run : null);
      } catch { /* This browser has no such button */ }
    }
  };
  setActions(true);
  return () => {
    isOver = true;
    if (session) session.type = 'auto';
    document.removeEventListener('visibilitychange', stayAwake);
    void lock?.release().catch(() => {});
    setActions(false);
  };
}

/** Lets only one window of this browser be on a call. `onTaken` hears that another one is. Gives back what lets go. */
export function beTheOnlyOne(onTaken: () => void): () => void {
  let letGo = (): void => {};
  const held = new Promise<void>((resolve) => { letGo = resolve; });
  void navigator.locks?.request('gv-call', { steal: true }, () => held).catch(onTaken);
  return letGo;
}
