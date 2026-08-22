/**
 * midi-studio/lib/midi — Standard MIDI File (SMF) codec + note model.
 *
 * A dependency-free implementation of the SMF binary format
 * (format 0 and 1), plus a structured "note model" the plugin tools operate
 * on. Design goals:
 *
 *   - buildMidi(meta, tracks)  — author a .mid from a human/agent-friendly
 *     note model (ticks, pitches, velocities, durations, GM programs).
 *   - parseMidi(buffer)        — decode any well-formed SMF into tracks of
 *     raw events, then pair note-on/note-off into playable notes.
 *   - Robustness — running status, velocity-0 note-offs, tempo maps, and
 *     multi-track formats are all handled; malformed input throws
 *     descriptive errors instead of producing garbage.
 *
 * The module is deliberately self-contained (bare ESM, only `node:` builtins)
 * so the built package stays dependency-free at runtime.
 *
 * @module midi-studio/lib/midi
 */
import { Buffer } from 'node:buffer';
// ── tiny helpers ─────────────────────────────────────────────────────────────
/** Read a big-endian unsigned 16-bit integer. */
export function u16(bytes, offset) {
    return (bytes[offset] << 8) | bytes[offset + 1];
}
/** Read a big-endian unsigned 32-bit integer. */
export function u32(bytes, offset) {
    return ((bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]);
}
/** Write a big-endian unsigned 16-bit integer. */
export function w16(value) {
    return [(value >>> 8) & 0xff, value & 0xff];
}
/** Write a big-endian unsigned 32-bit integer. */
export function w32(value) {
    return [
        (value >>> 24) & 0xff,
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
    ];
}
/**
 * Encode a non-negative integer as a MIDI variable-length quantity (7 bits
 * per byte, high bit = continuation). Returns a byte array.
 */
export function vlqEncode(value) {
    if (!Number.isInteger(value) || value < 0) {
        throw new Error(`invalid delta time: ${value} (expected a non-negative integer)`);
    }
    // SMF VLQs are at most 4 bytes (0x0FFFFFFF); a longer encoding is
    // nonstandard and would be rejected by strict external parsers.
    if (value > 0x0fffffff) {
        throw new Error(`delta time ${value} exceeds the 4-byte VLQ maximum (268435455)`);
    }
    const out = [value & 0x7f];
    value >>>= 7;
    while (value > 0) {
        out.unshift((value & 0x7f) | 0x80);
        value >>>= 7;
    }
    return out;
}
/**
 * Decode a MIDI VLQ starting at `offset`. Returns `{ value, length }` where
 * `length` is the number of bytes consumed.
 */
export function vlqDecode(bytes, offset) {
    let value = 0;
    let length = 0;
    for (;;) {
        if (offset + length >= bytes.length) {
            throw new Error(`truncated VLQ at byte ${offset}`);
        }
        const b = bytes[offset + length];
        length += 1;
        value = (value << 7) | (b & 0x7f);
        if ((b & 0x80) === 0)
            break;
        if (length > 4)
            throw new Error(`VLQ too long at byte ${offset}`);
    }
    return { value, length };
}
/** Validate a 7-bit MIDI data byte strictly at author time. */
function dataByte(value, what) {
    if (!Number.isInteger(value) || value < 0 || value > 127) {
        throw new Error(`${what} must be an integer in 0..127, got ${value}`);
    }
    return value;
}
// ── meta builders ────────────────────────────────────────────────────────────
function metaEvent(type, data) {
    return [0xff, type, ...vlqEncode(data.length), ...data];
}
/** Tempo: microseconds per quarter note (3 bytes). BPM → µs: 60_000_000 / bpm. */
function tempoEvent(bpm) {
    if (!Number.isFinite(bpm) || bpm <= 0)
        throw new Error(`invalid tempo BPM: ${bpm}`);
    const us = Math.round(60_000_000 / bpm);
    if (us > 0xffffff)
        throw new Error(`tempo ${bpm} BPM is too slow to encode`);
    return metaEvent(0x51, [us >>> 16, (us >>> 8) & 0xff, us & 0xff]);
}
/**
 * Time signature meta: numerator + denominator (as a power-of-2 exponent,
 * 2 = quarter note), MIDI clocks per metronome click (24), 32nd notes per
 * quarter (8). Typical defaults match `[4, 4, 24, 8]`.
 */
function timeSignatureEvent(numerator, denominatorExponent) {
    return metaEvent(0x58, [numerator, denominatorExponent, 24, 8]);
}
/** Key signature meta: `sf` sharps(+)/flats(−), `mi` 0=major / 1=minor. */
function keySignatureEvent(accidentals, minor) {
    return metaEvent(0x59, [accidentals, minor]);
}
function textEvent(type, text) {
    const data = [...Buffer.from(String(text), 'utf8')];
    return metaEvent(type, data);
}
/**
 * Normalize user-facing numbers: accept beat-based positions too.
 * `note.tick` may be given as an explicit tick number; otherwise
 * `note.beat` × division (+ `note.offsetTicks`) is used, so humans can say
 * "start on beat 3.5" without doing tick math.
 */
