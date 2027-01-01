import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import { AntigravityOwnCopy, type AntigravityStarter } from './managed-install.ts';

const root = mkdtempSync(join(tmpdir(), 'gv-agy-copy-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function tarFile(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('0', 156);
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}

/** Answers for Google: the list with one release, and its archive. */
function google(version: string, program: Buffer, sha512?: string): typeof fetch {
  const archive = gzipSync(Buffer.concat([tarFile('README', Buffer.from('read me')), tarFile('antigravity', program), Buffer.alloc(1024)]));
  const system = process.platform === 'darwin' ? 'darwin' : 'linux';
  const cpu = process.arch === 'arm64' ? ['arm', 'arm64'] : ['x64', 'x64'];
  const url = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-1234/${system}-${cpu[0]}/cli_${system === 'darwin' ? 'mac' : system}_${cpu[1]}.tar.gz`;
  return (async (asked: string) => (asked === url
    ? new Response(archive)
    : Response.json({ version, url, sha512: sha512 ?? createHash('sha512').update(archive).digest('hex') }))) as typeof fetch;
}

/** Starts nothing: a process that gives this answer to the opening message. */
function starter(answer: Record<string, unknown> | undefined): AntigravityStarter {
  return (): AcpSubprocessLike => {
    let end = (): void => {};
    const exited = new Promise<number>((resolve) => { end = () => resolve(0); });
    const stream = (text: string): ReadableStream<Uint8Array> => new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    return {
      stdin: { write: () => 0 },
      stdout: stream(answer ? `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: answer })}\n` : ''),
      stderr: stream(answer ? '' : 'the loader is missing\n'),
      exited,
      kill: end,
    };
  };
}

const works = (version: string): AntigravityStarter => starter({
  protocolVersion: 1,
  agentInfo: { name: 'Antigravity ACP Server', version: `agy_acp_server_${version}` },
  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, auth: { logout: {} } },
  authMethods: [{ id: 'oauth-personal' }],
});

const quietly = () => ({ signal: new AbortController().signal, onProgress: () => {} });

describe("GoodVibes' own copy of agy", () => {
  test('is replaced only by a release that arrives whole and starts here', async () => {
    const dir = join(root, 'program');
    // Larger than what arrives in one piece, so that its parts have to be put together.
    const first = Buffer.alloc(300_000, 'first');
    await new AntigravityOwnCopy(dir, works('1.5.30'), google('1.5.30', first)).fetch(quietly());
    const inUse = (): Buffer => readFileSync(new AntigravityOwnCopy(dir, works('1.5.30')).path() ?? '');
    expect(inUse().equals(first)).toBe(true);

    const second = Buffer.from('second');
    const attempts = {
      other: new AntigravityOwnCopy(dir, works('1.6.0'), google('1.6.0', second, 'a'.repeat(128))),
      silent: new AntigravityOwnCopy(dir, starter(undefined), google('1.6.0', second)),
      mislabelled: new AntigravityOwnCopy(dir, works('1.5.9'), google('1.6.0', second)),
    };
    await expect(attempts.other.fetch(quietly())).rejects.toThrow('is not the file Google names');
    await expect(attempts.silent.fetch(quietly())).rejects.toThrow('the loader is missing');
    await expect(attempts.mislabelled.fetch(quietly())).rejects.toThrow('it says it is version');
    expect(inUse().equals(first)).toBe(true);

    await new AntigravityOwnCopy(dir, works('1.6.0'), google('1.6.0', second)).fetch(quietly());
    expect(inUse().equals(second)).toBe(true);
  });

  test('is not written to where a link leads that was put into its folder', async () => {
    const dir = join(root, 'linked');
    const mine = join(root, 'mine');
    mkdirSync(mine);
    writeFileSync(join(mine, 'key'), 'secret');
    mkdirSync(join(dir, 'new-1.6.0'), { recursive: true });
    for (const name of ['download', 'agy']) symlinkSync(join(mine, 'key'), join(dir, 'new-1.6.0', name));
    const fetched = async (version: string): Promise<string> => {
      const copy = new AntigravityOwnCopy(dir, works(version), google(version, Buffer.from(version)));
      await copy.fetch(quietly());
      return readFileSync(copy.path() ?? '', 'utf8');
    };
    expect(await fetched('1.6.0')).toBe('1.6.0');
    symlinkSync(mine, join(dir, 'new-1.7.0'));
    expect(await fetched('1.7.0')).toBe('1.7.0');
    expect(readdirSync(mine)).toEqual(['key']);
    expect(readFileSync(join(mine, 'key'), 'utf8')).toBe('secret');
  });
});
