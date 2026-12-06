/**
 * bundle-archive.ts
 *
 * A capability bundle is one pinned byte stream: a tar archive (what `git
 * archive` produces, and what `tar -cf` makes) whose member
 * {@link BUNDLE_MANIFEST_MEMBER} is the capability manifest and whose other
 * regular files are the payload installed under the entry's directory. A bare
 * manifest (the bytes are the JSON document itself) is a bundle with no payload.
 *
 * Only what installs as plain files is accepted: regular files and directories.
 * A link, a device, an absolute path or a path that climbs out with `..` is
 * refused, so unpacking can never write outside the install directory.
 */

/** The archive member that holds the capability manifest. */
export const BUNDLE_MANIFEST_MEMBER = 'goodvibes-bundle.json';

/** The unpacked contents of a verified bundle. */
export interface BundleArchive {
  /** The manifest document, still unvalidated. */
  readonly manifest: unknown;
  /** Payload files by relative path (the manifest member included, so it is installed beside them). */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

const BLOCK = 512;
const decoder = new TextDecoder();

function field(header: Uint8Array, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return decoder.decode(end === -1 ? raw : raw.subarray(0, end));
}

function octal(header: Uint8Array, offset: number, length: number): number {
  const text = field(header, offset, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new Error('bundle archive has a malformed size field');
  return text ? parseInt(text, 8) : 0;
}

/** A member path as it will be written under the install directory, or an error for one that could escape it. */
function safeMemberPath(raw: string, isDirectory = false): string {
  if (raw.includes('\0')) {
    throw new Error(`bundle archive member '${raw.replaceAll('\0', '\\0')}' is refused: members must be relative paths inside the bundle`);
  }
  if (!isDirectory && raw.endsWith('/')) {
    throw new Error(`bundle archive member '${raw}' is refused: regular file paths must not end with '/'`);
  }
  const withoutLeadingDot = raw.replace(/^(?:\.\/)+/, '');
  const path = isDirectory ? withoutLeadingDot.replace(/\/$/, '') : withoutLeadingDot;
  if (path === '' || path === '.') {
    if (isDirectory && (raw === '.' || /^(?:\.\/)+$/.test(raw) || /^(?:\.\/)+\.$/.test(raw))) {
      return '';
    }
    throw new Error(`bundle archive member '${raw}' is refused: members must be relative paths inside the bundle`);
  }
  if (
    path.startsWith('/')
    || path.includes('\\')
    || /^[A-Za-z]:/.test(path)
    || path.split('/').some((part) => part === '.' || part === '..' || part === '')
  ) {
    throw new Error(`bundle archive member '${raw}' is refused: members must be relative paths inside the bundle`);
  }
  return path;
}

/** Path overrides carried by a pax extended header (`path=` records), parsed by UTF-8 byte length. */
function parsePaxHeader(data: Uint8Array, isGlobal: boolean): string | undefined {
  let found: string | undefined;
  for (let index = 0; index < data.length;) {
    const space = data.indexOf(0x20, index);
    if (space === -1 || space === index) {
      throw new Error('bundle archive has a malformed pax extended header');
    }
    const lengthText = decoder.decode(data.subarray(index, space));
    if (!/^[0-9]+$/.test(lengthText)) {
      throw new Error('bundle archive has a malformed pax extended header');
    }
    const length = Number(lengthText);
    if (
      !Number.isSafeInteger(length)
      || length <= space - index + 1
      || index + length > data.length
      || data[index + length - 1] !== 0x0a
    ) {
      throw new Error('bundle archive has a malformed pax extended header');
    }
    const record = decoder.decode(data.subarray(space + 1, index + length - 1));
    if (record.startsWith('size=') || record.startsWith('linkpath=')) {
      throw new Error(`bundle archive pax header '${record.slice(0, record.indexOf('='))}' override is refused`);
    }
    if (record.startsWith('path=')) {
      if (isGlobal) {
        throw new Error('bundle archive global pax header path override is refused');
      }
      found = record.slice('path='.length);
    }
    index += length;
  }
  return found;
}

function readTar(bytes: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const directories = new Set<string>();
  let offset = 0;
  let nextPath: string | undefined;
  let hasPendingPax = false;

  const ensureNoAncestorFileConflict = (memberPath: string): void => {
    const parts = memberPath.split('/');
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/');
      if (files.has(ancestor)) {
        throw new Error(`bundle archive member '${memberPath}' conflicts with file '${ancestor}'`);
      }
      directories.add(ancestor);
    }
  };

  while (offset + BLOCK <= bytes.length) {
    const header = bytes.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + BLOCK;
    if (dataStart + size > bytes.length) throw new Error('bundle archive is truncated');
    const data = bytes.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      if (hasPendingPax) throw new Error('bundle archive has a duplicate pax extended header');
      nextPath = parsePaxHeader(data, false);
      hasPendingPax = true;
      continue;
    }
    if (type === 'g') {
      if (hasPendingPax) throw new Error('bundle archive has a dangling pax extended header');
      parsePaxHeader(data, true);
      continue; // global header (git archive writes the commit id here)
    }
    const prefix = field(header, 345, 155);
    const name = nextPath ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    nextPath = undefined;
    hasPendingPax = false;
    if (type === '5') {
      const dirPath = safeMemberPath(name, true);
      if (dirPath) {
        if (files.has(dirPath)) {
          throw new Error(`bundle archive directory '${dirPath}' conflicts with a file of the same name`);
        }
        ensureNoAncestorFileConflict(dirPath);
        directories.add(dirPath);
      }
      continue;
    }
    if (type !== '0' && type !== '\0') {
      throw new Error(`bundle archive member '${name}' is refused: only regular files and directories are installed`);
    }
    const path = safeMemberPath(name, false);
    if (files.has(path)) {
      throw new Error(`bundle archive contains duplicate member '${path}'`);
    }
    if (directories.has(path)) {
      throw new Error(`bundle archive member '${path}' conflicts with a directory of the same name`);
    }
    ensureNoAncestorFileConflict(path);
    files.set(path, data.slice());
  }
  if (hasPendingPax) {
    throw new Error('bundle archive has a dangling pax extended header');
  }
  return files;
}

/** True when the bytes look like a tar archive (the ustar magic at its fixed offset). */
function isTar(bytes: Uint8Array): boolean {
  return bytes.length >= BLOCK && decoder.decode(bytes.subarray(257, 262)) === 'ustar';
}

/**
 * Read verified bundle bytes. Throws with a plain reason when the bytes are
 * neither a tar archive holding {@link BUNDLE_MANIFEST_MEMBER} nor a bare JSON
 * manifest, or when a member could escape the install directory.
 */
export function readBundleArchive(bytes: Uint8Array): BundleArchive {
  if (!isTar(bytes)) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(decoder.decode(bytes));
    } catch {
      throw new Error(`the bundle is neither a tar archive holding ${BUNDLE_MANIFEST_MEMBER} nor a JSON manifest`);
    }
    return { manifest, files: new Map([[BUNDLE_MANIFEST_MEMBER, bytes]]) };
  }
  const files = readTar(bytes);
  const manifestBytes = files.get(BUNDLE_MANIFEST_MEMBER);
  if (!manifestBytes) throw new Error(`the bundle archive has no ${BUNDLE_MANIFEST_MEMBER} at its top level`);
  let manifest: unknown;
  try {
    manifest = JSON.parse(decoder.decode(manifestBytes));
  } catch {
    throw new Error(`the bundle's ${BUNDLE_MANIFEST_MEMBER} is not valid JSON`);
  }
  return { manifest, files };
}