function resolveTick(note, division) {
    if (note.tick !== undefined && note.tick !== null) {
        const t = Number(note.tick);
        if (!Number.isInteger(t) || t < 0)
            throw new Error(`note tick must be a non-negative integer, got ${note.tick}`);
        return t;
    }
    const beat = Number(note.beat ?? 0);
    if (!Number.isFinite(beat) || beat < 0)
        throw new Error(`note beat must be >= 0, got ${note.beat}`);
    const offset = Number(note.offsetTicks ?? 0);
    if (!Number.isInteger(offset) || offset < 0)
        throw new Error(`note offsetTicks must be a non-negative integer, got ${note.offsetTicks}`);
    return Math.round(beat * division) + offset;
}
/**
 * Build a complete SMF (format 0 or 1) byte array from a note model.
 *
 * `meta` — `{ format?, division?, tempoBpm?, timeSignature?, keySignature? }`;
 * format defaults to 1 (multi-track), division to 480 ticks per quarter note,
 * tempo to 120 BPM, time signature to 4/4.
 * `tracks` — `{ name?, channel?, program?, notes: [{ tick|beat, pitch,
 * duration|beats, velocity?, channel? }] }`.
 */
export function buildMidi(meta = {}, tracks = []) {
    const format = meta.format === 0 ? 0 : 1;
    const division = meta.division !== undefined && Number.isInteger(meta.division) && meta.division > 0
        ? meta.division
        : 480;
    const bpm = meta.tempoBpm !== undefined && Number.isFinite(meta.tempoBpm) && meta.tempoBpm > 0 ? meta.tempoBpm : 120;
    const ts = Array.isArray(meta.timeSignature) && meta.timeSignature.length >= 2
        ? meta.timeSignature
        : [4, 2]; // 4/4: denominator exponent 2 = quarter note
    const ks = Array.isArray(meta.keySignature) && meta.keySignature.length >= 2
        ? meta.keySignature
        : [0, 0];
    // Human-friendly defaults for a track.
    const normalized = tracks.map((track, index) => {
        const notes = (track.notes || []).map((note) => {
            const velocity = note.velocity === undefined ? 100 : dataByte(Number(note.velocity), 'velocity');
            let duration;
            if (note.duration !== undefined && Number.isInteger(note.duration) && note.duration > 0) {
                duration = note.duration;
            }
            else if (note.beats !== undefined) {
                duration = Math.max(1, Math.round(Number(note.beats) * division));
            }
            else {
                throw new Error(`note must specify a tick 'duration' (or 'beats'): ${JSON.stringify(note)}`);
            }
            return {
                tick: resolveTick(note, division),
                pitch: dataByte(Number(note.pitch), 'pitch'),
                duration,
                velocity,
                // Materialize the channel now so merged/format-0 tracks never lose it.
                channel: note.channel === undefined
                    ? (track.channel === undefined ? 0 : dataByte(Number(track.channel), 'track channel'))
                    : dataByte(Number(note.channel), 'channel'),
            };
        });
        notes.sort((a, b) => a.tick - b.tick);
        return {
            name: track.name !== undefined ? String(track.name) : (tracks.length > 1 ? `Track ${index + 1}` : ''),
            channel: track.channel === undefined ? 0 : dataByte(Number(track.channel), 'track channel'),
            program: track.program === undefined ? undefined : dataByte(Number(track.program), 'program'),
            notes,
        };
    });
    /** Serialize one logical track: meta (track 0) + program + note events. */
    function renderTrack(track, isFirst) {
        // Collect every event as (tick, priority, bytes); note-offs sort before
        // note-ons at the same tick so overlapping notes stay in order.
        const pending = [];
        const meta = [];
        if (isFirst) {
            meta.push({ tick: 0, prio: -2, bytes: tempoEvent(bpm) });
            meta.push({ tick: 0, prio: -2, bytes: timeSignatureEvent(ts[0], ts[1]) });
            meta.push({ tick: 0, prio: -2, bytes: keySignatureEvent(ks[0], ks[1] === undefined ? 0 : ks[1]) });
        }
        if (track.name)
            meta.push({ tick: 0, prio: -2, bytes: textEvent(0x03, track.name) });
        pending.push(...meta);
        if (track.program !== undefined) {
            pending.push({ tick: 0, prio: -1, bytes: [0xc0 | track.channel, track.program] });
        }
        for (const note of track.notes) {
            const ch = (note.channel === undefined ? track.channel : note.channel);
            if (note._programChange) {
                pending.push({ tick: 0, prio: -1, bytes: [0xc0 | ch, note.pitch] });
            }
            else {
                pending.push({ tick: note.tick, prio: 0, bytes: [0x90 | ch, note.pitch, note.velocity] });
                pending.push({ tick: note.tick + note.duration, prio: -1, bytes: [0x80 | ch, note.pitch, 0] });
            }
        }
        pending.sort((a, b) => a.tick - b.tick || a.prio - b.prio);
        const events = [];
        let lastTick = 0;
        for (const { tick, bytes } of pending) {
            if (tick < lastTick)
                throw new Error(`events out of order in track "${track.name}" (tick ${tick} < ${lastTick})`);
            events.push(...vlqEncode(tick - lastTick), ...bytes);
            lastTick = tick;
        }
        events.push(...vlqEncode(0), 0xff, 0x2f, 0x00); // End of Track
        return { name: track.name, events };
    }
    let rendered;
    if (format === 0) {
        // Format 0: one track. Merge all notes (channels preserved per note) and
        // emit one program change per distinct channel at tick 0.
        const programsByChannel = new Map();
        for (const track of normalized) {
            if (track.program !== undefined && !programsByChannel.has(track.channel)) {
                programsByChannel.set(track.channel, track.program);
            }
        }
        // Reinject program changes as pseudo-notes handled by the pending sorter.
        const programNotes = [...programsByChannel.entries()].map(([channel, program]) => ({
            tick: 0,
            pitch: program,
            duration: 1,
            velocity: 0,
            channel,
            _programChange: true,
        }));
        rendered = [renderTrack({
                name: normalized[0]?.name || '',
                notes: programNotes.concat(normalized.flatMap((t) => t.notes)),
            }, true)];
    }
    else {
        rendered = normalized.map((track, index) => renderTrack(track, index === 0));
    }
    // ── assemble chunks ────────────────────────────────────────────────────────
    const header = [
        ...Buffer.from('MThd', 'ascii'),
        ...w32(6),
        ...w16(format),
        ...w16(rendered.length),
        ...w16(division),
    ];
    const chunks = [header];
    for (const track of rendered) {
        const body = track.events;
        const chunk = [
            ...Buffer.from('MTrk', 'ascii'),
            ...w32(body.length),
            ...body,
        ];
        chunks.push(chunk);
    }
    return Buffer.from(chunks.flat());
}
// ── parseMidi ────────────────────────────────────────────────────────────────
/**
 * Parse SMF bytes into a structured representation: `{ format, division,
 * tickType, ticksPerFrame, fps, tracks, durationTicks }` where each track is
 * `{ name, channel, program, raw: [event] }` and each raw event is
 * `{ tick, delta, type, ...fields }`.
 */
