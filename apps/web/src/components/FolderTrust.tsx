/** Whether the user trusts the folder of a project. The question above the chat comes once; here the answer can be changed. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

/** What `workspace.trust.status` says of a folder. `unknown` until the user has answered. */
export interface TrustOfFolder {
  readonly path: string;
  readonly status: 'trusted' | 'untrusted' | 'unknown';
}

export type DecideTrust = (folder: string, isTrusted: boolean) => Promise<void>;

export function FolderTrust({ client, isConnected, folder, changes, onDecide }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly folder: string;
  /** Goes up when the user has decided about a folder. */
  readonly changes: number;
  readonly onDecide: DecideTrust;
}) {
  const [trust, setTrust] = useState<TrustOfFolder>();
  const [isSaving, setSaving] = useState(false);
  const { readings, read } = useReadings(client);
  const load = (why?: WhyRead): Promise<void> => read<TrustOfFolder>('trust', 'workspace.trust.status', { path: folder }, setTrust, why);
  useReadingByItself(client, isConnected, changes, (why) => void load(why), folder);
  const isTrusted = trust?.status === 'trusted';
  const decide = async (path: string): Promise<void> => {
    setSaving(true);
    await onDecide(path, !isTrusted);
    setSaving(false);
  };

  return (
    <>
      <LoadStatusLine reading={readings['trust']} what="The details of this folder" onLoad={() => void load({ isByPerson: true })} />
      {trust && (
        <div className="gv-row-between" style={{ fontSize: 12 }} data-testid="folder-trust">
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {isTrusted
              ? `You trust ${trust.path}.`
              : `You don't trust ${trust.path}, so its AGENTS.md or CLAUDE.md isn't read, its skills stay off, and its Git hooks don't run.`}
          </span>
          <button type="button" className="gv-btn" style={{ flexShrink: 0 }} disabled={isSaving || !isConnected} onClick={() => void decide(trust.path)}>
            {isSaving ? 'Saving…' : isTrusted ? 'Stop Trusting It' : 'Trust Folder'}
          </button>
        </div>
      )}
    </>
  );
}
