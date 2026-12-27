/** What is saved with a key in one step: the address of the server it is for, and what else that service asks for. */
import { speechServiceNeeds, type AccessField } from '@goodvibes/client-runtime';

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