export function parseMidi(input) {
    const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input);
    if (bytes.length < 14 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'MThd') {
        throw new Error('not a Standard MIDI File: missing MThd header');
    }
    const headerLength = u32(bytes, 4);
    if (headerLength < 6)
        throw new Error(`bad MThd length ${headerLength}`);
    const format = u16(bytes, 8);
    const ntrks = u16(bytes, 10);
    const divisionRaw = u16(bytes, 12);
    let tickType = 'tpqn';
    let ticksPerFrame = divisionRaw;
    let fps = 0;
    if (divisionRaw & 0x8000) {
        tickType = 'smpte';
        fps = 256 - (divisionRaw >> 8);
        ticksPerFrame = divisionRaw & 0xff;
    }
    let offset = 8 + headerLength;
    const tracks = [];
    let durationTicks = 0;
    for (let t = 0; t < ntrks; t += 1) {
        if (offset + 8 > bytes.length)
            throw new Error(`track ${t}: truncated chunk header`);
        if (String.fromCharCode(...bytes.subarray(offset, offset + 4)) !== 'MTrk') {
            throw new Error(`track ${t}: expected MTrk chunk`);
        }
        const trackLength = u32(bytes, offset + 4);
        const trackEnd = offset + 8 + trackLength;
        if (trackEnd > bytes.length)
            throw new Error(`track ${t}: chunk length overruns file`);
        const track = { name: '', channel: 0, program: undefined, raw: [] };
        const channelCounts = new Map();
        let cursor = offset + 8;
        let tick = 0;
        let runningStatus = 0;
        while (cursor < trackEnd) {
            const { value: delta, length: deltaLen } = vlqDecode(bytes, cursor);
            cursor += deltaLen;
            tick += delta;
            const status = bytes[cursor];
            let event;
            if (status === 0xff) {
                // meta event
                cursor += 1;
                if (cursor >= trackEnd)
                    throw new Error(`track ${t}: truncated meta status`);
                const type = bytes[cursor];
                cursor += 1;
                const { value: metaLen, length: metaLenBytes } = vlqDecode(bytes, cursor);
                cursor += metaLenBytes;
                const data = Array.from(bytes.subarray(cursor, cursor + metaLen));
                if (cursor + metaLen > trackEnd)
                    throw new Error(`track ${t}: meta ${type} overruns chunk`);
                cursor += metaLen;
                event = { tick, delta, type: 'meta', metaType: type, data };
                if (type === 0x03)
                    track.name = Buffer.from(data).toString('utf8');
                if (type === 0x04)
                    track.name = track.name || Buffer.from(data).toString('utf8');
                if (type === 0x51) {
                    event.bpm = Number.isFinite(60_000_000 / ((data[0] << 16) | (data[1] << 8) | data[2]))
                        ? 60_000_000 / ((data[0] << 16) | (data[1] << 8) | data[2])
                        : undefined;
                }
                if (type === 0x58) {
                    event.timeSignature = [data[0], data[1], data[2], data[3]];
                }
                if (type === 0x59) {
                    event.keySignature = [data[0], data[1]];
                }
            }
            else if (status === 0xf0 || status === 0xf7) {
                // sysex
                cursor += 1;
                const { value: len, length: lenBytes } = vlqDecode(bytes, cursor);
                cursor += lenBytes;
                const data = Array.from(bytes.subarray(cursor, cursor + len));
                if (cursor + len > trackEnd)
                    throw new Error(`track ${t}: sysex overruns chunk`);
                cursor += len;
                event = { tick, delta, type: 'sysex', data };
            }
            else if (status >= 0x80 && status <= 0xef) {
                // channel voice message
                runningStatus = status;
                const channel = status & 0x0f;
                const kind = status >> 4;
                channelCounts.set(channel, (channelCounts.get(channel) || 0) + 1);
                cursor += 1;
                if (cursor >= trackEnd)
                    throw new Error(`track ${t}: truncated status ${status.toString(16)}`);
                const d1 = bytes[cursor];
                cursor += 1;
                let d2;
                if (kind !== 0xc && kind !== 0xd) {
                    // program change & channel pressure have a single data byte
                    if (cursor >= trackEnd)
                        throw new Error(`track ${t}: truncated data for status ${status.toString(16)}`);
                    d2 = bytes[cursor];
                    cursor += 1;
                }
                event = { tick, delta, channel, status };
                switch (kind) {
                    case 0x8:
                        event.type = 'note_off';
                        event.pitch = d1;
                        event.velocity = d2;
                        break;
                    case 0x9:
                        event.type = 'note_on';
                        event.pitch = d1;
                        event.velocity = d2;
                        break;
                    case 0xa:
                        event.type = 'poly_aftertouch';
                        event.pitch = d1;
                        event.pressure = d2;
                        break;
                    case 0xb:
                        event.type = 'control_change';
                        event.controller = d1;
                        event.value = d2;
                        break;
                    case 0xc:
                        event.type = 'program_change';
                        event.program = d1;
                        track.program = d1;
                        break;
                    case 0xd:
                        event.type = 'channel_aftertouch';
                        event.pressure = d1;
                        break;
                    case 0xe:
                        event.type = 'pitch_bend';
                        event.value = (d1 | (d2 << 7)) - 8192;
                        break;
                }
            }
            else if (status < 0x80 && runningStatus !== 0) {
                // running status: data byte with no status — reuse previous
                const ch = runningStatus & 0x0f;
                const kind = runningStatus >> 4;
                channelCounts.set(ch, (channelCounts.get(ch) || 0) + 1);
                const d1 = status;
                cursor += 1;
                let d2;
                if (kind !== 0xc && kind !== 0xd) {
                    if (cursor >= trackEnd)
                        throw new Error(`track ${t}: truncated running-status data`);
                    d2 = bytes[cursor];
                    cursor += 1;
                }
                event = { tick, delta, channel: ch, status: runningStatus };
                switch (kind) {
                    case 0x8:
                        event.type = 'note_off';
                        event.pitch = d1;
                        event.velocity = d2;
                        break;
                    case 0x9:
                        event.type = 'note_on';
                        event.pitch = d1;
                        event.velocity = d2;
                        break;
                    case 0xa:
                        event.type = 'poly_aftertouch';
                        event.pitch = d1;
                        event.pressure = d2;
                        break;
                    case 0xb:
                        event.type = 'control_change';
                        event.controller = d1;
                        event.value = d2;
                        break;
                    case 0xc:
                        event.type = 'program_change';
                        event.program = d1;
                        track.program = d1;
                        break;
                    case 0xd:
                        event.type = 'channel_aftertouch';
                        event.pressure = d1;
                        break;
                    case 0xe:
                        event.type = 'pitch_bend';
                        event.value = (d1 | (d2 << 7)) - 8192;
                        break;
                }
            }
            else {
                throw new Error(`track ${t}: invalid status byte 0x${status.toString(16)} at offset ${cursor}`);
            }
            track.raw.push(event);
            durationTicks = Math.max(durationTicks, tick);
        }
        if (track.raw.length > 0) {
            // Track's canonical channel = the channel used by most of its events.
            let bestChannel = 0;
            let bestCount = 0;
            for (const [ch, count] of channelCounts) {
                if (count > bestCount) {
                    bestCount = count;
                    bestChannel = ch;
                }
            }
            track.channel = bestChannel;
            tracks.push(track);
        }
        offset = trackEnd;
    }
    return { format, division: divisionRaw, tickType, ticksPerFrame, fps, tracks, durationTicks };
}
// ── note model ───────────────────────────────────────────────────────────────
/**
 * Pair note-on/note-off events (per channel) into playable notes.
 * Handles velocity-0 note-offs and unmatched events gracefully:
 * an unmatched note-on is closed at its own tick + 1 tick; a stray note-off
 * is dropped.
 *
 * Returns a flat list of `{ tick, pitch, duration, velocity, channel, track,
 * trackName, program }`.
 */
