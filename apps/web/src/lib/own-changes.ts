/**
 * What the person changes on a page. One press asks for the passkey once, so the page puts there what the answer says and
 * reads nothing again for it. The service tells every page that something has changed, this one too, and the page then
 * reads by itself. Where that needs the passkey, nothing is left to say about a change that is shown already.
 */
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { isPasskeyMissing } from './asking-in-turn.ts';
import type { ReadPart, WhyRead } from './readings.ts';

const PARTS = ['calendar', 'checkins', 'payments', 'purchases', 'profile', 'sshHosts', 'linkedComputers', 'passkeys', 'accessKeys'] as const;

type ChangedPart = (typeof PARTS)[number];

/** How many changes of a part the service has told this page so far. */
const TOLD: Readonly<Record<ChangedPart, (state: ClientRuntimeState) => number | undefined>> = {
  calendar: (state) => state.calendarChanges,
  checkins: (state) => state.listChanges?.checkins,
  payments: (state) => state.listChanges?.payments,
  purchases: (state) => state.purchaseChanges,
  profile: (state) => state.listChanges?.owner,
  sshHosts: (state) => state.listChanges?.sshHosts,
  linkedComputers: (state) => state.listChanges?.linkedComputers,
  passkeys: (state) => state.listChanges?.passkeys,
  accessKeys: (state) => state.listChanges?.accessKeys,
};

export class OwnChanges {
  /** Up to which of the changes that were told a part shows what came of them. */
  private readonly shown = new Map<ChangedPart, number>();
  private readonly underWay = new Set<Promise<unknown>>();

  constructor(private readonly client: GoodVibesClient | null) {}

  private readonly told = (part: ChangedPart): number => (this.client && TOLD[part](this.client.getState())) ?? 0;

  /**
   * Changes something the page shows. `tells` says of which parts, and how often the service tells of it, which can come
   * after the answer; 0 for an answer that holds all the part shows, with everything that was told until then.
   */
  async change<T>(ask: () => Promise<T>, tells: (answer: T) => Partial<Record<ChangedPart, number>>): Promise<T> {
    const before = new Map(PARTS.map((part) => [part, this.told(part)]));
    const work = ask();
    this.underWay.add(work);
    try {
      const answer = await work;
      const times = tells(answer);
      for (const part of PARTS) {
        const expected = times[part];
        if (expected !== undefined) this.shown.set(part, expected === 0 ? this.told(part) : Math.max(this.shown.get(part) ?? 0, before.get(part)!) + expected);
      }
      return answer;
    } finally {
      this.underWay.delete(work);
    }
  }

  /** Whether all that has changed of a part was changed here, so that the page shows it. */
  async isAllShown(part: ChangedPart): Promise<boolean> {
    await Promise.allSettled(this.underWay);
    return this.told(part) <= (this.shown.get(part) ?? 0);
  }

  /** How a part is read. When that needs the passkey, and all that has changed was changed here, it stays as it is. */
  reading(part: string, { isByPerson, isChanged }: WhyRead, work: ReadPart): ReadPart {
    const changed = PARTS.find((name) => name === part);
    if (!changed || !isChanged || isByPerson) return work;
    return async (from, isNewest) => {
      try {
        return await work(from, isNewest);
      } catch (err) {
        if (!isPasskeyMissing(err) || !(await this.isAllShown(changed))) throw err;
        return false;
      }
    };
  }
}
