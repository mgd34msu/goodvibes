/** The models GoodVibes' own agent takes besides the one of a chat: the backups, and one for each difficulty of a message. */
import { lazy, Suspense, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  BACKUP_WORDS,
  DIFFICULTIES,
  DIFFICULTY_WORDS,
  movedBackup,
  readBackupModels,
  saveBackups,
  saveByDifficulty,
  withBackup,
  withDifficulty,
  type BesideTheChats,
  type Difficulty,
} from '@goodvibes/client-runtime/backup-models';
import type { ReasoningChoice } from '@goodvibes/contracts';
import { callOf } from '../lib/sequential-passkey.ts';
import { isRead, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const ModelPicker = lazy(() => import('./ModelPicker.tsx').then((m) => ({ default: m.ModelPicker })));

const NONE: BesideTheChats = { backups: [], byDifficulty: {} };

/** What uses the model that is chosen, at the beginning of a sentence. */
const USED_BY = { backup: 'A backup', fast: 'An easy message', standard: 'An ordinary message', deep: 'A hard message' } as const;

export function BackupModels({ client, isConnected, reasoningEffort, call, onError }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly reasoningEffort: ReasoningChoice;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly onError: (err: unknown) => void;
}) {
  const [stored, setStored] = useState(NONE);
  /** What the next model is chosen for. */
  const [choosing, setChoosing] = useState<'backup' | Difficulty>();
  const { readings, load: loadPart } = useReadings(client);
  useOnChange([client], () => setStored(NONE));

  const load = (why?: WhyRead): void => {
    void loadPart('models', async (from, isNewest) => {
      const now = await readBackupModels(callOf(from));
      if (!isNewest()) return false;
      setStored(now);
      return true;
    }, why);
  };
  useEffect(() => {
    if (!client || !isConnected) return undefined;
    load();
    return client.subscribeEvents(({ event }) => {
      if (event.type === 'settings.updated' || (event.type === 'list.updated' && event.list === 'decisionModel')) load();
    });
  }, [client, isConnected]);

  const change = (next: Partial<BesideTheChats>): void => {
    setStored((now) => ({ ...now, ...next }));
    void (next.backups ? saveBackups(call, next.backups) : saveByDifficulty(call, next.byDifficulty ?? {})).catch((err: unknown) => {
      onError(err);
      load();
    });
  };
  const reading = readings['models'];
  const isOff = !client || !isConnected || !reading?.isShown;
  const { backups, byDifficulty, whyNotJudged } = stored;
  return (
    <>
      <div className="gv-card">
        <strong>{BACKUP_WORDS.title}</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>{BACKUP_WORDS.about}{isRead(reading) && backups.length === 0 ? ` ${BACKUP_WORDS.none}` : ''}</div>
        {!isRead(reading) && <LoadStatusLine reading={reading} what="These models" onLoad={() => load({ isByPerson: true })} />}
        {backups.map((model, at) => (
          <div key={model} className="gv-row-between">
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{model}</span>
            <span className="gv-row">
              <button type="button" className="gv-icon-btn" aria-label={`Ask ${model} earlier`} disabled={isOff || at === 0} onClick={() => change({ backups: movedBackup(backups, at, -1) })}><ArrowUp size={12} /></button>
              <button type="button" className="gv-icon-btn" aria-label={`Ask ${model} later`} disabled={isOff || at === backups.length - 1} onClick={() => change({ backups: movedBackup(backups, at, 1) })}><ArrowDown size={12} /></button>
              <button type="button" className="gv-icon-btn" aria-label={`Remove ${model} from the backup models`} disabled={isOff} onClick={() => change({ backups: backups.filter((one) => one !== model) })}><Trash2 size={12} /></button>
            </span>
          </div>
        ))}
        <div className="gv-row">
          <button type="button" className="gv-btn" aria-label="Add a backup model" disabled={isOff} onClick={() => setChoosing('backup')}>Add a Model</button>
        </div>
      </div>
      <div className="gv-card">
        <strong>{DIFFICULTY_WORDS.title}</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>{DIFFICULTY_WORDS.about}</div>
        {/* Only what is chosen makes it a problem. */}
        {whyNotJudged && (Object.keys(byDifficulty).length > 0
          ? <div className="gv-banner-warn" role="status">{whyNotJudged}</div>
          : <div className="gv-muted" style={{ fontSize: 12 }}>{whyNotJudged}</div>)}
        {DIFFICULTIES.map((difficulty) => {
          const { name, such } = DIFFICULTY_WORDS.of[difficulty];
          const model = byDifficulty[difficulty];
          return (
            <div key={difficulty} className="gv-row-between" style={{ flexWrap: 'wrap' }}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {name} {reading?.isShown && <span className="gv-muted">{model ?? DIFFICULTY_WORDS.unset}</span>}
                <span className="gv-muted" style={{ display: 'block', fontSize: 12 }}>{such}</span>
              </span>
              <span className="gv-row">
                {model !== undefined && <button type="button" className="gv-btn" aria-label={`${DIFFICULTY_WORDS.unset}, for ${name.toLowerCase()}`} disabled={isOff} onClick={() => change({ byDifficulty: withDifficulty(byDifficulty, difficulty, undefined) })}>{DIFFICULTY_WORDS.unset}</button>}
                <button type="button" className="gv-btn" aria-label={`Choose the model for ${name.toLowerCase()}`} disabled={isOff} onClick={() => setChoosing(difficulty)}>Choose</button>
              </span>
            </div>
          );
        })}
      </div>
      {choosing && (
        <Suspense fallback={null}>
          <ModelPicker
            open
            onClose={() => setChoosing(undefined)}
            client={client}
            what={USED_BY[choosing]}
            currentModel={choosing === 'backup' ? '' : byDifficulty[choosing] ?? ''}
            reasoningEffort={reasoningEffort}
            onSelectModel={(model) => change(choosing === 'backup' ? { backups: withBackup(backups, model) } : { byDifficulty: withDifficulty(byDifficulty, choosing, model) })}
          />
        </Suspense>
      )}
    </>
  );
}
