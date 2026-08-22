/**
 * midi-studio library tests — SMF encoding/decoding, edit ops, merge_file and
 * compareMidi (the "what did the human change?" primitive).
 *
 * Migrated 1:1 from src/self-test.ts sections 1–7, 10 and 10.5: same fixtures,
 * same expected values. Sections kept their original numbering so traceability
 * to the old suite (and to the README) survives.
 */
import { describe, it, expect } from 'vitest'
import {
  buildMidi,
  parseMidi,
  notesFromParsed,
  summarize,
  applyEdits,
  compareMidi,
  vlqEncode,
  vlqDecode,
} from '../src/midi.js'
import type { EditOp, ParsedMidi } from '../src/midi.js'
import { tempoOf, trackChunk, smf } from './helpers.js'

describe('1) SMF round-trip', () => {
  const model = [
    { name: 'melody', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 0.5, velocity: 110 },
      { beat: 0.5, pitch: 62, beats: 0.5, velocity: 95 },
      { beat: 1, pitch: 64, beats: 0.5 },
      { beat: 1.5, pitch: 67, beats: 1, velocity: 100 },
    ]},
    { name: 'bass', channel: 1, program: 32, notes: [
      { beat: 0, pitch: 36, beats: 1 },
      { beat: 1, pitch: 38, beats: 1 },
      { beat: 2, pitch: 40, beats: 2 }, // overlaps the next bar start
    ]},
  ]

  it('parses the 7 notes back from the encoded buffer', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 100, timeSignature: [4, 2] }, model)
    const notes = notesFromParsed(parseMidi(buf))
    expect(notes).toHaveLength(7)
    expect(buf.toString('ascii', 0, 4)).toBe('MThd')
  })

  it('writes sane headers (format 1, division 480)', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 100, timeSignature: [4, 2] }, model)
    const parsed = parseMidi(buf)
    expect(parsed.format).toBe(1)
    expect(parsed.division).toBe(480)
  })

  it('keeps track names and GM programs', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 100, timeSignature: [4, 2] }, model)
    const parsed = parseMidi(buf)
    expect(parsed.tracks[0].name).toBe('melody')
    expect(parsed.tracks[1].name).toBe('bass')
    expect(parsed.tracks[0].program).toBe(0)
    expect(parsed.tracks[1].program).toBe(32)
  })

  it('round-trips position and velocity of the first note (C4 @ 0, 0.5 beat)', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 100, timeSignature: [4, 2] }, model)
    const first = notesFromParsed(parseMidi(buf)).find((n) => n.pitch === 60)
    expect(first).toBeDefined()
    expect(first!.tick).toBe(0)
    expect(first!.duration).toBe(240)
    expect(first!.velocity).toBe(110)
  })

  it('round-trips overlapping durations (bass 2 beats = 960 ticks)', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 100, timeSignature: [4, 2] }, model)
    const bass = notesFromParsed(parseMidi(buf)).find((n) => n.pitch === 40)
    expect(bass).toBeDefined()
    expect(bass!.duration).toBe(960)
  })

  it('summarizes duration: 4 beats @ 100bpm ≈ 2.4s', () => {
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 100, timeSignature: [4, 2] }, model)
    const sum = summarize(parseMidi(buf))
    expect(Math.abs(sum.durationSeconds - 2.4)).toBeLessThan(0.05)
  })
})

describe('2) format 0 with two channels', () => {
  const buf = buildMidi({ format: 0, division: 480, tempoBpm: 90 }, [
    { name: 'a', channel: 0, program: 40, notes: [{ beat: 0, pitch: 60, beats: 1 }] },
    { name: 'b', channel: 3, program: 32, notes: [{ beat: 0.5, pitch: 38, beats: 1 }] },
  ])

  it('collapses into a single track', () => {
    expect(parseMidi(buf).tracks).toHaveLength(1)
  })

  it('preserves both channels (0 and 3)', () => {
    const notes = notesFromParsed(parseMidi(buf))
    expect(notes.some((n) => n.pitch === 60 && n.channel === 0)).toBe(true)
    expect(notes.some((n) => n.pitch === 38 && n.channel === 3)).toBe(true)
  })

  it('keeps both program changes in order', () => {
    const programs = parseMidi(buf).tracks[0].raw.filter((e) => e.type === 'program_change')
    expect(programs).toHaveLength(2)
    expect((programs[1] as { program: number }).program).toBe(32)
  })
})

