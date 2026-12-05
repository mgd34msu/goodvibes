/**
 * Publication and commit execution for accepted contract deliverables.
 */
import { captureJudgmentPort } from '@goodvibes/engine/errors';
import type { JsonValue } from '@goodvibes/judgment';
import { setAgentProgress } from '../agents/progress-audience.js';
import { AgentWorktree, IsolatedWorktree } from '../agents/worktree.js';
import { GitService } from '../git/service.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { CONTRACT_PASSED_WITHOUT_OUTPUT, describeCommitOutcome, describeContractOutcome, renderContractAnswer, unitCheckingLines } from './answer.js';
import { publicationOwner } from './batteries/publication-owner.js';
import { emptyJudgmentUsage, meteredPort } from './check.js';
import { readContractConfig } from './config.js';
import type { Correction } from './correction.js';
import { decideRecorded, receiptRecord } from './decision-records.js';
import { captureGateInput } from './gate-input.js';
import { failedGates, gateSourceKey, refreshGateResults, runContractGates, unverifiedGates } from './gates.js';
import { applyCapturedInputDelta, ContractPublicationConflictError } from './input-apply.js';
import { assertContractExecutionView, assertContractInputObjects, assertContractInputOwner, ContractInputOwnerChangedError } from './input-snapshot.js';
import { judgedOrNot } from './judged-or-not.js';
import { nativeContractPort } from './native-decisions.js';
import { assertOwnedContractSource } from './owned-source.js';
import { admitPublicationInput, type PublicationInputAdmission } from './publication-input.js';
import type { ContractRun } from './run-context.js';
import type { StepContext } from './steps.js';
import { assertBaselineExecutionRootCurrent, partitionBaselinePaths } from './tree-baseline.js';
import { workingTreeIdentity } from './tree-identity.js';
import type { Contract } from './types.js';
import { addJudgmentUsage } from './usage.js';
import {
  PublicationImpossible,
  PublicationPending,
  buildContractCommitMessage,
  contractTree,
  gateScope,
  readAcceptance,
  touchedPathsOf,
  type AcceptedSource,
} from './completion-shared.js';

export interface GitPublicationOps {
  readonly git: (cwd: string, args: readonly string[]) => { readonly ok: boolean; readonly out: string; readonly err: string };
  readonly ownerMergeInProgress: (root: string) => boolean;
  readonly abortFailedMerge: (root: string, ownerHadMerge: boolean) => string;
  readonly branchAlreadyPublished: (root: string, branch: string, inputCommit: string) => boolean;
  readonly settlePublishedBranch: (root: string, branch: string, contractId: string, published?: boolean) => string;
}

export interface PublicationCoordinator {
  publishAccepted(run: ContractRun): Promise<boolean>;
  commitDeliverable(run: ContractRun, checkedAnswer?: string): Promise<void>;
}

