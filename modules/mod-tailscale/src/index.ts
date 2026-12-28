import { existsSync } from 'node:fs';
import { z } from 'zod';
import { defineModule, foldedSearchTerms, foldSearchText, type GoodVibesModule, holdsEveryTerm, RefusedError } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { ensurePrivateSafeTmpCwd, findTailscale, KeptInMemory, runContained, TAILSCALE_ENV } from '@goodvibes/sandbox';

export interface TailscalePeer {
  readonly id: string;
  readonly hostName: string;
  readonly dnsName: string;
  readonly tailscaleIps: readonly string[];
  readonly online: boolean;
  readonly os?: string | undefined;
}

export interface TailscaleStatus {
  readonly backendState: string;
  readonly self?: TailscalePeer | undefined;
  readonly peers: readonly TailscalePeer[];
}

/** Something on this computer that is open to the devices of the Tailscale network. */
export interface TailscaleOpening {
  readonly address: string;
  /** What answers there: an address, a file or folder, or a text. */
  readonly leadsTo: string;
  /** Tailscale Funnel lets the whole internet in there. */
  readonly isPublic: boolean;
}

export interface TailscaleOpenings {
  readonly open: readonly TailscaleOpening[];
  readonly backendState: string;
  /** The name this computer has in the network; empty without one. */
  readonly dnsName: string;
}

export type TailscaleRunner = (args: readonly string[], input?: string) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated?: boolean | undefined;
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
}>;

const SAFE_SERVE_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;

function validateServePath(path: string): string {
  const trimmed = path.trim();
  if (!SAFE_SERVE_PATH_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('//')) {
    throw new Error(`"${redactLocalText(trimmed)}" can't be used as a path. It begins with / and has letters, digits, dots, dashes, ~ and underscores.`);
  }
  return trimmed;
}

const NO_ANSWER = 'Tailscale did not answer.';
const NOT_UNDERSTOOD = 'GoodVibes does not understand the answer of Tailscale.';
const FUNNEL_NOT_UNDERSTOOD = `${NOT_UNDERSTOOD} So it is not certain that only your own network would reach GoodVibes, and nothing was changed.`;

const isPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535;

function notRunning(state: string): string {
  switch (state) {
    case 'NeedsLogin': return 'Tailscale is not signed in on this computer.';
    case 'NeedsMachineAuth': return 'This computer still has to be let into your Tailscale network.';
    case 'Starting': return 'Tailscale is still starting.';
    default: return 'Tailscale is not running on this computer.';
  }
}

function parsePeer(rawId: string, node: Record<string, unknown>): TailscalePeer {
  const ips = Array.isArray(node['TailscaleIPs'])
    ? node['TailscaleIPs'].filter((v): v is string => typeof v === 'string')
    : [];
  const os = typeof node['OS'] === 'string' && node['OS'].trim() ? node['OS'].trim() : undefined;
  return {
    id: rawId,
    hostName: typeof node['HostName'] === 'string' ? redactLocalText(node['HostName']) : rawId,
    dnsName: typeof node['DNSName'] === 'string' ? redactLocalText(node['DNSName'].replace(/\.$/, '')) : '',
    tailscaleIps: ips,
    online: Boolean(node['Online']),
    ...(os !== undefined ? { os } : {}),
  };
}

const fieldsOf = (value: unknown): Record<string, unknown> => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
);

interface Served {
  readonly opening: TailscaleOpening;
  /** How a browser asks there for a page. */
  readonly scheme: 'http' | 'https';
  /** Who gets what comes in there, as Tailscale writes it. Not for a file, a text or a redirect. */
  readonly handedTo?: string | undefined;
  /** What Tailscale is told to end this one alone. It takes the name this computer has now for it. */
  readonly off: readonly string[];
  /** The parts of the configuration it is in: none for what stays open by itself. */
  readonly within: readonly string[];
  readonly hostPort: string;
  /** Not for a bare port. */
  readonly path?: string | undefined;
}

