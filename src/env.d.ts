declare module 'heic-decode' {
  type Decoded = { width: number; height: number; data: Uint8ClampedArray }
  type Images = Array<{ width: number; height: number; decode: () => Promise<Decoded> }> & { dispose: () => void }
  const decode: { (options: { buffer: Buffer }): Promise<Decoded>; all: (options: { buffer: Buffer }) => Promise<Images> }
  export default decode
}
declare module 'libheif-js/wasm-bundle' {
  export interface HeifImage {
    get_width(): number
    get_height(): number
    is_primary(): boolean
    has_alpha_channel(): boolean
    is_premultiplied_alpha(): boolean
    display(
      imageData: { data: Uint8ClampedArray; width: number; height: number },
      callback: (displayData: { data: Uint8ClampedArray; width: number; height: number } | null) => void
    ): void
    free(): void
  }
  export interface HeifDecoderContext {
    delete(): void
    isDeleted?: () => boolean
  }
  export interface HeifDecoder {
    decoder: HeifDecoderContext | null
    decode(buffer: Uint8Array | Buffer): HeifImage[]
  }
  const libheif: {
    ready?: Promise<unknown>
    HeifDecoder: new () => HeifDecoder
  }
  export default libheif
}
declare module 'exiftool-vendored.exe' { const path: string; export default path }
interface Window { desktop: import('./shared/types').DesktopApi }
interface Window { quickProgress: import('./shared/types').QuickProgressApi }