export function notesFromParsed(parsed) {
    const out = [];
    parsed.tracks.forEach((track, trackIndex) => {
        const open = new Map(); // key: pitch << 4 | channel → pending note
        for (const ev of track.raw) {
            const key = (ev.pitch << 4) | ev.channel;
            if (ev.type === 'note_on' && ev.velocity > 0) {
                if (open.has(key)) {
                    // Repeated note-on without note-off: the previous note ends here.
                    // Close AND KEEP it — dropping it silently lost real duration data
                    // whenever the retrigger came later than the first note's start.
                    const prev = open.get(key);
                    prev.duration = Math.max(1, ev.tick - prev.tick);
                    open.delete(key);
                    out.push(prev);
                }
                open.set(key, {
                    tick: ev.tick,
                    pitch: ev.pitch,
                    velocity: ev.velocity,
                    channel: ev.channel,
                    duration: 1,
                    track: trackIndex,
                    trackName: track.name,
                    program: track.program,
                });
            }
            else if (ev.type === 'note_off' || (ev.type === 'note_on' && ev.velocity === 0)) {
                const pending = open.get(key);
                if (pending) {
                    pending.duration = Math.max(1, ev.tick - pending.tick);
                    open.delete(key);
                    out.push(pending);
                }
            }
        }
        for (const note of open.values()) {
            note.duration = Math.max(1, note.duration); // unmatched: close at +1 tick
            out.push(note);
        }
    });
    out.sort((a, b) => a.tick - b.tick);
    return out;
}
/**
 * Compute the tick→seconds map honoring tempo changes. Returns a sorted list
 * of `{ tick, bpm, usPerQuarter }` segments and a helper to convert any tick.
 * `division` (ticks per quarter note) is required for time conversion; it
 * defaults to the parsed file's own value, but callers may pass it explicitly.
 */