const portOf = (hostPort: string): string => hostPort.slice(hostPort.lastIndexOf(':') + 1);
const hostOf = (hostPort: string): string => hostPort.slice(0, hostPort.lastIndexOf(':'));

/**
 * What a configuration of Tailscale has open: what stays open by itself, what a `tailscale serve` in some terminal has
 * open for as long as it runs, and the services this computer answers for. `host` is asked only for a bare port, which
 * has no name beside it.
 */
async function servedIn(config: Record<string, unknown>, host: () => Promise<string>): Promise<Served[]> {
  const nested = ['Foreground', 'Services'].flatMap((kind) => Object.keys(fieldsOf(config[kind])).map((name) => [kind, name] as const));
  // The internet gets in at an address when one part says so, also to what another part has open there.
  const funnels = [config, ...Object.values(fieldsOf(config['Foreground']))].map((part) => fieldsOf(fieldsOf(part)['AllowFunnel']));
  const isPublic = (hostPort: string): boolean => funnels.some((funnel) => funnel[hostPort] === true);
  const all = [await servedInPart(config, [], isPublic, host)];
  for (const [kind, name] of nested) {
    all.push(await servedInPart(fieldsOf(fieldsOf(config[kind])[name]), [kind, name], isPublic, async () => {
      const own = await host();
      return kind === 'Services' ? `${name.replace(/^svc:/, '')}${own.replace(/^[^.]*/, '')}` : own;
    }));
  }
  return all.flat();
}

const isInTerminal = ({ within }: Served): boolean => within[0] === 'Foreground';

/** Those that answer now: as long as a command in a terminal has a port, nothing that stays open by itself answers there. */
function answering(all: readonly Served[]): Served[] {
  const inTerminals = new Set(all.filter(isInTerminal).map(({ hostPort }) => hostPort));
  return all.filter(({ within, hostPort }) => within.length > 0 || !inTerminals.has(hostPort));
}

async function servedInPart(
  config: Record<string, unknown>, within: readonly string[], isPublic: (hostPort: string) => boolean, host: () => Promise<string>,
): Promise<Served[]> {
  const ports = fieldsOf(config['TCP']);
  const pages = Object.entries(fieldsOf(config['Web'])).flatMap(([hostPort, site]) => {
    const port = portOf(hostPort);
    const scheme = fieldsOf(ports[port])['HTTP'] === true ? 'http' : 'https';
    return Object.entries(fieldsOf(fieldsOf(site)['Handlers'])).map(([path, handler]): Served => {
      const { Proxy: proxy, Path: file, Redirect: redirect, Text: text } = fieldsOf(handler);
      const leadsTo = [proxy, file, redirect, text].find((one): one is string => typeof one === 'string' && one !== '') ?? '';
      return {
        opening: {
          address: new URL(proxy ? path.replace(/\/?$/, '/') : path, `${scheme}://${hostPort}`).href,
          leadsTo: redactLocalText(leadsTo),
          isPublic: isPublic(hostPort),
        },
        scheme,
        handedTo: typeof proxy === 'string' ? proxy : undefined,
        off: ['serve', `--${scheme}=${port}`, `--set-path=${path}`, 'off'],
        within,
        hostPort,
        path,
      };
    });
  });
  const forwards = Object.entries(ports).flatMap(([port, about]) => {
    const { TCPForward: target, TerminateTLS: tls } = fieldsOf(about);
    return typeof target === 'string' && target !== '' ? [{ port, target, flag: tls ? 'tls-terminated-tcp' : 'tcp' }] : [];
  });
  if (forwards.length === 0) return pages;
  const name = await host();
  return [...pages, ...forwards.map(({ port, target, flag }): Served => ({
    opening: { address: `${name}:${port}`, leadsTo: redactLocalText(target), isPublic: isPublic(`${name}:${port}`) },
    scheme: flag === 'tcp' ? 'http' : 'https',
    handedTo: target,
    off: ['serve', `--${flag}=${port}`, 'off'],
    within,
    hostPort: `${name}:${port}`,
  }))];
}

