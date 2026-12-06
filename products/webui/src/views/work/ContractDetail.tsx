import { useEffect, useState } from 'react';
import type { ClientLifetime } from '../../lib/client-lifetime';
import type { FleetProcessNode } from '../../lib/goodvibes';
import { useContractCancellation } from '../../hooks/useContractCancellation';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { useContractDetail } from '../../hooks/useContracts';
import { nonEmpty } from '../../lib/non-empty';
import { errorCode, formatError, isMethodUnavailableError } from '../../lib/errors';
import { DetailPane, Facts, SkeletonRows } from '../../components/data-view/DataView';
import { Button } from '../../components/ui/Button';
import { ContractTree } from './ContractTree';
import { formatOrigin, readOriginRecord } from './ProcessDetail';
import { collectContractAgentIds, mergeContractOrigin, selectChildAgentNodes, type WorkRunLiveSummary } from './WorkLiveActivity';

export { mergeContractOrigin };

export function ContractDetail({ id, lifetime, live, onClose, onOpenProcess, allFleetNodes, childNodes, workRun, onOpenItem }: {
  id: string;
  lifetime: ClientLifetime;
  live: boolean;
  onClose: () => void;
  onOpenProcess?: () => void;
  allFleetNodes?: readonly FleetProcessNode[];
  childNodes?: readonly FleetProcessNode[];
  workRun?: WorkRunLiveSummary;
  onOpenItem?: (key: string) => void;
}) {
  // The tree is read without an older receipt's per-file input list until it is asked for.
  const [showInputFiles, setShowInputFiles] = useState(false);
  useEffect(() => setShowInputFiles(false), [id]);
  const { query, reload } = useContractDetail(lifetime, id, live, { includeInputFiles: showInputFiles });
  const cancellation = useContractCancellation(lifetime, id);
  // Errors take precedence over a previously cached tree. Failed refreshes must
  // not make stale evidence look like the daemon's current judgment.
  const contract = query.isError ? undefined : query.data?.contract;
  const resolvedChildNodes = allFleetNodes
    ? selectChildAgentNodes(allFleetNodes, { contractId: id, agentIds: collectContractAgentIds(contract, workRun) })
    : childNodes;
  const contractFleetNode = allFleetNodes?.find((node) => node.id === `contract:${id}` || node.id === id);
  const contractRecord = contract as Record<string, unknown> | undefined;
  const contractOrigin = readOriginRecord(contractRecord?.clientOrigin ?? contractRecord?.origin);
  const fleetOrigin = (contractFleetNode ? readOriginRecord((contractFleetNode as Record<string, unknown>).origin) : undefined) ?? workRun?.origin;
  const mergedOrigin = mergeContractOrigin(contractOrigin, fleetOrigin);
  const contractWithOrigin = contract && mergedOrigin
    ? ({ ...contract, clientOrigin: mergedOrigin, origin: mergedOrigin } as unknown as typeof contract)
    : contract;
  // Only render a standalone fallback fact when the contract failed to load or is missing (never while loading).
  const fallbackOriginLabel = !contract && !query.isPending ? formatOrigin(fleetOrigin) : '';
  const cancellable = contract && !['passed', 'failed', 'cancelled'].includes(contract.status);
  // A failed read or a newly terminal record withdraws an unsubmitted intent.
  const { dismiss } = cancellation;
  useEffect(() => { if (!cancellable) dismiss(); }, [cancellable, dismiss]);
  // A manual refresh reads the whole tree, whatever the revision says.
  const refresh = () => reload();
  const cancelProblem = cancellation.phase === 'no-answer' || cancellation.phase === 'refused';
  return (
    <>
      <ConfirmDialog
        open={cancellation.phase === 'confirming' && Boolean(cancellable)}
        title="Cancel this contract?"
        target={nonEmpty(contract?.goal) ?? id}
        description="This asks the daemon to stop the contract and its running units. Files already changed may be incomplete; cancellation does not undo them."
        confirmLabel="Cancel contract"
        cancelLabel="Keep running"
        tone="danger"
        onConfirm={() => { if (cancellable) void cancellation.confirm(); }}
        onCancel={cancellation.dismiss}
      />
      <DetailPane
        title={nonEmpty(contract?.goal) ?? 'Contract'} meta={id} onClose={onClose} closeLabel="Close contract"
        actions={<>
          {cancellable && <Button size="sm" variant="danger" onClick={cancellation.ask} disabled={cancellation.disabled}>
            {cancellation.phase === 'pending' ? 'Cancelling…' : 'Cancel contract'}
          </Button>}
          {onOpenProcess && <Button size="sm" variant="ghost" onClick={onOpenProcess}>Process details</Button>}
          <Button size="sm" variant="ghost" onClick={() => void refresh()}
            disabled={query.isFetching}>Refresh contract</Button>
        </>}
      >
        {cancellation.notice && <p className={`dv-notice${cancelProblem ? ' dv-notice--bad' : ''}`}
          role={cancelProblem ? 'alert' : 'status'}>
          {cancellation.notice}
          {cancellation.phase === 'no-answer' && <>{' '}<Button size="sm" variant="ghost" onClick={cancellation.retry}>Retry cancel</Button></>}
        </p>}
        {query.isPending && <SkeletonRows count={4} label="Loading contract" />}
        {query.isError && (
          <p className="dv-notice dv-notice--bad" role="alert">
            {errorCode(query.error) === 'CONTRACT_NOT_FOUND'
              ? 'This contract is no longer available on this daemon.'
              : isMethodUnavailableError(query.error)
                ? 'Contract inspection is unavailable on this daemon.'
                : `Could not load this contract: ${formatError(query.error)}`}
            {' '}<Button size="sm" variant="ghost" onClick={() => void refresh()}>Retry contract</Button>
          </p>
        )}
        {fallbackOriginLabel && <Facts items={[{ label: 'Started from', value: fallbackOriginLabel }]} />}
        {contractWithOrigin && <ContractTree contract={contractWithOrigin} childNodes={resolvedChildNodes} workRun={workRun} onOpenItem={onOpenItem} onShowInputFiles={() => setShowInputFiles(true)} />}
      </DetailPane>
    </>
  );
}