describe('3) decode details: running status / sysex / SMPTE / VLQ', () => {
  // Hand-crafted (valid) track: program change; note-on; running-status
  // retrigger of the same pitch; sysex; note-off one quarter later; EOT.
  const events: number[][] = [
    [0x00, 0xc0, 0x05],                          // program change ch0 → program 5
    [0x00, 0x90, 0x3c, 0x50],                    // note on C4 vel 80
    [0x00, 0x3c, 0x40],                          // running status → note on C4 vel 64
    [0x00, 0xf0, 0x02, 0x01, 0x02],              // sysex
    [0x83, 0x60, 0x80, 0x3c, 0x00],              // delta 480, note off C4
    [0x00, 0xff, 0x2f, 0x00],                    // End of Track
  ]
  const parsed = parseMidi(smf([trackChunk(events.flat())]))

  it('decodes the running-status retrigger (first note kept at 1 tick, vel 80)', () => {
    const ns = notesFromParsed(parsed)
    expect(ns).toHaveLength(2)
    expect(ns[0].velocity).toBe(80)
    expect(ns[0].duration).toBe(1)
    expect(ns[1].velocity).toBe(64)
    expect(ns[1].duration).toBe(480)
  })

  it('parses the program change', () => {
    expect(parsed.tracks[0].program).toBe(5)
  })

  it('keeps the sysex event', () => {
    expect(parsed.tracks[0].raw.some((e) => e.type === 'sysex')).toBe(true)
  })

  it('decodes the explicit note-off with channel and pitch', () => {
    expect(parsed.tracks[0].raw.some((e) => e.type === 'note_off' && e.pitch === 60)).toBe(true)
  })

  it('treats a velocity-0 note-on as a note-off (no phantom note)', () => {
    const v0 = buildMidi({ format: 1 }, [{ channel: 0, notes: [{ tick: 0, pitch: 64, duration: 10, velocity: 0 }] }])
    expect(notesFromParsed(parseMidi(v0))).toHaveLength(0)
  })

  it('round-trips VLQ boundaries 0/127/128/16383/0x0FFFFFFF', () => {
    for (const v of [0, 127, 128, 16383, 0x0FFFFFFF]) {
      expect(vlqDecode(Buffer.from(vlqEncode(v)), 0).value).toBe(v)
    }
  })

  it('rejects negative VLQ values', () => {
    expect(() => vlqEncode(-1)).toThrow()
  })

  it('rejects VLQ beyond the 4-byte SMF limit', () => {
    expect(() => vlqEncode(0x10000000)).toThrow(/4-byte/)
  })

  it('parses SMPTE division (fps 25, 40 ticks/frame), not guessed', () => {
    const smpte = Buffer.concat([
      Buffer.from('MThd\x00\x00\x00\x06\x00\x01\x00\x01\xe7\x28', 'binary'),
      Buffer.from('MTrk\x00\x00\x00\x04\x00\xff\x2f\x00', 'binary'),
    ])
    const p = parseMidi(smpte)
    expect(p.tickType).toBe('smpte')
    expect(p.fps).toBe(25)
    expect(p.ticksPerFrame).toBe(40)
  })
})

