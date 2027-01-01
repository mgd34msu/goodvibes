/** The rows that sign GoodVibes in to a mailbox or calendar at Google or Microsoft. */
import { tokenFieldsFor, type AccountTokens } from '@goodvibes/client-runtime';
import type { PagesScreen, Row } from './pages.ts';

export function tokenRows<Page>(
  screen: PagesScreen<Page>, provider: string, tokens: AccountTokens, change: (tokens: AccountTokens) => void,
): ReadonlyArray<Row<unknown>> {
  return tokenFieldsFor(provider).map(({ part, name, help, isSecret }) => screen.field(
    { id: part, label: name, value: tokens[part], help, whenEmpty: help, isSecret },
    (text) => change({ ...tokens, [part]: text }),
  ));
}
