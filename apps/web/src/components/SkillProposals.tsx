/** The skills that were written down from conversations, for the user to take or turn down. */
import { useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import {
  loadSkillProposals, rejectSkillProposal, takeSkillProposal,
  type ClientRuntimeState, type GoodVibesClient, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { proposalSourceLine, type SkillProposal } from '@goodvibes/contracts/board';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useListReading } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { MarkdownMessage } from './MarkdownMessage.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

export function SkillProposals({ where, client, call, state, onNotify, onError }: {
  /** The page they stand on. */
  readonly where: 'work' | 'library';
  readonly client: GoodVibesClient | null;
  /** Asks to confirm a sign-in when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'skillProposalChanges'>;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onError: (err: unknown) => void;
}) {
  const { list, reading, load } = useListReading<SkillProposal>(
    client, state.connection === 'connected', state.skillProposalChanges, loadSkillProposals,
  );
  const [busyId, setBusyId] = useState<string>();
  const [openId, setOpenId] = usePlaceState<string | undefined>(`skills.proposal ${where}`, undefined);
  const [reason, setReason] = useState('');
  /** Taken or turned down here, also when the list can't be read again without the passkey. */
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const proposals = list.items.filter(({ id }) => !settled.has(id));
  const total = list.total - (list.items.length - proposals.length);

  // Another computer has other proposals.
  useOnChange([client], () => {
    setOpenId(undefined);
    setReason('');
    setSettled(new Set());
  });

  const settle = async (proposal: SkillProposal, run: () => Promise<string>): Promise<void> => {
    setBusyId(proposal.id);
    try {
      const said = await run();
      setSettled((before) => new Set(before).add(proposal.id));
      onNotify(said, 'success');
    } catch (err) {
      onError(err);
    } finally {
      setBusyId(undefined);
    }
  };

  if (reading?.isOff) {
    return (
      <ModuleOffNotice client={client} call={call} moduleId="mod-skills" onOn={() => load({})} onError={onError}>
        Skills are switched off.
      </ModuleOffNotice>
    );
  }

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
      <strong>Proposed Skills{reading?.isShown ? ` (${total})` : ''}</strong>
      <span className="gv-muted" style={{ fontSize: 12 }}>
        GoodVibes writes them down from your conversations. An agent uses one only after you take it.
      </span>
      <LoadStatusLine reading={reading} what="The proposals" onLoad={load} />
      {isUpToDate(reading) && total === 0 && <div className="gv-muted">No proposals at the moment.</div>}
      {proposals.length > 0 && (
        <Field label="Why you turn one down (if you like)">
          <input className="gv-input" value={reason} onChange={(event) => setReason(event.target.value)} />
        </Field>
      )}
      <div className="gv-long-list">
        {proposals.map((proposal) => {
          const isOpen = openId === proposal.id;
          const source = proposalSourceLine(proposal);
          return (
            <div key={proposal.id} className="gv-card" data-row={proposal.id} style={{ overflowWrap: 'anywhere' }}>
              <strong>{proposal.name}</strong>
              <div style={{ fontSize: 12, marginTop: 2 }}>{proposal.description}</div>
              {source && <div style={{ color: 'var(--warn)', fontSize: 12, marginTop: 4 }}>{source}</div>}
              {isOpen && <div className="gv-markdown" style={{ marginTop: 6, fontSize: 13 }}><MarkdownMessage content={proposal.body} /></div>}
              <div className="gv-row-wrap" style={{ marginTop: 6 }}>
                <button type="button" className="gv-btn" aria-expanded={isOpen} onClick={() => setOpenId(isOpen ? undefined : proposal.id)}>
                  {isOpen ? 'Hide the skill' : 'Read the skill'}
                </button>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={busyId !== undefined}
                  onClick={() => void settle(proposal, async () => `Agents can use the skill "${await takeSkillProposal(call, proposal.id)}" now.`)}
                >
                  <CheckCircle2 size={12} /> Take it
                </button>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={busyId !== undefined}
                  onClick={() => {
                    const emptied = emptiedSince();
                    void settle(proposal, async () => {
                      await rejectSkillProposal(call, proposal.id, reason.trim() || undefined);
                      setReason(emptied(reason));
                      return `Turned down "${proposal.name}".`;
                    });
                  }}
                >
                  <XCircle size={12} /> Turn it down
                </button>
              </div>
            </div>
          );
        })}
        <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
      </div>
    </div>
  );
}
