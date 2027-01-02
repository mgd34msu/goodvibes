import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { defineModule, ledSoOnly, sayMorePages, unrefTimer, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactValue } from '@goodvibes/redaction';
import { registerBoardTools } from './board-tools.ts';
import { KanbanBoardStore, registerKanbanRpcs } from './kanban.ts';
import { evidenceCitationBattery } from './batteries.ts';
import { pickUpAttempts } from './attempt-resume.ts';
import { earlierFailures, readAttempt } from './earlier-failures.ts';
import { ContractEngine } from './engine.ts';
import { judgeWork, type JudgedWork, type UseOfVerdict, type Verdict } from './judge.ts';
import { deliverableOf } from './judge-input.ts';
import { createAcceptancePolicySnapshot, excerptCitedLines, MAX_PROOF_PATHS } from './evidence.ts';
import { attemptWorkFolder } from './git-helpers.ts';
import { doItYourself, noAnswerFrom, withoutModel, type NoAnswer } from './missing-verdict.ts';
import {
  buildHostExportRedactionContext,
  isFixRoundBudgetExhausted,
  LAUNCHING_ATTEMPT,
  sanitizeAttemptsForPeer,
  sanitizeContractDetailForPeer,
  type ContractAttemptSessions,
  type ContractRunLauncherFn,
  type ContractWorktreeInfo,
  type ContractWorktreeProvisioner,
  type WorkContractRecord,
} from './types.ts';
import {
  assertNotOver,
  ATTEMPT_CHANGED_WHILE_JUDGED,
  CANCELLED,
  CHANGED_WHILE_JUDGED,
  CHAT_OF_OTHER_PROJECT,
  COMPLETED,
  noRoundLeft,
  noSuchContract,
  NOTHING_SAID_YET,
  PROJECT_GONE,
  SWITCHED_OFF,
} from './contract-messages.ts';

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
    /** Without a port: why the decision model that is set can't be asked, one of `JUDGMENT_FAILURE_REASONS`. Undefined when none is set. */
    readonly whyModelFails?: (() => string | undefined) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
    readonly exposure?: ExposureTracker | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly declaredSecrets?: (() => readonly string[]) | undefined;
    readonly onReady?: ((engine: ContractEngine | null) => void) | undefined;
    /** A card on the board of this project changed. */
    readonly onBoardChanged?: ((projectId: string) => void) | undefined;
    readonly onBoardReady?: ((board: KanbanBoardStore | null) => void) | undefined;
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
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Durable goal contracts, acceptance by their criteria with stakes, several attempts at once, citation verification, amendments, and CAS Kanban triage',
      capabilities: [
        'contracts.create', 'contracts.list', 'contracts.detail', 'contracts.attempts.list', 'contracts.updateStatus', 'contracts.run', 'contracts.amend', 'contracts.delete',
        'contracts.tasks.add', 'contracts.tasks.update', 'contracts.tasks.delete', 'contracts.attempts.pickWinner', 'contracts.judgeDeliverable',
        'kanban.cards.list', 'kanban.cards.create', 'kanban.cards.move', 'kanban.cards.edit', 'kanban.cards.delete',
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
      disposeController?.abort(new Error(SWITCHED_OFF));
      const activeDisposeController = new AbortController();
      disposeController = activeDisposeController;
      const activeEngine = getEngine();
      const assertActive = (): ContractEngine => {
        if (disposed || gen !== generation) {
          throw new Error(SWITCHED_OFF);
        }
        return activeEngine;
      };
      const noModel = (): NoAnswer => withoutModel(options?.whyModelFails?.());
      /** What the decision model failed with. A contract is not judged any more once the contracts are switched off. */
      const noAnswer = (error: unknown): NoAnswer => {
        assertActive();
        return noAnswerFrom(error);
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
          controller.abort(activeDisposeController.signal.reason);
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
          ? setTimeout(() => controller.abort(new DOMException(timeoutMessage, 'TimeoutError')), otherwiseMs)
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
      /** Has the decision model judge some work, or says why it gives no verdict. */
      const judge = async (work: JudgedWork): Promise<Verdict | NoAnswer> => {
        const port = options?.judgmentPort?.();
        if (!port) return noModel();
        const { controller, cleanup } = createLinkedController(port, 15_000, 'Deliverable judge timed out');
        try {
          return await judgeWork(port, work, controller.signal);
        } catch (error) {
          assertActive();
          throw error;
        } finally {
          cleanup();
        }
      };
      activeEngine.judge = judge;
      options?.onReady?.(activeEngine);
      if (options?.attemptSessions) {
        void pickUpAttempts(activeEngine, options.attemptSessions, () => !disposed && gen === generation).catch(() => {});
      }
      const getActiveBoard = (): KanbanBoardStore => { assertActive(); return getBoard(); };
      options?.onBoardReady?.(getActiveBoard());
      registerBoardTools(ctx, {
        getBoard: getActiveBoard,
        isNonOwnerSession: options?.isNonOwnerSession,
        getSessionProjectId: options?.getSessionProjectId,
        exposure: options?.exposure,
        taintLedger: options?.taintLedger,
      });
      registerKanbanRpcs(ctx, {
        getBoard: getActiveBoard,
        isPeer,
        isAdmin: options?.isAdminCaller,
        shouldStripHostPaths: shouldStripPaths,
        judgmentPort: options?.judgmentPort,
        withoutModel: noModel,
        signal: activeDisposeController.signal,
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
          if (!d) throw noSuchContract();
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
          return {
            updated: p.status === 'cancelled'
              ? await eng.cancel(p.contractId, 'Stopped, because the contract was cancelled.')
              : eng.updateStatus(p.contractId, p.status),
          };
        },
      });
      ctx.registerRpc({
        method: 'contracts.delete',
        riskClass: 'write',
        description: 'Delete a work contract with its tasks, attempts and checks. Attempts at work are stopped first, and their chats stay',
        inputSchema: z.object({ contractId: z.string().min(1) }),
        handler: async (p) => ({ deleted: await assertActive().deleteContract(p.contractId) }),
      });
      ctx.registerRpc({
        method: 'contracts.amend',
        riskClass: 'write',
        description: 'Change a contract: its title, its goal and its criteria (add/reword/drop). Criteria that stay the same keep their readings, and it gets new rounds',
        inputSchema: z.object({
          contractId: z.string().min(1),
          instruction: z.string().trim().min(1),
          title: z.string().trim().min(1).optional(),
          goal: z.string().trim().min(1).optional(),
          add: z.array(z.string()).optional(),
          dropIds: z.array(z.string()).optional(),
          reword: z.record(z.string()).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
        }),
        handler: async (p) => assertActive().amendContract(p),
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
            if (!contract) throw noSuchContract();
            const sessProjectId = options.getSessionProjectId(p.sessionId)?.trim();
            if (!sessProjectId || sessProjectId !== contract.projectId) throw new Error(CHAT_OF_OTHER_PROJECT);
          }
          return eng.addTask(p);
        },
      });
      ctx.registerRpc({
        method: 'contracts.tasks.update',
        riskClass: 'write',
        description: 'Change a task of a contract: its title, the tasks it comes after, its status and the evidence for it',
        inputSchema: z.object({
          taskId: z.string().min(1),
          title: z.string().trim().min(1).optional(),
          dependsOn: z.array(z.string()).optional(),
          status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']).optional(),
          evidence: z.string().optional(),
        }),
        handler: async (p) => ({ updated: assertActive().updateTask(p) }),
      });
      ctx.registerRpc({
        method: 'contracts.tasks.delete',
        riskClass: 'write',
        description: 'Delete a task of a contract. The tasks after it no longer wait for it',
        inputSchema: z.object({ taskId: z.string().min(1) }),
        handler: async (p) => ({ deleted: assertActive().deleteTask(p.taskId) }),
      });
      ctx.registerRpc({
        method: 'contracts.attempts.pickWinner',
        riskClass: 'write',
        description: 'Take an attempt: merge its worktree if it has one, complete the contract, stop its other attempts, and remove the worktrees of all of them with their branches. A worktree stays when it has files that are in no commit or another session is at work in it',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptId: z.string().min(1),
          decisionId: z.string().optional(),
          projectPath: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          const taken = await assertActive().pickWinnerWithMerge(p.contractId, p.attemptId, { decisionId: p.decisionId, projectPath: p.projectPath });
          return shouldStripPaths() ? redactValue(taken, 'export', buildHostExportRedactionContext()) : taken;
        },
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
          if (!detail) throw noSuchContract();
          const { contract } = detail;
          assertNotOver(contract.status);
          if (isFixRoundBudgetExhausted(contract.status, contract.fixRounds, contract.maxFixRounds)) {
            throw new Error(noRoundLeft(contract.fixRounds, contract.maxFixRounds));
          }
          if (!options?.launchAttempt) throw new Error('Attempts can\'t be started here.');
          const projectPath = eng.resolveAuthoritativeProjectPath(contract.projectId, p.projectPath);
          if (options.resolveProjectPath && !projectPath) throw new Error(PROJECT_GONE);
          const worktreeProvisioningAllowed = !isPeer() && (
            options.allowWorktreeProvisioning
              ? options.allowWorktreeProvisioning()
              : true
          );
          if (projectPath && worktreeProvisioningAllowed) {
            const needed = await options.worktreeProvisioner?.whatIsNeeded?.(projectPath);
            if (needed !== undefined) throw new Error(needed);
            if (disposed || gen !== generation) throw new Error(SWITCHED_OFF);
            assertNotOver(eng.getContract(p.contractId)?.status);
          }
          eng.updateStatus(p.contractId, 'running');
          const criteriaBlock = contract.criteria.length > 0
            ? `\nAcceptance criteria:\n${contract.criteria.map((c) => `- ${c}`).join('\n')}`
            : '';
          const tasksBlock = detail.tasks.length > 0
            ? `\nTasks:\n${detail.tasks.map(({ status, title, dependsOn }) => {
              const before = detail.tasks.filter(({ id }) => dependsOn.includes(id));
              return `- [${status}] ${title}${before.length > 0 ? ` (after ${before.map((one) => one.title).join(', ')})` : ''}`;
            }).join('\n')}`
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
          for (const wanted of p.candidates ?? [{ label: 'Attempt 1', driverId: 'native' }]) {
            if (disposed || gen !== generation) throw new Error(SWITCHED_OFF);
            assertNotOver(eng.getContract(p.contractId)?.status);
            // One that is called like an earlier one, also of a run begun meanwhile, gets the next number, so that they can be told apart.
            const taken = new Set(eng.getContractDetail(p.contractId)?.attempts.map(({ label }) => label));
            let { label } = wanted;
            for (let n = taken.size + 1; taken.has(label); n += 1) label = `${wanted.label.replace(/ \d+$/, '')} ${n}`;
            const cand = { ...wanted, label };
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
                  throw new Error(SWITCHED_OFF);
                }
                assertNotOver(eng.getContract(p.contractId)?.status);
                const updatedWt = eng.updateAttempt(preAttempt.id, {
                  worktreePath: provisionedWorktree.worktreePath,
                  projectFolder: provisionedWorktree.projectFolder,
                  branchName: provisionedWorktree.branchName,
                });
                if (!updatedWt) assertNotOver(eng.getContract(p.contractId)?.status);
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
              if (disposed || gen !== generation) throw new Error(SWITCHED_OFF);
              const bound = eng.bindAttemptSession(preAttempt.id, spawned.sessionId, NOTHING_SAID_YET);
              if (!bound) assertNotOver(eng.getContract(p.contractId)?.status);
              await eng.flushPendingPostTurn(spawned.sessionId);
              if (disposed || gen !== generation) throw new Error(SWITCHED_OFF);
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
                  because: 'the attempt could not be started',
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
        method: 'contracts.judgeDeliverable',
        riskClass: 'write',
        description: 'Have the decision model check all that an attempt said at the end against the criteria of its contract',
        inputSchema: z.object({ contractId: z.string().min(1), attemptId: z.string().min(1) }),
        handler: async ({ contractId, attemptId }) => {
          const eng = assertActive();
          const contract = eng.getContract(contractId);
          if (!contract) throw noSuchContract();
          assertNotOver(contract.status);
          const attempt = eng.getAttempt(attemptId);
          if (attempt?.contractId !== contractId) throw new Error(`Contract attempt not found: ${attemptId}`);
          const { criteria, stakes } = contract;
          if (criteria.length === 0) throw new Error('This contract has no criteria to judge by.');
          const deliverable = deliverableOf(attempt);
          const policy = createAcceptancePolicySnapshot(stakes);
          const verdict = await judge({ criteria, stakes, deliverable });
          if ('why' in verdict) {
            return {
              evaluatedBy: 'classic', stakes, policy, satisfied: false, reason: doItYourself(verdict, 'look at this one yourself'),
              ...(verdict.modelFailed ? { modelFailed: true } : {}),
            };
          }
          assertActive();
          const now = eng.getContract(contractId);
          const attemptNow = eng.getAttempt(attemptId);
          /** What is judged went on meanwhile, so this verdict is none about it. */
          const discard = (use: UseOfVerdict, why: Error): never => {
            verdict.note(use);
            throw why;
          };
          if (!now) return discard('cancelled', noSuchContract());
          if (now.status === 'cancelled') return discard('cancelled', new Error(CANCELLED));
          if (now.status === 'completed') return discard('completed', new Error(COMPLETED));
          if (JSON.stringify(now.criteria) !== JSON.stringify(criteria) || now.stakes !== stakes) {
            return discard('stale-amended', new Error(CHANGED_WHILE_JUDGED));
          }
          if (!attemptNow || JSON.stringify(deliverableOf(attemptNow)) !== JSON.stringify(deliverable)) {
            return discard('stale-attempt', new Error(ATTEMPT_CHANGED_WHILE_JUDGED));
          }
          const { checkResult, decisionIds, readings, leftOut } = verdict;
          eng.keepAskedVerdict(now, attemptId, verdict, deliverable);
          return {
            evaluatedBy: 'system-one', stakes, policy, satisfied: checkResult === 'pass', checkResult, decisionIds, readings, attemptId,
            ...(leftOut > 0 ? { leftOut } : {}),
          };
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
            return { output: ledSoOnly('see the work contracts of its project, and it has no project'), isError: true };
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
          'Change a work contract: its title, its goal, or its acceptance criteria (add, reword or drop them). It gets new rounds, so one that has used up its rounds can run again. When the criteria change, attempts that have ended are checked again by them. contract_list shows the ids of the contracts and of their criteria.',
        riskClass: 'write',
        inputSchema: z.object({
          contractId: z.string().trim().min(1),
          instruction: z.string().trim().min(1).describe('Why the contract is changed'),
          title: z.string().trim().min(1).optional(),
          goal: z.string().trim().min(1).optional(),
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
            return { output: ledSoOnly('see the work contracts of its project, not change them'), isError: true };
          }
          const change = input as Parameters<ContractEngine['amendContract']>[0];
          const known = new Set(eng.getContract(change.contractId)?.structuredCriteria.map(({ id }) => id));
          const unknown = [...Object.keys(change.reword ?? {}), ...(change.dropIds ?? [])].filter((id) => !known.has(id));
          if (unknown.length > 0) {
            return { output: `Contract "${change.contractId}" has no criterion ${unknown.join(', ')}. Its criteria: ${[...known].join(', ') || 'none'}.`, isError: true };
          }
          const { notes } = eng.amendContract(change);
          const contract = eng.shownContract(change.contractId)!;
          return {
            output: [
              notes.length > 0 ? notes.join('\n') : 'It stayed as it was.',
              `It has ${contract.maxFixRounds} new rounds. Status: ${contract.status}.`,
            ].join('\n'),
            detail: contract.title,
          };
        },
      });
      ctx.registerTool?.({
        name: 'contract_verify_citations',
        description: 'Check a claim against the lines of the text it cites.',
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
          const notChecked = ({ why, modelFailed }: NoAnswer) => ({
            output: `${why} The claim was not checked. The lines it cites:\n${excerpt}`, detail: 'classic', ...(modelFailed ? { isError: true } : {}),
          });
          const port = options?.judgmentPort?.();
          if (!port) return notChecked(noModel());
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
            ).catch(noAnswer);
            if ('why' in run) return notChecked(run);
            if (disposed || gen !== generation) throw new Error(SWITCHED_OFF);
            const supported = run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'yes';
            const decisivelyUnsupported =
              run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'no';
            const status = supported ? 'supported' : decisivelyUnsupported ? 'unsupported' : 'needs-review';
            const label = supported ? 'SUPPORTED' : decisivelyUnsupported ? 'UNSUPPORTED' : 'NEEDS REVIEW';
            run.recordAction(`citation:${status}`);
            return {
              output: `Citation ${label} (${run.readings.supported.probability.toFixed(2)}).${status === 'needs-review' ? ` The lines it cites:\n${excerpt}` : ''}`,
              detail: status,
            };
          } finally {
            cleanup();
          }
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      disposeController?.abort(new Error(SWITCHED_OFF));
      disposeController = null;
      engine?.dispose();
      engine = null;
      kanbanBoard = null;
      options?.onReady?.(null);
      options?.onBoardReady?.(null);
    },
  });
}