describe('4) malformed / hostile inputs', () => {
  it('rejects an empty buffer', () => {
    expect(() => parseMidi(new Uint8Array(0))).toThrow(/not a Standard MIDI File/)
  })

  it('rejects a 7-byte truncated buffer', () => {
    expect(() => parseMidi(new Uint8Array(7))).toThrow()
  })

  it('rejects bad magic bytes', () => {
    expect(() => parseMidi(Buffer.from('XXXX' + '\x00\x00\x00\x06\x00\x00\x00\x00\x01\xe0'))).toThrow()
  })

  it('rejects a bad MThd length', () => {
    expect(() => parseMidi(Buffer.from('MThd' + '\x00\x00\x00\x02\x00\x00\x00\x00\x01\xe0'))).toThrow()
  })

  it('rejects a track chunk that overruns the file', () => {
    const buf = smf([trackChunk([0x00, 0xff, 0x2f, 0x00], 0x20)])
    expect(() => parseMidi(buf)).toThrow(/overruns/)
  })

  it('rejects a dangling continuation byte (truncated VLQ)', () => {
    const buf = smf([trackChunk([0x80, 0x80])])
    expect(() => parseMidi(buf)).toThrow(/VLQ/)
  })
})

describe('5) buildMidi guard rails', () => {
  it('rejects pitch 128', () => {
    expect(() => buildMidi({}, [{ notes: [{ tick: 0, pitch: 128, duration: 1 }] }])).toThrow()
  })

  it('rejects velocity 200', () => {
    expect(() => buildMidi({}, [{ notes: [{ tick: 0, pitch: 60, duration: 1, velocity: 200 }] }])).toThrow()
  })

  it('rejects negative ticks', () => {
    expect(() => buildMidi({}, [{ notes: [{ tick: -4, pitch: 60, duration: 1 }] }])).toThrow()
  })

  it('rejects a note without duration', () => {
    expect(() => buildMidi({}, [{ notes: [{ tick: 0, pitch: 60 }] }])).toThrow()
  })

  it('falls back to 120 BPM when tempoBpm is 0', () => {
    const t0 = parseMidi(buildMidi({ tempoBpm: 0 }, [{ notes: [{ beat: 0, pitch: 60, beats: 1 }] }]))
    expect(tempoOf(t0)).toBe(120)
  })

  it('rounds fractional beats to ticks (1.5 → 720, 0.25 → 120)', () => {
    const frac = buildMidi({ division: 480 }, [{ notes: [{ beat: 1.5, pitch: 60, beats: 0.25 }] }])
    const fn = notesFromParsed(parseMidi(frac))[0]
    expect(fn.tick).toBe(720)
    expect(fn.duration).toBe(120)
  })

  it('clamps a 0-beat duration to 1 tick', () => {
    const zero = buildMidi({ division: 480 }, [{ notes: [{ beat: 0, pitch: 60, beats: 0 }] }])
    expect(notesFromParsed(parseMidi(zero))[0].duration).toBe(1)
  })
})

describe('6) edit ops', () => {
  const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
    { name: 't', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 1, velocity: 100 },
      { beat: 1, pitch: 64, beats: 1, velocity: 90 },
      { beat: 2, pitch: 67, beats: 1, velocity: 80 },
    ]},
  ])
  const edited = applyEdits(parseMidi(buf), [
    { op: 'transpose', semitones: 2, where: { track: 0 } },
    { op: 'set_velocity', where: { track: 0 }, scale: 0.5 },
    { op: 'quantize', where: { track: 0 }, grid: 1 },
    { op: 'move', where: { pitch: 62 }, deltaTicks: 240 },
    { op: 'remove_notes', where: { pitch: 69 } },
    { op: 'set_channel', channel: 5, where: { track: 0 } },
    { op: 'set_program', program: 41, track: 0 },
  ])

  it('applies the transpose (60 → 62)', () => {
    const notes = notesFromParsed(parseMidi(edited))
    expect(notes.some((n) => n.pitch === 62)).toBe(true)
  })

  it('removes the transposed-out note (67 → 69)', () => {
    expect(notesFromParsed(parseMidi(edited)).some((n) => n.pitch === 69)).toBe(false)
  })

  it('moves every note to channel 5', () => {
    expect(notesFromParsed(parseMidi(edited)).every((n) => n.channel === 5)).toBe(true)
  })

  it('scales velocity (100 → 50)', () => {
    const notes = notesFromParsed(parseMidi(edited))
    expect(notes.find((n) => n.pitch === 62)?.velocity).toBe(50)
  })
})