export function tempoMap(parsed, defaultBpm = 120, divisionOverride) {
    const division = divisionOverride || parsed.division || 480;
    const segments = [{ tick: 0, bpm: defaultBpm }];
    for (const track of parsed.tracks) {
        for (const ev of track.raw) {
            if (ev.type === 'meta' && ev.metaType === 0x51 && ev.bpm !== undefined) {
                segments.push({ tick: ev.tick, bpm: ev.bpm });
            }
        }
    }
    segments.sort((a, b) => a.tick - b.tick);
    const merged = [];
    for (const seg of segments) {
        const last = merged[merged.length - 1];
        if (last && last.tick === seg.tick) {
            last.bpm = seg.bpm;
            last.usPerQuarter = Math.round(60_000_000 / seg.bpm);
        }
        else {
            merged.push({ ...seg, usPerQuarter: Math.round(60_000_000 / seg.bpm) });
        }
    }
    function tickToSeconds(tick) {
        if (tick <= 0 || merged.length === 0)
            return 0;
        let seconds = 0;
        let prevTick = 0;
        let prevUs = merged[0].usPerQuarter;
        for (const seg of merged) {
            if (seg.tick >= tick)
                break;
            seconds += ((seg.tick - prevTick) / division) * (prevUs / 1_000_000);
            prevTick = seg.tick;
            prevUs = seg.usPerQuarter;
        }
        seconds += ((tick - prevTick) / division) * (prevUs / 1_000_000);
        return seconds;
    }
    return { segments: merged, division, tickToSeconds, durationSeconds: (ticks) => tickToSeconds(ticks) };
}
/**
 * Human-readable summary of a parsed MIDI for the agent's `midi_inspect`
 * tool. Returns plain data (JSON-serializable), not rendered text.
 */
export function summarize(parsed, { maxNotesPerTrack = 40, division } = {}) {
    const div = division || parsed.division;
    const notes = notesFromParsed(parsed);
    const totalNotes = notes.length;
    const durationSeconds = tempoMap(parsed).durationSeconds(parsed.durationTicks);
    const tpqn = parsed.tickType === 'tpqn' ? div : null;
    return {
        format: parsed.format,
        tickType: parsed.tickType,
        division: div,
        ticksPerQuarter: tpqn,
        durationTicks: parsed.durationTicks,
        durationBeats: tpqn ? Number((parsed.durationTicks / tpqn).toFixed(2)) : null,
        durationSeconds: Number(durationSeconds.toFixed(2)),
        trackCount: parsed.tracks.length,
        noteCount: totalNotes,
        tracks: parsed.tracks.map((track, index) => {
            const trackNotes = notes.filter((n) => n.track === index);
            const pitches = trackNotes.map((n) => n.pitch);
            return {
                index,
                name: track.name,
                channel: track.channel,
                program: track.program ?? null,
                noteCount: trackNotes.length,
                firstTick: trackNotes.length ? trackNotes[0].tick : null,
                lastTick: trackNotes.length ? trackNotes[trackNotes.length - 1].tick : null,
                minPitch: pitches.length ? Math.min(...pitches) : null,
                maxPitch: pitches.length ? Math.max(...pitches) : null,
                samples: trackNotes.slice(0, maxNotesPerTrack).map((n) => ({
                    tick: n.tick,
                    beat: tpqn ? Number((n.tick / tpqn).toFixed(2)) : null,
                    pitch: n.pitch,
                    note: midiNoteName(n.pitch),
                    duration: n.duration,
                    velocity: n.velocity,
                })),
            };
        }),
    };
}
/** Convert a MIDI pitch (0..127) to a note name like "C4", "F#5". */
export function midiNoteName(pitch) {
    const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const octave = Math.floor(pitch / 12) - 1;
    return `${names[pitch % 12]}${octave}`;
}
// ── compare (used by the midi_compare tool) ──────────────────────────────────
/**
 * Structural diff between two parsed MIDI files — the "what did the human
 * change?" primitive for the human-AI loop.
 *
 * MIDI notes carry no stable ids, so matching is heuristic:
 *   1. Multiset match on (pitch, channel, tick). A note found on both sides
 *      is an `unchanged` pair; on one side only it is `added` / `removed`.
 *      Duplicate unisons are handled by consuming a per-key pool.
 *   2. Matched pairs whose duration or velocity differs are `modified`.
 *   3. A removed note paired with an added note of the same (pitch, channel)
 *      is reported as a `suggestedMove` — the human likely dragged it.
 *   4. A removed note paired with an added note sharing (channel, tick) but a
 *      different pitch is reported as a `suggestedRetune` — the human likely
 *      re-pitched it in place. Retunes are consumed before moves so an
 *      in-place re-pitch is not also called a move.
 *
 * When the two files use different divisions (ticks per quarter), every
 * comparison is normalized to a common 480-tick space so positions stay
 * comparable; `normalized: true` is reported so callers can tell.
 */