/**
 * The addresses at which the pages of `own`, a service on this computer, are open under the name this computer has in the
 * network. Without TLS its devices get there by the first part of that name too. `status` is the answer to `OWN_STATUS`.
 */
async function addressesIn(config: Record<string, unknown>, status: Record<string, unknown>, own: ReadonlySet<string>): Promise<string[]> {
  const { BackendState: state = 'Running', Self: self } = status;
  const { DNSName: fullName } = fieldsOf(self);
  // What is open stays noted while Tailscale is off
  if (state !== 'Running' || typeof fullName !== 'string') return [];
  const name = fullName.replace(/\.$/, '');
  if (name === '') return [];
  const open = answering(await servedIn(config, async () => name));
  return open.flatMap(({ scheme, handedTo = '', hostPort, path = '/' }) => {
    const target = handedTo.includes('://') ? handedTo : `http://${handedTo}`;
    if (hostOf(hostPort) !== name || !URL.canParse(target) || !own.has(new URL(target).origin)) return [];
    const names = scheme === 'http' ? [name, name.replace(/\..*/, '')] : [name];
    return names.map((one) => Object.assign(new URL(`${scheme}://${one}:${portOf(hostPort)}`), { pathname: path }).href);
  });
}

/** Takes this one out of the configuration. Everything else in it stays as it is. */
function takeOut(config: Record<string, unknown>, { within, hostPort, path }: Served): void {
  const part = within.reduce((at, key) => fieldsOf(at[key]), config);
  const web = fieldsOf(part['Web']);
  const ports = fieldsOf(part['TCP']);
  if (path !== undefined) {
    const handlers = fieldsOf(fieldsOf(web[hostPort])['Handlers']);
    delete handlers[path];
    if (Object.keys(handlers).length > 0) return;
    delete web[hostPort];
  }
  delete fieldsOf(part['AllowFunnel'])[hostPort];
  if (!Object.keys(web).some((other) => portOf(other) === portOf(hostPort))) delete ports[portOf(hostPort)];
  const [kind, name] = within;
  if (kind !== undefined && name !== undefined && Object.keys(web).length === 0 && Object.keys(ports).length === 0) delete fieldsOf(config[kind])[name];
}

function findActiveFunnelTargetsForPort(raw: unknown, httpsPort: number): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(FUNNEL_NOT_UNDERSTOOD);
  }
  const active: string[] = [];
  const visited = new Set<object>();
  const inspectServeConfig = (obj: Record<string, unknown>): void => {
    if (visited.has(obj)) return;
    visited.add(obj);
    const allowFunnel = obj['AllowFunnel'];
    if (allowFunnel !== undefined && allowFunnel !== null) {
      if (typeof allowFunnel !== 'object' || Array.isArray(allowFunnel)) {
        throw new Error(FUNNEL_NOT_UNDERSTOOD);
      }
      for (const [hostPort, enabled] of Object.entries(allowFunnel as Record<string, unknown>)) {
        if (enabled === false) continue;
        if (enabled !== true) {
          throw new Error(FUNNEL_NOT_UNDERSTOOD);
        }
        const lastColon = hostPort.lastIndexOf(':');
        if (lastColon < 0) {
          // Unparseable hostPort with Funnel enabled: fail closed.
          active.push(hostPort);
          continue;
        }
        const portStr = hostPort.slice(lastColon + 1);
        if (!/^\d+$/.test(portStr)) {
          // Empty or non-numeric port with Funnel enabled: fail closed.
          active.push(hostPort);
          continue;
        }
        const portNum = Number(portStr);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || portNum === httpsPort) {
          active.push(hostPort);
        }
      }
    }
    const foreground = obj['Foreground'];
    if (foreground !== undefined && foreground !== null) {
      if (typeof foreground !== 'object' || Array.isArray(foreground)) {
        throw new Error(FUNNEL_NOT_UNDERSTOOD);
      }
      for (const fgConfig of Object.values(foreground as Record<string, unknown>)) {
        if (fgConfig === undefined || fgConfig === null) continue;
        if (typeof fgConfig !== 'object' || Array.isArray(fgConfig)) {
          throw new Error(FUNNEL_NOT_UNDERSTOOD);
        }
        inspectServeConfig(fgConfig as Record<string, unknown>);
      }
    }
  };
  inspectServeConfig(raw as Record<string, unknown>);
  return active;
}

