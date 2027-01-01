/** The address of a service to open in a browser: passkeys work at localhost, but at no address like 127.0.0.1. */
export function webUiUrl(daemonUrl: string): string {
  return daemonUrl.replace(/\/$/, '').replace(/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?=[:/]|$)/, 'http://localhost');
}
