/**
 * midi-studio synthesis tests — WAV rendering, tempo maps, polyphony caps,
 * sample-rate handling and the host playback probe.
 *
 * Migrated 1:1 from src/self-test.ts sections 8, 8.5 and 9.
 */
import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildMidi, parseMidi, notesFromParsed } from '../src/midi.js'
import { renderMidi, renderMidiToWav, detectPlayback } from '../src/synth.js'
import { trackChunk, smf } from './helpers.js'

let tmp: string

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'midi-studio-synth-'))
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('8) synth render → WAV', () => {
  const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
    { name: 't', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 1 },
      { beat: 1, pitch: 64, beats: 1 },
      { beat: 2, pitch: 67, beats: 1 },
    ]},
  ])

  it('emits a valid WAV header (RIFF/WAVE)', () => {
    const { wav } = renderMidiToWav(buf, { gain: 0.9 })
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
  })

  it('is stereo 16-bit PCM at 44100 Hz', () => {
    const { wav } = renderMidiToWav(buf, { gain: 0.9 })
    expect(wav.readUInt16LE(22)).toBe(2)
    expect(wav.readUInt16LE(34)).toBe(16)
    expect(wav.readUInt32LE(24)).toBe(44100)
  })

  it('renders ≈ 3 beats @ 120bpm ≈ 1.5s', () => {
    const { durationSeconds } = renderMidiToWav(buf, { gain: 0.9 })
    expect(durationSeconds).toBeGreaterThan(1.4)
    expect(durationSeconds).toBeLessThan(1.7)
  })

  it('is non-silent and unclipped', () => {
    const { wav } = renderMidiToWav(buf, { gain: 0.9 })
    let peak = 0
    for (let i = 44; i < wav.length; i += 2) {
      peak = Math.max(peak, Math.abs(wav.readInt16LE(i)) / 32767)
    }
    expect(peak).toBeGreaterThan(0.01)
    expect(peak).toBeLessThan(1.0)
  })

  it('writes the WAV to disk', () => {
    const { wav } = renderMidiToWav(buf, { gain: 0.9 })
    const out = join(tmp, 'out.wav')
    writeFileSync(out, wav)
    expect(existsSync(out)).toBe(true)
  })
})

describe('8.5) rendering edge cases', () => {
  it('honors a mid-file tempo change (1 beat @120 + 1 beat @60 = 1.5s)', () => {
    const bpmBytes = (us: number) => [(us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]
    const body = [
      0x00, 0xff, 0x51, 0x03, ...bpmBytes(500_000),         // 120 bpm
      0x00, 0xff, 0x58, 0x04, 4, 2, 24, 8,
      0x00, 0x90, 0x3c, 0x64,                                // note on
      0x83, 0x60, 0xff, 0x51, 0x03, ...bpmBytes(1_000_000), // 60 bpm @ tick 480
      0x83, 0x60, 0x80, 0x3c, 0x00,                          // note off @ tick 960
      0x00, 0xff, 0x2f, 0x00,
    ]
    const parsed = parseMidi(smf([trackChunk(body)]))
    const audio = renderMidi(parsed, { sampleRate: 44100 })
    expect(Math.abs(audio.durationSeconds - 1.5)).toBeLessThan(0.05)
    expect(notesFromParsed(parsed)[0].duration).toBe(960)
  })

  it('renders a 200-voice chord without crashing (cap 96)', () => {
    const denseTrack = { name: 'd', channel: 0, notes: Array.from({ length: 200 }, (_, i) => ({ beat: 0, pitch: 40 + (i % 40), beats: 2 })) }
    const dense = renderMidi(parseMidi(buildMidi({}, [denseTrack])), { sampleRate: 8000 })
    expect(dense.pcm.length).toBeGreaterThan(0)
  })

  it('renders an empty file as a 0s WAV with a +1s silence tail', () => {
    const empty = renderMidiToWav(buildMidi({}, [{ name: 'e', notes: [] }]), { sampleRate: 8000 })
    expect(empty.durationSeconds).toBe(0)
    expect(empty.wav.length).toBe(44 + 8000 * 2 * 2)
    expect(empty.wav.toString('ascii', 0, 4)).toBe('RIFF')
  })

  it('honors a 32k sample rate', () => {
    const lo = renderMidiToWav(buildMidi({}, [{ notes: [{ beat: 0, pitch: 60, beats: 1 }] }]), { sampleRate: 32000 })
    expect(lo.wav.readUInt32LE(24)).toBe(32000)
  })
})

describe('9) playback probe (host facts)', () => {
  it('returns the probe shape (players array + device boolean)', () => {
    const probe = detectPlayback()
    expect(Array.isArray(probe.players)).toBe(true)
    expect(typeof probe.device).toBe('boolean')
    console.log(`     probe: ${probe.details}`)
  })
})