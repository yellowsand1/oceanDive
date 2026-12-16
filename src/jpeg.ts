/** Minimal JPEG dimension reader for the brain's frame images. @module oceanDive/jpeg */

export interface JpegSize {
  width: number
  height: number
}

/**
 * Read the image size from a JPEG's Start Of Frame header without decoding pixels.
 * Walks the marker segments from SOI, skipping APPn, DQT, DHT, COM, etc., and reads
 * the first SOF0–SOF15 frame header (except DHT C4, JPG C8 and DAC CC, which share
 * the range but are not frame headers).
 * @param bytes - complete encoded JPEG bytes.
 * @returns the frame size, or null when the bytes are not a readable JPEG stream.
 */
export function jpegSize(bytes: Uint8Array): JpegSize | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let i = 2
  while (i + 1 < bytes.length) {
    // Markers begin with one or more 0xFF fill bytes.
    if (bytes[i] !== 0xff) return null
    while (i < bytes.length && bytes[i] === 0xff) i += 1
    if (i >= bytes.length) return null
    const marker = bytes[i]!
    i += 1
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // Standalone markers: SOI, EOI, TEM and RSTn carry no length.
      if (marker === 0xd9) return null
      continue
    }
    if (marker === 0xda) return null // SOS: entropy-coded data begins before any frame header we could use
    if (i + 1 >= bytes.length) return null
    const length = (bytes[i]! << 8) | bytes[i + 1]!
    if (length < 2 || i + length > bytes.length) return null
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (length < 7) return null
      const height = (bytes[i + 3]! << 8) | bytes[i + 4]!
      const width = (bytes[i + 5]! << 8) | bytes[i + 6]!
      if (width <= 0 || height <= 0) return null
      return { width, height }
    }
    i += length
  }
  return null
}