export function compareMidi(parsedA, parsedB, opts = {}) {
    const maxChanges = opts.maxChanges !== undefined && Number.isInteger(opts.maxChanges) && opts.maxChanges > 0
        ? opts.maxChanges
        : 30;
    const divA = parsedA.division || 480;
    const divB = parsedB.division || 480;
    const normalized = divA !== divB;
    /** Position in a common space: raw tick when divisions agree, else ×480/div. */
    const pos = (division, tick) => normalized ? Math.round((tick / division) * 480) : tick;
    const noteA = notesFromParsed(parsedA);
    const noteB = notesFromParsed(parsedB);
    // Multiset keys carry (pitch, channel, normalized tick). Each side must be
    // normalized with ITS OWN division — keying B with A's division mis-scales
    // B's ticks and made cross-division comparisons report identical notes as
    // moves/retunes (e.g. "retune C4→C4").
    const keyOf = (n, division) => `${n.pitch}|${n.channel}|${pos(division, n.tick)}`;
    const tqOf = (division) => normalized ? 480 : division;
    // multiset pool over A; consume it with B to separate pairs / adds / removes
    const pool = new Map();
    for (const n of noteA) {
        const k = keyOf(n, divA);
        if (!pool.has(k))
            pool.set(k, []);
        pool.get(k).push(n);
    }
    const pairs = []; // matched by (pitch, channel, tick)
    const added = [];
    for (const n of noteB) {
        const k = keyOf(n, divB);
        const bucket = pool.get(k);
        if (bucket && bucket.length > 0) {
            pairs.push({ a: bucket.pop(), b: n });
        }
        else {
            added.push(n);
        }
    }
    const removed = [];
    for (const bucket of pool.values())
        removed.push(...bucket);
    const noteView = (n, division) => {
        const tq = tqOf(division);
        return {
            tick: n.tick,
            beat: Number((n.tick / tq).toFixed(3)),
            pitch: n.pitch,
            note: midiNoteName(n.pitch),
            duration: n.duration,
            durationBeats: Number((n.duration / tq).toFixed(3)),
            velocity: n.velocity,
            channel: n.channel,
            track: n.track,
            trackName: n.trackName,
        };
    };
    // Durations must be compared in a division-independent way: across files
    // with different divisions, equal BEAT lengths have different raw ticks
    // (480 ticks @480 vs 240 ticks @240 are both one beat). Velocity is absolute.
    const beatsOf = (n, division) => n.duration / division;
    const modified = pairs
        .filter(({ a, b }) => Math.abs(beatsOf(a, divA) - beatsOf(b, divB)) > 1e-6 || a.velocity !== b.velocity)
        .map(({ a, b }) => ({
        ...noteView(b, parsedB.division),
        was: {
            duration: a.duration,
            durationBeats: Number((a.duration / tqOf(parsedA.division)).toFixed(3)),
            velocity: a.velocity,
        },
    }));
    // suggested retunes: removed + added sharing (channel, tick) but a different
    // pitch — the human likely re-pitched a note in place.
    const retunePool = new Map(); // channel|tick → removed notes
    for (const n of removed) {
        const k = `${n.channel}|${pos(divA, n.tick)}`;
        if (!retunePool.has(k))
            retunePool.set(k, []);
        retunePool.get(k).push(n);
    }
    const usedAddedRetune = new Set();
    const usedRemovedRetune = new Set();
    const suggestedRetunes = [];
    for (const n of added) {
        const k = `${n.channel}|${pos(divB, n.tick)}`;
        const bucket = retunePool.get(k);
        if (bucket && bucket.length > 0) {
            const a = bucket.pop();
            suggestedRetunes.push({
                channel: n.channel,
                beat: Number((n.tick / tqOf(parsedB.division)).toFixed(3)),
                from: { pitch: a.pitch, note: midiNoteName(a.pitch) },
                to: { pitch: n.pitch, note: midiNoteName(n.pitch) },
            });
            usedAddedRetune.add(n);
            usedRemovedRetune.add(a);
        }
    }
    // suggested moves: removed note + added note sharing (pitch, channel) —
    // after retunes are consumed, so an in-place re-pitch is not called a move.
    const remainingRemoved = removed.filter((n) => !usedRemovedRetune.has(n));
    const removedPool = new Map();
    for (const n of remainingRemoved) {
        const k = `${n.pitch}|${n.channel}`;
        if (!removedPool.has(k))
            removedPool.set(k, []);
        removedPool.get(k).push(n);
    }
    const usedAdded = new Set();
    const usedRemovedMove = new Set();
    const suggestedMoves = [];
    for (const n of added) {
        if (usedAddedRetune.has(n))
            continue;
        const k = `${n.pitch}|${n.channel}`;
        const bucket = removedPool.get(k);
        if (bucket && bucket.length > 0) {
            const a = bucket.pop();
            suggestedMoves.push({
                pitch: n.pitch,
                note: midiNoteName(n.pitch),
                channel: n.channel,
                from: { tick: a.tick, beat: Number((a.tick / tqOf(parsedA.division)).toFixed(3)) },
                to: { tick: n.tick, beat: Number((n.tick / tqOf(parsedB.division)).toFixed(3)) },
            });
            usedAdded.add(n);
            usedRemovedMove.add(a);
        }
    }
    const addedPure = added.filter((n) => !usedAddedRetune.has(n) && !usedAdded.has(n));
    // Removed notes not explained by a retune or a move are genuinely deleted.
    const removedPure = removed.filter((n) => !usedRemovedRetune.has(n) && !usedRemovedMove.has(n));
    // track-level overview (by index; names/programs/channels may differ)
    const trackCount = Math.max(parsedA.tracks.length, parsedB.tracks.length);
    const trackNotes = { a: noteA, b: noteB };
    const tracks = [];
    for (let i = 0; i < trackCount; i += 1) {
        const ta = parsedA.tracks[i];
        const tb = parsedB.tracks[i];
        const na = trackNotes.a.filter((n) => n.track === i);
        const nb = trackNotes.b.filter((n) => n.track === i);
        tracks.push({
            index: i,
            in: ta && tb ? 'both' : (ta ? 'removed' : 'added'),
            nameA: ta?.name ?? null,
            nameB: tb?.name ?? null,
            nameChanged: ta && tb ? ta.name !== tb.name : null,
            programA: ta?.program ?? null,
            programB: tb?.program ?? null,
            programChanged: ta && tb ? ta.program !== tb.program : null,
            channelA: ta?.channel ?? null,
            channelB: tb?.channel ?? null,
            channelChanged: ta && tb ? ta.channel !== tb.channel : null,
            noteCountA: na.length,
            noteCountB: nb.length,
        });
    }
    const listWithCap = (list) => ({
        count: list.length,
        shown: list.slice(0, maxChanges),
        truncated: list.length > maxChanges,
    });
    const durationSecondsA = tempoMap(parsedA).durationSeconds(parsedA.durationTicks);
    const durationSecondsB = tempoMap(parsedB).durationSeconds(parsedB.durationTicks);
    return {
        normalized,
        meta: {
            formatA: parsedA.format,
            formatB: parsedB.format,
            divisionA: divA,
            divisionB: divB,
            durationBeatsA: Number((parsedA.durationTicks / divA).toFixed(2)),
            durationBeatsB: Number((parsedB.durationTicks / divB).toFixed(2)),
            durationSecondsA: Number(durationSecondsA.toFixed(2)),
            durationSecondsB: Number(durationSecondsB.toFixed(2)),
        },
        summary: {
            trackCountA: parsedA.tracks.length,
            trackCountB: parsedB.tracks.length,
            noteCountA: noteA.length,
            noteCountB: noteB.length,
            added: addedPure.length,
            removed: removedPure.length,
            modified: modified.length,
            suggestedRetunes: suggestedRetunes.length,
            suggestedMoves: suggestedMoves.length,
            unchanged: pairs.length - modified.length,
        },
        tracks,
        changes: {
            added: listWithCap(addedPure.map((n) => noteView(n, parsedB.division))),
            removed: listWithCap(removedPure.map((n) => noteView(n, parsedA.division))),
            modified: listWithCap(modified),
            suggestedRetunes: listWithCap(suggestedRetunes),
            suggestedMoves: listWithCap(suggestedMoves),
        },
    };
}
/**
 * Apply a list of note-model edits to a parsed MIDI, returning a new build.
 *
 * `meta.files` optionally maps a path key → `parseMidi()` result so the
 * `merge_file` edit op can import tracks from other .mid files. The tool
 * layer resolves the paths and fills this map before calling.
 */
