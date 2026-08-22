#!/usr/bin/env node
/**
 * midi-studio self-test — run with `node lib/self-test.js` from this folder
 * (source: `src/self-test.ts`, built by `pnpm build`).
 *
 * Verifies, without any dsh host:
 *   1. SMF round-trip    — buildMidi → parseMidi → notes match the model.
 *   2. Format 0 & 1      — both encode/decode with channels intact.
 *   3. Decode details    — running status, velocity-0 note-offs, sysex,
 *                          SMPTE division, VLQ bounds & rejection.
 *   4. Malformed inputs  — truncated / corrupt files raise friendly errors.
 *   5. buildMidi guards  — out-of-range pitches / velocities / ticks rejected.
 *   6. Edit ops          — transpose, velocity, duration, quantize, move,
 *                          add/remove, set_channel, set_program.
 *   6.5 Edit edge cases  — where filters, clamps, and error paths.
 *   7. merge_file        — multi-track merge with offsets, overrides, clamps.
 *   8. Synth render      — MIDI → WAV, tempo changes, polyphony cap, rates.
 *   9. Playback probe    — host audio facts reported honestly.
 *   10. compareMidi      — added / removed / modified / moved / retuned +
 *                          division normalization + list capping.
 *   11. Plugin surface   — loader shape, six tools, prompt section.
 *   11.5 Human-AI loop   — create → inspect → compare → merge → render → play
 *                          through the tools, plus negative / path-escape probes.
 *   12. Regression anchors — defects found during review and since fixed
 *                          (synth pitch ×Σmult, synth envelope never
 *                          leaving attack, cross-division compare, same-pitch
 *                          retrigger data loss, beat-filter division, velocity
 *                          0). Real assertions now: a regression flips them red.
 *
 * Exits non-zero if any check fails. No external dependencies.
 */
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildMidi, parseMidi, notesFromParsed, summarize, applyEdits, compareMidi, vlqEncode, vlqDecode } from './midi.js';
import { renderMidi, detectPlayback, renderMidiToWav } from './synth.js';
let failures = 0;
function check(label, ok, detail = '') {
    if (ok) {
        console.log(`  ✓ ${label}`);
    }
    else {
        failures += 1;
        console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    }
}
/** Assert that `fn` throws (optionally matching `wantMsg`). */
function expectThrow(label, fn, wantMsg) {
    let threw = null;
    try {
        fn();
    }
    catch (error) {
        threw = error;
    }
    const ok = threw !== null && (!wantMsg || String(threw.message).includes(wantMsg));
    check(label, ok, threw ? `threw: ${threw.message}` : 'did not throw');
}
const tmp = join(process.cwd(), '.self-test-tmp');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
console.log('1) SMF round-trip');
{
    const model = [
        { name: 'melody', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 0.5, velocity: 110 },
                { beat: 0.5, pitch: 62, beats: 0.5, velocity: 95 },
                { beat: 1, pitch: 64, beats: 0.5 },
                { beat: 1.5, pitch: 67, beats: 1, velocity: 100 },
            ] },
        { name: 'bass', channel: 1, program: 32, notes: [
                { beat: 0, pitch: 36, beats: 1 },
                { beat: 1, pitch: 38, beats: 1 },
                { beat: 2, pitch: 40, beats: 2 }, // overlaps the next bar start
            ] },
    ];
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 100, timeSignature: [4, 2] }, model);
    const parsed = parseMidi(buf);
    const notes = notesFromParsed(parsed);
    const expected = 7;
    check('parses 7 notes', notes.length === expected, `got ${notes.length}`);
    check('headers sane', buf.toString('ascii', 0, 4) === 'MThd' && parsed.format === 1 && parsed.division === 480);
    check('track names + programs', parsed.tracks[0].name === 'melody' && parsed.tracks[1].name === 'bass'
        && parsed.tracks[0].program === 0 && parsed.tracks[1].program === 32);
    const first = notes.find((n) => n.pitch === 60);
    check('first note is C4 @ 0, 0.5 beat', first !== undefined && first.tick === 0 && first.duration === 240 && first.velocity === 110);
    const bass = notes.find((n) => n.pitch === 40);
    check('overlapping bass note duration 2 beats', bass !== undefined && bass.duration === 960);
    const sum = summarize(parsed);
    check('summary duration 4 beats @ 100bpm ≈ 2.4s', Math.abs(sum.durationSeconds - 2.4) < 0.05, `got ${sum.durationSeconds}`);
}
console.log('2) format 0 with two channels');
{
    const buf = buildMidi({ format: 0, division: 480, tempoBpm: 90 }, [
        { name: 'a', channel: 0, program: 40, notes: [{ beat: 0, pitch: 60, beats: 1 }] },
        { name: 'b', channel: 3, program: 32, notes: [{ beat: 0.5, pitch: 38, beats: 1 }] },
    ]);
    const parsed = parseMidi(buf);
    check('single track', parsed.tracks.length === 1);
    const notes = notesFromParsed(parsed);
    check('channels preserved (0 and 3)', notes.some((n) => n.pitch === 60 && n.channel === 0) &&
        notes.some((n) => n.pitch === 38 && n.channel === 3));
    const programs = parsed.tracks[0].raw.filter((e) => e.type === 'program_change');
    check('both program changes present', programs.length === 2 && programs[1].program === 32);
}
console.log('3) decode details: running status / sysex / SMPTE / VLQ');
{
    // Hand-crafted (valid) track: program change; note-on; running-status
    // retrigger of the same pitch; sysex; note-off one quarter later; EOT.
    const events = [
        [0x00, 0xc0, 0x05], // program change ch0 → program 5
        [0x00, 0x90, 0x3c, 0x50], // note on C4 vel 80
        [0x00, 0x3c, 0x40], // running status → note on C4 vel 64
        [0x00, 0xf0, 0x02, 0x01, 0x02], // sysex
        [0x83, 0x60, 0x80, 0x3c, 0x00], // delta 480, note off C4
        [0x00, 0xff, 0x2f, 0x00], // End of Track
    ];
    const body = Buffer.from(events.flat());
    const trackChunk = Buffer.concat([
        Buffer.from('MTrk', 'binary'),
        (() => { const b = Buffer.alloc(4); b.writeUInt32BE(body.length); return b; })(),
        body,
    ]);
    const parsed = parseMidi(Buffer.concat([
        Buffer.from('MThd\x00\x00\x00\x06\x00\x01\x00\x01\x01\xe0', 'binary'),
        trackChunk,
    ]));
    check('running-status retrigger decodes into the note model (first note kept)', (() => {
        const ns = notesFromParsed(parsed);
        return ns.length === 2 && ns[0].velocity === 80 && ns[0].duration === 1
            && ns[1].velocity === 64 && ns[1].duration === 480;
    })(), JSON.stringify(notesFromParsed(parsed).map((n) => [n.tick, n.velocity, n.duration])));
    check('program change parsed (track.program = 5)', parsed.tracks[0].program === 5);
    check('sysex event kept', parsed.tracks[0].raw.some((e) => e.type === 'sysex'));
    check('note-off channel/pitch correct', parsed.tracks[0].raw.some((e) => e.type === 'note_off' && e.pitch === 60));
    // velocity-0 note-on is a note-off per the MIDI idiom
    const v0 = buildMidi({ format: 1 }, [{ channel: 0, notes: [{ tick: 0, pitch: 64, duration: 10, velocity: 0 }] }]);
    check('velocity-0 note-on becomes a note-off (no phantom note)', notesFromParsed(parseMidi(v0)).length === 0);
    // VLQ: boundaries, round-trips and rejection
    check('vlq roundtrip 0/127/128/16383/0x0FFFFFFF', [0, 127, 128, 16383, 0x0FFFFFFF].every((v) => vlqDecode(Buffer.from(vlqEncode(v)), 0).value === v));
    expectThrow('vlq encodes negative → error', () => vlqEncode(-1));
    expectThrow('vlq > 0x0FFFFFFF rejected (4-byte SMF limit)', () => vlqEncode(0x10000000), '4-byte');
    // SMPTE division is parsed, not guessed
    const smpte = Buffer.concat([
        Buffer.from('MThd\x00\x00\x00\x06\x00\x01\x00\x01\xe7\x28', 'binary'),
        Buffer.from('MTrk\x00\x00\x00\x04\x00\xff\x2f\x00', 'binary'),
    ]);
    const p = parseMidi(smpte);
    check('SMPTE division parsed (fps 25, tpf 40)', p.tickType === 'smpte' && p.fps === 25 && p.ticksPerFrame === 40);
}
console.log('4) malformed / hostile inputs');
{
    expectThrow('empty buffer', () => parseMidi(new Uint8Array(0)), 'not a Standard MIDI File');
    expectThrow('truncated (7 bytes)', () => parseMidi(new Uint8Array(7)));
    expectThrow('bad magic', () => parseMidi(Buffer.from('XXXX' + '\x00\x00\x00\x06\x00\x00\x00\x00\x01\xe0')));
    expectThrow('bad MThd length', () => parseMidi(Buffer.from('MThd' + '\x00\x00\x00\x02\x00\x00\x00\x00\x01\xe0')));
    {
        // track chunk claims more bytes than the file holds
        const buf = Buffer.concat([
            Buffer.from('MThd\x00\x00\x00\x06\x00\x01\x00\x01\x01\xe0', 'binary'),
            Buffer.from('MTrk\x00\x00\x00\x20', 'binary'),
            Buffer.from('\x00\xff\x2f\x00'),
        ]);
        expectThrow('track chunk overruns file', () => parseMidi(buf), 'overruns');
    }
    {
        // dangling continuation byte at the end of a track
        const buf = Buffer.concat([
            Buffer.from('MThd\x00\x00\x00\x06\x00\x01\x00\x01\x01\xe0', 'binary'),
            Buffer.from('MTrk\x00\x00\x00\x02', 'binary'),
            Buffer.from([0x80, 0x80]),
        ]);
        expectThrow('truncated VLQ', () => parseMidi(buf), 'VLQ');
    }
}
console.log('5) buildMidi guard rails');
{
    expectThrow('pitch 128 rejected', () => buildMidi({}, [{ notes: [{ tick: 0, pitch: 128, duration: 1 }] }]));
    expectThrow('velocity 200 rejected', () => buildMidi({}, [{ notes: [{ tick: 0, pitch: 60, duration: 1, velocity: 200 }] }]));
    expectThrow('negative tick rejected', () => buildMidi({}, [{ notes: [{ tick: -4, pitch: 60, duration: 1 }] }]));
    expectThrow('missing duration rejected', () => buildMidi({}, [{ notes: [{ tick: 0, pitch: 60 }] }]));
    const t0 = parseMidi(buildMidi({ tempoBpm: 0 }, [{ notes: [{ beat: 0, pitch: 60, beats: 1 }] }]));
    check('tempoBpm 0 falls back to 120 BPM (no error)', tempoOf(t0) === 120);
    const frac = buildMidi({ division: 480 }, [{ notes: [{ beat: 1.5, pitch: 60, beats: 0.25 }] }]);
    const fn = notesFromParsed(parseMidi(frac))[0];
    check('fractional beats round to ticks (1.5→720, 0.25→120)', fn.tick === 720 && fn.duration === 120);
    const zero = buildMidi({ division: 480 }, [{ notes: [{ beat: 0, pitch: 60, beats: 0 }] }]);
    check('beats:0 clamps duration to 1 tick', notesFromParsed(parseMidi(zero))[0].duration === 1);
}
console.log('6) edit ops');
{
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
        { name: 't', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                { beat: 1, pitch: 64, beats: 1, velocity: 90 },
                { beat: 2, pitch: 67, beats: 1, velocity: 80 },
            ] },
    ]);
    const edited = applyEdits(parseMidi(buf), [
        { op: 'transpose', semitones: 2, where: { track: 0 } },
        { op: 'set_velocity', where: { track: 0 }, scale: 0.5 },
        { op: 'quantize', where: { track: 0 }, grid: 1 },
        { op: 'move', where: { pitch: 62 }, deltaTicks: 240 },
        { op: 'remove_notes', where: { pitch: 69 } },
        { op: 'set_channel', channel: 5, where: { track: 0 } },
        { op: 'set_program', program: 41, track: 0 },
    ]);
    const notes = notesFromParsed(parseMidi(edited));
    check('transpose applied (60→62)', notes.some((n) => n.pitch === 62));
    check('removed the 69 (67→69)', !notes.some((n) => n.pitch === 69));
    check('channels moved to 5', notes.every((n) => n.channel === 5));
    check('velocity scaled (100→50)', notes.some((n) => n.pitch === 62 && n.velocity === 50), JSON.stringify(notes.map((n) => [n.pitch, n.velocity])));
}
console.log('6.5) edit edge cases');
{
    const buf = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: [
                { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                { beat: 1, pitch: 64, beats: 1, velocity: 90 },
                { beat: 2, pitch: 67, beats: 1, velocity: 80 },
            ] }]);
    const moved = applyEdits(parseMidi(buf), [{ op: 'move', deltaTicks: -9999, where: { track: 0 } }]);
    check('move clamps at tick 0', notesFromParsed(parseMidi(moved)).every((n) => n.tick === 0));
    expectThrow('transpose out of range throws', () => applyEdits(parseMidi(buf), [{ op: 'transpose', semitones: 100, where: { track: 0 } }]));
    expectThrow('unknown op throws', () => applyEdits(parseMidi(buf), [{ op: 'frobnicate' }]));
    expectThrow('add_notes bad pitch throws', () => applyEdits(parseMidi(buf), [{ op: 'add_notes', track: 0, notes: [{ tick: 0, pitch: 200, duration: 1 }] }]));
    const filtered = applyEdits(parseMidi(buf), [{ op: 'remove_notes', where: { beatMin: 0, beatMax: 0 } }]);
    check('where beatMin/beatMax filters (only beat-0 note removed)', notesFromParsed(parseMidi(filtered)).length === 2);
    const prog = applyEdits(parseMidi(buf), [{ op: 'set_program', program: 40, track: 0 }]);
    check('set_program persists', parseMidi(prog).tracks[0].program === 40);
}
console.log('7) merge_file (human-AI track merge)');
{
    // AI draft: melody (track 0) + bass (track 1)
    const draft = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
        { name: 'melody', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1 }, { beat: 1, pitch: 62, beats: 1 },
            ] },
        { name: 'bass', channel: 1, program: 32, notes: [{ beat: 0, pitch: 36, beats: 2 }] },
    ]);
    // Human addition: drums on channel 9
    const drums = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
        { name: 'drums', channel: 9, notes: [
                { beat: 0, pitch: 36, beats: 0.5 }, { beat: 0.5, pitch: 42, beats: 0.5 },
            ] },
    ]);
    const files = { 'drums.mid': parseMidi(drums) };
    const mergedAll = applyEdits(parseMidi(draft), [
        { op: 'merge_file', file: 'drums.mid', appendAtEnd: true },
    ], { files });
    const pm = parseMidi(mergedAll);
    check('merge all → 3 tracks', pm.tracks.length === 3, `${pm.tracks.length} tracks`);
    const drumNotes = notesFromParsed(pm).filter((n) => n.channel === 9);
    check('drums appended after draft end (beat 2 → tick 960+)', drumNotes.every((n) => n.tick >= 960), JSON.stringify(drumNotes.map((n) => n.tick)));
    check('merged note count = 5', notesFromParsed(pm).length === 5, // 2 melody + 1 bass + 2 drums
    `${notesFromParsed(pm).length}`);
    const mergedOne = applyEdits(parseMidi(draft), [
        { op: 'merge_file', file: 'drums.mid', track: 0, offsetBeats: 4, channelOffset: 8, program: 40, name: 'extra' },
    ], { files });
    const p1 = parseMidi(mergedOne);
    check('merge single track + overrides (name/ch program)', p1.tracks.some((t) => t.name === 'extra' && t.program === 40), JSON.stringify(p1.tracks.map((t) => ({ name: t.name, prog: t.program }))));
    const shifted15 = notesFromParsed(p1).filter((n) => n.channel === 15);
    check('channelOffset clamps 9+8 → 15, both drum notes at beat 4', shifted15.length === 2 && shifted15[0].tick === 1920 && shifted15[1].tick === 2160, JSON.stringify(shifted15.map((n) => [n.tick, n.channel])));
    // missing source file → clean error
    let threw = false;
    try {
        applyEdits(parseMidi(draft), [{ op: 'merge_file', file: 'nope.mid' }], { files });
    }
    catch {
        threw = true;
    }
    check('merge_file with unknown source throws', threw);
    // edge: explicit tick offset + guard rails (kick drum lands on channel 9 at 100)
    const mergedOffset = applyEdits(parseMidi(draft), [
        { op: 'merge_file', file: 'drums.mid', track: 0, offsetTicks: 100 },
    ], { files });
    const mn = notesFromParsed(parseMidi(mergedOffset)).find((n) => n.pitch === 36 && n.channel === 9);
    check('merge_file offsetTicks honored (tick 100)', mn !== undefined && mn.tick === 100, JSON.stringify(notesFromParsed(parseMidi(mergedOffset)).map((n) => [n.pitch, n.tick, n.channel])));
    expectThrow('merge_file bad track index throws', () => applyEdits(parseMidi(draft), [
        { op: 'merge_file', file: 'drums.mid', track: 99 },
    ], { files }));
}
console.log('8) synth render → WAV');
{
    const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
        { name: 't', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1 },
                { beat: 1, pitch: 64, beats: 1 },
                { beat: 2, pitch: 67, beats: 1 },
            ] },
    ]);
    const { wav, durationSeconds } = renderMidiToWav(buf, { gain: 0.9 });
    check('WAV header', wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE');
    check('stereo 16-bit PCM', wav.readUInt16LE(22) === 2 && wav.readUInt16LE(34) === 16);
    check('sample rate 44100', wav.readUInt32LE(24) === 44100);
    check('duration ≈ 3 beats @120bpm ≈ 1.5s', durationSeconds > 1.4 && durationSeconds < 1.7, `got ${durationSeconds}`);
    let peak = 0;
    for (let i = 44; i < wav.length; i += 2) {
        peak = Math.max(peak, Math.abs(wav.readInt16LE(i)) / 32767);
    }
    check('non-silent and unclipped', peak > 0.01 && peak < 1.0, `peak ${peak.toFixed(3)}`);
    writeFileSync(join(tmp, 'out.wav'), wav);
    check('wav written', existsSync(join(tmp, 'out.wav')));
}
console.log('8.5) rendering edge cases');
{
    // tempo change mid-file: 1 beat @120bpm (0.5s) + 1 beat @60bpm (1.0s) = 1.5s
    const bpmBytes = (us) => [(us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff];
    const buf = Buffer.concat([
        Buffer.from('MThd\x00\x00\x00\x06\x00\x01\x00\x01\x01\xe0', 'binary'),
        (() => {
            const body = Buffer.from([
                0x00, 0xff, 0x51, 0x03, ...bpmBytes(500_000), // 120 bpm
                0x00, 0xff, 0x58, 0x04, 4, 2, 24, 8,
                0x00, 0x90, 0x3c, 0x64, // note on
                0x83, 0x60, 0xff, 0x51, 0x03, ...bpmBytes(1_000_000), // 60 bpm @ tick 480
                0x83, 0x60, 0x80, 0x3c, 0x00, // note off @ tick 960
                0x00, 0xff, 0x2f, 0x00,
            ]);
            return Buffer.concat([Buffer.from('MTrk', 'binary'), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(body.length); return b; })(), body]);
        })(),
    ]);
    const parsed = parseMidi(buf);
    const audio = renderMidi(parsed, { sampleRate: 44100 });
    check('tempo change honored: 1 beat@120 + 1 beat@60 = 1.5s', Math.abs(audio.durationSeconds - 1.5) < 0.05, `got ${audio.durationSeconds}`);
    check('note length 960 ticks under tempo map', notesFromParsed(parsed)[0].duration === 960);
    const denseTrack = { name: 'd', channel: 0, notes: Array.from({ length: 200 }, (_, i) => ({ beat: 0, pitch: 40 + (i % 40), beats: 2 })) };
    const dense = renderMidi(parseMidi(buildMidi({}, [denseTrack])), { sampleRate: 8000 });
    check('200-voice chord renders without crash (cap 96)', dense.pcm.length > 0);
    const empty = renderMidiToWav(buildMidi({}, [{ name: 'e', notes: [] }]), { sampleRate: 8000 });
    check('empty file renders 0s duration WAV with +1s silence tail', empty.durationSeconds === 0 && empty.wav.length === 44 + 8000 * 2 * 2 && empty.wav.toString('ascii', 0, 4) === 'RIFF');
    const lo = renderMidiToWav(buildMidi({}, [{ notes: [{ beat: 0, pitch: 60, beats: 1 }] }]), { sampleRate: 32000 });
    check('32k sample rate honored', lo.wav.readUInt32LE(24) === 32000);
}
console.log('9) playback probe (host facts)');
{
    const probe = detectPlayback();
    check('probe returns shape', Array.isArray(probe.players) && typeof probe.device === 'boolean');
    console.log(`     probe: ${probe.details}`);
}
console.log('10) compareMidi (human-AI diff)');
{
    const draft = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
        { name: 'melody', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                { beat: 1, pitch: 62, beats: 1, velocity: 95 },
                { beat: 2, pitch: 64, beats: 1, velocity: 90 },
                { beat: 3, pitch: 67, beats: 1, velocity: 85 },
            ] },
        { name: 'bass', channel: 1, program: 32, notes: [{ beat: 0, pitch: 36, beats: 2 }] },
    ]);
    const humanised = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
        { name: 'melody', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                { beat: 1.5, pitch: 62, beats: 1, velocity: 95 },
                { beat: 2, pitch: 64, beats: 1, velocity: 110 },
                { beat: 3, pitch: 63, beats: 1, velocity: 85 }, // re-pitched 67→63 in place
                { beat: 4, pitch: 71, beats: 1 },
            ] },
        { name: 'bass', channel: 1, program: 33, notes: [{ beat: 0, pitch: 36, beats: 2 }] },
    ]);
    const diff = compareMidi(parseMidi(draft), parseMidi(humanised), { maxChanges: 10 });
    const s = diff.summary;
    check('diff counts (1 added, 1 modified, 1 move, 1 retune, 0 removed)', s.added === 1 && s.removed === 0 && s.modified === 1 && s.suggestedMoves === 1 && s.suggestedRetunes === 1, JSON.stringify(s));
    const move = diff.changes.suggestedMoves.shown[0];
    check('moved note D4 beat1→beat1.5', move !== undefined && move.note === 'D4' && move.from.beat === 1 && move.to.beat === 1.5, JSON.stringify(move));
    const retune = diff.changes.suggestedRetunes.shown[0];
    check('retuned note G4→E-flat4 at beat 3', retune !== undefined && retune.from.note === 'G4' && retune.to.note === 'D#4' && retune.beat === 3, JSON.stringify(retune));
    const mod = diff.changes.modified.shown[0];
    check('modified E4 velocity 90→110', mod !== undefined && mod.note === 'E4' && mod.velocity === 110 && mod.was.velocity === 90);
    check('track program change detected (bass 32→33)', diff.tracks[1].programChanged === true && diff.tracks[1].programA === 32 && diff.tracks[1].programB === 33);
    check('identical files → zero diff', compareMidi(parseMidi(draft), parseMidi(draft)).summary.added === 0
        && compareMidi(parseMidi(draft), parseMidi(draft)).summary.unchanged === 5);
    // cross-division normalization (480 vs 240): the SAME note (1 beat) in both
    // divisions must compare as unchanged — including duration in beats
    const coarse = buildMidi({ format: 1, division: 240, tempoBpm: 120 }, [
        { name: 'melody', channel: 0, program: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] },
    ]);
    const dn = compareMidi(parseMidi(draft), parseMidi(coarse));
    check('cross-division normalized compare (same note → unchanged, incl. duration)', dn.normalized === true && dn.summary.unchanged === 1 && dn.summary.modified === 0, JSON.stringify(dn.summary));
}
console.log('10.5) compare edge cases');
{
    const A = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                { beat: 1, pitch: 62, beats: 1, velocity: 95 },
            ] }]);
    const same = compareMidi(parseMidi(A), parseMidi(A));
    check('identical → all unchanged', same.summary.unchanged === 2 && same.summary.added === 0 && same.summary.removed === 0);
    const B = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                { beat: 1, pitch: 62, beats: 1, velocity: 95 },
                { beat: 2, pitch: 69, beats: 1 },
            ] }]);
    const plus = compareMidi(parseMidi(A), parseMidi(B));
    check('added note detected', plus.summary.added === 1 && plus.summary.unchanged === 2);
    // 50 notes shifted by half a beat → 50 moves, capped lists
    const many = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: Array.from({ length: 50 }, (_, i) => ({ beat: i, pitch: 40 + (i % 20), beats: 1 })) }]);
    const many2 = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: Array.from({ length: 50 }, (_, i) => ({ beat: i + 0.5, pitch: 40 + (i % 20), beats: 1 })) }]);
    const capped = compareMidi(parseMidi(many), parseMidi(many2), { maxChanges: 5 });
    check('maxChanges caps shown lists + truncated flag (50 moves → 5 shown)', capped.changes.suggestedMoves.count === 50 && capped.changes.suggestedMoves.shown.length === 5
        && capped.changes.suggestedMoves.truncated === true
        && capped.summary.suggestedMoves === 50 && capped.summary.removed === 0 && capped.summary.added === 0, JSON.stringify(capped.summary));
    const empty = compareMidi(parseMidi(buildMidi({}, [{ name: 'e', notes: [] }])), parseMidi(A));
    check('empty → everything added', empty.summary.added === 2 && empty.summary.removed === 0);
    const slow = buildMidi({ format: 1, division: 480, tempoBpm: 60 }, [{ name: 'm', channel: 0, program: 0, notes: [
                { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                { beat: 1, pitch: 62, beats: 1, velocity: 95 },
            ] }]);
    const tempo = compareMidi(parseMidi(A), parseMidi(slow));
    check('tempo-only change → zero note diff', tempo.summary.unchanged === 2 && tempo.summary.added === 0 && tempo.summary.removed === 0);
}
console.log('11) plugin surface + human-AI loop');
{
    const registered = [];
    const sections = [];
    const fakeCtx = {
        get: (k) => {
            if (k === 'tools')
                return { register: (t) => registered.push(t) };
            if (k === 'systemPrompt')
                return { section: (s) => sections.push(s) };
            if (k === 'fs')
                return {};
            return undefined;
        },
    };
    const plugin = await import('./index.js');
    check('exports name/inject/apply', plugin.name === 'midi-studio'
        && Array.isArray(plugin.inject) && typeof plugin.apply === 'function');
    await plugin.apply(fakeCtx, { root: tmp });
    const names = registered.map((t) => t.name).sort();
    check('six tools registered', JSON.stringify(names) === JSON.stringify(['midi_compare', 'midi_create', 'midi_edit', 'midi_inspect', 'midi_play', 'midi_render']), names.join(','));
    check('prompt section added', sections.length === 1 && sections[0].name === 'midi-studio:workflow');
    const tool = (name) => registered.find((t) => t.name === name);
    // sanity: execute create through the registered tool
    const result = await tool('midi_create').execute({
        path: 'demo.mid',
        tracks: [{ name: 'x', channel: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] }],
    });
    check('plugin create works', result.status === 'created' && existsSync(join(tmp, 'demo.mid')));
    // session-workspace resolution: when no config.root is set, a tool call must
    // resolve against the calling session's cwd (exec.agent.session.header.cwd),
    // NOT the host process cwd — mirroring fs/lsp/bash tools.
    {
        const r2 = [];
        await plugin.apply({ get: (k) => k === 'tools' ? { register: (t) => r2.push(t) } : undefined }, {});
        const s2 = join(process.cwd(), '.self-test-session');
        rmSync(s2, { recursive: true, force: true });
        mkdirSync(s2, { recursive: true });
        const sessTool = (name) => r2.find((t) => t.name === name);
        const r = await sessTool('midi_create').execute({ path: 'in-session.mid', tracks: [{ name: 'x', channel: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] }] }, { agent: { session: { header: { cwd: s2 } } } });
        check('session cwd wins over process.cwd()', r.status === 'created'
            && existsSync(join(s2, 'in-session.mid'))
            && !existsSync(join(process.cwd(), 'in-session.mid')), `path=${r.path}`);
        rmSync(s2, { recursive: true, force: true });
    }
    // compare through the registered tool (velocity change keeps the note matched)
    await tool('midi_edit').execute({
        path: 'demo.mid',
        outPath: 'demo2.mid',
        edits: [{ op: 'set_velocity', where: { track: 0 }, value: 60 }],
    });
    const compared = await tool('midi_compare').execute({
        pathA: 'demo.mid',
        pathB: 'demo2.mid',
    });
    check('plugin compare works', compared.status === 'compared'
        && compared.data.summary.modified === 1, JSON.stringify(compared.data?.summary));
    // merge through the registered tool: pull `demo2.mid` into a new file
    const merged = await tool('midi_edit').execute({
        path: 'demo.mid',
        outPath: 'demo-merged.mid',
        edits: [
            { op: 'merge_file', file: 'demo2.mid', appendAtEnd: true },
            { op: 'set_velocity', where: { track: 1 }, value: 90 },
        ],
    });
    check('plugin merge_file works', merged.status === 'edited'
        && merged.data.summary.trackCount === 2 && merged.data.summary.noteCount === 2, JSON.stringify(merged.data?.summary));
    // path-escape guard
    let blocked = false;
    try {
        await tool('midi_inspect').execute({ path: '../../etc/passwd' });
    }
    catch {
        blocked = true;
    }
    check('path-escape guard active', blocked);
    // ── full human-AI collaboration loop ──────────────────────────────────────
    // 1. AI drafts a song
    const draft = await tool('midi_create').execute({
        path: 'draft.mid',
        format: 1, division: 480, tempoBpm: 120,
        tracks: [
            { name: 'melody', channel: 0, program: 0, notes: [
                    { beat: 0, pitch: 60, beats: 0.5, velocity: 100 },
                    { beat: 0.5, pitch: 62, beats: 0.5, velocity: 95 },
                    { beat: 1, pitch: 64, beats: 0.5 },
                    { beat: 1.5, pitch: 67, beats: 1 },
                ] },
            { name: 'bass', channel: 1, program: 32, notes: [
                    { beat: 0, pitch: 36, beats: 2 },
                    { beat: 2, pitch: 40, beats: 2 },
                ] },
        ],
    });
    check('create: draft written', draft.status === 'created' && existsSync(join(tmp, 'draft.mid')));
    check('create: summary sane', draft.data.summary.noteCount === 6 && draft.data.summary.trackCount === 2);
    // 2. inspect reports the structure back
    const insp = await tool('midi_inspect').execute({ path: 'draft.mid' });
    check('inspect: structure reported', insp.status === 'ok' && insp.data.noteCount === 6
        && insp.data.tracks[0].name === 'melody' && insp.data.tracks[1].program === 32);
    // 3. human brings back an edited version: velocity bump, deletion, retune,
    //    a moved note and a brand-new note
    const human = await tool('midi_create').execute({
        path: 'human.mid',
        format: 1, division: 480, tempoBpm: 120,
        tracks: [
            { name: 'melody', channel: 0, program: 0, notes: [
                    { beat: 0, pitch: 60, beats: 0.5, velocity: 105 },
                    { beat: 1, pitch: 64, beats: 0.5 },
                    { beat: 1.5, pitch: 63, beats: 1 }, // retune 67→63
                    { beat: 3, pitch: 57, beats: 0.5 }, // brand new
                    { beat: 2, pitch: 62, beats: 0.5 }, // moved 62 from beat 0.5
                ] },
        ],
    });
    check('human version created', human.status === 'created');
    // 4. compare — "what did the human change?"
    const diff = await tool('midi_compare').execute({ pathA: 'draft.mid', pathB: 'human.mid' });
    const s = diff.data.summary;
    check('compare: moves/retunes/modified/added detected (deleted bass counts as removed)', s.suggestedMoves === 1 && s.suggestedRetunes === 1 && s.modified === 1 && s.added === 1
        && s.removed === 2 && s.unchanged === 1, JSON.stringify(s));
    // 5. merge the human track back into the draft (AI + human sheet)
    const mergedFinal = await tool('midi_edit').execute({
        path: 'draft.mid',
        outPath: 'final.mid',
        edits: [
            { op: 'merge_file', file: 'human.mid', appendAtEnd: true, channelOffset: 2, name: 'human-melody' },
        ],
    });
    check('merge: human track appended (3 tracks, 11 notes)', mergedFinal.status === 'edited' && mergedFinal.data.summary.trackCount === 3 && mergedFinal.data.summary.noteCount === 11, JSON.stringify(mergedFinal.data?.summary));
    // 6. render to WAV (offline path)
    const rendered = await tool('midi_render').execute({ path: 'final.mid', outPath: 'final.wav' });
    const wav = readFileSync(join(tmp, 'final.wav'));
    check('render: WAV bytes sane', rendered.status === 'rendered' && wav.toString('ascii', 0, 4) === 'RIFF'
        && wav.toString('ascii', 8, 12) === 'WAVE' && wav.length > 44 && rendered.data.noteCount === 11);
    // 7. play — no audio device in most CI containers → honest rendered-only fallback
    const played = await tool('midi_play').execute({ path: 'final.mid' });
    check('play: no-device fallback reports honestly with WAV on disk', played.status === 'rendered-only' && played.data.played === false && existsSync(played.data.wavPath), JSON.stringify({ status: played.status, played: played.data?.played, probe: played.data?.probe }));
    // 8. negative / security probes through the tool surface
    const probes = [
        ['inspect: missing file is a friendly error', () => tool('midi_inspect').execute({ path: 'nope.mid' }), 'not found'],
        ['inspect: .. escape blocked', () => tool('midi_inspect').execute({ path: '../../etc/passwd' }), 'escapes'],
        ['edit: outPath .. escape blocked', () => tool('midi_edit').execute({ path: 'draft.mid', outPath: '../evil.mid', edits: [] }), 'escapes'],
        ['edit: merge_file source .. escape blocked', () => tool('midi_edit').execute({ path: 'draft.mid', edits: [{ op: 'merge_file', file: '../../x.mid' }] }), 'escapes'],
        ['render: non-wav outPath rejected', () => tool('midi_render').execute({ path: 'draft.mid', outPath: 'final.txt' }), 'must end in .wav'],
        ['create: sub/../.. path escape blocked', () => tool('midi_create').execute({ path: 'sub/../../x.mid', tracks: [{ notes: [{ beat: 0, pitch: 60, beats: 1 }] }] }), 'escapes'],
        ['render: absolute path inside root works', async () => {
                await tool('midi_render').execute({ path: join(tmp, 'draft.mid'), outPath: join(tmp, 'abs.wav') });
                return existsSync(join(tmp, 'abs.wav'));
            }, undefined],
    ];
    for (const [label, fn, want] of probes) {
        try {
            const res = await fn();
            check(label, want ? !res : res === true);
        }
        catch (error) {
            const msg = String(error.message);
            check(label, want ? msg.includes(want) : false, `threw: ${msg}`);
        }
    }
}
console.log('12) regression anchors (defects found in review and fixed)');
{
    // Defect 1 (fixed): the synth shared ONE phase accumulator across all
    // harmonics, so every voice sounded at (Σ harmonic multipliers) × pitch —
    // A4 (440Hz, piano Σ=15) peaked at 6600Hz. Now the fundamental must carry
    // the dominant spectral energy near the true pitch.
    {
        const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
            { name: 't', channel: 0, program: 0, notes: [{ beat: 0, pitch: 69, beats: 1 }] },
        ]);
        const audio = renderMidi(parseMidi(buf), { sampleRate: 44100, gain: 0.9 });
        const sr = audio.sampleRate;
        const bins = [];
        for (let f = 100; f <= 12000; f += 10) {
            let re = 0, im = 0;
            const w = 2 * Math.PI * f / sr;
            for (let i = 0; i < sr; i += 16) {
                const v = (audio.pcm[i * 2] + audio.pcm[i * 2 + 1]) / 2;
                re += v * Math.cos(w * i);
                im -= v * Math.sin(w * i);
            }
            bins.push([f, re * re + im * im]);
        }
        bins.sort((a, b) => b[1] - a[1]);
        check('synth pitch: A4 (440Hz) dominant bin, NOT 15×440=6600Hz', bins[0][0] >= 420 && bins[0][0] <= 460, `dominant bin ${bins[0][0]}Hz`);
    }
    // Defect 2 (fixed): compareMidi normalized B-side ticks with A's division,
    // so cross-division pairs misreported an IDENTICAL note as "retune C4→C4".
    {
        const A = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: [{ tick: 480, pitch: 60, duration: 480 }] }]);
        const B = buildMidi({ format: 1, division: 240 }, [{ name: 'm', channel: 0, notes: [{ tick: 240, pitch: 60, duration: 240 }] }]);
        const d = compareMidi(parseMidi(A), parseMidi(B));
        check('cross-division identical note → unchanged (no phantom retune/move)', d.normalized === true && d.summary.unchanged === 1 && d.summary.suggestedRetunes === 0
            && d.summary.added === 0 && d.summary.removed === 0, JSON.stringify(d.summary));
    }
    // Defect 3 (fixed): a same-pitch retrigger without an intervening note-off
    // silently dropped the first note (data loss through edit/compare). Both
    // notes must survive with their true durations.
    {
        const raw = Buffer.concat([
            Buffer.from('MThd\x00\x00\x00\x06\x00\x01\x00\x01\x01\xe0', 'binary'),
            (() => {
                const body = Buffer.from([
                    0x00, 0x90, 0x3c, 0x50, // on C4 v80 @0
                    0x64, 0x90, 0x3c, 0x40, // delta 100, on C4 v64 (no off in between)
                    0x83, 0x74, 0x80, 0x3c, 0x00, // delta 500, off @600
                    0x00, 0xff, 0x2f, 0x00,
                ]);
                return Buffer.concat([Buffer.from('MTrk', 'binary'), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(body.length); return b; })(), body]);
            })(),
        ]);
        const ns = notesFromParsed(parseMidi(raw));
        check('same-pitch retrigger without note-off keeps BOTH notes (no data loss)', ns.length === 2 && ns[0].velocity === 80 && ns[0].tick === 0 && ns[0].duration === 100
            && ns[1].velocity === 64 && ns[1].tick === 100 && ns[1].duration === 500, JSON.stringify(ns.map((n) => [n.tick, n.velocity, n.duration])));
    }
    // Defect 4 (fixed): the where-filter beatMin/beatMax assumed division 480;
    // on a 240-div file the beat-1 note was never matched. Filters must honor
    // the file's own division.
    {
        const buf = buildMidi({ format: 1, division: 240 }, [{ name: 'm', channel: 0, notes: [
                    { tick: 0, pitch: 60, duration: 240 },
                    { tick: 240, pitch: 62, duration: 240 }, // beat 1 @ div 240
                ] }]);
        const filtered = applyEdits(parseMidi(buf), [{ op: 'remove_notes', where: { beatMin: 1, beatMax: 1 } }]);
        const remaining = notesFromParsed(parseMidi(filtered));
        check('beatMin/beatMax honors the file division (beat-1 note removed on 240-div)', remaining.length === 1 && remaining[0].pitch === 60, JSON.stringify(remaining.map((n) => [n.pitch, n.tick])));
    }
    // Defect 5 (fixed): set_velocity value 0 encoded a velocity-0 note-on
    // (= note-off) and silently dropped every targeted note; now clamped to 1.
    {
        const buf = buildMidi({ format: 1, division: 480 }, [{ name: 'm', channel: 0, notes: [
                    { beat: 0, pitch: 60, beats: 1, velocity: 100 },
                ] }]);
        const edited = applyEdits(parseMidi(buf), [{ op: 'set_velocity', value: 0, where: { track: 0 } }]);
        const ns = notesFromParsed(parseMidi(edited));
        check('set_velocity value 0 clamps to 1 (note survives)', ns.length === 1 && ns[0].velocity === 1, JSON.stringify(ns.map((n) => [n.pitch, n.velocity])));
    }
    // Defect 6 (fixed): the voice clock sv.t never advanced, so the attack never
    // completed — every note was SILENT for its whole duration and only the
    // release tail (at the note's END) sounded, a decaying blip in the wrong
    // place. The note body must be audible at its true position.
    {
        const buf = buildMidi({ format: 1, division: 480, tempoBpm: 120 }, [
            { name: 't', channel: 0, program: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] },
        ]);
        const audio = renderMidi(parseMidi(buf), { sampleRate: 44100, gain: 0.9 });
        // 1 beat @120bpm = 0.5s: body window [0.2s, 0.3s] must be non-silent.
        const body = audio.pcm.slice(Math.floor(0.2 * 44100) * 2, Math.floor(0.3 * 44100) * 2);
        const bodyRms = Math.sqrt(body.reduce((a, v) => a + v * v, 0) / body.length);
        check('synth envelope: note body (t 0.2–0.3s) is audible, not silent', bodyRms > 0.001, `body RMS ${bodyRms.toFixed(4)}`);
    }
}
rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
// ── helpers ──────────────────────────────────────────────────────────────────
function tempoOf(parsed) {
    for (const track of parsed.tracks) {
        for (const ev of track.raw) {
            if (ev.type === 'meta' && ev.metaType === 0x51)
                return ev.bpm;
        }
    }
    return null;
}
//# sourceMappingURL=self-test.js.map