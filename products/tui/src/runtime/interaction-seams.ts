// ---------------------------------------------------------------------------
// interaction-seams.ts, the command-context interaction seams and the memory-
// provenance UI controller, extracted from main.ts (file-size hygiene).
//
// The seams expose the in-process orchestrator's per-tool cancel and mid-turn
// queue edit/delete, the power toggle/status, and the provenance-chip drill-in
// to the command layer. The memory-provenance controller owns the "used N
// memories" chip's state (the latest turn's metadata.memory.recordIds and the
// expand flag), its per-turn capture, and its render.
// ---------------------------------------------------------------------------

import type { CommandContext } from '../input/command-registry.ts';
import type { PowerManager } from '@goodvibes/engine/platform/platform/power';
import type { Line } from '@goodvibes/engine/platform/platform/types';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { firePreInputHook, type HookDispatcherFire } from '@goodvibes/engine/platform/platform/hooks';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { createCancelToolCall, type ToolCancelOrchestrator } from '../core/turn-cancellation.ts';
import { powerSurfaceFromState } from '../core/power-status.ts';
import { memoryRecordIdsFromTurn, readMemoryShowProvenance } from '../core/memory-provenance.ts';
import { UIFactory } from '../renderer/ui-factory.ts';

/** The orchestrator surface the interaction seams need. */
export interface InteractionOrchestrator extends ToolCancelOrchestrator {
  listQueuedMessages(): ReadonlyArray<{ id: string; queuedAt: number; text: string }>;
  editQueuedMessage(id: string, text: string): boolean;
  deleteQueuedMessage(id: string): boolean;
}

export interface InteractionSeamDeps {
  readonly orchestrator: InteractionOrchestrator;
  readonly powerManager: PowerManager;
  /** Topology-aware power projection (the chip source): the DAEMON's state in adopted-external mode. Falls back to the local manager when absent. */
  readonly readPowerSurface?: (() => ReturnType<typeof powerSurfaceFromState>) | undefined;
  readonly render: () => void;
  readonly notify: (message: string) => void;
  readonly getActiveToolCallId: () => string | undefined;
  readonly toggleMemoryProvenance: () => void;
  readonly hookDispatcher?: HookDispatcherFire | undefined;
  readonly getSessionId?: (() => string) | undefined;
}

/** Wire the per-tool cancel, queue edit/delete, power, and memory-provenance seams onto the command context. */
export function wireInteractionSeams(cc: CommandContext, deps: InteractionSeamDeps): void {
  cc.cancelToolCall = createCancelToolCall(deps.orchestrator, deps.getActiveToolCallId, () => {
    deps.notify('[Tool] Cancelled the running tool call; the turn continues.');
    deps.render();
  });
  cc.listQueuedMessages = () => deps.orchestrator.listQueuedMessages();
  cc.editQueuedMessage = (id, text) => {
    if (!text.trim()) return false;
    const exists = deps.orchestrator.listQueuedMessages().some((m) => m.id === id);
    if (!exists) return false;
    if (!deps.hookDispatcher) {
      const ok = deps.orchestrator.editQueuedMessage(id, text);
      if (ok) deps.render();
      return ok;
    }
    void firePreInputHook(deps.hookDispatcher, deps.getSessionId?.() ?? '', {
      text,
      surface: 'tui',
      delivery: 'follow-up',
    }).then((outcome) => {
      if (!outcome.allowed) {
        deps.notify(`[Queue] Edit blocked by Pre:input:submit hook: ${outcome.reason ?? 'denied'}`);
        deps.render();
        return;
      }
      const finalText = outcome.additionalContext
        ? (outcome.text.trim().length > 0
            ? `${outcome.text}\n\n[Pre:input:submit hook] ${outcome.additionalContext}`
            : `[Pre:input:submit hook] ${outcome.additionalContext}`)
        : outcome.text;
      if (!finalText.trim()) {
        deps.notify('[Queue] Edit skipped: Pre:input:submit hook rewrote text to empty.');
        deps.render();
        return;
      }
      if (deps.orchestrator.editQueuedMessage(id, finalText)) deps.render();
    }).catch((error: unknown) => {
      logger.warn('[tui] Pre:input:submit hook for editQueuedMessage failed', { error: summarizeError(error) });
    });
    return true;
  };
  cc.deleteQueuedMessage = (id) => { const ok = deps.orchestrator.deleteQueuedMessage(id); if (ok) deps.render(); return ok; };
  cc.toggleMemoryProvenance = deps.toggleMemoryProvenance;
  cc.getPowerState = () => (deps.readPowerSurface ? deps.readPowerSurface() : powerSurfaceFromState(deps.powerManager.getState()));
  cc.setKeepAwake = async (enabled) => { const next = powerSurfaceFromState(await deps.powerManager.setKeepAwake(enabled)); deps.render(); return next; };
}

