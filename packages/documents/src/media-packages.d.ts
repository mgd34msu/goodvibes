/** The parts of the packages for pictures and PDFs that are used and come without types of their own, or not with all. */
declare module 'utif2' {
  const UTIF: import('./tiff-unpack.ts').Utif;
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

declare module 'jxl-oxide-wasm/module.wasm' {
  const path: string;
  export default path;
}

declare module 'libheif-js/libheif-wasm/libheif.js' {
  /** The functions of the library itself. All numbers but sizes and kinds are addresses in its memory; `problem` is where it writes what went wrong. */
  export interface Heif {
    readonly HEAPU8: Uint8Array;
    _malloc(size: number): number;
    _heif_context_alloc(): number;
    _heif_context_read_from_memory_without_copy(problem: number, context: number, bytes: number, size: number, options: number): void;
    _heif_context_get_primary_image_handle(problem: number, context: number, into: number): void;
    _heif_image_handle_get_width(handle: number): number;
    _heif_image_handle_get_height(handle: number): number;
    _heif_image_handle_get_image_tiling(problem: number, handle: number, isTurned: number, into: number): void;
    _heif_image_handle_decode_image_tile(problem: number, handle: number, into: number, colours: number, kind: number, options: number, column: number, row: number): void;
    _heif_decode_image(problem: number, handle: number, into: number, colours: number, kind: number, options: number): void;
    _heif_image_get_width(image: number, plane: number): number;
    _heif_image_get_height(image: number, plane: number): number;
    _heif_image_get_plane_readonly(image: number, plane: number, lineSizeInto: number): number;
    _heif_image_release(image: number): void;
  }
  const start: (options: { readonly wasmBinary: ArrayBuffer }) => Heif | Promise<Heif>;
  export default start;
}
