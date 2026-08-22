/**
 * Regression anchors — defects found in review and since fixed. Real
 * assertions now: if one of these ever regresses, the test flips red.
 *
 * Migrated 1:1 from src/self-test.ts section 12.
 */
import { describe, it, expect } from 'vitest'
import { buildMidi, parseMidi, notesFromParsed, applyEdits, compareMidi } from '../src/midi.js'
import { renderMidi } from '../src/synth.js'
import { trackChunk, smf } from './helpers.js'

describe('12) regression anchors (defects found in review and fixed)', () => {
  // Defect 1 (fixed): the synth shared ONE phase accumulator across all
  // harmonics, so every voice sounded at (Σ harmonic multipliers) × pitch —
  // A4 (440Hz, piano Σ=15) peaked at 6600Hz. Now the fundamental must carry
  // the dominant spectral energy near the true pitch.
  it('synth pitch: A4 (440Hz) dominant bin, NOT 15×440=6600Hz', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
      { name: 't', channel: 0, program: 0, notes: [{ beat: 0, pitch: 69, beats: 1 }] },
    ])
    const audio = renderMidi(parseMidi(buf), { sampleRate: 44100, gain: 0.9 })
    const sr = audio.sampleRate
    const bins: [number, number][] = []
    for (let f = 100; f <= 12000; f += 10) {
      let re = 0, im = 0
      const w = 2 * Math.PI * f / sr
      for (let i = 0; i < sr; i += 16) {
        const v = (audio.pcm[i * 2] + audio.pcm[i * 2 + 1]) / 2
        re += v * Math.cos(w * i)
        im -= v * Math.sin(w * i)
      }
      bins.push([f, re * re + im * im])
    }
    bins.sort((a, b) => b[1] - a[1])
    expect(bins[0][0]).toBeGreaterThanOrEqual(420)
    expect(bins[0][0]).toBeLessThanOrEqual(460)
  })

  // Defect 2 (fixed): compareMidi normalized B-side ticks with A's division,
  // so cross-division pairs misreported an IDENTICAL note as "retune C4→C4".
  it('cross-division identical note → unchanged (no phantom retune/move)', () => {
    const A = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: [{ tick: 480, pitch: 60, duration: 480 }] }])
    const B = buildMidi({ format: 1, division: 240 }, [{ name: 'm', channel: 0, notes: [{ tick: 240, pitch: 60, duration: 240 }] }])
    const d = compareMidi(parseMidi(A), parseMidi(B))
    expect(d.normalized).toBe(true)
    expect(d.summary.unchanged).toBe(1)
    expect(d.summary.suggestedRetunes).toBe(0)
    expect(d.summary.added).toBe(0)
    expect(d.summary.removed).toBe(0)
  })

  // Defect 3 (fixed): a same-pitch retrigger without an intervening note-off
  // silently dropped the first note (data loss through edit/compare). Both
  // notes must survive with their true durations.
  it('same-pitch retrigger without note-off keeps BOTH notes (no data loss)', () => {
    const body = [
      0x00, 0x90, 0x3c, 0x50,             // on C4 v80 @0
      0x64, 0x90, 0x3c, 0x40,             // delta 100, on C4 v64 (no off in between)
      0x83, 0x74, 0x80, 0x3c, 0x00,       // delta 500, off @600
      0x00, 0xff, 0x2f, 0x00,
    ]
    const ns = notesFromParsed(parseMidi(smf([trackChunk(body)])))
    expect(ns).toHaveLength(2)
    expect(ns[0].velocity).toBe(80)
    expect(ns[0].tick).toBe(0)
    expect(ns[0].duration).toBe(100)
    expect(ns[1].velocity).toBe(64)
    expect(ns[1].tick).toBe(100)
    expect(ns[1].duration).toBe(500)
  })

  // Defect 4 (fixed): the where-filter beatMin/beatMax assumed division 480;
  // on a 240-div file the beat-1 note was never matched. Filters must honor
  // the file's own division.
  it('beatMin/beatMax honors the file division (beat-1 note removed on 240-div)', () => {
    const buf = buildMidi({ format: 1, division: 240 }, [{ name: 'm', channel: 0, notes: [
      { tick: 0, pitch: 60, duration: 240 },
      { tick: 240, pitch: 62, duration: 240 }, // beat 1 @ div 240
    ]}])
    const filtered = applyEdits(parseMidi(buf), [{ op: 'remove_notes', where: { beatMin: 1, beatMax: 1 } }])
    const remaining = notesFromParsed(parseMidi(filtered))
    expect(remaining).toHaveLength(1)
    expect(remaining[0].pitch).toBe(60)
  })

  // Defect 5 (fixed): set_velocity value 0 encoded a velocity-0 note-on
  // (= note-off) and silently dropped every targeted note; now clamped to 1.
  it('set_velocity value 0 clamps to 1 (note survives)', () => {
    const buf = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: [
      { beat: 0, pitch: 60, beats: 1, velocity: 100 },
    ]}])
    const edited = applyEdits(parseMidi(buf), [{ op: 'set_velocity', value: 0, where: { track: 0 } }])
    const ns = notesFromParsed(parseMidi(edited))
    expect(ns).toHaveLength(1)
    expect(ns[0].velocity).toBe(1)
  })

  // Defect 6 (fixed): the voice clock sv.t never advanced, so the attack never
  // completed — every note was SILENT for its whole duration and only the
  // release tail (at the note's END) sounded, a decaying blip in the wrong
  // place. The note body must be audible at its true position.
  it('synth envelope: note body (t 0.2–0.3s) is audible, not silent', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
      { name: 't', channel: 0, program: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] },
    ])
    const audio = renderMidi(parseMidi(buf), { sampleRate: 44100, gain: 0.9 })
    // 1 beat @120bpm = 0.5s: body window [0.2s, 0.3s] must be non-silent.
    const body = audio.pcm.slice(Math.floor(0.2 * 44100) * 2, Math.floor(0.3 * 44100) * 2)
    const bodyRms = Math.sqrt(body.reduce((a, v) => a + v * v, 0) / body.length)
    expect(bodyRms).toBeGreaterThan(0.001)
  })
})