const USUAL_HTTPS_PORT = 443;
const LAST_PORT = 65_535;
const HTTPS_PORTS_ABOVE = 10_000;
/** For what is at this port of the computer when something else has the usual one, as for a preview. */
const portBeside = (port: number): number => (port + HTTPS_PORTS_ABOVE > LAST_PORT ? port - HTTPS_PORTS_ABOVE : port + HTTPS_PORTS_ABOVE);
const portAfter = (port: number): number => (port === LAST_PORT ? HTTPS_PORTS_ABOVE : port + 1);

const isAtPort = ({ within, hostPort }: Served, port: number): boolean => within[0] !== 'Services' && portOf(hostPort) === String(port);
/** No page over https can be added at its port: a command in a terminal has it, or it speaks something else. */
const isAlone = (one: Served): boolean => isInTerminal(one) || !one.opening.address.startsWith('https://');

const ANSWER_MS = 15_000;

/** Where Tailscale listens on Linux, on a Synology and on macOS without its app. The apps for macOS and Windows listen elsewhere. */
const SOCKETS = ['/var/run/tailscale/tailscaled.sock', '/var/packages/Tailscale/var/tailscaled.sock', '/var/run/tailscaled.socket'];

const askSocket = (unix: string, what: string, init: BunFetchRequestInit = {}): Promise<Response> =>
  fetch(`http://local-tailscaled.sock/localapi/v0/${what}`, { ...init, unix, signal: AbortSignal.timeout(ANSWER_MS) });

/** How Tailscale stands here, without the other devices. */
const OWN_STATUS = ['status', '--json', '--peers=false'];

const runTailscale: TailscaleRunner = async (args, input) => {
  const program = findTailscale();
  if (program === null) throw new RefusedError('NO_TAILSCALE', 'Tailscale is not installed on this computer.');
  const kept = new KeptInMemory('The answer of Tailscale');
  const pieces: Uint8Array[] = [];
  const tooMuch = new AbortController();
  const res = await runContained([program, ...args], {
    cwd: ensurePrivateSafeTmpCwd('goodvibes-tailscale'),
    env: TAILSCALE_ENV,
    timeoutMs: ANSWER_MS,
    signal: tooMuch.signal,
    input: input === undefined ? undefined : Buffer.from(input),
    // A large network has megabytes of devices
    onOutput: (piece) => {
      if (tooMuch.signal.aborted) return;
      try {
        kept.add(piece.byteLength);
        pieces.push(piece);
      } catch (err) {
        tooMuch.abort(err);
      }
    },
  });
  tooMuch.signal.throwIfAborted();
  return {
    exitCode: res.exitCode,
    stdout: Buffer.concat(pieces).toString('utf8'),
    stderr: res.stderr,
    timedOut: res.timedOut,
    aborted: res.aborted,
  };
};

