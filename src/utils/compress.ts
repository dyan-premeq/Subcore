const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

export function compressText(text: string): Uint8Array {
  return Bun.zstdCompressSync(encoder.encode(text))
}

export function decompressText(content: Uint8Array): string {
  return decoder.decode(Bun.zstdDecompressSync(content))
}