describe('6.5) edit edge cases', () => {
  const buf = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: [
    { beat: 0, pitch: 60, beats: 1, velocity: 100 },
    { beat: 1, pitch: 64, beats: 1, velocity: 90 },
    { beat: 2, pitch: 67, beats: 1, velocity: 80 },
  ]}])

  it('clamps negative moves at tick 0', () => {
    const moved = applyEdits(parseMidi(buf), [{ op: 'move', deltaTicks: -9999, where: { track: 0 } }])
    expect(notesFromParsed(parseMidi(moved)).every((n) => n.tick === 0)).toBe(true)
  })

  it('rejects an out-of-range transpose', () => {
    expect(() => applyEdits(parseMidi(buf), [{ op: 'transpose', semitones: 100, where: { track: 0 } }])).toThrow()
  })

  it('rejects an unknown op', () => {
    expect(() => applyEdits(parseMidi(buf), [{ op: 'frobnicate' } as unknown as EditOp])).toThrow()
  })

  it('rejects add_notes with an invalid pitch', () => {
    expect(() => applyEdits(parseMidi(buf), [{ op: 'add_notes', track: 0, notes: [{ tick: 0, pitch: 200, duration: 1 }] }])).toThrow()
  })

  it('honors where beatMin/beatMax filters (only the beat-0 note removed)', () => {
    const filtered = applyEdits(parseMidi(buf), [{ op: 'remove_notes', where: { beatMin: 0, beatMax: 0 } }])
    expect(notesFromParsed(parseMidi(filtered))).toHaveLength(2)
  })

  it('persists set_program', () => {
    const prog = applyEdits(parseMidi(buf), [{ op: 'set_program', program: 40, track: 0 }])
    expect(parseMidi(prog).tracks[0].program).toBe(40)
  })
})

describe('7) merge_file (human-AI track merge)', () => {
  // AI draft: melody (track 0) + bass (track 1)
  const draft = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
    { name: 'melody', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 1 }, { beat: 1, pitch: 62, beats: 1 },
    ]},
    { name: 'bass', channel: 1, program: 32, notes: [{ beat: 0, pitch: 36, beats: 2 }] },
  ])
  // Human addition: drums on channel 9
  const drums = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
    { name: 'drums', channel: 9, notes: [
      { beat: 0, pitch: 36, beats: 0.5 }, { beat: 0.5, pitch: 42, beats: 0.5 },
    ]},
  ])
  const files: Record<string, ParsedMidi> = { 'drums.mid': parseMidi(drums) }

  it('merges all tracks (3 tracks, 5 notes)', () => {
    const mergedAll = applyEdits(parseMidi(draft), [
      { op: 'merge_file', file: 'drums.mid', appendAtEnd: true },
    ], { files })
    const pm = parseMidi(mergedAll)
    expect(pm.tracks).toHaveLength(3)
    expect(notesFromParsed(pm)).toHaveLength(5)
  })

  it('appends merged notes after the draft end (tick ≥ 960)', () => {
    const mergedAll = applyEdits(parseMidi(draft), [
      { op: 'merge_file', file: 'drums.mid', appendAtEnd: true },
    ], { files })
    const drumNotes = notesFromParsed(parseMidi(mergedAll)).filter((n) => n.channel === 9)
    expect(drumNotes.every((n) => n.tick >= 960)).toBe(true)
  })

  it('supports per-track merge with name/program overrides', () => {
    const mergedOne = applyEdits(parseMidi(draft), [
      { op: 'merge_file', file: 'drums.mid', track: 0, offsetBeats: 4, channelOffset: 8, program: 40, name: 'extra' },
    ], { files })
    const p1 = parseMidi(mergedOne)
    expect(p1.tracks.some((t) => t.name === 'extra' && t.program === 40)).toBe(true)
  })

  it('clamps channelOffset (9 + 8 → 15), both drum notes at beat 4', () => {
    const mergedOne = applyEdits(parseMidi(draft), [
      { op: 'merge_file', file: 'drums.mid', track: 0, offsetBeats: 4, channelOffset: 8, program: 40, name: 'extra' },
    ], { files })
    const shifted15 = notesFromParsed(parseMidi(mergedOne)).filter((n) => n.channel === 15)
    expect(shifted15).toHaveLength(2)
    expect(shifted15[0].tick).toBe(1920)
    expect(shifted15[1].tick).toBe(2160)
  })

  it('throws on an unknown merge source file', () => {
    expect(() => applyEdits(parseMidi(draft), [{ op: 'merge_file', file: 'nope.mid' }], { files })).toThrow()
  })

  it('honors an explicit offsetTicks (kick drum lands on channel 9 at tick 100)', () => {
    const mergedOffset = applyEdits(parseMidi(draft), [
      { op: 'merge_file', file: 'drums.mid', track: 0, offsetTicks: 100 },
    ], { files })
    const mn = notesFromParsed(parseMidi(mergedOffset)).find((n) => n.pitch === 36 && n.channel === 9)
    expect(mn).toBeDefined()
    expect(mn!.tick).toBe(100)
  })

  it('throws on a bad merge track index', () => {
    expect(() => applyEdits(parseMidi(draft), [
      { op: 'merge_file', file: 'drums.mid', track: 99 },
    ], { files })).toThrow()
  })
})

