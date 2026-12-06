/**
 * useWake.ts, React glue for wake-word detection in this tab.
 *
 *   useWakeProvisioning()  voice.wake.status + the explicit voice.wake.provision act.
 *   useWakeHost()          mounts the singleton host: resolve settings, start/stop,
 *                          and route a confirmed wake's transcript onward.
 *   useWakeState()         read-only live state, for the indicator components.
 *
 * The host itself (lib/voice/wake-host.ts) holds no React and no daemon client; this
 * file is where the two are joined, which is why the daemon-facing dependencies are
 * INSTALLED here rather than imported there, a component that only wants the
 * indicator must not pull the whole platform client surface in behind it.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UtteranceAudioArtifact } from '@goodvibes/engine/platform/platform/voice/capture';
import type { WakeRuntimeSettings } from '@goodvibes/engine/platform/platform/voice/wake/runtime';
import { client as platformClient } from '../goodvibes';
import { subscribeActiveRoute } from '../active-route';
import { getClientLifetime, subscribeClientLifetime } from '../client-lifetime';
import type { OperatorMethodOutput } from '../goodvibes';
import {
  createBrowserModelSetLoader,
  installWakeHostDaemonDeps,
  wakeHost,
  wakeHostWarn,
  type WakeHostState,
  type WakeTranscriptSink,
} from './wake-host';
import { transcribeArtifact, transcribeUtterance, useVoiceStatus, useWakeSettings, WAKE_STATUS_QUERY_KEY } from './useVoice';
import type { WakeModelChunk, WakeModelComponent } from './wake-models';

export type WakeStatus = OperatorMethodOutput<'voice.wake.status'>;
export type WakeProvisionReceipt = OperatorMethodOutput<'voice.wake.provision'>;

/** The query key the provisioning read shares, so a provision can invalidate it. */
// Defined in useVoice.ts (the shared side of the import), re-exported here so
// this module's public surface is unchanged.
export { WAKE_STATUS_QUERY_KEY } from './useVoice';

/**
 * `voice.wake.status` plus the one-act `voice.wake.provision`.
 *
 * Provisioning is never automatic: it is ~3.7 MB fetched by the daemon on an
 * explicit act, exactly like managed local voice. `enabled` gates the read so a tab
 * that never opens the voice surface does not poll it.
 */
export function useWakeProvisioning(enabled = true) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: WAKE_STATUS_QUERY_KEY,
    queryFn: () => platformClient.operator.voice.wake.status(),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
  const provision = useMutation({
    mutationFn: () => platformClient.operator.voice.wake.provision(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: WAKE_STATUS_QUERY_KEY });
    },
  });
  return { status, provision };
}

/** Read the live host state. Safe in a render path; the host keeps a snapshot. */
export function useWakeState(): WakeHostState {
  return useSyncExternalStore(
    useCallback((onChange: () => void) => wakeHost.subscribe(onChange), []),
    () => wakeHost.getState(),
    () => wakeHost.getState(),
  );
}

let daemonDepsInstalled = false;

/**
 * The default speech-to-text provider, kept where the host's (non-React) transcribe
 * dependency can read it, so a wake's utterance goes to the same provider dictation uses.
 */
let wakeSttProviderId: string | undefined;

export function setWakeSttProviderId(providerId: string | undefined): void {
  wakeSttProviderId = providerId;
}

const resetWakeForIdentityChange = (): void => {
  wakeSttProviderId = undefined;
  void wakeHost.resetForIdentityChange();
};
subscribeClientLifetime(resetWakeForIdentityChange);
subscribeActiveRoute(resetWakeForIdentityChange);

/** The host's speech-to-text dependency: the same request dictation sends. */
export function transcribeWakeArtifact(artifact: UtteranceAudioArtifact): Promise<string> {
  return transcribeArtifact(artifact, wakeSttProviderId);
}

/**
 * Install the host's daemon-facing dependencies once per page.
 *
 * `modelVersion` is read from `voice.wake.status` because it is part of the model
 * cache key: a pin change must invalidate cached bytes rather than be served a
 * stale hit, and the version is the daemon's answer, not something a tab can know.
 */
