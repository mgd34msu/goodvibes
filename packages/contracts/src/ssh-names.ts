/**
 * The users and hosts that `ssh` takes, so that who can sign in from a terminal can do it here too: alice@example.com for a
 * directory login, DOMAIN\alice, svc$, "John Smith". What `ssh` itself refuses is refused here as well, and so is what it
 * or a shell would read as something else than a name. Without zod, so the web app's first load stays small.
 */

function named(sign: string): string {
  switch (sign) {
    case '"': return 'a quotation mark';
    case '\'': return 'an apostrophe';
    case ' ': return 'a space';
    default: return /[\s\p{Cc}]/u.test(sign) ? 'an invisible character' : `"${sign}"`;
  }
}

/** What is wrong with a user, as a sentence. */
export function sshUserProblem(user: string): string | undefined {
  if (!user) return 'The user is missing.';
  if (/^[-~#]/.test(user)) return `The user can't begin with "${user.charAt(0)}".`;
  const sign = /[\p{Cc}'"`;&<>|(){}*?[\]]/u.exec(user)?.[0];
  if (sign !== undefined) return `The user can't have ${named(sign)} in it.`;
  if (/\s-/.test(user)) return 'The user can\'t have a "-" after a space.';
  if (user.endsWith('\\')) return 'The user can\'t end with "\\".';
  // $HOME and $1 are something else for a shell. Behind the $ of a service account only its domain can stand.
  return /\$[^@]/.test(user) ? 'The user can only have a "$" at its end.' : undefined;
}

/** What is wrong with a host, which can also be one of the names in the settings of `ssh`. */
export function sshHostProblem(host: string): string | undefined {
  if (!host) return 'The address is missing.';
  if (host.startsWith('-')) return 'The address can\'t begin with "-".';
  const sign = /[\s\p{Cc}'"`$\\;&<>|(){},@]/u.exec(host)?.[0];
  return sign === undefined ? undefined : `The address can't have ${named(sign)} in it.`;
}

/** An IP address as `ssh` writes it, with the network card that leads there where one is given, as in fe80::1%eth0. */
export function ipAddressOf(host: string): string | undefined {
  const [, address = '', card = ''] = /^([\da-f.:]+)(%[^\s%:@/#?*!^[\]]+)?$/i.exec(host) ?? [];
  const isV6 = address.includes(':');
  if (!isV6 && (card || !/^\d[\d.]*$/.test(address))) return undefined;
  const url = `http://${isV6 ? `[${address}]` : address}/`;
  return URL.canParse(url) ? `${new URL(url).hostname.replace(/^\[|\]$/g, '')}${card}` : undefined;
}

/** What is wrong with a host that is given by its address alone. In the file of known hosts, a * stands for all of them. */
export function sshAddressProblem(host: string): string | undefined {
  if (ipAddressOf(host) !== undefined || !/[%:@/#?*!^[\]]/.test(host)) return sshHostProblem(host);
  return `"${host}" is not an address. An address is a name such as build.example.com, or an IP address such as 192.0.2.7 or 2001:db8::7, without a user or a port.`;
}