describe('10) compareMidi (human-AI diff)', () => {
  const draft = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
    { name: 'melody', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 1, velocity: 100 },
      { beat: 1, pitch: 62, beats: 1, velocity: 95 },
      { beat: 2, pitch: 64, beats: 1, velocity: 90 },
      { beat: 3, pitch: 67, beats: 1, velocity: 85 },
    ]},
    { name: 'bass', channel: 1, program: 32, notes: [{ beat: 0, pitch: 36, beats: 2 }] },
  ])
  const humanised = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
    { name: 'melody', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 1, velocity: 100 },
      { beat: 1.5, pitch: 62, beats: 1, velocity: 95 },
      { beat: 2, pitch: 64, beats: 1, velocity: 110 },
      { beat: 3, pitch: 63, beats: 1, velocity: 85 }, // re-pitched 67→63 in place
      { beat: 4, pitch: 71, beats: 1 },
    ]},
    { name: 'bass', channel: 1, program: 33, notes: [{ beat: 0, pitch: 36, beats: 2 }] },
  ])
  const diff = compareMidi(parseMidi(draft), parseMidi(humanised), { maxChanges: 10 })
  const s = diff.summary

  it('counts the changes (1 added, 1 modified, 1 move, 1 retune, 0 removed)', () => {
    expect(s.added).toBe(1)
    expect(s.removed).toBe(0)
    expect(s.modified).toBe(1)
    expect(s.suggestedMoves).toBe(1)
    expect(s.suggestedRetunes).toBe(1)
  })

  it('reports the moved note D4 beat 1 → beat 1.5', () => {
    const move = diff.changes.suggestedMoves.shown[0]
    expect(move).toBeDefined()
    expect(move!.note).toBe('D4')
    expect(move!.from.beat).toBe(1)
    expect(move!.to.beat).toBe(1.5)
  })

  it('reports the retuned note G4 → D#4 at beat 3', () => {
    const retune = diff.changes.suggestedRetunes.shown[0]
    expect(retune).toBeDefined()
    expect(retune!.from.note).toBe('G4')
    expect(retune!.to.note).toBe('D#4')
    expect(retune!.beat).toBe(3)
  })

  it('reports the modified E4 velocity 90 → 110', () => {
    const mod = diff.changes.modified.shown[0]
    expect(mod).toBeDefined()
    expect(mod!.note).toBe('E4')
    expect(mod!.velocity).toBe(110)
    expect(mod!.was.velocity).toBe(90)
  })

  it('detects the track program change (bass 32 → 33)', () => {
    expect(diff.tracks[1].programChanged).toBe(true)
    expect(diff.tracks[1].programA).toBe(32)
    expect(diff.tracks[1].programB).toBe(33)
  })

  it('treats identical files as zero diff', () => {
    const same = compareMidi(parseMidi(draft), parseMidi(draft))
    expect(same.summary.added).toBe(0)
    expect(same.summary.unchanged).toBe(5)
  })

  it('normalizes cross-division compares (same note → unchanged, incl. duration)', () => {
    const coarse = buildMidi({ format: 1, division: 240, tempoBpm: 120 }, [
      { name: 'melody', channel: 0, program: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] },
    ])
    const dn = compareMidi(parseMidi(draft), parseMidi(coarse))
    expect(dn.normalized).toBe(true)
    expect(dn.summary.unchanged).toBe(1)
    expect(dn.summary.modified).toBe(0)
  })
})