export class TailscaleService {
  private serveChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly runner: TailscaleRunner = runTailscale,
    private readonly sockets: readonly string[] = runner === runTailscale ? SOCKETS : [],
  ) {}

  /** Goes up whenever one of these services has opened or closed something, or tried to. */
  static changes = 0;

  private enqueueServe<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serveChain.then(fn, fn).finally(() => { TailscaleService.changes += 1; });
    this.serveChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** What Tailscale prints for this, or why it can't be had. */
  private async answerTo(args: readonly string[]): Promise<string> {
    const { exitCode, stdout, stderr, timedOut, aborted, truncated } = await this.runner(args);
    if (timedOut || aborted) throw new Error(NO_ANSWER);
    const said = redactLocalText(stderr || stdout).trim();
    if (exitCode !== 0) throw new Error(said ? `Tailscale says: ${said}` : `Tailscale ended with ${exitCode} and said nothing.`);
    if (truncated) throw new Error('The answer of Tailscale is too long to be read.');
    return stdout;
  }

  async status(): Promise<TailscaleStatus> {
    const answer = await this.answerTo(['status', '--json']);
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(answer);
    } catch {
      throw new Error(NOT_UNDERSTOOD);
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      throw new Error(NOT_UNDERSTOOD);
    }
    const parsed = rawParsed as {
      BackendState?: unknown;
      Self?: unknown;
      Peer?: unknown;
    };
    const self =
      parsed.Self && typeof parsed.Self === 'object' && !Array.isArray(parsed.Self)
        ? parsePeer('self', parsed.Self as Record<string, unknown>)
        : undefined;
    const peers: TailscalePeer[] = [];
    if (parsed.Peer && typeof parsed.Peer === 'object' && !Array.isArray(parsed.Peer)) {
      for (const [id, node] of Object.entries(parsed.Peer as Record<string, unknown>)) {
        if (node && typeof node === 'object' && !Array.isArray(node)) {
          peers.push(parsePeer(id, node as Record<string, unknown>));
        }
      }
    }
    return {
      backendState: typeof parsed.BackendState === 'string' ? parsed.BackendState : 'Unknown',
      ...(self !== undefined ? { self } : {}),
      peers,
    };
  }

  async listPeers(): Promise<readonly TailscalePeer[]> {
    const st = await this.status();
    return st.peers;
  }

  /** Without `httpsPort` it gets the usual one, or another where that would take the address of something else. */
  async serveEnable(input: {
    readonly port: number;
    readonly httpsPort?: number | undefined;
    readonly path?: string | undefined;
    readonly allowFunnel?: boolean | undefined;
  }): Promise<{ readonly enabled: boolean; readonly target: string; readonly address?: string | undefined; readonly output: string }> {
    for (const port of [input.port, input.httpsPort ?? USUAL_HTTPS_PORT]) {
      if (!isPort(port)) throw new Error(`${port} is not a port. Ports go from 1 to 65535.`);
    }
    const path = input.path !== undefined ? validateServePath(input.path) : '/';
    const allowFunnel = input.allowFunnel === true;
    const target = `http://127.0.0.1:${input.port}`;
    return this.enqueueServe(async () => {
      const st = await this.status();
      if (st.backendState !== 'Running') throw new Error(notRunning(st.backendState));
      const host = st.self?.dnsName;
      const answer = await this.answerTo(['serve', 'status', '--json']);
      let config: unknown;
      try {
        config = JSON.parse(answer);
      } catch {
        throw new Error(allowFunnel ? NOT_UNDERSTOOD : FUNNEL_NOT_UNDERSTOOD);
      }
      const open = await servedIn(fieldsOf(config), async () => host ?? '');
      const activeFunnelAt = (port: number): string[] => (allowFunnel ? [] : findActiveFunnelTargetsForPort(config, port));
      const leadsHere = new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost):${input.port}/?$`);
      const isElsewhere = ({ hostPort, path: at, opening }: Served): boolean => (
        hostOf(hostPort) === host && at?.replace(/\/$/, '') === path.replace(/\/$/, '') && !leadsHere.test(opening.leadsTo)
      );
      const isTaken = (port: number): boolean => (
        activeFunnelAt(port).length > 0 || open.some((one) => isAtPort(one, port) && (isAlone(one) || isElsewhere(one)))
      );
      let httpsPort = input.httpsPort ?? USUAL_HTTPS_PORT;
      if (input.httpsPort === undefined && isTaken(httpsPort)) {
        httpsPort = portBeside(input.port);
        for (let i = 0; i < LAST_PORT && isTaken(httpsPort); i += 1) httpsPort = portAfter(httpsPort);
      }
      const activeFunnel = activeFunnelAt(httpsPort);
      if (activeFunnel.length > 0) {
        throw new Error(
          `Tailscale Funnel is active for port ${httpsPort} (${activeFunnel.map((t) => redactLocalText(t)).join(', ')}): everybody on the internet would reach GoodVibes there. Switch Funnel off for this port, or choose another one.`,
        );
      }
      if (open.some((one) => isAtPort(one, httpsPort) && isAlone(one))) {
        throw new Error(`Port ${httpsPort} is open to your Tailscale devices for something else already. Close that first, or choose another port.`);
      }
      const said = await this.answerTo(['serve', '--bg', `--https=${httpsPort}`, `--set-path=${path}`, target]);
      return {
        enabled: true,
        target,
        // Tailscale names it without the slash at its end, and pages find their files next to the address with it.
        ...(host ? { address: `https://${host}${httpsPort === USUAL_HTTPS_PORT ? '' : `:${httpsPort}`}${path.replace(/\/?$/, '/')}` } : {}),
        output: redactLocalText(said).trim(),
      };
    });
  }

  private async ownStatus(): Promise<{ readonly backendState: string; readonly dnsName: string }> {
    const { BackendState: state, Self: self } = fieldsOf(JSON.parse(await this.answerTo(OWN_STATUS)));
    return { backendState: typeof state === 'string' ? state : 'Unknown', dnsName: parsePeer('self', fieldsOf(self)).dnsName };
  }

  /** The name this computer has in the network now. */
  private async ownName(): Promise<string> {
    return (await this.ownStatus()).dnsName;
  }

  private async configuration(): Promise<Record<string, unknown>> {
    const answer = await this.answerTo(['serve', 'status', '--json']);
    try {
      return fieldsOf(JSON.parse(answer));
    } catch {
      throw new Error(NOT_UNDERSTOOD);
    }
  }

  private async served(host: () => Promise<string>): Promise<Served[]> {
    return servedIn(await this.configuration(), host);
  }

  /** With how Tailscale stands now, as `status` says it: a page that asks for this again and again sees by it when to read that too. */
  async listServed(): Promise<TailscaleOpenings> {
    const status = this.ownStatus();
    const [all, own] = await Promise.all([this.served(async () => (await status).dnsName), status]);
    return { open: answering(all).map(({ opening }) => opening), ...own };
  }

  /**
   * `addressesIn` for what Tailscale has open now, over its socket, which takes no time worth naming. Undefined where it answers
   * at none: `addressesByCommand` starts a program for the same.
   */
  async addressesOverSocket(own: ReadonlySet<string>): Promise<string[] | undefined> {
    const asked = this.sockets.filter((socket) => existsSync(socket)).map(async (socket) => {
      const read = async (what: string): Promise<Record<string, unknown>> => {
        const answer = await askSocket(socket, what);
        if (!answer.ok) throw new Error(await answer.text());
        return fieldsOf(await answer.json());
      };
      const [config, status] = await Promise.all([read('serve-config'), read('status?peers=false')]);
      return addressesIn(config, status, own);
    });
    const answers = (await Promise.allSettled(asked)).filter((one) => one.status === 'fulfilled');
    return answers.length === 0 ? undefined : answers.flatMap(({ value }) => value);
  }

  async addressesByCommand(own: ReadonlySet<string>): Promise<string[]> {
    const [config, status] = await Promise.all([this.configuration(), this.answerTo(OWN_STATUS)]);
    return addressesIn(config, fieldsOf(JSON.parse(status)), own);
  }

  /**
   * Ends one of `listServed` and nothing else: other programs of the person may be open the same way. What waits at this
   * address for a command in a terminal to end is closed with it, or it would answer there from then on.
   */
  async serveDisable(address: string): Promise<{ readonly disabled: boolean }> {
    return this.enqueueServe(async () => {
      const own = await this.ownName();
      const isIt = ({ opening }: Served): boolean => opening.address === address;
      const [found, ...behind] = (await this.served(async () => own)).filter(isIt);
      if (!found) return { disabled: false };
      if (behind.length === 0 && found.within.length === 0 && (found.path === undefined || hostOf(found.hostPort) === own)) await this.answerTo(found.off);
      else await this.closeInConfiguration(isIt, async () => own);
      return { disabled: true };
    });
  }

  /** `tailscale serve` only closes what is under the name this computer has now, so this changes the configuration itself. */
  private async closeInConfiguration(isIt: (one: Served) => boolean, host: () => Promise<string>): Promise<void> {
    for (const socket of this.sockets) {
      if (await this.closeOverSocket(socket, isIt, host)) return;
    }
    const read = await this.runner(['debug', 'localapi', 'GET', 'serve-config']);
    if (read.timedOut || read.aborted) throw new Error(NO_ANSWER);
    let config: Record<string, unknown>;
    try {
      if (read.exitCode !== 0) throw new Error(read.stderr);
      config = fieldsOf(JSON.parse(read.stdout));
    } catch {
      throw new Error('This version of Tailscale can\'t close this address alone. A newer one can: update Tailscale, then close it here.');
    }
    const found = (await servedIn(config, host)).filter(isIt);
    if (found.length === 0) return;
    for (const one of found) takeOut(config, one);
    const written = await this.runner(['debug', 'localapi', 'POST', 'serve-config', '-'], JSON.stringify(config));
    if (written.timedOut || written.aborted) throw new Error(NO_ANSWER);
    if (written.exitCode !== 0) throw notWritten(written.stdout.trim() || written.stderr.trim(), written.stderr);
  }

  /**
   * The same without the program of Tailscale, which can't say for which state of the configuration a change is. Here Tailscale
   * refuses one when another program has changed something since it was read, and it is made anew. False when the address isn't
   * known here: another Tailscale may run beside this one.
   */
  private async closeOverSocket(unix: string, isIt: (one: Served) => boolean, host: () => Promise<string>): Promise<boolean> {
    const ask = (init: BunFetchRequestInit): Promise<Response> => askSocket(unix, 'serve-config', init);
    while (true) {
      let config: Record<string, unknown>;
      let state: string | null;
      try {
        const read = await ask({});
        state = read.headers.get('etag');
        if (!read.ok || state === null) return false;
        config = fieldsOf(await read.json());
      } catch {
        return false;
      }
      const found = (await servedIn(config, host)).filter(isIt);
      if (found.length === 0) return false;
      for (const one of found) takeOut(config, one);
      let written: Response;
      let said: string;
      try {
        written = await ask({ method: 'POST', headers: { 'if-match': state, 'content-type': 'application/json' }, body: JSON.stringify(config) });
        said = await written.text();
      } catch {
        throw new Error(NO_ANSWER);
      }
      if (written.ok) return true;
      if (written.status !== 412) throw notWritten(said.trim(), String(written.status));
    }
  }
}

