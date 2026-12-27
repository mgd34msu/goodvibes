/**
 * In the desktop app a preview from another computer comes to a port of this one. A window carries the connections there over
 * its own to that computer, whichever way that goes. So the browser needs no other way, and the page has an origin of its own.
 */
import { isRefused, type GoodVibesClient } from '@goodvibes/client-runtime';
import { followDesktopPreviewWindow } from './desktop-actions.ts';
import { invokeTauri } from './desktop-bridge.ts';
import { letIn, type OpenedPreview, type PreviewNotReachedError } from './preview-from-elsewhere.ts';
import { PreviewLine } from './preview-line.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

/** Which port each dev server has here: what its page stores in the browser belongs to that number. */
const PORTS_KEY = 'gv_preview_ports';

function keptPorts(): Readonly<Record<string, number>> {
  try {
    const kept: unknown = JSON.parse(safeGetLocalStorage(PORTS_KEY) ?? '{}');
    return Object.fromEntries(Object.entries(kept ?? {}).filter(([, port]) => Number.isInteger(port)));
  } catch {
    return {};
  }
}

const NOTHING = new Uint8Array(0);

class PreviewPort {
  /** Who shows a page from it, until each of them ends. */
  readonly users = new Set<AbortSignal>();
  isClosed = false;
  private pipe: string | undefined;

  constructor(readonly number: number, private readonly line: PreviewLine) {}

  /** Not `127.0.0.1`: there WebKit keeps no cookie that the app is given for the page. */
  get at(): string {
    return `http://localhost:${this.number}`;
  }

  /** From here on connections are taken, and lead to `pipe`. */
  carry(pipe: string): void {
    const isFirst = this.pipe === undefined;
    this.pipe = pipe;
    if (isFirst) this.take().catch(() => { /* The port is closed. */ });
  }

  close(): void {
    this.isClosed = true;
    void invokeTauri('close_preview_port', { port: this.number }).catch(() => {});
  }

  private async take(): Promise<void> {
    for (;;) {
      const id = await invokeTauri<number>('next_preview_connection', { port: this.number });
      if (id !== null) void this.bring(id);
    }
  }

  private async bring(id: number): Promise<void> {
    const shut = (): void => { void invokeTauri('close_preview_connection', { id }).catch(() => {}); };
    const read = async (): Promise<Uint8Array> => {
      for (;;) {
        const bytes = new Uint8Array(await invokeTauri<ArrayBuffer | readonly number[]>('read_preview_connection', { id }) ?? []);
        if (bytes.byteLength > 0) return bytes;
      }
    };
    const write = async (bytes: Uint8Array): Promise<void> => {
      const send = (part: Uint8Array): Promise<number | null> => invokeTauri<number>('write_preview_connection', part, { 'connection-id': String(id) });
      if (bytes.byteLength === 0) await send(bytes);
      for (let at = 0; at < bytes.byteLength;) at += await send(bytes.subarray(at)) ?? 0;
    };
    try {
      // Browsers also open connections that they then don't use.
      let bytes = await read();
      const pipes = await this.line.pipes();
      let written = Promise.resolve();
      const then = (work: () => void | Promise<void>): void => {
        written = written.then(work);
        // The browser is gone.
        written.catch(() => pipe.break());
      };
      const pipe = pipes.open(this.pipe!, {
        onData: (part) => then(() => write(part).then(() => pipe.took(part.byteLength))),
        onEnd: () => then(() => write(NOTHING)),
        // What has arrived before that still goes to the browser.
        onBroken: () => then(shut),
      });
      try {
        for (;; bytes = await read()) await pipe.write(bytes);
      } finally {
        pipe.break();
      }
    } catch {
      // Either side has closed it, or the line is lost. A browser asks again where it needs to.
    } finally {
      shut();
    }
  }
}

interface Machine {
  readonly line: PreviewLine;
  /** By dev server. */
  readonly ports: Map<string, Promise<PreviewPort>>;
}

const machines = new Map<GoodVibesClient, Machine>();

function machineOf(client: GoodVibesClient): Machine {
  const known = machines.get(client);
  if (known) return known;
  const machine: Machine = { line: new PreviewLine(client), ports: new Map() };
  machines.set(client, machine);
  return machine;
}

/** The one it had before, or the number it has on its own computer: then a page that names itself by its full address works. */
async function openPort(client: GoodVibesClient, server: string, not: readonly number[]): Promise<PreviewPort> {
  const name = `${client.getState().serviceId ?? ''} ${server}`;
  const { [name]: own, ...others } = keptPorts();
  const url = new URL(server);
  const usual = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const wanted = own === undefined || not.includes(own) ? usual : own;
  const number = await invokeTauri<number>('open_preview_port', { server: name, wanted, others: [...Object.values(others), ...not] });
  if (number === null) throw new Error('Only the desktop app can open a port for a preview.');
  if (number !== own) safeSetLocalStorage(PORTS_KEY, JSON.stringify({ ...others, [name]: number }));
  return new PreviewPort(number, machineOf(client).line);
}

function portOf(client: GoodVibesClient, server: string, not: readonly number[]): Promise<PreviewPort> {
  const { ports } = machineOf(client);
  const opening = ports.get(server) ?? openPort(client, server, not).catch((err: unknown) => {
    ports.delete(server);
    throw err;
  });
  ports.set(server, opening);
  return opening;
}

function closePort(client: GoodVibesClient, server: string, port: PreviewPort): void {
  if (port.isClosed) return;
  const machine = machineOf(client);
  machine.ports.delete(server);
  port.close();
  if (machine.ports.size > 0) return;
  machines.delete(client);
  machine.line.close();
}

/** The port stays open until `end`, and for as long as a preview stands in a window of its own. */
function useUntil(end: AbortSignal, client: GoodVibesClient, server: string, port: PreviewPort): void {
  if (port.users.has(end)) return;
  port.users.add(end);
  const leave = (): void => {
    port.users.delete(end);
    if (port.users.size > 0) return;
    const stop = followDesktopPreviewWindow((isOpen) => {
      if (isOpen && port.users.size === 0) return;
      stop();
      if (port.users.size === 0) closePort(client, server, port);
    });
  };
  if (end.aborted) leave();
  else end.addEventListener('abort', leave, { once: true });
}

/** As `letIn`, at a port of this computer that stays open until `end`. */
export async function letInHere(
  client: GoodVibesClient, from: Pick<GoodVibesClient, 'call'>, server: string,
  failed: PreviewNotReachedError | undefined, isPressed: boolean, signal: AbortSignal, end: AbortSignal,
): Promise<OpenedPreview> {
  for (const not: number[] = [];;) {
    const port = await portOf(client, server, not);
    useUntil(end, client, server, port);
    try {
      return await letIn(client, from, server, { at: port.at, carry: (pipe) => port.carry(pipe) }, failed, isPressed, signal);
    } catch (err) {
      if (!isRefused(err, 'PORT_NOT_POSSIBLE')) throw err;
      not.push(port.number);
      closePort(client, server, port);
    }
  }
}
