/**
 * The mails that are waited for, as the other machines of the group have them too. Each machine looks for them among
 * what it fetches itself, so that one of them is still noticed while the others are off.
 */
import type { SharedList } from '@goodvibes/contracts';
import { z } from 'zod';
import type { EmailExpectation } from './inbound-supervisor.ts';
import type { EmailService } from './service.ts';

const SharedAwaitedMailSchema = z.object({
  label: z.string(),
  fromPattern: z.string().optional(),
  subjectPattern: z.string().optional(),
  expiresAt: z.number(),
  createdAt: z.number(),
  /** It has arrived, on whichever machine. */
  matchedAt: z.number().optional(),
});

/** Which mail it was goes by another id on each machine. */
const asShared = ({ id: _, matchedEmailId: __, ...awaited }: EmailExpectation): z.infer<typeof SharedAwaitedMailSchema> => awaited;

export function sharedAwaitedMails(service: () => EmailService): SharedList {
  const all = (): ReadonlyMap<string, unknown> => (
    new Map(service().supervisor.listExpectations(true).map((awaited) => [awaited.id, asShared(awaited)]))
  );
  return {
    name: 'awaited-mails',
    all,
    get: (id) => all().get(id),
    put: (id, value) => {
      service().supervisor.putExpectation({ id, ...SharedAwaitedMailSchema.parse(value) });
      return 'put';
    },
    remove: (id) => { service().supervisor.removeExpectation(id); },
    // What came in here before this machine knew that it is waited for
    onPut: (ids) => service().lookForAwaited(ids),
  };
}