export function applyEdits(parsed, edits, meta = {}) {
    const division = meta.division || parsed.division || 480;
    const format = parsed.format;
    const files = meta.files || {};
    // Rebuild note model from the parsed file first, so edits work on existing notes.
    const notesByTrack = [];
    parsed.tracks.forEach((track, index) => {
        const trackNotes = notesFromParsed({ ...parsed, tracks: [track] });
        notesByTrack[index] = trackNotes.map((n) => ({ ...n, channel: n.channel }));
    });
    const tracks = parsed.tracks.map((track, index) => ({
        name: track.name,
        channel: track.channel,
        program: track.program,
        notes: notesByTrack[index].map((n) => ({
            tick: n.tick,
            pitch: n.pitch,
            duration: n.duration,
            velocity: n.velocity,
            channel: n.channel,
        })),
    }));
    for (const edit of edits) {
        applyOneEdit(tracks, edit, division, files);
    }
    return buildMidi({
        format,
        division,
        tempoBpm: findTempo(parsed),
        timeSignature: findTimeSignature(parsed),
        keySignature: findKeySignature(parsed),
    }, tracks);
}
function findTempo(parsed) {
    for (const track of parsed.tracks) {
        for (const ev of track.raw) {
            if (ev.type === 'meta' && ev.metaType === 0x51 && ev.bpm !== undefined)
                return ev.bpm;
        }
    }
    return 120;
}
function findTimeSignature(parsed) {
    for (const track of parsed.tracks) {
        for (const ev of track.raw) {
            if (ev.type === 'meta' && ev.metaType === 0x58)
                return [ev.timeSignature[0], ev.timeSignature[1]];
        }
    }
    return [4, 4];
}
function findKeySignature(parsed) {
    for (const track of parsed.tracks) {
        for (const ev of track.raw) {
            if (ev.type === 'meta' && ev.metaType === 0x59)
                return [ev.keySignature[0], ev.keySignature[1]];
        }
    }
    return [0, 0];
}
/** Predicates shared by edit ops. `division` is the file's ticks/quarter,
 *  used to translate beat-based filter bounds. */
