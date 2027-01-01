/**
 * Certificates for servers of GoodVibes on this computer. Only a program that is told to believes them, so this process signs them
 * itself, and the key never leaves it.
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { isIP } from 'node:net';

/** One value as DER has it: what it is, how long it is, and what it is made of. */
function der(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const content = Buffer.concat(parts);
  const length = content.length < 0x80
    ? Buffer.of(content.length)
    : content.length < 0x100 ? Buffer.of(0x81, content.length) : Buffer.of(0x82, content.length >> 8, content.length & 0xff);
  return Buffer.concat([Buffer.of(tag), length, content]);
}
const [INTEGER, BITS, BYTES, OBJECT, TEXT, SHORT_TIME, TIME, SEQUENCE, SET] = [0x02, 0x03, 0x04, 0x06, 0x0c, 0x17, 0x18, 0x30, 0x31];
const object = (hex: string): Buffer => der(OBJECT, Buffer.from(hex, 'hex'));
const ECDSA_WITH_SHA256 = der(SEQUENCE, object('2a8648ce3d040302'));
const [COMMON_NAME, BASIC, KEY_USES, OTHER_NAMES, USES, FOR_SERVERS] = [
  object('550403'), object('551d13'), object('551d0f'), object('551d11'), object('551d25'), object('2b06010505070301'),
];
/** "True", also for that a program has to understand what follows. */
const IS_NEEDED = der(0x01, Buffer.of(0xff));

/** Until 2049 a year has two digits there. The Git of macOS takes no certificate that has it otherwise. */
function timeOf(at: Date): Buffer {
  const text = `${at.toISOString().slice(0, 19).replace(/[-:T]/g, '')}Z`;
  return at.getUTCFullYear() < 2050 ? der(SHORT_TIME, Buffer.from(text.slice(2))) : der(TIME, Buffer.from(text));
}

/** An address of four or of sixteen bytes. */
function addressBytes(address: string): Buffer {
  if (isIP(address) === 4) return Buffer.from(address.split('.').map(Number));
  const [first = '', last] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const words = (text: string | undefined): number[] => (text ? text.split(':').map((word) => Number.parseInt(word, 16)) : []);
  const [before, after] = [words(first), words(last)];
  const all = [...before, ...new Array<number>(8 - before.length - after.length).fill(0), ...after];
  return Buffer.from(all.flatMap((word) => [word >> 8, word & 0xff]));
}

const nameOf = (name: string): Buffer => der(SEQUENCE, der(SET, der(SEQUENCE, COMMON_NAME, der(TEXT, Buffer.from(name)))));

/** The one that the others are signed with. */
interface Signer {
  readonly key: KeyObject;
  readonly publicKey: Buffer;
  readonly name: Buffer;
  readonly cert: string;
}

/** Signed by `signer`, for the public key of all of them. */
function certify(signer: Pick<Signer, 'key' | 'publicKey' | 'name'>, name: Buffer, ...uses: readonly Buffer[]): string {
  // The first bit would make the number negative.
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const now = Date.now();
  const what = der(
    SEQUENCE,
    der(0xa0, der(INTEGER, Buffer.of(2))),
    der(INTEGER, serial),
    ECDSA_WITH_SHA256,
    signer.name,
    // A clock that is set back a little is still in it. Programs for macOS take none for longer.
    der(SEQUENCE, timeOf(new Date(now - 7 * 86_400_000)), timeOf(new Date(now + 800 * 86_400_000))),
    name,
    signer.publicKey,
    der(0xa3, der(SEQUENCE, ...uses)),
  );
  const whole = der(SEQUENCE, what, ECDSA_WITH_SHA256, der(BITS, Buffer.of(0), sign('sha256', what, signer.key)));
  return `-----BEGIN CERTIFICATE-----\n${whole.toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
}

let own: Signer | undefined;
function ownSigner(): Signer {
  if (own) return own;
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signer = { key, publicKey: publicKey.export({ type: 'spki', format: 'der' }), name: nameOf('GoodVibes on this computer') };
  own = {
    ...signer,
    cert: certify(signer, signer.name, der(SEQUENCE, BASIC, IS_NEEDED, der(BYTES, der(SEQUENCE, IS_NEEDED))), der(SEQUENCE, KEY_USES, IS_NEEDED, der(BYTES, der(BITS, Buffer.of(2, 0x04))))),
  };
  return own;
}

/** What a program has to be told to believe the servers of this process. */
export const ownAuthority = (): string => ownSigner().cert;

export interface OwnCertificate {
  readonly cert: string;
  readonly key: string;
}
/**
 * A server can be asked for by its name with a dot at the end. The Git of Debian and Ubuntu wants to find it like that in the
 * certificate, and the one of macOS takes no certificate with such a name.
 */
const ENDS: readonly string[] = process.platform === 'darwin' ? [''] : ['', '.'];

/** By the name of the server. */
const made = new Map<string, OwnCertificate>();

/** For the server of this name, or with this address. The same one for as long as GoodVibes runs. */
export function certificateFor(host: string): OwnCertificate {
  const before = made.get(host);
  if (before) return before;
  const signer = ownSigner();
  const cert = certify(
    signer,
    nameOf('GoodVibes'),
    // For a program, an address with a dot at the end is a name.
    der(SEQUENCE, OTHER_NAMES, der(BYTES, der(SEQUENCE, ...(isIP(host) ? [der(0x87, addressBytes(host))] : []), ...(isIP(host) === 6 ? [] : ENDS.map((end) => der(0x82, Buffer.from(`${host}${end}`))))))),
    der(SEQUENCE, USES, der(BYTES, der(SEQUENCE, FOR_SERVERS))),
  );
  const certificate = { cert, key: signer.key.export({ type: 'pkcs8', format: 'pem' }).toString() };
  made.set(host, certificate);
  return certificate;
}
