/** Several of the user's machines may watch the same branch: they settle here which one repairs a CI failure. */
import { z } from 'zod';
import type { CiBranch, CiFailure } from '@goodvibes/mod-ci-watch';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DaemonContext } from './daemon-context.ts';
import { MeshAsker, type MeshEnvelope } from './mesh-request-client.ts';

const ASK_KIND = 'ci.ask';
const TAKEN_KIND = 'ci.taken';
const STOPPED_KIND = 'ci.stopped';

const RunsSchema = z.array(z.string().max(4_096)).max(500);
const CiBranchSchema = z.object({
  forge: z.enum(['github', 'gitlab', 'forgejo']),
  repo: z.string().min(1).max(600),
  ref: z.string().min(1).max(600),
});
const CiFailureSchema = CiBranchSchema.extend({ runs: RunsSchema });
/** What the machine that repairs a failure gets to know of it. */
export const CiRepairSchema = CiFailureSchema.extend({ summary: z.string() });
export type CiRepair = CiFailure & { readonly summary: string };

const AskSchema = CiFailureSchema.extend({
  askId: z.string().min(1).max(64),
  /** Without that the machine only tells the user of the failure. */
  mayRepair: z.boolean(),
  /** The machine has repaired one of these runs before, which failed again. */
  isTakenThere: z.boolean(),
});
const AnswerSchema = z.object({
  /** The machine that has taken the failure. */
  takenBy: z.string().min(1).max(256).optional(),
  /** Another machine comes first, or still repairs the branch. */
  isBusy: z.boolean().optional(),
});
const TakenSchema = z.object({ runs: RunsSchema });

interface Claim {
  readonly failure: CiFailure;
  readonly mayRepair: boolean;
  isLeft: boolean;
}

export class CiFailures {
  private readonly asker: MeshAsker;
  /** What this machine asks the others about at the moment. */
  private readonly claims = new Set<Claim>();

  constructor(
    private readonly live: Pick<DaemonContext['live'], 'ciWatchService'>,
    private readonly svc: ClusterService,
    /** Whether a repair of this branch is at work here, or was given away here and is at work there. */
    private readonly isRepairing: (failure: CiFailure) => boolean,
  ) {
    this.asker = new MeshAsker(svc.group, ASK_KIND, 'ci.answer');
  }

  private reachable(): string[] {
    const { group } = this.svc;
    return group.listMembers().map((m) => m.nodeId).filter((id) => id !== group.nodeId && this.svc.isPeerReachableOnMesh(id));
  }

  /** The user has stopped a repair that began here: it is no attempt on the other machines either. */
  tellStopped({ forge, repo, ref }: CiBranch): void {
    for (const id of this.reachable()) this.send(id, STOPPED_KIND, { forge, repo, ref });
  }

  /** Whether this failure falls to this machine: false when another one has taken it. */
  async take(seen: CiFailure, mayRepair: boolean, lookUp: () => Promise<CiFailure>): Promise<boolean> {
    const known = this.live.ciWatchService?.knownFailures;
    const { group } = this.svc;
    const nodeIds = this.reachable();
    // Without the address of a run the other machines can't tell which failure is meant.
    const failure = nodeIds.length > 0 && seen.runs.length === 0 ? await lookUp().catch(() => seen) : seen;
    if (this.takenByAnother(failure, group.nodeId) !== undefined) return false;
    const about = { ...failure, mayRepair, isTakenThere: known?.find(failure.runs).isTakenHere === true };
    const claim: Claim = { failure, mayRepair, isLeft: false };
    this.claims.add(claim);
    try {
      const answers = await Promise.all(nodeIds.map(async (id) => AnswerSchema.safeParse(await this.asker.ask(id, about)).data));
      const takenBy = answers.find((answer) => answer?.takenBy !== undefined)?.takenBy;
      if (takenBy !== undefined) known?.noteTakenBy(failure.runs, takenBy);
      if (claim.isLeft || takenBy !== undefined || answers.some((answer) => answer?.isBusy)) return false;
      if (mayRepair) known?.noteTakenHere(failure.runs);
      else known?.noteTold(failure.runs);
      if (mayRepair) for (const id of nodeIds) this.send(id, TAKEN_KIND, { runs: failure.runs });
      return true;
    } finally {
      this.claims.delete(claim);
    }
  }

  receive(env: MeshEnvelope): void {
    this.asker.receive(env);
    if (env.kind === TAKEN_KIND) {
      const taken = TakenSchema.safeParse(env.payload).data;
      if (taken) this.live.ciWatchService?.knownFailures.noteTakenBy(taken.runs, env.senderId);
      return;
    }
    if (env.kind === STOPPED_KIND) {
      const branch = CiBranchSchema.safeParse(env.payload).data;
      if (branch) this.live.ciWatchService?.repairStoppedElsewhere(branch);
      return;
    }
    const ask = env.kind === ASK_KIND ? AskSchema.safeParse(env.payload).data : undefined;
    if (ask) this.asker.answer(env.senderId, ask.askId, this.answerTo(env.senderId, ask));
  }

  lost(nodeId: string): void {
    this.asker.lost(nodeId);
  }

  dispose(): void {
    this.asker.dispose();
  }

  /** Empty when the failure is left to the machine that asks. */
  private answerTo(nodeId: string, ask: z.infer<typeof AskSchema>): z.infer<typeof AnswerSchema> {
    const me = this.svc.group.nodeId;
    const { isTakenHere = false, isTold = false } = this.live.ciWatchService?.knownFailures.find(ask.runs) ?? {};
    // Both have repaired it before, each while it could not reach the other.
    if (isTakenHere && !(ask.isTakenThere && nodeId < me)) return { takenBy: me };
    const takenBy = this.takenByAnother(ask, nodeId);
    if (takenBy !== undefined) return { takenBy };
    if (this.isRepairing(ask) || (isTold && !ask.mayRepair)) return { isBusy: true };
    const claims = [...this.claims].filter((claim) => !claim.isLeft && isSame(claim.failure, ask));
    // Both ask at the same time: one that can repair it goes first, then the one with the lower id.
    if (claims.some((claim) => (claim.mayRepair === ask.mayRepair ? me < nodeId : claim.mayRepair))) return { isBusy: true };
    for (const claim of claims) claim.isLeft = true;
    return {};
  }

  /** The machine that has taken this failure when it is not this one, and still belongs to the group. */
  private takenByAnother(failure: CiFailure, nodeId: string): string | undefined {
    const takenBy = this.live.ciWatchService?.knownFailures.find(failure.runs).takenBy.filter((id) => id !== nodeId) ?? [];
    return takenBy.length === 0 ? undefined : this.svc.group.listMembers().find((m) => takenBy.includes(m.nodeId))?.nodeId;
  }

  private send(nodeId: string, kind: string, payload: Readonly<Record<string, unknown>>): void {
    try {
      this.svc.group.sendEnvelope(kind, payload, nodeId);
    } catch {
      // It asks before it begins anything itself.
    }
  }
}

function isSame(a: CiFailure, b: CiFailure): boolean {
  return a.runs.some((run) => b.runs.includes(run)) || (a.forge === b.forge && a.repo === b.repo && a.ref === b.ref);
}
