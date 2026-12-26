/** The parts of the packages for pictures and PDFs that are used and come without types of their own, or not with all. */
declare module 'utif2' {
  const UTIF: import('./tiff-pages.ts').Utif;
  export default UTIF;
}

declare module '@hyzyla/pdfium/pdfium.wasm' {
  const path: string;
  export default path;
}

declare module 'libheif-js/libheif-wasm/libheif.wasm' {
  const path: string;
  export default path;
}

declare module '@jsquash/avif/codec/dec/avif_dec.wasm' {
  const path: string;
  export default path;
}

declare module 'libheif-js/libheif-wasm/libheif.js' {
  interface Pixels {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
  }
  interface HeifImage {
    is_primary(): boolean;
    get_width(): number;
    get_height(): number;
    display(into: Pixels, done: (shown: Pixels | null) => void): void;
  }
  interface Heif {
    readonly HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] };
  }
  const start: (options: { readonly wasmBinary: ArrayBuffer }) => Heif | Promise<Heif>;
  export default start;
}
