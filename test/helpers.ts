/**
 * Shared test utilities: minimal SMF chunk builders and a tempo lookup.
 * Kept byte-faithful to the hand-crafted fixtures the suite used before the
 * vitest migration, so the decode-level assertions stay meaningful.
 */
import type { ParsedMidi } from '../src/midi.js'

/** Find the tempo meta event of a parsed file, if any (0x51 meta). */
export function tempoOf(parsed: ParsedMidi): number | null {
  for (const track of parsed.tracks) {
    for (const ev of track.raw) {
      if (ev.type === 'meta' && ev.metaType === 0x51) return ev.bpm as number | null
    }
  }
  return null
}

/** MThd header: format, track count, division. */
export function headerChunk(format: number, tracks: number, division: number): Buffer {
  const buf = Buffer.alloc(14)
  buf.write('MThd', 0, 'binary')
  buf.writeUInt32BE(6, 4)
  buf.writeUInt16BE(format, 8)
  buf.writeUInt16BE(tracks, 10)
  buf.writeUInt16BE(division, 12)
  return buf
}

/**
 * MTrk chunk. Pass `declaredLength` to lie about the body length (for
 * overrun tests); otherwise a helper body (like the empty EOT track) works too.
 */
export function trackChunk(body: number[] | Buffer, declaredLength?: number): Buffer {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
  const head = Buffer.alloc(4)
  head.writeUInt32BE(declaredLength ?? bytes.length)
  return Buffer.concat([Buffer.from('MTrk', 'binary'), head, bytes])
}

/** Concatenate header + tracks into a complete .mid buffer. */
export function smf(parts: Buffer[], format = 1, tracks = 1, division = 0x01e0): Buffer {
  return Buffer.concat([headerChunk(format, tracks, division), ...parts])
}