function notWritten(answer: string, status: string): Error {
  const said = redactLocalText(answer);
  if (/\b(?:denied|403)\b/i.test(`${said} ${status}`)) {
    return new Error('Tailscale does not let you change this without administrator rights. "sudo tailscale set --operator=$USER", entered once in a terminal, allows it.');
  }
  return new Error(said ? `Tailscale says: ${said}` : 'Tailscale did not close it and said nothing.');
}

/** Devices the agent gets at a time. */
const AGENT_DEVICE_ROWS = 100;

/** Those that are online first. */
function describeStatusForAgent({ backendState, self, peers }: TailscaleStatus, ask: { readonly search?: string | undefined; readonly offset?: number | undefined }): string {
  const about = ({ dnsName, tailscaleIps, os }: TailscalePeer): string => [dnsName, ...tailscaleIps, os ?? ''].filter(Boolean).join(', ');
  const line = (peer: TailscalePeer): string => `${peer.hostName}${about(peer) ? ` (${about(peer)})` : ''}: ${peer.online ? 'online' : 'offline'}`;
  const terms = foldedSearchTerms(ask.search ?? '');
  const found = peers
    .filter((peer) => holdsEveryTerm(foldSearchText(`${peer.hostName}\n${about(peer)}`), terms))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));
  const { offset = 0 } = ask;
  const page = found.slice(offset, offset + AGENT_DEVICE_ROWS);
  const next = offset + page.length;
  return [
    `State: ${backendState}.`,
    ...(self ? [`This computer: ${line(self)}.`] : []),
    peers.length === 0 ? 'There are no other devices.' : `Other devices: ${peers.length}, ${peers.filter(({ online }) => online).length} of them online.`,
    ...(terms.length > 0 ? [`Found by the search: ${found.length}.`] : []),
    ...(page.length === found.length ? []
      : page.length === 0 ? [`Offset ${offset} is behind the last of ${found.length}.`]
      : [`Listed here: ${offset + 1} to ${next} of ${found.length}.${next < found.length ? ` More with offset ${next}, or with a search.` : ''}`]),
    ...page.map((peer) => `- ${line(peer)}`),
  ].join('\n');
}

