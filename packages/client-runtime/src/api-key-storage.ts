/** What is saved with a key in one step: the address of the server it is for, and what else that service asks for. */
import { deletedKeyNote, typedSecret, type DeletedKey } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';
import { filledIn, type AccessField } from './sign-in-fields.ts';
import { speechServiceNeeds } from './speech-services.ts';
import { storeKeys } from './credential-form-save.ts';

const ownServer = (service: string, key: string, example: string): AccessField => ({
  key, label: 'Address of your own server', help: `Only for ${service} on a server of your own, such as ${example}.`,
});

const GITHUB = ownServer('GitHub', 'GITHUB_API_BASE', 'https://github.example.com');

const COMPANY: Readonly<Record<string, readonly AccessField[]>> = {
  GITHUB_TOKEN: [GITHUB],
  GH_TOKEN: [GITHUB],
  GITLAB_TOKEN: [ownServer('GitLab', 'GITLAB_API_BASE', 'https://gitlab.example.com')],
  FORGEJO_TOKEN: [{ key: 'FORGEJO_API_BASE', label: 'Address of the server', help: 'Such as https://codeberg.org.' }],
  BITBUCKET_TOKEN: [ownServer('Bitbucket', 'BITBUCKET_API_BASE', 'https://bitbucket.example.com')],
  AZURE_DEVOPS_PAT: [ownServer('Azure DevOps', 'AZURE_DEVOPS_API_BASE', 'https://devops.example.com')],
  JIRA_API_TOKEN: [
    { key: 'JIRA_BASE_URL', label: 'Address of your Jira', help: 'Such as https://your-team.atlassian.net.' },
    { key: 'JIRA_EMAIL', label: 'Your email address there', help: 'Leave it empty for a Jira on a server of your own.' },
  ],
  NTFY_ACCESS_TOKEN: [{ key: 'NTFY_SERVER_URL', label: 'Server that wants it', help: 'Such as https://ntfy.sh. Without one, all your topics use the token.' }],
  AZURE_SPEECH_KEY: speechServiceNeeds('azure').filter(({ key }) => key !== 'AZURE_SPEECH_KEY'),
};

export const companyOf = (key: string): readonly AccessField[] => (Object.hasOwn(COMPANY, key) ? COMPANY[key]! : []);

/** What is said of a key that is stored under its name, wherever that is done. */
export const SAVED_KEYS_WORDS = {
  title: 'Keys and Passwords',
  about: "GoodVibes keeps it encrypted and doesn't show it again.",
  nameHelp: 'For example OPENAI_API_KEY or GITHUB_TOKEN',
  valueLabel: 'Key or password',
  isEmpty: 'Nothing is stored yet.',
  deleteAbout: "What needs it stops working. It can't be brought back.",
} as const;

/**
 * Stores a key under its name, with what was typed in the fields of `companyOf`. What was left empty there stays as it is.
 * The answer is what to say of it.
 */
export async function storeNamedKey(call: ProgramRpcCall, name: string, text: string, beside: Readonly<Record<string, string>>): Promise<string> {
  const key = name.trim();
  const others = filledIn(Object.fromEntries(companyOf(key).map((field) => [field.key, beside[field.key] ?? ''])));
  const note = await storeKeys(call, { ...others, [key]: typedSecret(text) });
  const alsoStored = Object.keys(others);
  return [alsoStored.length > 0 ? `${[key, ...alsoStored].join(' and ')} are stored.` : `${key} is stored.`, note].filter(Boolean).join(' ');
}

/** Deletes a stored key. The answer is what to say of it. */
export async function deleteNamedKey(call: ProgramRpcCall, key: string): Promise<string> {
  return deletedKeyNote(key, await call('secrets.delete', { key }) as DeletedKey) ?? `${key} is deleted.`;
}
