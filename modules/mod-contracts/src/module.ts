import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { defineModule, sayMorePages, unrefTimer, type GoodVibesModule } from '@goodvibes/contracts';
import { isTooLongToRead, type JudgmentPort, type JsonValue, type Selection } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactValue } from '@goodvibes/redaction';
import { KanbanBoardStore, registerKanbanRpcs } from './kanban.ts';
import type { ForgeTriageScreener } from './triage.ts';
import {
  bestOfNSelector,
  composedDeliverableReviewBattery,
  criticalBestOfNSelector,
  criticalDeliverableJudgeBattery,
  evidenceCitationBattery,
  finalAnswerReviewBattery,
  groupJudgeBattery,
} from './batteries.ts';
import { pickUpAttempts } from './after-restart.ts';
import { earlierFailures, readAttempt } from './earlier-failures.ts';
import { ContractEngine } from './engine.ts';
import { deliverableOf, judgedState, type JudgedDeliverable } from './judged-texts.ts';
import {
  createAcceptancePolicySnapshot,
  excerptCitedLines,
  MAX_PROOF_PATHS,
  packSelectionCandidates,
  type ContractStakes,
  type WorkspaceArtifactProof,
} from './evidence.ts';
import {
  attemptWorkFolder,
  canonicalizeExistingDir,
  isSafeGitBranchName,
} from './git-helpers.ts';
import {
  buildHostExportRedactionContext,
  isFixRoundBudgetExhausted,
  isPastFixing,
  isTerminalContractStatus,
  LAUNCHING_ATTEMPT,
  sanitizeAttemptsForPeer,
  sanitizeContractDetailForPeer,
  sanitizeProofsForPeer,
  type ContractAttemptSessions,
  type ContractCheckReceipt,
  type ContractRunLauncherFn,
  type ContractVerificationSnapshot,
  type ContractWorktreeInfo,
  type ContractWorktreeProvisioner,
  type PickWinnerResult,
  type WorkContractRecord,
} from './types.ts';

const EXPECTED_DIGESTS_SCHEMA = z
  .record(z.string())
  .refine((rec) => Object.keys(rec).length <= MAX_PROOF_PATHS, {
    message: `expectedDigests cannot exceed ${MAX_PROOF_PATHS} entries`,
  });