export function createPublicationCoordinator(
  context: StepContext,
  correction: Pick<Correction, 'deliverableFailed'>,
  acceptedSources: WeakMap<ContractRun, AcceptedSource>,
  gitOps: GitPublicationOps,
): PublicationCoordinator {
  const config = () => readContractConfig(context.configManager);
  const publicationRepairs = new WeakMap<ContractRun, { evidence: JsonValue; decisionIds: readonly string[] }>();
  const publicationAssessments = new WeakMap<ContractRun, { evidence: JsonValue; decisionIds: readonly string[] }>();

  function clearLivePhase(run: ContractRun): void {
    if (context.setLivePhase) context.setLivePhase(run, undefined);
    else run.contract.planningPhase = undefined;
  }

  /**
   * The latest deliverable check passed and what it accepted is still the
   * result: publish it, with no judgment request. In this process that is the
   * held source observation; after a restart it is the saved acceptance record
   * (the result's git tree id must match, and the project's gates run again,
   * since their earlier receipts belong to the process that ran them). A fix
   * round since the acceptance, or a changed result, means judging again.
   */
  async function publishAccepted(run: ContractRun): Promise<boolean> {
    const { contract } = run;
    const check = contract.checks.at(-1);
    if (check?.result !== 'pass') return false;
    const record = readAcceptance(contract);
    if (record === undefined || record.checkId !== check.id || record.fixRounds !== contract.fixRounds) return false;
    if (acceptedSources.get(run)?.checkId !== check.id) {
      const tree = contractTree(contract);
      if (workingTreeIdentity(tree) !== record.tree) return false;
      const scope = gateScope(contract);
      const source = captureGateInput(tree, undefined, scope);
      context.setLivePhase?.(run, 'Re-running verification gates');
      const gates = await runContractGates({ configManager: context.configManager, cwd: tree, runtimeBus: context.runtimeBus, sessionId: contract.sessionId, contractId: contract.id, targetId: contract.id, scope, project: contract.projectRoot,
        changedPaths: touchedPathsOf(contract), signal: run.abort.signal });
      if (run.terminal) { clearLivePhase(run); return true; }
      if (failedGates(gates).length > 0 || unverifiedGates(gates).length > 0) { clearLivePhase(run); return false; }
      acceptedSources.set(run, { checkId: check.id, tree, source, gates });
      run.decide('resumed', contract.id, `the accepted result (check ${check.id}) is unchanged; the gates ran again and it is published without judging again`);
    }
    try { assertAcceptedResultCurrent(run); }
    catch (error) {
      if (!(error instanceof PublicationPending)) throw error;
      clearLivePhase(run);
      acceptedSources.delete(run);
      return false;
    }
    if (contract.status !== 'judging') run.moveContract('judging');
    await commitDeliverable(run);
    return true;
  }

  function assertAcceptedResultCurrent(run: ContractRun): void {
    const check = run.contract.checks.at(-1);
    const accepted = acceptedSources.get(run);
    const scope = gateScope(run.contract);
    let current: string | undefined;
    try { if (accepted) current = captureGateInput(accepted.tree, accepted.source, scope).source; }
    catch { throw new PublicationPending('The accepted result source is unavailable; verify its current contents before publication.'); }
    if (!accepted || accepted.checkId !== check?.id || accepted.tree !== contractTree(run.contract) || accepted.source.source !== current)
      throw new PublicationPending('The result source changed after acceptance; verify its current contents before publication.');
    const gates = refreshGateResults(accepted.gates ?? check?.gates, context.configManager, new Map([[gateSourceKey(accepted.tree, scope), current!]]));
    if (failedGates(gates).length || unverifiedGates(gates).length) {
      throw new PublicationPending('Required check evidence changed after acceptance; verify the current result before publication.');
    }
  }

  async function commitDeliverable(run: ContractRun, checkedAnswer?: string): Promise<void> {
    const { contract } = run;
    if (run.terminal) return;
    assertOwnedContractSource(contract);
    assertAcceptedResultCurrent(run);
    context.setLivePhase?.(run, 'Synthesizing final answer');
    const answer = checkedAnswer ?? renderContractAnswer(contract);
    run.moveContract('committing');
    if (context.setLivePhase) context.setLivePhase(run, contract.isolation === 'worktree' ? 'Merging worktree' : 'Committing changes');
    else context.ownerProgress(run);
    const commit = await commitContract(run);
    if (run.terminal) {
      clearLivePhase(run);
      recordLatePublication(run, commit);
      return;
    }
    assertOwnedContractSource(contract);
    contract.commit = commit;
    run.decide('committed', contract.id, commit.note);
    run.emit({ type: 'CONTRACT_COMMITTED', contractId: contract.id, status: commit.status, ...(commit.hash === undefined ? {} : { hash: commit.hash }), note: commit.note });
    if (commit.status === 'failed' && contract.isolation === 'worktree') {
      clearLivePhase(run);
      context.ownerProgress(run);
      const repair = publicationRepairs.get(run);
      if (repair) {
        publicationRepairs.delete(run);
        run.moveContract('judging');
        await correction.deliverableFailed(run, { unmet: [], unshown: [], gates: [], decisionIds: repair.decisionIds,
          output: JSON.stringify({ preservedAcceptedAnswer: answer, publication: commit, evidence: repair.evidence,
            remaining: 'Resolve only the observed owner/result integration or missing compatibility evidence. Preserve the original captured source, every accepted inspection/result and the newer owner edits. Do not restart the original task or repeat unchanged acceptance/publication attempts. The original result delta must apply cleanly to the current owner and the original requested behavior must still hold.' }) });
        return;
      }
      throw new PublicationPending();
    }
    publicationAssessments.delete(run);
    publicationRepairs.delete(run);
    // When the decision model could not judge some of the work, the result says which units, why, and where the work is.
    const checking = unitCheckingLines(contract).join('\n');
    const delivered = answer.length > 0 ? answer : CONTRACT_PASSED_WITHOUT_OUTPUT;
    clearLivePhase(run);
    run.control.finishPassed({ answer: checking.length > 0 ? `${delivered}\n\n${checking}` : delivered, statusLine: describeContractOutcome(contract) });
  }

  /**
   * The contract ended (cancelled, or failed by a late reading) while its
   * result was being published. Ending cannot undo what reached the owner's
   * tree, so the record says it happened instead of reading as if nothing did.
   */
  function recordLatePublication(run: ContractRun, commit: NonNullable<Contract['commit']>): void {
    if (commit.status !== 'committed' && commit.status !== 'applied') return;
    const { contract } = run;
    contract.commit = commit;
    run.decide('committed', contract.id, `${commit.note}; published before the contract ended ${contract.status}`);
    run.emit({ type: 'CONTRACT_COMMITTED', contractId: contract.id, status: commit.status, ...(commit.hash === undefined ? {} : { hash: commit.hash }), note: commit.note });
    contract.statusLine = `Contract ${contract.id} ${contract.status}${contract.error ? ` (${contract.error})` : ''} after its result was already published: ${commit.note}`;
    const owner = context.getStatus(contract.ownerAgentId);
    if (owner !== null) setAgentProgress(owner, contract.statusLine, 'operator');
  }

  async function commitWorktree(run: ContractRun, commitOn: boolean): Promise<NonNullable<Contract['commit']>> {
    const { contract } = run;
    const root = contract.projectRoot;
    const branch = contract.branch!;
    let publication: PublicationInputAdmission | undefined;
    // Waiting cannot give an old contract the input receipt publication needs: end it and say where the work is.
    if (contract.inputSnapshot === undefined) throw new PublicationImpossible(`its result cannot be published automatically: the contract was recorded without an input receipt; the work stays on branch ${branch}; merge it with: git merge ${branch}`);
    try {
      assertContractInputObjects(contract.inputSnapshot, contract.projectRoot);
      assertContractExecutionView(contract.inputSnapshot, contract.worktreePath!, branch);
      await assertContractInputOwner(contract.inputSnapshot, run.abort.signal);
    }
    catch (error) {
      if (!(error instanceof ContractInputOwnerChangedError))
        return { status: 'failed', note: `not applied: ${summarizeError(error)}; the work stays on branch ${branch}` };
      try {
        const admitted = await admitPublicationInput(contract, context.plannerDeps(run).readAccessFilter, run.abort.signal, evidence => judgedOrNot('contract.publication-owner', async () => {
            const site = 'contract.publication-owner', usage = emptyJudgmentUsage();
            const owner = captureJudgmentPort(site, { signal: run.abort.signal, assertCurrent: () => assertOwnedContractSource(contract) });
            try {
              const checked = await publicationOwner.run(meteredPort(nativeContractPort(contract, context.native, owner.port, run.abort.signal), usage),
                evidence as never, { site, signal: owner.signal, beforeAttempt: owner.assertCurrent });
              owner.assertCurrent();
              const accepted = Object.values(checked.readings).every(reading => reading.verdict === 'no' && reading.outcome === 'act');
              const decisionIds = checked.result.decisionId ? [checked.result.decisionId] : [];
              decideRecorded(run, 'checked', `${contract.id}.publication-owner`, `publication over newer owner changes: ${accepted ? 'compatible' : 'not yet compatible'}`,
                receiptRecord({ policy: { name: publicationOwner.name, version: publicationOwner.version }, readings: checked.readings, passed: accepted }), decisionIds);
              checked.recordAction(accepted ? 'Later owner changes preserve the original requested result; actual permissions, exact current owner/result identities and clean patch application still gate publication.'
                : 'Retain accepted work and newer owner edits; resolve the specific integration/evidence gap instead of repeating the unchanged publication.');
              if (!accepted) {
                publicationRepairs.set(run, { evidence: { originalAssessment: evidence,
                  publicationChecks: JSON.parse(JSON.stringify(checked.readings)) as JsonValue,
                  remaining: Object.entries(checked.readings).filter(([, reading]) => reading.verdict !== 'no' || reading.outcome !== 'act')
                    .map(([check, reading]) => ({ check, verdict: reading.verdict, outcome: reading.outcome,
                      required: reading.outcome !== 'act'
                        ? 'This check remains unsettled. Verify this specific compatibility question from the supplied observations or a targeted read. Do not assume a defect or repeat accepted work.'
                        : check === 'incompatible'
                        ? 'Resolve the actual incompatibility between the proposed publication, original requirements and pending answer claims.'
                        : 'Obtain the missing current-owner file evidence needed to assess the proposed publication.' })) }, decisionIds });
                return null;
              }
              publicationAssessments.set(run, { evidence, decisionIds });
              return () => { assertAcceptedResultCurrent(run); owner.assertCurrent(); };
            } finally { addJudgmentUsage(contract.judgmentUsage, usage); }
        }, () => {
          // No decision model reads whether the newer owner changes and the accepted result fit together:
          // the owner accepted the result, and the exact result delta must still apply cleanly over their changes.
          decideRecorded(run, 'checked', `${contract.id}.publication-owner`, 'publication over newer owner changes: not independently checked, no decision model is in use; the exact accepted result must still apply cleanly',
            receiptRecord({ passed: true, unchecked: 'no decision model is in use' }));
          publicationAssessments.set(run, { evidence, decisionIds: [] });
          return () => { assertAcceptedResultCurrent(run); };
        }));
        if (!admitted) return { status: 'failed', note: `not applied: later owner changes need focused integration verification; the work stays on branch ${branch}` };
        publication = admitted;
      } catch (recoveryError) {
        if (recoveryError instanceof ContractPublicationConflictError) publicationRepairs.set(run, {
          evidence: { conflictPaths: [...recoveryError.paths],
            observation: 'The native three-way publication merge found conflicting owner/result edits. No owner files, staging or history were changed. Preserve both versions and resolve only the actual integration conflict.' },
          decisionIds: [],
        });
        return { status: 'failed', note: `not applied: ${summarizeError(recoveryError)}; the work stays on branch ${branch}` };
      }
    }
    if (contract.inputSnapshot.dirty || publication) {
      try {
        const files = await applyCapturedInputDelta(contract, context.plannerDeps(run).readAccessFilter, run.abort.signal, publication,
          () => assertAcceptedResultCurrent(run));
        if (files === 0) return { status: 'skipped', note: publication
          ? 'commit skipped: the exact accepted file delta is already present; owner changes preserved'
          : 'commit skipped: the contract changed no files; owner changes preserved' };
        return { status: 'applied', note: `its ${files} changed file${files === 1 ? ' is' : 's are'} in the project, not committed, beside your own uncommitted edits, which stay as they were` };
      } catch (error) {
        if (error instanceof PublicationPending) throw error;
        const assessment = publicationAssessments.get(run);
        if (error instanceof ContractPublicationConflictError && assessment)
          publicationRepairs.set(run, { evidence: { originalAssessment: assessment.evidence, conflictPaths: [...error.paths],
            observation: 'Actual git apply --check rejected this original result delta against the current owner. No owner changes were applied. Preserve both versions and repair only this integration.' }, decisionIds: assessment.decisionIds });
        return { status: 'failed', note: `not applied: ${summarizeError(error)}; the work stays on branch ${branch}` };
      }
    }
    const changed = gitOps.git(root, ['diff', '--name-only', `HEAD...${branch}`]);
    const files = changed.ok ? changed.out.split('\n').filter(Boolean) : [];
    assertAcceptedResultCurrent(run);
    if (changed.ok && files.length === 0) {
      return { status: 'skipped', note: gitOps.branchAlreadyPublished(root, branch, contract.inputSnapshot.inputCommit)
        ? `commit skipped: branch ${branch} is already part of the project history; nothing is left to publish`
        : describeCommitOutcome(null, [], true) };
    }
    if (commitOn) {
      const ownerHadMerge = gitOps.ownerMergeInProgress(root);
      const merged = gitOps.git(root, ['merge', '--no-ff', '-m', buildContractCommitMessage(contract), branch]);
      if (!merged.ok) {
        return { status: 'failed', note: `commit failed: ${merged.err || 'git merge did not complete'}; ${gitOps.abortFailedMerge(root, ownerHadMerge)}; the work stays on branch ${branch}` };
      }
      const head = gitOps.git(root, ['rev-parse', 'HEAD']).out;
      return { status: 'committed', hash: head, note: describeCommitOutcome(head, [], false) };
    }
    const ownerHadMerge = gitOps.ownerMergeInProgress(root);
    const squashed = gitOps.git(root, ['merge', '--squash', branch]);
    if (!squashed.ok) {
      return { status: 'failed', note: `apply failed: ${squashed.err || 'git merge --squash did not complete'}; ${gitOps.abortFailedMerge(root, ownerHadMerge)}; the work stays on branch ${branch}` };
    }
    // Unstage exactly what the squash staged: the work is left as uncommitted changes.
    gitOps.git(root, ['reset', '-q', '--', ...files]);
    return { status: 'applied', note: `applied ${files.length} file${files.length === 1 ? '' : 's'} as uncommitted changes` };
  }

  async function commitShared(run: ContractRun, scope: 'scoped' | 'all'): Promise<NonNullable<Contract['commit']>> {
    const { contract } = run;
    const root = contract.projectRoot;
    const worktree = new AgentWorktree(root);
    const message = buildContractCommitMessage(contract);
    if (scope === 'all') {
      const result = await worktree.commitWorkingTree(message, undefined, () => assertAcceptedResultCurrent(run));
      return result.hash === null
        ? { status: 'skipped', note: describeCommitOutcome(null, result.skippedIgnored, false) }
        : { status: 'committed', hash: result.hash, note: describeCommitOutcome(result.hash, result.skippedIgnored, false) };
    }
    const touched = [...new Set(contract.units.flatMap((unit) => unit.touchedPaths))];
    if (!contract.baseline) return { status: 'skipped', note: 'Scoped commit withheld: no original Git baseline was captured; preserve existing owner edits' };
    const { included, uncertain } = await partitionBaselinePaths(root, touched, contract.baseline);
    if (uncertain.length) return { status: 'skipped', note: 'Scoped commit withheld: original dirty owner edits could not be verified; preserve them and inspect or re-establish the original work baseline' };
    if (included.length === 0) return { status: 'skipped', note: describeCommitOutcome(null, [], true) };
    const baseline = contract.baseline;
    const result = await worktree.commitWorkingTree(message, [...included], () => { assertBaselineExecutionRootCurrent(root, baseline); assertAcceptedResultCurrent(run); });
    return result.hash === null
      ? { status: 'skipped', note: describeCommitOutcome(null, result.skippedIgnored, false) }
      : { status: 'committed', hash: result.hash, note: describeCommitOutcome(result.hash, result.skippedIgnored, false) };
  }

  /** Publish worktree results or optionally commit files already in the owner tree.
   * Only an optional shared-tree Git commit failure may remain a warning. */
  async function commitContract(run: ContractRun): Promise<NonNullable<Contract['commit']>> {
    const { contract } = run;
    if (!GitService.isGitRepo(contract.projectRoot)) return { status: 'skipped', note: 'commit skipped: not a git repository' };
    const settings = config();
    const commitOn = settings.autoCommit && settings.commitScope !== 'off';
    try {
      if (contract.isolation === 'worktree' && contract.branch !== undefined && contract.worktreePath !== undefined) {
        const outcome = await commitWorktree(run, commitOn);
        if (outcome.status === 'committed' || outcome.status === 'applied' || outcome.status === 'skipped') {
          // The branch's work reached the project's tree: the contract worktree goes.
          await new IsolatedWorktree(contract.projectRoot, contract.worktreePath, contract.branch, contract.baseBranch ?? 'main').evict()
            .then(({ keptIgnoredDir, droppedIgnored }) => {
              if (keptIgnoredDir) logger.info('contract runner: ignored files in the contract worktree were kept outside the repository history', { contractId: contract.id, keptIn: keptIgnoredDir });
              if (droppedIgnored.length > 0) logger.warn('contract runner: ignored files in the contract worktree were too large to keep and were removed with it', { contractId: contract.id, dropped: droppedIgnored });
            })
            .catch((error: unknown) => logger.warn('contract runner: the contract worktree was not removed', { contractId: contract.id, error: summarizeError(error) }));
          // Its branch goes once its commits are in the project's own branch; otherwise it is kept, and the line says which.
          return { ...outcome, note: `${outcome.note}; ${gitOps.settlePublishedBranch(contract.projectRoot, contract.branch, contract.id, outcome.status !== 'skipped')}` };
        }
        return outcome;
      }
      if (!commitOn) return { status: 'skipped', note: 'commit off: the changes are left in the working tree' };
      return await commitShared(run, settings.commitScope === 'all' ? 'all' : 'scoped');
    } catch (error) {
      if (error instanceof PublicationPending || error instanceof PublicationImpossible) throw error;
      const where = contract.branch === undefined ? 'the changes are left in the working tree' : `the work stays on branch ${contract.branch}`;
      return { status: 'failed', note: `commit failed: ${summarizeError(error)}; ${where}` };
    }
  }

  return { publishAccepted, commitDeliverable };
}