describe('10.5) compare edge cases', () => {
  const A = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, program: 0, notes: [
    { beat: 0, pitch: 60, beats: 1, velocity: 100 },
    { beat: 1, pitch: 62, beats: 1, velocity: 95 },
  ]}])

  it('identical → all unchanged', () => {
    const same = compareMidi(parseMidi(A), parseMidi(A))
    expect(same.summary.unchanged).toBe(2)
    expect(same.summary.added).toBe(0)
    expect(same.summary.removed).toBe(0)
  })

  it('detects an added note', () => {
    const B = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 1, velocity: 100 },
      { beat: 1, pitch: 62, beats: 1, velocity: 95 },
      { beat: 2, pitch: 69, beats: 1 },
    ]}])
    const plus = compareMidi(parseMidi(A), parseMidi(B))
    expect(plus.summary.added).toBe(1)
    expect(plus.summary.unchanged).toBe(2)
  })

  it('caps the shown lists when many notes move (50 moves → 5 shown + truncated flag)', () => {
    const many = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: Array.from({ length: 50 }, (_, i) => ({ beat: i, pitch: 40 + (i % 20), beats: 1 })) }])
    const many2 = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: Array.from({ length: 50 }, (_, i) => ({ beat: i + 0.5, pitch: 40 + (i % 20), beats: 1 })) }])
    const capped = compareMidi(parseMidi(many), parseMidi(many2), { maxChanges: 5 })
    expect(capped.changes.suggestedMoves.count).toBe(50)
    expect(capped.changes.suggestedMoves.shown).toHaveLength(5)
    expect(capped.changes.suggestedMoves.truncated).toBe(true)
    expect(capped.summary.suggestedMoves).toBe(50)
    expect(capped.summary.removed).toBe(0)
    expect(capped.summary.added).toBe(0)
  })

  it('empty file → everything added', () => {
    const empty = compareMidi(parseMidi(buildMidi({}, [{ name: 'e', notes: [] }])), parseMidi(A))
    expect(empty.summary.added).toBe(2)
    expect(empty.summary.removed).toBe(0)
  })

  it('tempo-only change → zero note diff', () => {
    const slow = buildMidi({ format: 1, division: 480, tempoBpm: 60 }, [{ name: 'm', channel: 0, program: 0, notes: [
      { beat: 0, pitch: 60, beats: 1, velocity: 100 },
      { beat: 1, pitch: 62, beats: 1, velocity: 95 },
    ]}])
    const tempo = compareMidi(parseMidi(A), parseMidi(slow))
    expect(tempo.summary.unchanged).toBe(2)
    expect(tempo.summary.added).toBe(0)
    expect(tempo.summary.removed).toBe(0)
  })
})