function ensureDaemonDeps(): void {
  if (daemonDepsInstalled) return;
  daemonDepsInstalled = true;
  installWakeHostDaemonDeps({
    loadModelSet: createBrowserModelSetLoader({
      readChunk: async (input: { component: WakeModelComponent; offset: number }): Promise<WakeModelChunk> =>
        await platformClient.operator.voice.wake.model.get({ component: input.component, offset: input.offset }),
      modelVersion: async () => {
        try {
          return (await platformClient.operator.voice.wake.status()).modelVersion;
        } catch {
          // A status read that fails is not a reason to refuse the download; it
          // only costs the cache its version segment.
          return null;
        }
      },
      warn: wakeHostWarn,
    }),
    transcribe: transcribeWakeArtifact,
    identityRevision: () => getClientLifetime().revision,
  });
}

/**
 * Mount the wake host: resolve `voice.wake.*` for this surface and apply it.
 *
 * `applySettings` is idempotent, so this runs on every `config.get` refetch without
 * restarting anything that has not changed. While the resolved settings are not
 * `.active` the host loads no model and calls no `getUserMedia`, so a tab with
 * `voice.wake.surfaces.webui` false never produces a permission prompt.
 *
 * `onTranscript` receives the words a confirmed wake produced, together with
 * whether `voice.wake.autoSubmit` says to send them rather than place them in the
 * draft. Pass it from the view that owns a composer; omit it and the host still
 * listens and still records the transcript in its own state.
 */
export function useWakeHost(enabled = true, onTranscript?: WakeTranscriptSink): WakeHostState {
  const { settings } = useWakeSettings(enabled);
  const state = useWakeState();
  const { availability } = useVoiceStatus(enabled);
  ensureDaemonDeps();

  const sttProviderId = enabled ? availability.defaultSttProviderId : undefined;
  useEffect(() => {
    setWakeSttProviderId(sttProviderId);
  }, [sttProviderId]);

  useEffect(() => {
    void wakeHost.applySettings(enabled ? settings : null);
  }, [enabled, settings]);

  useEffect(() => {
    if (!onTranscript) return undefined;
    return wakeHost.setTranscriptSink(onTranscript);
  }, [onTranscript]);

  // A detector that gave up starts again by itself when a microphone is plugged in or
  // changed, or when this tab comes back into focus; the indicator's "Listen again" does
  // the same at once.
  useEffect(() => {
    if (!enabled) return undefined;
    const again = () => { if (wakeHost.getState().phase === 'latched') wakeHost.clearLatch(); };
    const onVisible = () => { if (document.visibilityState === 'visible') again(); };
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', onVisible);
    const devices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    devices?.addEventListener?.('devicechange', again);
    return () => {
      window.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', onVisible);
      devices?.removeEventListener?.('devicechange', again);
    };
  }, [enabled]);

  return state;
}

/** "Listen again": start a detector that gave up, at once. */
export function listenAgain(): void {
  wakeHost.clearLatch();
}

/**
 * Register where a confirmed wake's transcript goes, without owning the host's
 * lifetime.
 *
 * The host is mounted at the shell (it holds a microphone across view changes); the
 * composer belongs to a view. So the view registers the sink and unregisters on
 * unmount, and the host keeps listening either way, recording the transcript in its
 * own state so a wake is never silently lost because no composer was mounted.
 */
export function useWakeTranscriptSink(sink: WakeTranscriptSink): void {
  useEffect(() => wakeHost.setTranscriptSink(sink), [sink]);
}

/**
 * The settings the indicator and the settings UI both read, without either of them
 * re-resolving them. Exported so a component can render `blockers`/`limitations`
 * verbatim, those strings are the resolver's own written reasons, never re-worded
 * here.
 */
export function useWakeSurfaceSettings(): WakeRuntimeSettings {
  return useWakeSettings().settings;
}

/**
 * Whether this tab could transcribe a wake's utterance at all. A detector that
 * fires into a daemon with no speech-to-text provider produces audio nobody can
 * read, and saying so up front beats a wake that appears to do nothing.
 */
export function useWakeTranscriptionAvailable(): boolean {
  return useVoiceStatus().availability.sttAvailable;
}

/** Re-exported so the wake settings UI can transcribe a test utterance if needed. */
export { transcribeUtterance };