function matchNotes(note, trackIndex, where, division) {
    if (where === undefined)
        return true;
    if (typeof where === 'object' && where !== null) {
        if (where.track !== undefined && where.track !== trackIndex)
            return false;
        if (where.channel !== undefined && where.channel !== note.channel)
            return false;
        if (where.pitch !== undefined && where.pitch !== note.pitch)
            return false;
        if (where.pitchMin !== undefined && note.pitch < where.pitchMin)
            return false;
        if (where.pitchMax !== undefined && note.pitch > where.pitchMax)
            return false;
        if (where.tickMin !== undefined && note.tick < where.tickMin)
            return false;
        if (where.tickMax !== undefined && note.tick > where.tickMax)
            return false;
        if (where.beatMin !== undefined) {
            const tickMin = Math.round(where.beatMin * division);
            if (note.tick < tickMin)
                return false;
        }
        if (where.beatMax !== undefined) {
            const tickMax = Math.round(where.beatMax * division);
            if (note.tick > tickMax)
                return false;
        }
        return true;
    }
    return true;
}
function applyOneEdit(tracks, edit, division, files) {
    const op = edit.op;
    if (!op)
        throw new Error('each edit needs an `op`');
    switch (op) {
        case 'merge_file': {
            // Import tracks from another .mid (see applyEdits `meta.files`).
            const source = files && files[edit.file];
            if (!source) {
                throw new Error(`merge_file: unknown source "${edit.file}" — the caller must supply its parsed content (applyEdits meta.files)`);
            }
            const selected = edit.track === undefined
                ? source.tracks.map((t, i) => ({ track: t, tag: i }))
                : (() => {
                    const i = Number(edit.track);
                    if (!Number.isInteger(i) || i < 0 || i >= source.tracks.length) {
                        throw new Error(`merge_file: track index ${edit.track} out of range (0..${source.tracks.length - 1})`);
                    }
                    return [{ track: source.tracks[i], tag: i }];
                })();
            if (selected.length === 0)
                throw new Error('merge_file: source has no tracks to merge');
            // Time offset: explicit beats/ticks, or append after the current end.
            let offset;
            if (edit.appendAtEnd === true) {
                let end = 0;
                for (const t of tracks)
                    for (const n of t.notes)
                        end = Math.max(end, n.tick + n.duration);
                offset = Math.ceil(end / division) * division;
            }
            else if (edit.offsetBeats !== undefined) {
                offset = Math.max(0, Math.round(Number(edit.offsetBeats) * division));
            }
            else {
                offset = Math.max(0, Math.round(Number(edit.offsetTicks ?? 0)));
            }
            const channelOffset = edit.channelOffset === undefined ? 0 : Math.round(Number(edit.channelOffset));
            for (const { track: srcTrack, tag } of selected) {
                const srcNotes = notesFromParsed({ ...source, tracks: [srcTrack] });
                const name = edit.name !== undefined
                    ? String(edit.name)
                    : (srcTrack.name || `Merged ${tag + 1}`);
                tracks.push({
                    name,
                    channel: Math.max(0, Math.min(15, (srcTrack.channel ?? 0) + channelOffset)),
                    program: edit.program !== undefined ? dataByte(Number(edit.program), 'program') : srcTrack.program,
                    notes: srcNotes.map((n) => ({
                        tick: n.tick + offset,
                        pitch: n.pitch,
                        duration: n.duration,
                        velocity: n.velocity,
                        channel: Math.max(0, Math.min(15, n.channel + channelOffset)),
                    })),
                });
            }
            break;
        }
        case 'add_notes': {
            if (!Array.isArray(edit.notes) || edit.notes.length === 0)
                throw new Error('add_notes requires `notes` array');
            const target = resolveTrackForEdit(tracks, edit.track);
            for (const n of edit.notes) {
                target.notes.push({
                    tick: resolveTick(n, division),
                    pitch: dataByte(Number(n.pitch), 'pitch'),
                    duration: n.duration !== undefined && Number.isInteger(n.duration) && n.duration > 0
                        ? n.duration
                        : Math.max(1, Math.round(Number(n.beats ?? 1) * division)),
                    velocity: n.velocity === undefined ? 100 : Math.max(1, dataByte(Number(n.velocity), 'velocity')),
                    channel: n.channel === undefined ? target.channel : dataByte(Number(n.channel), 'channel'),
                });
            }
            target.notes.sort((a, b) => a.tick - b.tick);
            break;
        }
        case 'remove_notes': {
            const target = resolveTrackForEdit(tracks, edit.track);
            target.notes = target.notes.filter((n, _i) => !matchNotes(n, trackIndexOf(tracks, target), edit.where, division));
            break;
        }
        case 'transpose': {
            const semitones = Number(edit.semitones);
            if (!Number.isInteger(semitones))
                throw new Error('transpose requires integer `semitones`');
            forEachMatchedNote(tracks, edit, division, (note) => {
                const next = note.pitch + semitones;
                if (next < 0 || next > 127)
                    throw new Error(`transpose would move pitch ${note.pitch} out of range`);
                note.pitch = next;
            });
            break;
        }
        case 'set_velocity': {
            forEachMatchedNote(tracks, edit, division, (note) => {
                // value 0 would encode a velocity-0 note-on (= note-off) and silently
                // drop the note; clamp to the playable 1..127 range like offset/scale.
                if (edit.value !== undefined)
                    note.velocity = Math.max(1, Math.min(127, Math.round(Number(edit.value))));
                if (edit.offset !== undefined)
                    note.velocity = Math.max(1, Math.min(127, note.velocity + Number(edit.offset)));
                if (edit.scale !== undefined)
                    note.velocity = Math.max(1, Math.min(127, Math.round(note.velocity * Number(edit.scale))));
            });
            break;
        }
        case 'set_duration': {
            forEachMatchedNote(tracks, edit, division, (note) => {
                if (edit.beats !== undefined)
                    note.duration = Math.max(1, Math.round(Number(edit.beats) * division));
                if (edit.ticks !== undefined)
                    note.duration = Math.max(1, Math.round(Number(edit.ticks)));
                if (edit.scale !== undefined)
                    note.duration = Math.max(1, Math.round(note.duration * Number(edit.scale)));
            });
            break;
        }
        case 'move': {
            const deltaTicks = Math.round(Number(edit.deltaTicks ?? 0));
            forEachMatchedNote(tracks, edit, division, (note) => {
                note.tick = Math.max(0, note.tick + deltaTicks);
            });
            break;
        }
        case 'quantize': {
            const grid = Math.max(1, Math.round(Number(edit.grid ?? 1) * division));
            forEachMatchedNote(tracks, edit, division, (note) => {
                note.tick = Math.round(note.tick / grid) * grid;
            });
            break;
        }
        case 'set_channel': {
            const channel = dataByte(Number(edit.channel), 'channel');
            forEachMatchedNote(tracks, edit, division, (note) => {
                note.channel = channel;
            });
            break;
        }
        case 'set_program': {
            const program = dataByte(Number(edit.program), 'program');
            const target = resolveTrackForEdit(tracks, edit.track);
            target.program = program;
            break;
        }
        default:
            throw new Error(`unknown edit op "${op}"`);
    }
}
function trackIndexOf(tracks, target) {
    return tracks.indexOf(target);
}
function resolveTrackForEdit(tracks, index) {
    let idx = index === undefined ? 0 : Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= tracks.length) {
        throw new Error(`track index ${index} out of range (0..${tracks.length - 1})`);
    }
    return tracks[idx];
}
function forEachMatchedNote(tracks, edit, division, fn) {
    const where = edit.where;
    tracks.forEach((track, index) => {
        for (const note of track.notes) {
            if (matchNotes(note, index, where, division))
                fn(note);
        }
    });
}
//# sourceMappingURL=midi.js.map