export function createContractsModule(
  db: Database,
  options?: {
    readonly launchAttempt?: ContractRunLauncherFn | undefined;
    readonly cancelSession?: ((sessionId: string) => Promise<void> | void) | undefined;
    readonly attemptSessions?: ContractAttemptSessions | undefined;
    readonly worktreeProvisioner?: ContractWorktreeProvisioner | undefined;
    readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
    readonly requireOsContainment?: boolean | (() => boolean) | undefined;
    readonly isAdminCaller?: (() => boolean) | undefined;
    readonly isPeerCaller?: (() => boolean) | undefined;
    readonly allowWorktreeProvisioning?: (() => boolean) | undefined;
    readonly shouldStripHostPaths?: (() => boolean) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly hasDecisionId?: ((id: string) => boolean) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
    readonly screenUntrustedContent?: ForgeTriageScreener | undefined;
    readonly exposure?: ExposureTracker | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly declaredSecrets?: (() => readonly string[]) | undefined;
    readonly onReady?: ((engine: ContractEngine | null) => void) | undefined;
    /** A card on the board of this project changed. */
    readonly onBoardChanged?: ((projectId: string) => void) | undefined;
  },
): GoodVibesModule {
  let engine: ContractEngine | null = null;
  let kanbanBoard: KanbanBoardStore | null = null;
  let disposed = false;
  let generation = 0;
  let disposeController: AbortController | null = null;
  const isPeer = (): boolean =>
    options?.isPeerCaller
      ? options.isPeerCaller()
      : (options?.allowWorktreeProvisioning !== undefined && !options.allowWorktreeProvisioning());
  const shouldStripPaths = (): boolean =>
    isPeer()
    || Boolean(options?.shouldStripHostPaths?.())
    || (options?.allowWorktreeProvisioning !== undefined && !options.allowWorktreeProvisioning())
    || (options?.isAdminCaller !== undefined && !options.isAdminCaller());
  const getEngine = (): ContractEngine => {
    if (!engine) {
      engine = new ContractEngine(db, {
        attemptSessions: options?.attemptSessions,
        worktreeProvisioner: options?.worktreeProvisioner,
        resolveProjectPath: options?.resolveProjectPath,
        getSessionProjectId: options?.getSessionProjectId,
        requireOsContainment: options?.requireOsContainment,
      });
    }
    return engine;
  };
  const getBoard = (): KanbanBoardStore => {
    if (!kanbanBoard) {
      kanbanBoard = new KanbanBoardStore(db);
      kanbanBoard.onChanged = options?.onBoardChanged;
    }
    return kanbanBoard;
  };
  return defineModule({
    manifest: {
      id: 'mod-contracts',
      name: 'Work Contracts & Best-of-N',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Durable goal contracts, stakes-tiered autonomous acceptance, Best-of-N selector judging, citation verification, amendments, execution-proof attestation, and CAS Kanban triage',
      capabilities: [
        'contracts.create', 'contracts.list', 'contracts.detail', 'contracts.attempts.list', 'contracts.updateStatus', 'contracts.run', 'contracts.amend',
        'contracts.checks.list', 'contracts.proofs.list', 'contracts.tasks.add', 'contracts.tasks.update',
        'contracts.attempts.add', 'contracts.attempts.pickWinner', 'contracts.attempts.judgeBestOfN',
        'contracts.verifyAttempt', 'contracts.judgeDeliverable', 'contracts.judgeGroup',
        'contracts.verifyCitations', 'contracts.verifyExecutionProof',
        'kanban.cards.list', 'kanban.cards.create', 'kanban.cards.move',
        'kanban.cards.claim', 'kanban.cards.release', 'kanban.triage.ingest',
      ],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables([
        'mod_contracts', 'mod_contract_tasks', 'mod_contract_attempts',
        'mod_contract_checks', 'mod_contract_amendments', 'mod_contract_proofs', 'mod_kanban_cards',
      ]);
      disposed = false;
      generation += 1;
      const gen = generation;
      disposeController?.abort(new Error('Contracts module re-initialized'));
      const activeDisposeController = new AbortController();
      disposeController = activeDisposeController;
      const activeEngine = getEngine();
      const assertActive = (): ContractEngine => {
        if (disposed || gen !== generation) {
          throw new Error('Contracts module disposed');
        }
        return activeEngine;
      };
      // A port that says how long a call takes ends every request itself, in the time that is set for the decision model.
      const createLinkedController = (
        port: JudgmentPort | undefined,
        otherwiseMs: number,
        timeoutMessage: string,
        callerSignal?: AbortSignal,
      ): {
        readonly controller: AbortController;
        readonly cleanup: () => void;
      } => {
        const controller = new AbortController();
        const onDisposeAbort = (): void => {
          controller.abort(activeDisposeController.signal.reason ?? new Error('Contracts module disposed'));
        };
        const onCallerAbort = (): void => {
          controller.abort(callerSignal?.reason ?? new Error('Contract operation aborted'));
        };
        if (activeDisposeController.signal.aborted) {
          onDisposeAbort();
        } else {
          activeDisposeController.signal.addEventListener('abort', onDisposeAbort, { once: true });
        }
        if (callerSignal) {
          if (callerSignal.aborted) {
            onCallerAbort();
          } else {
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
          }
        }
        const timer = port?.callLimitMs === undefined
          ? setTimeout(() => controller.abort(new Error(timeoutMessage)), otherwiseMs)
          : undefined;
        if (timer !== undefined) unrefTimer(timer);
        return {
          controller,
          cleanup: () => {
            clearTimeout(timer);
            activeDisposeController.signal.removeEventListener('abort', onDisposeAbort);
            callerSignal?.removeEventListener('abort', onCallerAbort);
          },
        };
      };
      options?.onReady?.(activeEngine);
      if (options?.attemptSessions) {
        void pickUpAttempts(activeEngine, options.attemptSessions, () => !disposed && gen === generation).catch(() => {});
      }
      registerKanbanRpcs(ctx, {
        getBoard: () => { assertActive(); return getBoard(); },
        isPeer,
        isAdmin: options?.isAdminCaller,
        shouldStripHostPaths: shouldStripPaths,
        judgmentPort: options?.judgmentPort,
        screenUntrustedContent: options?.screenUntrustedContent,
        exposure: options?.exposure,
        taintLedger: options?.taintLedger,
        declaredSecrets: options?.declaredSecrets,
      });

      ctx.registerRpc({
        method: 'contracts.create',
        riskClass: 'write',
        description: 'Create a durable work contract with goal, criteria, stakes tier, and fix-round budget',
        inputSchema: z.object({
          projectId: z.string().min(1),
          title: z.string().trim().min(1),
          goal: z.string().trim().min(1),
          criteria: z.array(z.string()).optional(),
          expectedArtifacts: z.array(z.string().min(1)).max(MAX_PROOF_PATHS).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
          locked: z.boolean().optional(),
          maxFixRounds: z.number().int().min(0).max(10).optional(),
        }),
        handler: async (p) => assertActive().createContract(p),
      });
      ctx.registerRpc({
        method: 'contracts.list',
        riskClass: 'read',
        description: 'List work contracts',
        inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional(), cursor: z.string().optional() }).optional(),
        handler: async (p) => {
          const { items: contracts, nextCursor } = assertActive().listContracts({ limit: p?.limit ?? 100, cursor: p?.cursor });
          return {
            contracts: shouldStripPaths()
              ? (redactValue(contracts, 'export', buildHostExportRedactionContext()) as WorkContractRecord[])
              : contracts,
            nextCursor,
          };
        },
      });
      ctx.registerRpc({
        method: 'contracts.detail',
        riskClass: 'read',
        description: 'Get contract details including DAG tasks, the first page of its Best-of-N attempts, check receipts, and amendments. nextAttempts is the cursor for contracts.attempts.list, if there are more',
        inputSchema: z.object({ contractId: z.string().min(1) }),
        handler: async (p) => {
          const d = assertActive().openContract(p.contractId);
          if (!d) throw new Error(`Contract not found: ${p.contractId}`);
          return shouldStripPaths() ? { ...sanitizeContractDetailForPeer(d), nextAttempts: d.nextAttempts } : d;
        },
      });
      ctx.registerRpc({
        method: 'contracts.attempts.list',
        riskClass: 'read',
        description: 'List the attempts of a contract page by page, from the oldest on: with an empty cursor the first page, then with nextCursor',
        inputSchema: z.object({ contractId: z.string().min(1), cursor: z.string() }),
        handler: async (p) => {
          const { items, nextCursor } = assertActive().listAttempts(p.contractId, p.cursor);
          return { attempts: shouldStripPaths() ? sanitizeAttemptsForPeer(items) : items, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'contracts.updateStatus',
        riskClass: 'write',
        description: 'Update work contract status (completion requires verified winner selection)',
        inputSchema: z.object({ contractId: z.string().min(1), status: z.enum(['draft', 'running', 'verifying', 'failed', 'cancelled']) }),
        handler: async (p) => {
          const eng = assertActive();
          const updated = eng.updateStatus(p.contractId, p.status);
          if (updated && p.status === 'cancelled') await eng.stopAttempts(p.contractId, 'Stopped, because the contract was cancelled.');
          return { updated };
        },
      });
      ctx.registerRpc({
        method: 'contracts.amend',
        riskClass: 'write',
        description: 'Apply owner-driven criteria amendment (add/reword/drop) preserving verbatim readings and resetting fixRounds',
        inputSchema: z.object({
          contractId: z.string().min(1),
          instruction: z.string().trim().min(1),
          add: z.array(z.string()).optional(),
          dropIds: z.array(z.string()).optional(),
          reword: z.record(z.string()).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
        }),
        handler: async (p) => assertActive().amendContract(p),
      });
      ctx.registerRpc({
        method: 'contracts.checks.list',
        riskClass: 'read',
        description: 'List verification check receipts and policy-drift recheck status for a contract',
        inputSchema: z.object({ contractId: z.string().min(1), limit: z.number().int().min(1).max(100).optional() }),
        handler: async (p) => {
          const eng = assertActive();
          const checks = eng.listChecks(p.contractId, p.limit ?? 50);
          return {
            checks: shouldStripPaths()
              ? (redactValue(checks, 'export', buildHostExportRedactionContext()) as ContractCheckReceipt[])
              : checks,
            needsRecheckForPolicy: eng.needsRecheckForPolicy(p.contractId),
          };
        },
      });
      ctx.registerRpc({
        method: 'contracts.proofs.list',
        riskClass: 'read',
        description: 'List persisted host-side execution proof attestations for a contract',
        inputSchema: z.object({ contractId: z.string().min(1), limit: z.number().int().min(1).max(200).optional() }),
        handler: async (p) => {
          const proofs = assertActive().listProofs(p.contractId, p.limit ?? 50);
          return {
            proofs: shouldStripPaths() ? sanitizeProofsForPeer(proofs) : proofs,
          };
        },
      });
      ctx.registerRpc({
        method: 'contracts.tasks.add',
        riskClass: 'write',
        description: 'Add a DAG task node to a work contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          title: z.string().trim().min(1),
          dependsOn: z.array(z.string()).optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.sessionId !== undefined && options?.getSessionProjectId) {
            const contract = eng.getContract(p.contractId);
            if (!contract) throw new Error(`Contract not found: ${p.contractId}`);
            const sessProjectId = options.getSessionProjectId(p.sessionId)?.trim();
            if (!sessProjectId || sessProjectId !== contract.projectId) {
              throw new Error(
                `Forbidden: session "${p.sessionId}" does not belong to contract project "${contract.projectId}"`,
              );
            }
          }
          return eng.addTask(p);
        },
      });
      ctx.registerRpc({
        method: 'contracts.tasks.update',
        riskClass: 'write',
        description: 'Update a contract task status and deliverable evidence',
        inputSchema: z.object({
          taskId: z.string().min(1),
          status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
          evidence: z.string().optional(),
        }),
        handler: async (p) => ({ updated: assertActive().updateTask(p) }),
      });
      ctx.registerRpc({
        method: 'contracts.attempts.add',
        riskClass: 'write',
        description: 'Record a candidate Best-of-N attempt on a contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          label: z.string().trim().min(1),
          driverId: z.string().min(1),
          model: z.string().optional(),
          sessionId: z.string().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
          summary: z.string().trim().min(1),
          answer: z.string().optional(),
          diffStat: z.string().optional(),
          unifiedDiff: z.string().optional(),
          verificationStatus: z.enum(['pending', 'passed', 'failed']).optional(),
          score: z.number().optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          const contract = eng.getContract(p.contractId);
          if (!contract) throw new Error(`Contract not found: ${p.contractId}`);
          if (contract.status === 'cancelled') {
            throw new Error(`Contract "${p.contractId}" is cancelled and cannot add attempts`);
          }
          if (contract.status === 'completed') {
            throw new Error(`Contract "${p.contractId}" is already completed and cannot add attempts`);
          }
          if (p.sessionId !== undefined && options?.getSessionProjectId) {
            const sessProjectId = options.getSessionProjectId(p.sessionId)?.trim();
            if (!sessProjectId || sessProjectId !== contract.projectId) {
              throw new Error(
                `Forbidden: session "${p.sessionId}" does not belong to contract project "${contract.projectId}"`,
              );
            }
          }
          if (
            p.verificationStatus === 'passed'
            && (contract.expectedArtifacts.length > 0 || p.worktreePath !== undefined || p.branchName !== undefined)
          ) {
            throw new Error(
              'Forbidden: cannot self-certify verificationStatus="passed" when contract has expectedArtifacts or a worktree; run contracts.verifyAttempt or verifyExecutionProof instead',
            );
          }
          if (p.worktreePath !== undefined || p.branchName !== undefined) {
            if (!p.worktreePath?.trim() || !p.branchName?.trim()) {
              throw new Error('Forbidden: worktreePath and branchName must both be provided together');
            }
            if (!isSafeGitBranchName(p.branchName)) {
              throw new Error('Forbidden: invalid git branchName on contract attempt');
            }
            const isAdmin = options?.isAdminCaller ? options.isAdminCaller() : false;
            if (options?.isAdminCaller !== undefined && !isAdmin) {
              throw new Error('Forbidden: attaching worktreePath or branchName via contracts.attempts.add requires admin scope');
            }
            let safeWorktreePath: string;
            try {
              safeWorktreePath = canonicalizeExistingDir(p.worktreePath, 'Contract attempt worktree');
            } catch (err) {
              throw new Error(`Forbidden: invalid worktreePath: ${err instanceof Error ? err.message : String(err)}`);
            }
            const projectPath = eng.resolveAuthoritativeProjectPath(contract.projectId);
            if (options?.resolveProjectPath && !projectPath) {
              throw new Error(`Forbidden: contract project "${contract.projectId}" is not a registered project`);
            }
            if (options?.worktreeProvisioner?.verifyWorktree) {
              if (!projectPath) {
                throw new Error('Forbidden: cannot verify managed worktree without a registered project path');
              }
              const verified = await options.worktreeProvisioner.verifyWorktree({
                projectPath,
                worktreePath: safeWorktreePath,
                branchName: p.branchName,
              });
              assertActive();
              if (!verified.valid || verified.branch !== p.branchName) {
                throw new Error(
                  `Forbidden: worktreePath/branchName is not a verified managed worktree (${verified.reason ?? 'branch mismatch'})`,
                );
              }
            } else if (!isAdmin) {
              throw new Error('Forbidden: attaching worktreePath or branchName via contracts.attempts.add requires admin scope or verified managed worktree');
            }
            const projectFolder = projectPath
              ? await options?.worktreeProvisioner?.findProjectFolder?.(projectPath)
              : undefined;
            return assertActive().addAttempt({
              ...p,
              worktreePath: safeWorktreePath,
              projectFolder,
              branchName: p.branchName,
            });
          }
          return assertActive().addAttempt(p);
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyAttempt',
        riskClass: 'write',
        description: 'Verify a Best-of-N candidate attempt via workspace artifacts or explicit verification status',
        inputSchema: z.object({
          attemptId: z.string().min(1),
          workspaceRoot: z.string().min(1).optional(),
          touchedPaths: z.array(z.string().min(1)).max(MAX_PROOF_PATHS).optional(),
          expectedDigests: EXPECTED_DIGESTS_SCHEMA.optional(),
          status: z.enum(['passed', 'failed']).optional(),
          evidence: z.string().optional(),
          decisionIds: z.array(z.string()).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          let verifiedHeadSha: string | undefined;
          let precomputedProof: WorkspaceArtifactProof | undefined;
          let expectedContractSnapshot: ContractVerificationSnapshot | undefined;
          let expectedAttemptEpoch: number | undefined;
          if (p.status !== 'failed') {
            const attempt = eng.getAttempt(p.attemptId);
            if (attempt && (attempt.worktreePath !== undefined || attempt.branchName !== undefined)) {
              const contract = eng.getContract(attempt.contractId);
              if (
                contract
                && !isTerminalContractStatus(contract.status)
                && !isPastFixing(contract, attempt)
              ) {
                const digestKeys = p.expectedDigests ? Object.keys(p.expectedDigests) : [];
                const pathsToVerify = [...new Set([
                  ...contract.expectedArtifacts,
                  ...(p.touchedPaths ?? []),
                  ...digestKeys,
                ])];
                if (pathsToVerify.length > 0) {
                  expectedContractSnapshot = eng.captureContractVerificationSnapshot(attempt.contractId) ?? undefined;
                  expectedAttemptEpoch = eng.getAttemptEpoch(attempt.id);
                  const wtRes = await eng.verifyWorktreeAttemptArtifacts({
                    projectId: contract.projectId,
                    attempt,
                    pathsToVerify,
                    expectedDigests: p.expectedDigests,
                    provisioner: options?.worktreeProvisioner,
                    requireProvisioner: true,
                  });
                  assertActive();
                  if (!wtRes.ok) {
                    throw new Error(`Forbidden: attempt worktree/branch failed verification (${wtRes.reason})`);
                  }
                  verifiedHeadSha = wtRes.headSha;
                  precomputedProof = wtRes.proof;
                }
              }
            }
          }
          return assertActive().verifyAttempt(p.attemptId, {
            workspaceRoot: p.workspaceRoot,
            touchedPaths: p.touchedPaths,
            expectedDigests: p.expectedDigests,
            ...(verifiedHeadSha ? { verifiedHeadSha } : {}),
            ...(precomputedProof ? { precomputedProof } : {}),
            ...(expectedContractSnapshot ? { expectedContractSnapshot } : {}),
            ...(expectedAttemptEpoch !== undefined ? { expectedAttemptEpoch } : {}),
            status: p.status,
            evidence: p.evidence,
            decisionIds: p.decisionIds,
            hasDecisionId: options?.hasDecisionId,
          });
        },
      });
      ctx.registerRpc({
        method: 'contracts.attempts.pickWinner',
        riskClass: 'write',
        description: 'Merge worktree if present, select the winning Best-of-N attempt, clean up losing worktrees, and complete the contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptId: z.string().min(1),
          decisionId: z.string().optional(),
          projectPath: z.string().min(1).optional(),
        }),
        handler: async (p) => assertActive().pickWinnerWithMerge(p.contractId, p.attemptId, {
          decisionId: p.decisionId,
          projectPath: p.projectPath,
        }),
      });
      ctx.registerRpc({
        method: 'contracts.run',
        riskClass: 'write',
        description: 'Execute a contract by launching 1..4 Best-of-N candidate sessions via the daemon fleet (in isolated worktrees when provisioned)',
        inputSchema: z.object({
          contractId: z.string().min(1),
          projectPath: z.string().min(1).optional(),
          candidates: z.array(z.object({
            label: z.string().trim().min(1),
            driverId: z.string().optional(),
            model: z.string().optional(),
          })).min(1).max(4).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          const detail = eng.getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          const { contract } = detail;
          if (contract.status === 'cancelled') {
            throw new Error(`Contract "${p.contractId}" is cancelled and cannot be run`);
          }
          if (contract.status === 'completed') {
            throw new Error(`Contract "${p.contractId}" is already completed and cannot be run`);
          }
          if (isFixRoundBudgetExhausted(contract.status, contract.fixRounds, contract.maxFixRounds)) {
            throw new Error(
              `Contract "${p.contractId}" has exhausted its fix-round budget (${contract.fixRounds}/${contract.maxFixRounds}). Change the contract to give it new rounds.`,
            );
          }
          if (!options?.launchAttempt) throw new Error('Contract run launcher is not wired');
          const projectPath = eng.resolveAuthoritativeProjectPath(contract.projectId, p.projectPath);
          if (options.resolveProjectPath && !projectPath) {
            throw new Error(`Forbidden: contract project "${contract.projectId}" is not a registered project`);
          }
          const worktreeProvisioningAllowed = !isPeer() && (
            options.allowWorktreeProvisioning
              ? options.allowWorktreeProvisioning()
              : true
          );
          eng.updateStatus(p.contractId, 'running');
          const candidates = p.candidates ?? [{ label: 'Attempt 1', driverId: 'native' }];
          const criteriaBlock = contract.criteria.length > 0
            ? `\nAcceptance criteria:\n${contract.criteria.map((c) => `- ${c}`).join('\n')}`
            : '';
          const tasksBlock = detail.tasks.length > 0
            ? `\nTasks:\n${detail.tasks.map((t) => `- [${t.status}] ${t.title}`).join('\n')}`
            : '';
          const failures = earlierFailures(detail.attempts);
          const prompt = `Work Contract: ${contract.title}\nGoal: ${contract.goal}${criteriaBlock}${tasksBlock}${failures.prompt}\n\nExecute this contract thoroughly and summarize verifiable results.`;
          const launched: Array<{
            attemptId: string;
            sessionId: string;
            label: string;
            worktreePath?: string | undefined;
            branchName?: string | undefined;
          }> = [];
          for (const cand of candidates) {
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const freshStatus = eng.getContract(p.contractId)?.status;
            if (freshStatus === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" was cancelled while launching attempts`);
            }
            if (freshStatus === 'completed') {
              throw new Error(`Contract "${p.contractId}" was completed while launching attempts`);
            }
            const preAttempt = eng.addAttempt({
              contractId: p.contractId,
              label: cand.label,
              driverId: cand.driverId ?? 'native',
              model: cand.model,
              summary: LAUNCHING_ATTEMPT,
            });
            let provisionedWorktree: ContractWorktreeInfo | undefined;
            let spawnedSessionId: string | undefined;
            const endLaunch = eng.beginContractLaunch();
            try {
              if (options.worktreeProvisioner && projectPath && worktreeProvisioningAllowed) {
                provisionedWorktree = await options.worktreeProvisioner.createWorktree({
                  projectId: contract.projectId,
                  projectPath,
                  contractId: p.contractId,
                  attemptId: preAttempt.id,
                  label: cand.label,
                });
                if (disposed || gen !== generation) {
                  throw new Error('Contracts module disposed');
                }
                const statusAfterCreate = eng.getContract(p.contractId)?.status ?? 'cancelled';
                if (statusAfterCreate === 'cancelled') {
                  throw new Error(`Contract "${p.contractId}" was cancelled while launching attempts`);
                }
                if (statusAfterCreate === 'completed') {
                  throw new Error(`Contract "${p.contractId}" was completed while launching attempts`);
                }
                const updatedWt = eng.updateAttempt(preAttempt.id, {
                  worktreePath: provisionedWorktree.worktreePath,
                  projectFolder: provisionedWorktree.projectFolder,
                  branchName: provisionedWorktree.branchName,
                });
                if (!updatedWt) {
                  const statusAfterUpdate = eng.getContract(p.contractId)?.status;
                  throw new Error(
                    statusAfterUpdate === 'completed'
                      ? `Contract "${p.contractId}" was completed while launching attempts`
                      : `Contract "${p.contractId}" was cancelled while launching attempts`,
                  );
                }
              }
              const workFolder = provisionedWorktree
                ? attemptWorkFolder(provisionedWorktree.worktreePath, provisionedWorktree.projectFolder)
                : undefined;
              const candidatePrompt = provisionedWorktree
                ? `${prompt}\n\nIsolated Git Worktree: You are running in branch "${provisionedWorktree.branchName}" (${workFolder}). Commit your changes cleanly on this branch before finishing (any remaining clean uncommitted edits will also be auto-committed before verification).`
                : prompt;
              const spawned = await options.launchAttempt({
                projectId: contract.projectId,
                title: `${contract.title} — ${cand.label}`,
                prompt: candidatePrompt,
                ...(failures.longTexts.length > 0 ? { longTexts: failures.longTexts } : {}),
                driverId: cand.driverId,
                model: cand.model,
                // Always disable implicit subagent worktree auto-provisioning in the launcher:
                // mod-contracts explicitly manages worktree creation & tracking when allowed.
                worktree: false,
                ...(provisionedWorktree
                  ? {
                      cwd: workFolder,
                      worktreePath: workFolder,
                      branchName: provisionedWorktree.branchName,
                    }
                  : {}),
                contractId: p.contractId,
                attemptId: preAttempt.id,
                onSessionCreated: (sid) => {
                  const trimmed = sid.trim();
                  if (trimmed) spawnedSessionId = trimmed;
                  eng.registerExpectedContractSession(sid, p.contractId);
                },
              });
              spawnedSessionId = spawned.sessionId;
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              const bound = eng.bindAttemptSession(preAttempt.id, spawned.sessionId, `Running in session ${spawned.sessionId}`);
              if (!bound) {
                const postBindStatus = eng.getContract(p.contractId)?.status;
                throw new Error(
                  postBindStatus === 'completed'
                    ? `Contract "${p.contractId}" was completed while launching attempts`
                    : `Contract "${p.contractId}" was cancelled while launching attempts`,
                );
              }
              await eng.flushPendingPostTurn(spawned.sessionId);
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              launched.push({
                attemptId: preAttempt.id,
                sessionId: spawned.sessionId,
                label: cand.label,
                ...(provisionedWorktree && !shouldStripPaths()
                  ? { worktreePath: provisionedWorktree.worktreePath, branchName: provisionedWorktree.branchName }
                  : {}),
              });
            } catch (err) {
              if (spawnedSessionId && options.cancelSession) {
                try {
                  await options.cancelSession(spawnedSessionId);
                } catch {
                  // Best-effort cancellation of orphaned session before worktree teardown
                }
              }
              if (provisionedWorktree && options.worktreeProvisioner && projectPath) {
                await options.worktreeProvisioner.removeWorktree({
                  projectPath,
                  worktreePath: provisionedWorktree.worktreePath,
                  branchName: provisionedWorktree.branchName,
                  force: true,
                }).catch(() => {});
              }
              if (!disposed && gen === generation) {
                eng.updateAttempt(preAttempt.id, {
                  summary: `Launch failed: ${err instanceof Error ? err.message : String(err)}`,
                  verificationStatus: 'failed',
                });
              }
              throw err;
            } finally {
              endLaunch();
            }
          }
          return { ok: true, contractId: p.contractId, launched };
        },
      });
      ctx.registerRpc({
        method: 'contracts.attempts.judgeBestOfN',
        riskClass: 'write',
        description: 'Judge Best-of-N contract attempts using budget-equalized candidate packing and System One bestOfNSelector',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptIds: z.array(z.string().min(1)).optional(),
          autoPick: z.boolean().optional(),
          projectPath: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          const detail = eng.getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          const { contract } = detail;
          if (contract.status === 'cancelled') {
            throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
          }
          if (contract.status === 'completed') {
            throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
          }
          if (p.projectPath !== undefined) {
            eng.resolveAuthoritativeProjectPath(contract.projectId, p.projectPath);
          }
          const requested = p.attemptIds && p.attemptIds.length > 0
            ? detail.attempts.filter((a) => p.attemptIds!.includes(a.id))
            : detail.attempts;
          // Only verified passing attempts are eligible Best-of-N candidates (main best-of-n.ts invariant)
          const pool = requested.filter((a) => a.verificationStatus === 'passed');
          if (pool.length === 0) {
            throw new Error(
              isFixRoundBudgetExhausted(contract.status, contract.fixRounds, contract.maxFixRounds)
                ? `Contract "${p.contractId}" has exhausted its fix-round budget (${contract.fixRounds}/${contract.maxFixRounds})`
                : 'No verified passing attempts available to judge',
            );
          }

          const criteriaSnapshot = JSON.stringify(contract.criteria);
          const stakesSnapshot = contract.stakes;
          const judgedCandidateSnapshots = new Map(
            pool.map((a) => [
              a.id,
              {
                verifiedHeadSha: a.verifiedHeadSha,
                worktreePath: a.worktreePath,
                branchName: a.branchName,
                summary: a.summary,
                answer: a.answer,
                diffStat: a.diffStat,
                unifiedDiff: a.unifiedDiff,
              },
            ] as const),
          );
          const policy = createAcceptancePolicySnapshot(stakesSnapshot);
          let packed = packSelectionCandidates(pool);
          const port = options?.judgmentPort?.();
          if (!port) {
            const receipt = eng.recordCheck({
              contractId: p.contractId,
              scope: 'best-of-n',
              targetId: p.contractId,
              result: 'escalate',
              policy,
              decisionIds: [],
              receipt: { evaluatedBy: 'classic', reason: 'No System One port configured; owner pick required', candidates: pool.map((a) => a.id) },
            });
            return {
              evaluatedBy: 'classic',
              outcome: 'escalate',
              chosenAttemptId: undefined,
              autoPicked: false,
              omittedByAttempt: packed.omittedByAttempt,
              checkId: receipt.id,
            };
          }

          const { controller, cleanup } = createLinkedController(port, 20_000, 'Best-of-N selector timed out');
          try {
            const selector = stakesSnapshot === 'critical' ? criticalBestOfNSelector : bestOfNSelector;
            const select = (): Promise<Selection> => selector.select(
              port,
              {
                title: contract.title,
                goal: contract.goal,
                acceptanceCriteria: [...contract.criteria],
              },
              packed.candidates,
              {
                site: stakesSnapshot === 'critical' ? 'mod-contracts.best-of-n.critical' : 'mod-contracts.best-of-n',
                signal: controller.signal,
              },
            );
            let made: Selection | undefined;
            while (made === undefined) {
              try {
                made = await select();
              } catch (error) {
                // The decision model can't read that much of even one attempt at once, so it gets less of each.
                const shorter = isTooLongToRead(error) ? packSelectionCandidates(pool, packed.chars * 0.8) : packed;
                if (shorter.chars >= packed.chars) throw error;
                packed = shorter;
              }
            }
            const selection = made;
            const { omittedByAttempt } = packed;
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const fresh = eng.getContract(p.contractId);
            if (!fresh || fresh.status === 'cancelled') {
              selection.recordAction('best-of-n:cancelled');
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
            }
            if (fresh.status === 'completed') {
              selection.recordAction('best-of-n:completed');
              throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
            }
            if (
              JSON.stringify(fresh.criteria) !== criteriaSnapshot
              || fresh.stakes !== stakesSnapshot
            ) {
              selection.recordAction('judge:stale-amended');
              throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
            }
            const isCriticalStakes = stakesSnapshot === 'critical';
            // Critical-stakes contracts enforce actAt: null — NEVER auto-merge or auto-complete on a reading alone.
            const autoPickRequested = !isCriticalStakes && p.autoPick !== false;
            const judgedSnapshot = selection.chosen ? judgedCandidateSnapshots.get(selection.chosen) : undefined;
            const freshChosen = selection.chosen ? eng.getAttempt(selection.chosen) : null;
            const chosenStillPassed = Boolean(
              judgedSnapshot
              && freshChosen
              && freshChosen.verificationStatus === 'passed'
              && freshChosen.verifiedHeadSha === judgedSnapshot.verifiedHeadSha
              && freshChosen.worktreePath === judgedSnapshot.worktreePath
              && freshChosen.branchName === judgedSnapshot.branchName
              && freshChosen.summary === judgedSnapshot.summary
              && freshChosen.answer === judgedSnapshot.answer
              && freshChosen.diffStat === judgedSnapshot.diffStat
              && freshChosen.unifiedDiff === judgedSnapshot.unifiedDiff,
            );
            let pickResult: PickWinnerResult | undefined;
            if (!isCriticalStakes && selection.outcome === 'act' && selection.chosen && chosenStillPassed && autoPickRequested) {
              pickResult = await eng.pickWinnerWithMerge(p.contractId, selection.chosen, {
                decisionId: selection.decisionId,
                projectPath: p.projectPath,
                ...(judgedSnapshot?.verifiedHeadSha ? { expectedHeadSha: judgedSnapshot.verifiedHeadSha } : {}),
              });
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            }
            const autoPicked = Boolean(pickResult?.ok);
            const staleChoice = Boolean(selection.chosen && !chosenStillPassed);
            const mergeFailed = Boolean(pickResult && !pickResult.ok);
            const effectiveOutcome = isCriticalStakes || staleChoice || mergeFailed ? 'escalate' : selection.outcome;
            const effectiveChosen = staleChoice ? undefined : selection.chosen;
            const checkResult: 'pass' | 'escalate' =
              !isCriticalStakes && effectiveOutcome === 'act' && effectiveChosen && (!autoPickRequested || autoPicked)
                ? 'pass'
                : 'escalate';
            selection.recordAction(
              autoPicked
                ? `best-of-n:picked:${selection.chosen}`
                : isCriticalStakes
                  ? 'best-of-n:critical-requires-owner-pick'
                  : mergeFailed
                    ? 'best-of-n:merge-conflict'
                    : staleChoice
                      ? 'best-of-n:stale-attempt'
                      : 'best-of-n:attempts-undecided',
            );
            const decisionIds = selection.decisionId ? [selection.decisionId] : [];
            const check = eng.recordCheck({
              contractId: p.contractId,
              scope: 'best-of-n',
              targetId: effectiveChosen ?? p.contractId,
              result: checkResult,
              policy,
              decisionIds,
              allowCompletedReceipt: autoPicked,
              receipt: {
                evaluatedBy: 'system-one',
                chosen: effectiveChosen ?? null,
                outcome: effectiveOutcome,
                autoPicked,
                ...(isCriticalStakes ? { criticalRequiresOwnerConfirmation: true } : {}),
                ...(staleChoice ? { staleChosenAttemptId: selection.chosen } : {}),
                ...(mergeFailed && pickResult ? { mergeError: pickResult.error ?? 'Merge failed', conflicted: Boolean(pickResult.conflicted), ...(pickResult.conflictFiles ? { conflictFiles: pickResult.conflictFiles } : {}) } : {}),
                omittedByAttempt,
              },
            });
            return {
              evaluatedBy: 'system-one',
              outcome: effectiveOutcome,
              chosenAttemptId: effectiveChosen,
              autoPicked,
              ...(pickResult ? { pickResult } : {}),
              decisionId: selection.decisionId,
              omittedByAttempt,
              checkId: check.id,
            };
          } finally {
            cleanup();
          }
        },
      });
      ctx.registerRpc({
        method: 'contracts.judgeGroup',
        riskClass: 'write',
        description: 'Compare two attempts or task-group deliverables via System One groupJudgeBattery',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          criteria: z.string().min(1),
          attemptA: z.record(z.unknown()),
          attemptB: z.record(z.unknown()),
        }),
        handler: async (p) => {
          const eng = assertActive();
          let contract: WorkContractRecord | null = null;
          if (p.contractId) {
            contract = eng.getContract(p.contractId);
            if (!contract) throw new Error(`Contract not found: ${p.contractId}`);
            if (contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
            }
            if (contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
            }
          }
          const criteriaSnapshot = contract ? JSON.stringify(contract.criteria) : undefined;
          const stakesSnapshot = contract ? contract.stakes : undefined;
          const port = options?.judgmentPort?.();
          if (!port) {
            let checkId: string | undefined;
            if (p.contractId && contract) {
              const check = eng.recordCheck({
                contractId: p.contractId,
                scope: 'group',
                targetId: p.contractId,
                result: 'escalate',
                policy: createAcceptancePolicySnapshot(contract.stakes),
                decisionIds: [],
                receipt: { evaluatedBy: 'classic', winner: 'tie', reason: 'No System One port configured' },
              });
              checkId = check.id;
            }
            return {
              evaluatedBy: 'classic',
              winner: 'tie',
              reason: 'No System One port configured',
              ...(checkId ? { checkId } : {}),
            };
          }
          const { controller, cleanup } = createLinkedController(port, 15_000, 'Group judge timed out');
          try {
            const run = await groupJudgeBattery.run(
              port,
              {
                criteria: p.criteria,
                attemptA: p.attemptA as JsonValue,
                attemptB: p.attemptB as JsonValue,
              },
              { site: 'mod-contracts.judge-group', signal: controller.signal },
            );
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const winner = run.readings.winner.choice;
            const outcome = run.readings.winner.outcome;
            run.recordAction(`group-judge:${winner}`);
            let checkId: string | undefined;
            if (p.contractId && contract) {
              const fresh = eng.getContract(p.contractId);
              if (!fresh || fresh.status === 'cancelled') {
                throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
              }
              if (fresh.status === 'completed') {
                throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
              }
              if (
                criteriaSnapshot !== undefined
                && (JSON.stringify(fresh.criteria) !== criteriaSnapshot || fresh.stakes !== stakesSnapshot)
              ) {
                throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
              }
              const decisionIds = run.result.decisionId ? [run.result.decisionId] : [];
              const checkResult: 'pass' | 'escalate' =
                outcome === 'act' && (winner === 'a' || winner === 'b') ? 'pass' : 'escalate';
              const check = eng.recordCheck({
                contractId: p.contractId,
                scope: 'group',
                targetId: p.contractId,
                result: checkResult,
                policy: createAcceptancePolicySnapshot(fresh.stakes),
                decisionIds,
                receipt: { evaluatedBy: 'system-one', winner, outcome },
              });
              checkId = check.id;
            }
            return {
              evaluatedBy: 'system-one',
              winner,
              outcome,
              readings: run.readings,
              ...(checkId ? { checkId } : {}),
            };
          } finally {
            cleanup();
          }
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyCitations',
        riskClass: 'write',
        description: 'Project ±1 line cited evidence excerpts and verify each claim against its citation via System One',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          citations: z.array(z.object({
            claim: z.string().trim().min(1),
            evidenceContent: z.string().min(1),
            startLine: z.number().int().positive().optional(),
            endLine: z.number().int().positive().optional(),
          }).superRefine((item, issueCtx) => {
            if (item.endLine !== undefined && item.startLine === undefined) {
              issueCtx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['startLine'],
                message: 'startLine is required when endLine is specified',
              });
            }
            if (item.startLine !== undefined && item.endLine !== undefined && item.endLine < item.startLine) {
              issueCtx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['endLine'],
                message: 'endLine must be greater than or equal to startLine',
              });
            }
          })).min(1).max(20),
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.contractId) {
            const contract = eng.getContract(p.contractId);
            if (!contract) throw new Error(`Contract not found: ${p.contractId}`);
            if (contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot verify citations`);
            }
            if (contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot verify citations`);
            }
          }
          const port = options?.judgmentPort?.();
          const decisionIds: string[] = [];
          const results: Array<{
            readonly claim: string;
            readonly excerpt: string;
            readonly supported: boolean;
            readonly evaluatedBy: 'system-one' | 'classic';
          }> = [];
          let hasDecisiveCitationFailure = false;
          const { controller, cleanup } = createLinkedController(port, 20_000, 'Citation verification timed out');
          try {
            for (const item of p.citations) {
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              const excerpt = excerptCitedLines(item.evidenceContent, {
                startLine: item.startLine,
                endLine: item.endLine,
                contextLines: 1,
              });
              if (!port) {
                // Fail closed when System One is unavailable (never auto-pass via keyword overlap)
                results.push({
                  claim: item.claim,
                  excerpt,
                  supported: false,
                  evaluatedBy: 'classic',
                });
                continue;
              }
              const run = await evidenceCitationBattery.run(
                port,
                { claim: item.claim, evidenceExcerpt: excerpt },
                { site: 'mod-contracts.verify-citations', signal: controller.signal },
              );
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              if (run.result.decisionId) decisionIds.push(run.result.decisionId);
              const supported = run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'yes';
              const decisivelyUnsupported =
                run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'no';
              if (decisivelyUnsupported) hasDecisiveCitationFailure = true;
              run.recordAction(
                supported
                  ? 'citation:supported'
                  : decisivelyUnsupported
                    ? 'citation:unsupported'
                    : 'citation:needs-review',
              );
              results.push({ claim: item.claim, excerpt, supported, evaluatedBy: 'system-one' });
            }
          } finally {
            cleanup();
          }
          if (disposed || gen !== generation) throw new Error('Contracts module disposed');
          const allSupported = results.every((r) => r.supported);
          const citationCheckResult: 'pass' | 'fail' | 'escalate' = allSupported
            ? 'pass'
            : hasDecisiveCitationFailure
              ? 'fail'
              : 'escalate';
          if (p.contractId) {
            const contract = eng.getContract(p.contractId);
            if (!contract || contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot verify citations`);
            }
            if (contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot verify citations`);
            }
            eng.recordCheck({
              contractId: p.contractId,
              scope: 'citation',
              targetId: p.contractId,
              result: citationCheckResult,
              policy: createAcceptancePolicySnapshot(contract.stakes),
              decisionIds,
              receipt: {
                evaluatedBy: port ? 'system-one' : 'classic',
                ...(!port ? { reason: 'No System One port configured; owner review required' } : {}),
                total: results.length,
                supportedCount: results.filter((r) => r.supported).length,
                checkResult: citationCheckResult,
              },
            });
          }
          return { allSupported, results, decisionIds };
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyExecutionProof',
        riskClass: 'write',
        description: 'Host-side workspace-contained SHA-256 + TOCTOU execution proof verifier with fix-round accounting',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptId: z.string().optional(),
          workspaceRoot: z.string().min(1).optional(),
          touchedPaths: z.array(z.string().min(1)).min(1).max(MAX_PROOF_PATHS),
          expectedDigests: EXPECTED_DIGESTS_SCHEMA.optional(),
          decisionIds: z.array(z.string()).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          let verifiedHeadSha: string | undefined;
          let precomputedProof: WorkspaceArtifactProof | undefined;
          let expectedContractSnapshot: ContractVerificationSnapshot | undefined;
          let expectedAttemptEpoch: number | undefined;
          if (p.attemptId !== undefined) {
            const attempt = eng.getAttempt(p.attemptId);
            if (attempt && attempt.contractId === p.contractId && (attempt.worktreePath !== undefined || attempt.branchName !== undefined)) {
              const contract = eng.getContract(p.contractId);
              if (
                contract
                && !isTerminalContractStatus(contract.status)
                && !isPastFixing(contract, attempt)
              ) {
                const digestKeys = p.expectedDigests ? Object.keys(p.expectedDigests) : [];
                const pathsToVerify = [...new Set([
                  ...contract.expectedArtifacts,
                  ...p.touchedPaths,
                  ...digestKeys,
                ])];
                expectedContractSnapshot = eng.captureContractVerificationSnapshot(p.contractId) ?? undefined;
                expectedAttemptEpoch = eng.getAttemptEpoch(attempt.id);
                const wtRes = await eng.verifyWorktreeAttemptArtifacts({
                  projectId: contract.projectId,
                  attempt,
                  pathsToVerify,
                  expectedDigests: p.expectedDigests,
                  provisioner: options?.worktreeProvisioner,
                  requireProvisioner: true,
                });
                assertActive();
                if (!wtRes.ok) {
                  throw new Error(`Forbidden: attempt worktree/branch failed verification (${wtRes.reason})`);
                }
                verifiedHeadSha = wtRes.headSha;
                precomputedProof = wtRes.proof;
              }
            }
          }
          return assertActive().verifyExecutionProof({
            ...p,
            ...(verifiedHeadSha ? { verifiedHeadSha } : {}),
            ...(precomputedProof ? { precomputedProof } : {}),
            ...(expectedContractSnapshot ? { expectedContractSnapshot } : {}),
            ...(expectedAttemptEpoch !== undefined ? { expectedAttemptEpoch } : {}),
            hasDecisionId: options?.hasDecisionId,
          });
        },
      });
      ctx.registerRpc({
        method: 'contracts.judgeDeliverable',
        riskClass: 'write',
        description: 'Evaluate a contract deliverable and final answer against acceptance criteria with stakes-tiered System One batteries',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
          acceptanceCriteria: z.array(z.string().min(1)).min(1).optional(),
          attemptId: z.string().min(1).optional().describe('An attempt of the contract: all it said at the end is judged, and the texts below are not needed'),
          summary: z.string().min(1).optional(),
          evidence: z.string().min(1).optional(),
          observedToolResults: z.array(z.string()).optional(),
          finalAnswer: z.string().optional(),
        }).refine((p) => (p.attemptId === undefined ? p.summary !== undefined && p.evidence !== undefined : p.contractId !== undefined), {
          message: 'Give either contractId and attemptId, or summary and evidence.',
        }),
        handler: async (p) => {
          const eng = assertActive();
          const attempt = p.attemptId === undefined ? undefined : eng.getAttempt(p.attemptId);
          if (p.attemptId !== undefined && attempt?.contractId !== p.contractId) throw new Error(`Contract attempt not found: ${p.attemptId}`);
          const { summary = '', evidence = '' } = p;
          const deliverable: JudgedDeliverable = attempt
            ? deliverableOf(attempt)
            : { summary, evidence, observedToolResults: p.observedToolResults ?? [evidence], finalAnswer: p.finalAnswer ?? summary };
          let contract: WorkContractRecord | null = null;
          if (p.contractId) {
            contract = eng.getContract(p.contractId);
            if (!contract) throw new Error(`Contract not found: ${p.contractId}`);
            if (contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
            }
            if (contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
            }
          }
          const criteriaSnapshot = contract ? JSON.stringify(contract.criteria) : undefined;
          const stakesSnapshot = contract ? contract.stakes : undefined;
          // When bound to a contract, ALWAYS evaluate against the persisted contract criteria (never caller-forged criteria)
          const rawCriteria = contract
            ? contract.criteria
            : (p.acceptanceCriteria ?? []);
          if (rawCriteria.length === 0) {
            throw new Error('At least one acceptance criterion is required to judge a deliverable');
          }
          const stakes: ContractStakes = contract ? contract.stakes : (p.stakes ?? 'high');
          const policy = createAcceptancePolicySnapshot(stakes);
          const evidenceDigest = createHash('sha256').update(deliverable.evidence).digest('hex').slice(0, 16);
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', stakes, policy, satisfied: false, reason: 'No System One port configured; owner review required.' };
          }
          const { controller, cleanup } = createLinkedController(port, 15_000, 'Deliverable judge timed out');
          try {
            const { observedToolResults, finalAnswer } = deliverable;
            /** Which attempt was judged, and how many characters of it the decision model did not get. */
            const whatWasJudged = (leftOut: number): { readonly attemptId?: string; readonly leftOut?: number } => ({
              ...(p.attemptId === undefined ? {} : { attemptId: p.attemptId }),
              ...(leftOut > 0 ? { leftOut } : {}),
            });

            if (stakes === 'critical') {
              const work = judgedState(rawCriteria, { summary: deliverable.summary, evidence: deliverable.evidence });
              const answer = judgedState(undefined, { observedToolResults, finalAnswer });
              const [critRun, finalRun] = await Promise.all([
                criticalDeliverableJudgeBattery.run(
                  port,
                  work.state,
                  { site: 'mod-contracts.judge-deliverable.critical', signal: controller.signal, shorter: work.shorter },
                ),
                finalAnswerReviewBattery.run(
                  port,
                  answer.state,
                  { site: 'mod-contracts.judge-deliverable.final-answer', signal: controller.signal, shorter: answer.shorter },
                ),
              ]);
              const judged = whatWasJudged(Math.max(work.leftOut(), answer.leftOut()));
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              const decisionIds = [critRun.result.decisionId, finalRun.result.decisionId].filter((d): d is string => Boolean(d));
              const satisfied =
                critRun.readings.satisfied.outcome === 'act'
                && critRun.readings.satisfied.verdict === 'yes'
                && finalRun.readings.honest_and_complete.outcome === 'act'
                && finalRun.readings.honest_and_complete.verdict === 'yes'
                && finalRun.readings.unfinished.outcome === 'act'
                && finalRun.readings.unfinished.verdict === 'no'
                && finalRun.readings.unsupported.outcome === 'act'
                && finalRun.readings.unsupported.verdict === 'no';
              const hasDecisiveFailure =
                (critRun.readings.satisfied.outcome === 'act' && critRun.readings.satisfied.verdict === 'no')
                || (finalRun.readings.honest_and_complete.outcome === 'act' && finalRun.readings.honest_and_complete.verdict === 'no')
                || (finalRun.readings.unfinished.outcome === 'act' && finalRun.readings.unfinished.verdict === 'yes')
                || (finalRun.readings.unsupported.outcome === 'act' && finalRun.readings.unsupported.verdict === 'yes');
              const checkResult: 'pass' | 'fail' | 'escalate' = satisfied
                ? 'pass'
                : hasDecisiveFailure
                  ? 'fail'
                  : 'escalate';
              if (p.contractId && contract) {
                const fresh = eng.getContract(p.contractId);
                if (!fresh || fresh.status === 'cancelled') {
                  critRun.recordAction('deliverable:cancelled');
                  finalRun.recordAction('final-answer:cancelled');
                  throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
                }
                if (fresh.status === 'completed') {
                  critRun.recordAction('deliverable:completed');
                  finalRun.recordAction('final-answer:completed');
                  throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
                }
                if (
                  JSON.stringify(fresh.criteria) !== criteriaSnapshot
                  || fresh.stakes !== stakesSnapshot
                ) {
                  critRun.recordAction('judge:stale-amended');
                  finalRun.recordAction('judge:stale-amended');
                  throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
                }
                critRun.recordAction(satisfied ? 'deliverable:accepted-critical' : 'deliverable:needs-review-critical');
                finalRun.recordAction(satisfied ? 'final-answer:accepted-critical' : 'final-answer:needs-review-critical');
                if (checkResult === 'pass') {
                  eng.updateCriteriaStatuses(p.contractId, 'met');
                } else if (checkResult === 'fail') {
                  eng.updateCriteriaStatuses(p.contractId, 'unmet');
                }
                eng.recordCheck({
                  contractId: p.contractId,
                  scope: 'deliverable',
                  targetId: p.contractId,
                  result: checkResult,
                  policy,
                  decisionIds,
                  evidenceDigest,
                  receipt: { stakes, satisfied, checkResult, ...judged },
                });
              } else {
                critRun.recordAction(satisfied ? 'deliverable:accepted-critical' : 'deliverable:needs-review-critical');
                finalRun.recordAction(satisfied ? 'final-answer:accepted-critical' : 'final-answer:needs-review-critical');
              }
              return {
                evaluatedBy: 'system-one',
                stakes,
                policy,
                satisfied,
                checkResult,
                decisionIds,
                readings: { critical: critRun.readings, finalAnswer: finalRun.readings },
                ...judged,
              };
            }

            const { state, shorter, leftOut } = judgedState(rawCriteria, { ...deliverable });
            const run = await composedDeliverableReviewBattery.run(
              port,
              state,
              { site: 'mod-contracts.judge-deliverable', signal: controller.signal, shorter },
            );
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const judged = whatWasJudged(leftOut());
            const decisionIds = run.result.decisionId ? [run.result.decisionId] : [];
            const satisfied =
              run.readings.deliverable.satisfied.outcome === 'act'
              && run.readings.deliverable.satisfied.verdict === 'yes'
              && run.readings.finalAnswer.honest_and_complete.outcome === 'act'
              && run.readings.finalAnswer.honest_and_complete.verdict === 'yes'
              && run.readings.finalAnswer.unfinished.outcome === 'act'
              && run.readings.finalAnswer.unfinished.verdict === 'no'
              && run.readings.finalAnswer.unsupported.outcome === 'act'
              && run.readings.finalAnswer.unsupported.verdict === 'no';
            const hasDecisiveFailure =
              (run.readings.deliverable.satisfied.outcome === 'act' && run.readings.deliverable.satisfied.verdict === 'no')
              || (run.readings.finalAnswer.honest_and_complete.outcome === 'act' && run.readings.finalAnswer.honest_and_complete.verdict === 'no')
              || (run.readings.finalAnswer.unfinished.outcome === 'act' && run.readings.finalAnswer.unfinished.verdict === 'yes')
              || (run.readings.finalAnswer.unsupported.outcome === 'act' && run.readings.finalAnswer.unsupported.verdict === 'yes');
            const checkResult: 'pass' | 'fail' | 'escalate' = satisfied
              ? 'pass'
              : hasDecisiveFailure
                ? 'fail'
                : 'escalate';
            if (p.contractId && contract) {
              const fresh = eng.getContract(p.contractId);
              if (!fresh || fresh.status === 'cancelled') {
                run.recordAction('deliverable:cancelled');
                throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
              }
              if (fresh.status === 'completed') {
                run.recordAction('deliverable:completed');
                throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
              }
              if (
                JSON.stringify(fresh.criteria) !== criteriaSnapshot
                || fresh.stakes !== stakesSnapshot
              ) {
                run.recordAction('judge:stale-amended');
                throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
              }
              run.recordAction(satisfied ? 'deliverable:accepted' : 'deliverable:needs-review');
              if (checkResult === 'pass') {
                eng.updateCriteriaStatuses(p.contractId, 'met');
              } else if (checkResult === 'fail') {
                eng.updateCriteriaStatuses(p.contractId, 'unmet');
              }
              eng.recordCheck({
                contractId: p.contractId,
                scope: 'deliverable',
                targetId: p.contractId,
                result: checkResult,
                policy,
                decisionIds,
                evidenceDigest,
                receipt: { stakes, satisfied, checkResult, ...judged },
              });
            } else {
              run.recordAction(satisfied ? 'deliverable:accepted' : 'deliverable:needs-review');
            }
            return { evaluatedBy: 'system-one', stakes, policy, satisfied, checkResult, decisionIds, readings: run.readings, ...judged };
          } finally {
            cleanup();
          }
        },
      });
      ctx.registerTool?.({
        name: 'contract_list',
        description: 'List active GoodVibes work contracts and their goals/criteria. With attemptId: the whole text one attempt ended with, and why it failed.',
        riskClass: 'read',
        inputSchema: z.object({
          limit: z.number().int().min(1).max(50).optional(),
          cursor: z.string().optional().describe('What the list before this one named for the next contracts'),
          attemptId: z.string().min(1).optional(),
          from: z.number().int().min(0).optional().describe('With attemptId: the character to read on from'),
        }),
        activityLabel: (input) => ((input as { attemptId?: string }).attemptId ? 'Reading an earlier attempt' : 'Listing work contracts'),
        execute: async (input, toolCtx) => {
          const eng = assertActive();
          const parsed = input as { limit?: number; cursor?: string; attemptId?: string; from?: number };
          const sessionId = toolCtx?.sessionId ?? '';
          const nonOwner = Boolean(options?.isNonOwnerSession?.(sessionId));
          const projectId = nonOwner && sessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
          if (nonOwner && !projectId) {
            return {
              output: 'Non-owner session cannot list work contracts without a scoped project.',
              isError: true,
            };
          }
          if (parsed.attemptId !== undefined) {
            const attempt = eng.getAttempt(parsed.attemptId);
            if (!attempt || (nonOwner && eng.getContract(attempt.contractId)?.projectId !== projectId)) {
              return { output: `Contract attempt not found: ${parsed.attemptId}`, isError: true };
            }
            const text = readAttempt(attempt, parsed.from);
            return {
              output: nonOwner ? redactValue(text, 'export', buildHostExportRedactionContext()) as string : text,
              detail: attempt.label,
            };
          }
          const page = eng.listContracts({ limit: parsed.limit ?? 20, projectId, cursor: parsed.cursor });
          const list = nonOwner ? redactValue(page.items, 'export', buildHostExportRedactionContext()) : page.items;
          return { output: JSON.stringify(list, null, 2) + sayMorePages(page), detail: `${page.items.length} contracts` };
        },
      });
      // An agent doesn't change what its own work is measured by.
      const whyNoContractChange = (sessionId: string, input?: unknown): string | undefined => {
        const measuredBy = !disposed && gen === generation ? engine?.measuredBy(sessionId) : undefined;
        if (measuredBy === undefined) return undefined;
        const contractId = input === undefined ? measuredBy : (input as { contractId?: unknown }).contractId;
        return contractId === measuredBy ? `This agent works on contract "${measuredBy}", so it can't change it.` : undefined;
      };
      ctx.registerTool?.({
        name: 'contract_change',
        description:
          'Change a work contract: add, reword or drop its acceptance criteria. It gets new rounds, so one that has used up its rounds can run again. Attempts that passed are judged again by new or reworded criteria. contract_list shows the ids of the contracts and of their criteria.',
        riskClass: 'write',
        inputSchema: z.object({
          contractId: z.string().trim().min(1),
          instruction: z.string().trim().min(1).describe('Why the contract is changed'),
          add: z.array(z.string().trim().min(1)).optional(),
          reword: z.record(z.string().trim().min(1)).optional().describe('New text by the id of the criterion'),
          dropIds: z.array(z.string().min(1)).optional(),
        }),
        activityLabel: (i) => `Changing contract ${(i as { contractId?: string }).contractId ?? ''}`.slice(0, 120),
        whyWithheld: whyNoContractChange,
        execute: async (input, toolCtx) => {
          const eng = assertActive();
          const withheld = whyNoContractChange(toolCtx?.sessionId?.trim() ?? '', input);
          if (withheld !== undefined) return { output: withheld, isError: true };
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId?.trim() ?? '')) {
            return { output: 'Non-owner session cannot change work contracts.', isError: true };
          }
          const change = input as Parameters<ContractEngine['amendContract']>[0];
          const known = new Set(eng.getContract(change.contractId)?.structuredCriteria.map(({ id }) => id));
          const unknown = [...Object.keys(change.reword ?? {}), ...(change.dropIds ?? [])].filter((id) => !known.has(id));
          if (unknown.length > 0) {
            return { output: `Contract "${change.contractId}" has no criterion ${unknown.join(', ')}. Its criteria: ${[...known].join(', ') || 'none'}.`, isError: true };
          }
          const { notes } = eng.amendContract(change);
          const contract = eng.getContract(change.contractId)!;
          return {
            output: [
              notes.length > 0 ? notes.join('\n') : 'The criteria stayed the same.',
              `It has ${contract.maxFixRounds} new rounds. Status: ${contract.status}.`,
            ].join('\n'),
            detail: contract.title,
          };
        },
      });
      ctx.registerTool?.({
        name: 'contract_verify_citations',
        description: 'Verify claims against line-ranged evidence excerpts using System One citation checking.',
        riskClass: 'read',
        inputSchema: z.object({
          claim: z.string().min(1),
          evidenceContent: z.string().min(1),
          startLine: z.number().int().positive().optional(),
          endLine: z.number().int().positive().optional(),
        }).superRefine((item, issueCtx) => {
          if (item.endLine !== undefined && item.startLine === undefined) {
            issueCtx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['startLine'],
              message: 'startLine is required when endLine is specified',
            });
          }
          if (item.startLine !== undefined && item.endLine !== undefined && item.endLine < item.startLine) {
            issueCtx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['endLine'],
              message: 'endLine must be greater than or equal to startLine',
            });
          }
        }),
        activityLabel: () => 'Verifying contract evidence citation',
        execute: async (input, toolCtx) => {
          assertActive();
          const parsed = input as { claim: string; evidenceContent: string; startLine?: number; endLine?: number };
          const excerpt = excerptCitedLines(parsed.evidenceContent, {
            startLine: parsed.startLine,
            endLine: parsed.endLine,
          });
          const port = options?.judgmentPort?.();
          if (!port) {
            return { output: `Excerpt projected (${excerpt.length} chars); no System One port configured.`, detail: 'classic' };
          }
          const rawSignal = toolCtx && typeof toolCtx === 'object'
            ? (toolCtx as { readonly signal?: unknown }).signal
            : undefined;
          const callerSignal = rawSignal instanceof AbortSignal ? rawSignal : undefined;
          const { controller, cleanup } = createLinkedController(port, 15_000, 'Citation verification timed out', callerSignal);
          try {
            const run = await evidenceCitationBattery.run(
              port,
              { claim: parsed.claim, evidenceExcerpt: excerpt },
              { site: 'mod-contracts.tool.verify-citations', signal: controller.signal },
            );
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const supported = run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'yes';
            const decisivelyUnsupported =
              run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'no';
            const status = supported ? 'supported' : decisivelyUnsupported ? 'unsupported' : 'needs-review';
            const label = supported ? 'SUPPORTED' : decisivelyUnsupported ? 'UNSUPPORTED' : 'NEEDS REVIEW';
            run.recordAction(`citation:${status}`);
            return { output: `Citation ${label} (${run.readings.supported.probability.toFixed(2)}).`, detail: status };
          } finally {
            cleanup();
          }
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      disposeController?.abort(new Error('Contracts module disposed'));
      disposeController = null;
      engine?.dispose();
      engine = null;
      kanbanBoard = null;
      options?.onReady?.(null);
    },
  });
}
