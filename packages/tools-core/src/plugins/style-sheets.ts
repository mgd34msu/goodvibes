import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { MAX_LIMITED_PLUGIN_FILE_BYTES, MAX_PANEL_UI_HTML_BYTES } from './validators.ts';

/** What a plugin's style sheet can use besides other sheets: pictures and fonts, by the ending of their names. */
export const STYLE_SHEET_FILE_TYPES: ReadonlyMap<string, string> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.cur', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
]);

/**
 * Whether a style sheet names another sheet, and not a picture or a font. Bun 1.3 calls an `@import` with a condition
 * or a layer a `url-token`, and what is in `url()`, `image-set()` or `composes: … from` `internal`.
 */
export function isStyleSheetImport(kind: string, address: string): boolean {
  return kind === 'import-rule' || kind === 'url-token' || /\.css(?:[?#]|$)/i.test(address);
}

export interface PathInStyleSheet {
  /** From the sheet's own folder. */
  readonly path: string;
  /** The part of a picture that is meant, with its `#`. */
  readonly fragment: string;
}

/** Where an address in a plugin's style sheet leads. What is in the sheet itself or on the page is `own`. */
export function addressInStyleSheet(address: string, isImport: boolean): 'own' | 'outside' | PathInStyleSheet {
  if (!isImport && /^(?:data:|#)/i.test(address)) return 'own';
  if (/^(?:[/\\]|[a-z][a-z0-9+.-]*:)/i.test(address)) return 'outside';
  const [, name = '', fragment = ''] = /^([^?#]*)(?:\?[^#]*)?(#.*)?$/s.exec(address) ?? [];
  let path = name;
  try {
    path = decodeURIComponent(name);
  } catch {
    // A percent sign that stands for itself.
  }
  return { path: /^\.\.?\//.test(path) ? path : `./${path}`, fragment };
}

export interface LeftOutAddress {
  readonly address: string;
  /** The sheet it is in, from the plugin's folder. */
  readonly styleSheet: string;
  /** Whether it leads out of the plugin. Otherwise it is a file that is neither a picture nor a font. */
  readonly isOutside: boolean;
}

const LONGEST_ADDRESS_SHOWN = 120;

/** What was left out of which sheet and why, one line for each sheet and reason. */
export function leftOutLines(leftOut: readonly LeftOutAddress[]): readonly string[] {
  const lines = new Map<string, { readonly first: LeftOutAddress; readonly addresses: string[] }>();
  for (const one of leftOut) {
    const key = `${one.isOutside} ${one.styleSheet}`;
    const line = lines.get(key) ?? { first: one, addresses: [] };
    line.addresses.push(one.address.length > LONGEST_ADDRESS_SHOWN ? `${one.address.slice(0, LONGEST_ADDRESS_SHOWN)}…` : one.address);
    lines.set(key, line);
  }
  return [...lines.values()].map(({ first, addresses }) => {
    const why = first.isOutside
      ? 'A panel loads nothing from outside. Put the files into the plugin\'s folder and name them by their path from the style sheet.'
      : `A panel can use pictures and fonts there (${[...STYLE_SHEET_FILE_TYPES.keys()].join(', ')}).`;
    return `Left out of the style sheet "${first.styleSheet}": ${addresses.join(', ')}. ${why}`;
  });
}

const STAND_INS = 'style-sheet-address';

/**
 * What the style sheets of one build use. A panel's page loads nothing, so pictures and fonts are written into the
 * sheet. Bun gets a small stand-in for each address, and `writeInto` puts the right text in its place.
 */
export class StyleSheetAddresses {
  /** No sheet can know it, so none can pass for a stand-in. */
  private readonly mark = randomUUID();
  private readonly texts: string[] = [];
  private readonly files = new Map<string, string>();
  private readonly outOfSheets = new Map<string, LeftOutAddress>();
  private bytes = 0;

  get leftOut(): readonly LeftOutAddress[] {
    return [...this.outOfSheets.values()];
  }

  register(build: Bun.PluginBuilder): void {
    build.onLoad({ filter: /.*/, namespace: STAND_INS }, ({ path }) => (path.endsWith('.css')
      ? { contents: '', loader: 'css' }
      : { contents: `${this.mark} ${path.slice(1, -'.png'.length)}`, loader: 'file' }));
  }

  /** The picture or font at `file`, which is read once however often it is used. */
  take(file: string, fragment: string, read: () => Uint8Array): Bun.OnResolveResult {
    let data = this.files.get(file);
    if (data === undefined) {
      const type = STYLE_SHEET_FILE_TYPES.get(extname(file).toLowerCase()) ?? 'application/octet-stream';
      data = `data:${type};base64,${Buffer.from(read()).toString('base64')}`;
      this.files.set(file, data);
    }
    return this.standInFor(data + fragment.replace(/["\\\s]/g, encodeURIComponent));
  }

  leaveOut(one: LeftOutAddress, isImport: boolean): Bun.OnResolveResult {
    this.outOfSheets.set(`${one.styleSheet}\n${one.address}`, one);
    return isImport ? { path: '/left-out.css', namespace: STAND_INS } : this.standInFor('data:,');
  }

  writeInto(css: string): string {
    if (this.texts.length === 0) return css;
    const written = css.replace(/"data:image\/png;base64,([A-Za-z0-9+/=]{50,80})"/g, (all, coded: string) => {
      const [mark, at] = Buffer.from(coded, 'base64').toString('latin1').split(' ');
      const text = mark === this.mark ? this.texts[Number(at)] : undefined;
      return text === undefined ? all : `"${text}"`;
    });
    assertFitsIntoPage(Buffer.byteLength(written));
    return written;
  }

  /** Bun writes a small file with the name of a picture into the sheet by itself. */
  private standInFor(text: string): Bun.OnResolveResult {
    this.bytes += text.length;
    assertFitsIntoPage(this.bytes);
    this.texts.push(text);
    return { path: `/${this.texts.length - 1}.png`, namespace: STAND_INS };
  }
}

/** A panel shows a page of 2 MB with its sheet in it. */
function assertFitsIntoPage(bytes: number): void {
  const most = MAX_LIMITED_PLUGIN_FILE_BYTES - MAX_PANEL_UI_HTML_BYTES;
  if (bytes <= most) return;
  throw new Error(
    `The plugin's style sheets come to more than ${most / 1024} KB with the pictures and fonts written into them. Use smaller files, or fewer.`,
  );
}

function endOfDoctype(page: string): number {
  let at = 0;
  for (;;) {
    while (at < page.length && /\s/.test(page.charAt(at))) at += 1;
    if (!page.startsWith('<!--', at)) break;
    const end = page.indexOf('-->', at + 4);
    if (end < 0) return 0;
    at = end + 3;
  }
  if (page.slice(at, at + 9).toLowerCase() !== '<!doctype') return 0;
  return page.indexOf('>', at) + 1;
}

/** The page of a panel with the plugin's style sheet in it, before the page's own content and styles. */
export function pageWithStyleSheet(page: string, css: string): string {
  const at = endOfDoctype(page);
  return `${page.slice(0, at)}<style>${css.replace(/<\/(?=style)/gi, '<\\/')}</style>${page.slice(at)}`;
}