export function createTailscaleModule(service = new TailscaleService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-tailscale',
      name: 'Tailscale',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Inspect Tailscale tailnet peers and manage guided HTTPS tailscale serve endpoints',
      capabilities: ['tailscale.status', 'tailscale.peers', 'tailscale.serveList', 'tailscale.serveEnable', 'tailscale.serveDisable'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'tailscale.status',
        riskClass: 'read',
        description: 'Inspect local Tailscale status and self/peer nodes',
        inputSchema: z.object({}).optional(),
        handler: async () => service.status(),
      });
      ctx.registerRpc({
        method: 'tailscale.peers',
        riskClass: 'read',
        description: 'List Tailscale tailnet peers',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ peers: await service.listPeers() }),
      });
      ctx.registerRpc({
        method: 'tailscale.serveEnable',
        riskClass: 'admin',
        description: 'Expose a loopback port over tailnet HTTPS via tailscale serve',
        inputSchema: z.object({
          port: z.number().int().min(1).max(65535),
          httpsPort: z.number().int().min(1).max(65535).optional(),
          path: z.string().min(1).optional(),
          allowFunnel: z.boolean().optional(),
        }),
        handler: async (p) => service.serveEnable(p),
      });
      ctx.registerRpc({
        method: 'tailscale.serveList',
        riskClass: 'read',
        description: 'See what on this computer is open to the devices of the Tailscale network, and at which address',
        inputSchema: z.object({}).optional(),
        handler: async () => service.listServed(),
      });
      ctx.registerRpc({
        method: 'tailscale.serveDisable',
        riskClass: 'admin',
        description: 'Close one of the addresses tailscale.serveList gives to the devices of the Tailscale network',
        inputSchema: z.object({ address: z.string().min(1) }),
        handler: async ({ address }) => service.serveDisable(address),
      });
      ctx.registerTool?.({
        name: 'tailscale_status',
        description: `See whether Tailscale runs here, and the devices of its network with address, system and whether they are online, ${AGENT_DEVICE_ROWS} at a time.`,
        riskClass: 'read',
        inputSchema: z.object({
          search: z.string().max(200).optional().describe('Only devices whose name, address or system holds every word of it'),
          offset: z.number().int().min(0).optional().describe('Where the list goes on, as the page before says'),
        }),
        activityLabel: () => 'Checking Tailscale status',
        execute: async (input) => {
          const st = await service.status();
          return { output: describeStatusForAgent(st, input as { search?: string; offset?: number }), detail: st.backendState };
        },
      });
    },
  });
}
