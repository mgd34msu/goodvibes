/** The connected mailboxes as the other machines of the group have them too. Their sign-ins go there with the other keys. */
import { entryOfKey, isThisComputer, type SharedList } from '@goodvibes/contracts';
import { z } from 'zod';
import type { EmailAccountRecord } from './accounts.ts';
import type { EmailService } from './service.ts';

const SharedMailboxSchema = z.object({
  label: z.string(),
  provider: z.enum(['imap-smtp', 'gmail-oauth', 'msgraph-oauth']),
  emailAddress: z.string(),
  imapHost: z.string().optional(),
  imapPort: z.number().optional(),
  smtpHost: z.string().optional(),
  smtpPort: z.number().optional(),
  tokenEndpoint: z.string().optional(),
  tenantId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  hasKey: z.boolean(),
});

/** A mail server that runs on this computer is not on the others. */
const isOnlyHere = ({ imapHost, smtpHost }: EmailAccountRecord): boolean => [imapHost, smtpHost].some((host) => host !== undefined && isThisComputer(host));

export function sharedMailboxes(service: () => EmailService, onPut: (ids: readonly string[]) => void): SharedList {
  const asShared = ({ id, ...account }: EmailAccountRecord): z.infer<typeof SharedMailboxSchema> => ({ ...account, hasKey: service().accounts.hasSignIn(id) });
  return {
    name: 'mailboxes',
    all: () => new Map(service().accounts.listAccounts().filter((account) => !isOnlyHere(account)).map((account) => [account.id, asShared(account)])),
    get: (id) => {
      const account = service().accounts.getAccount(id);
      return account && !isOnlyHere(account) ? asShared(account) : undefined;
    },
    put: (id, value) => {
      const { hasKey, createdAt, updatedAt, ...account } = SharedMailboxSchema.parse(value);
      const { accounts } = service();
      const connected = accounts.accountOf(account);
      if (connected && connected.id !== id) return 'declined';
      if (hasKey &&!accounts.hasSignIn(id)) return 'later';
      accounts.registerAccount({ ...account, id, times: { createdAt, updatedAt } });
      return 'put';
    },
    remove: (id) => { service().removeAccount(id); },
    isOnlyHere: (id) => {
      const account = service().accounts.getAccount(id);
      return account !== null && isOnlyHere(account);
    },
    ofKey: entryOfKey('email.account.', (id) => service().accounts.getAccount(id) !== null),
    onPut,
  };
}
