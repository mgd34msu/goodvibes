/** The contents of files as the text they are sent in, and back. */

/** The contents of a file, or of a part of it. `name` is for the message when it can't be read. */
export function blobAsBase64(blob: Blob, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`"${name}" can't be read any more. It was moved, changed or deleted.`));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.readAsDataURL(blob);
  });
}

export function safeAtob(encoded: string): string | null {
  try {
    const clean = encoded.replace(/\s+/g, '');
    if (!clean) return '';
    return atob(clean);
  } catch {
    return null;
  }
}

export function decodeBase64Bytes(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  const dataUriMatch = /^data:[^;,]*;base64,([\s\S]+)$/i.exec(trimmed);
  const b64 = (dataUriMatch ? (dataUriMatch[1] ?? '') : trimmed).replace(/\s+/g, '');
  const decoded = b64 ? safeAtob(b64) : null;
  if (decoded === null) return null;
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return bytes;
}

export function safeBase64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> | null {
  try {
    const clean = base64Url.trim();
    if (!clean) return null;
    const padding = '='.repeat((4 - (clean.length % 4)) % 4);
    const base64 = (clean + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}
