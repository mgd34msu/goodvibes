/**
 * What a look or an agent of the assistant asks the user stands on a card on all of their machines that are on, and any of
 * them takes the answer. The card stays with the machine that asks: the others only show it, and pass the answer on to it.
 * What the assistant asks in its own chat goes to the other machines with the chat.
 */
import { ApprovalRecordSchema, ASSISTANT_CHAT_ID, OneUseSecretPromptRecordSchema, RefusedError, type AskingMachine, type RpcCall, type RpcOutcome } from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import { answeredCard } from './assistant-chat-calls.ts';
import { asDone, DoneSchema, PassedSchema, resultOf } from './assistant-machines.ts';
import { requestPrincipalStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { askWhileThere, machineName } from './mesh-request-client.ts';
import { isRestrictedDevicePrincipal } from './principal-isolation.ts';

/** A row for each machine, with all that is asked there. */
const CARDS_KIND = 'machine.asks';
const ANSWER_CALL = 'assistant.answer';
const AskedSchema = z.object({ approvals: z.array(ApprovalRecordSchema), secretPrompts: z.array(OneUseSecretPromptRecordSchema) });

const oldestFirst = <T extends { readonly createdAt: number }>(cards: readonly T[]): T[] => cards.toSorted((a, b) => a.createdAt - b.createdAt);

export class AssistantCards {
  private svc: ClusterService | undefined;
  private readonly stops: (() => void)[] = [];
  /** What the apps were told last, as text. */
  private told: string | undefined;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'assistantMachines' | 'sink' | 'live'>,
    private readonly invoke: (method: string, params: unknown) => Promise<RpcOutcome>,
  ) {}

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.svc = svc ?? undefined;
    if (!svc) {
      if (this.told !== undefined && !this.daemon.live.daemonStopped) this.show();
      return;
    }
    const show = (): void => this.show();
    // What that machine asked before it was off may be answered by now.
    const hear = (nodeId: string): void => { void svc.copies.untilHeard('group', nodeId).then(() => { if (this.svc === svc) this.show(); }); };
    const members = (): void => {
      this.note();
      this.show();
    };
    svc.onMembers.add(members);
    this.stops.push(
      () => { svc.onMembers.delete(members); },
      svc.known.onMet(hear),
      svc.known.onWays(show),
      // One of them has fallen silent, or answers again.
      this.daemon.assistantMachines.onMove(show),
      svc.rows.onTaken(CARDS_KIND, show),
      svc.calls.handle(ANSWER_CALL, (raw) => this.answerHere(PassedSchema.parse(raw))),
      this.daemon.sink.subscribe(({ event }) => {
        switch (event.type) {
          case 'approval.requested':
          case 'approval.resolved':
            if (this.isItsCard(event.approval.sessionId)) this.note();
            return;
          case 'secret_prompt.requested':
            if (this.isItsCard(event.prompt.sessionId)) this.note();
            return;
          case 'secret_prompt.resolved':
          case 'session.deleted':
            if (event.sessionId !== ASSISTANT_CHAT_ID) this.note();
        }
      }),
    );
    members();
    for (const nodeId of svc.otherMemberIds()) hear(nodeId);
  }

  /** A look of the assistant or an agent of it asks in this session. */
  private isItsCard(sessionId: string): boolean {
    return sessionId !== ASSISTANT_CHAT_ID && this.daemon.live.assistantHandoff?.whoAsks(sessionId) !== undefined;
  }

  /** Has the others know what is asked here now. */
  note(): void {
    const { svc, daemon: { sink, live } } = this;
    if (!svc?.group.isInGroup() || sink.isClosed()) return;
    const { nodeId } = svc.group;
    const elsewhere = (sessionId: string): AskingMachine => {
      const chat = sink.getSession(sessionId)?.title;
      const agentId = live.assistantHandoff?.agentElsewhere(sessionId);
      return { nodeId, name: machineName(svc, nodeId), ...(chat === undefined ? {} : { chat }), ...(agentId === undefined ? {} : { agentId }) };
    };
    const approvals = sink.listApprovals(true).filter(({ sessionId }) => this.isItsCard(sessionId))
      .map((card) => ({ ...card, elsewhere: elsewhere(card.sessionId) }));
    const secretPrompts = sink.listSecretPrompts().filter(({ sessionId }) => this.isItsCard(sessionId))
      .map((card) => ({ ...card, userSessionId: ASSISTANT_CHAT_ID, elsewhere: elsewhere(card.sessionId) }));
    if (approvals.length + secretPrompts.length > 0 || svc.rows.get(CARDS_KIND, nodeId)) svc.rows.put(CARDS_KIND, nodeId, { approvals, secretPrompts });
  }

  /** Whether this still waits on another machine, as far as is known here. That one may be off. */
  isAskedElsewhere(id: string): boolean {
    return this.svc?.rows.list(CARDS_KIND).some(({ value }) => {
      const asked = AskedSchema.safeParse(value).data;
      return asked !== undefined && [...asked.approvals, ...asked.secretPrompts].some((card) => card.id === id);
    }) === true;
  }

  private show(): void {
    if (this.daemon.sink.isClosed()) return;
    this.tellApps();
    this.daemon.live.assistantWork?.noteElsewhere();
  }

  /** Shows what is asked on the machines that are on. */
  private tellApps(): void {
    const { svc, daemon: { sink } } = this;
    const asked = svc ? svc.rows.list(CARDS_KIND).flatMap(({ id, value }) => {
      const way = id !== svc.group.nodeId && svc.known.isAnswering(id) ? svc.known.wayTo(id) : undefined;
      if (way === undefined || (way === id && !svc.copies.isHeard('group', id))) return [];
      return AskedSchema.safeParse(value).data ?? [];
    }) : [];
    const now = {
      approvals: oldestFirst(asked.flatMap(({ approvals }) => approvals)),
      secretPrompts: oldestFirst(asked.flatMap(({ secretPrompts }) => secretPrompts)),
    };
    // An app that was open before GoodVibes was started here may still show some, so all are told once.
    const text = JSON.stringify(now);
    if (text === this.told || (this.told === undefined && !svc?.group.isInGroup())) return;
    this.told = text;
    sink.commit([{ event: { type: 'approvals.elsewhere', ...now } }]);
  }

  /** What the machine says that asks this, once it has the answer. Undefined when it isn't asked on another one. */
  answer(method: string, params: unknown, call: RpcCall): Promise<unknown> | undefined {
    const { svc } = this;
    const id = answeredCard(method, params);
    if (!svc || id === undefined || isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())) return undefined;
    const { approvals, secretPrompts } = this.daemon.sink.listAskedElsewhere();
    const on = [...approvals, ...secretPrompts].find((card) => card.id === id)?.elsewhere;
    // Only a call whose signal somebody has asked for says that it can be stopped.
    return on && this.passOn(svc, on, { method, params }, call.signal);
  }

  private async passOn(svc: ClusterService, on: AskingMachine, call: z.infer<typeof PassedSchema>, signal: AbortSignal | undefined): Promise<unknown> {
    let done: unknown;
    try {
      done = await askWhileThere(svc, this.daemon.assistantMachines, on.nodeId, ANSWER_CALL, call, signal);
    } catch (err) {
      if (!(err instanceof RefusedError) || err.code !== 'LINK_LOST') throw err;
      throw new Error(`The link to ${on.name} was lost, so it isn't clear whether your answer got there. If it didn't, the question comes back once that computer can be reached.`);
    }
    return resultOf(DoneSchema.parse(done));
  }

  private async answerHere({ method, params }: z.infer<typeof PassedSchema>): Promise<z.infer<typeof DoneSchema>> {
    const { sink } = this.daemon;
    const id = answeredCard(method, params);
    const card = id === undefined ? undefined : sink.getApproval(id) ?? sink.listSecretPrompts().find((prompt) => prompt.id === id);
    if (id === undefined || (card && !this.isItsCard(card.sessionId))) throw new Error(`"${method}" doesn't answer anything the assistant asks here`);
    return asDone(await this.invoke(method, params));
  }
}
