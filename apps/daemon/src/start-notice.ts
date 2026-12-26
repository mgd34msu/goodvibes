import { needsLocalAddress } from './auth-principals.ts';

/** What the service writes down as `copying`, for whoever waits for it. */
export const KEEPS_COPY = 'Keeping a copy of your data before the update…';

export const IS_STARTING = 'GoodVibes is starting…';

const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');

/** Asks its own address until something else answers there. */
const page = (message: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>GoodVibes</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:20vh auto;padding:0 1em}</style></head>
<body><p role="status">${escaped(message)}</p><script>
const look = async () => {
  try {
    const answer = await fetch(location.href, { cache: 'no-store', headers: { accept: 'application/json' } });
    if (answer.status !== 503) return location.reload();
    document.querySelector('p').textContent = (await answer.json()).message;
  } catch {}
  setTimeout(look, 1000);
};
setTimeout(look, 1000);
</script></body></html>`;

/**
 * Answers at the address of the service while that has something to do that takes a while before it can start, so that
 * web pages, open ones and new ones, say what it is.
 */
export class StartNotice {
  private readonly servers: ReturnType<typeof Bun.serve>[] = [];

  constructor(host: string, port: number, public message: string) {
    if (port === 0) return;
    for (const hostname of needsLocalAddress(host) ? [host, '127.0.0.1'] : [host]) {
      try {
        this.servers.push(Bun.serve({
          hostname,
          port,
          fetch: (request) => {
            const headers = { 'cache-control': 'no-store', 'retry-after': '1' };
            return request.headers.get('accept')?.includes('text/html')
              ? new Response(page(this.message), { status: 503, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } })
              : Response.json({ ok: false, code: 'STARTING', message: this.message }, { status: 503, headers });
          },
        }));
      } catch {
        // Another program has the address. The start says so when it gets that far.
      }
    }
  }

  async stop(): Promise<void> {
    await Promise.all(this.servers.map((server) => server.stop(true)));
  }
}