/** The memory-provenance chip UI: per-turn capture, drill-in state, and render. */
export interface MemoryProvenanceUi {
  /** Toggle the drill-in expand state (Alt+M). */
  toggle(): void;
  /** Capture the memory record ids from a completed turn's payload (metadata.memory.recordIds). */
  onTurnCompleted(evt: unknown): void;
  /** The chip lines for the current turn, empty when the setting is off or the turn used no memories. */
  renderChip(width: number, configManager: Pick<ConfigManager, 'get'>): Line[];
}

/** A resolved provenance record summary (null = the record is no longer available). */
type ResolvedRecord = { readonly summary: string; readonly cls: string } | null;

/**
 * Create the memory-provenance chip controller (default OFF; reads nothing when
 * off). When the drill-in is expanded it RESOLVES each memory record id to its
 * summary through the memory spine (the same host-or-daemon access the recall
 * commands use, so an adopted daemon resolves over the wire), per-id and
 * lazily, so one forgotten record never blanks the rest and a collapsed chip
 * costs nothing. Mirrors the webui's provenance detail fetch.
 */
export function createMemoryProvenanceUi(deps: {
  readonly render: () => void;
  readonly memorySpine: { get(id: string): Promise<{ summary: string; cls: string } | null> };
}): MemoryProvenanceUi {
  let latestRecordIds: readonly string[] = [];
  let expanded = false;
  // id -> resolved record (null = not found). Absent = not yet fetched.
  const resolved = new Map<string, ResolvedRecord>();
  const inFlight = new Set<string>();
  // Ids whose lookup failed since the chip was last toggled.
  const failed = new Set<string>();

  const resolveExpanded = (): void => {
    for (const id of latestRecordIds) {
      if (resolved.has(id) || inFlight.has(id) || failed.has(id)) continue;
      inFlight.add(id);
      void deps.memorySpine.get(id)
        .then((record) => { resolved.set(id, record ? { summary: record.summary, cls: record.cls } : null); })
        // A failed lookup (a daemon blip) is not "the record is gone": the id stays
        // unresolved and is asked again on the next toggle. Not on the next
        // render, or each failure's repaint would retry it in a loop.
        .catch(() => { failed.add(id); })
        .finally(() => { inFlight.delete(id); deps.render(); });
    }
  };

  return {
    toggle() {
      expanded = !expanded;
      if (expanded) {
        failed.clear();
        resolveExpanded();
      }
      deps.render();
    },
    onTurnCompleted(evt) { latestRecordIds = memoryRecordIdsFromTurn(evt); expanded = false; },
    renderChip(width, configManager) {
      if (!readMemoryShowProvenance(configManager) || latestRecordIds.length === 0) return [];
      if (expanded) resolveExpanded(); // lazy: fetch any still-unresolved ids (idempotent)
      const entries = latestRecordIds.map((id) => ({ id, record: resolved.has(id) ? resolved.get(id) : undefined }));
      return UIFactory.createMemoryProvenanceChip(width, latestRecordIds.length, entries, expanded);
    },
  };
}
