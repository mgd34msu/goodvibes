/** The board and the proposed skills. Under Work each has its own tab while skills are on; the Library shows only the skills. */
import { useState } from 'react';
import { Kanban, Sparkles } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { LIBRARY_MODULES } from '../lib/page-modules.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { isSwitchedOff } from '../lib/rights.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { Board } from './Board.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { SkillProposals } from './SkillProposals.tsx';
import { Tab } from './Tab.tsx';

export interface EcosystemOpsPanelProps {
  readonly client: GoodVibesClient | null;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'projects' | 'boardChanges' | 'modulesOff' | 'skillProposalChanges'>;
  readonly activeProjectId?: string | undefined;
  readonly activeSessionId?: string | undefined;
  /** Without the board and without the tabs. */
  readonly isOnlySkills?: boolean | undefined;
  /** The screen around it says itself that the board is switched off. */
  readonly isBoardOff?: boolean | undefined;
  readonly onNotify: Notify;
}

const TABS = [['board', 'Board', Kanban], ['skills', 'Proposed Skills', Sparkles]] as const;

export function EcosystemOpsPanel(props: EcosystemOpsPanelProps) {
  const { client, state, activeProjectId, activeSessionId, isOnlySkills = false, isBoardOff = false, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const where = isOnlySkills ? 'library' : 'work';
  const [chosenTab, setTab] = usePlaceState<(typeof TABS)[number][0]>(`board tabs ${where}`, 'board');
  const areSkillsOff = isSwitchedOff(state, LIBRARY_MODULES.skills);
  const tab = isOnlySkills ? 'skills' : areSkillsOff ? 'board' : chosenTab;
  /** Counts the hosts, so that nothing of the last one stays: no card and nothing typed. */
  const [host, setHost] = useState(0);
  const { tellError } = useClientCalls(client, onNotify, () => setHost((count) => count + 1));
  const shared = { client, call: callWithStepUp, state, onNotify, onError: tellError };

  return (
    <div className="gv-dest-stack" data-testid="ecosystem-ops-panel">
      {!isOnlySkills && !areSkillsOff && (
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          {TABS.map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} aria-pressed={tab === id} onClick={() => setTab(id)}>
              <Icon size={12} /> {label}
            </button>
          ))}
        </div>
      )}
      <Tab id="board" shown={isBoardOff ? undefined : tab}>
        <Board key={host} {...shared} activeProjectId={activeProjectId} activeSessionId={activeSessionId} />
      </Tab>
      <Tab id="skills" shown={tab}><SkillProposals {...shared} where={where} /></Tab>
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
