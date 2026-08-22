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
/**
 * One raw SMF event as decoded by `parseMidi`. Every event carries `tick`
 * (absolute), `delta` (from the previous event) and a string `type`;
 * kind-specific fields are present only on the events that have them.
 */
export interface MidiEvent {
    tick: number;
    delta: number;
    type?: string;
    channel?: number;
    status?: number;
    metaType?: number;
    data?: number[];
    bpm?: number;
    timeSignature?: number[];
    keySignature?: number[];
    pitch?: number;
    velocity?: number;
    pressure?: number;
    controller?: number;
    value?: number;
    program?: number;
}
/** One decoded track: its canonical identity plus the raw event list. */
export interface ParsedTrack {
    name: string;
    channel: number;
    program: number | undefined;
    raw: MidiEvent[];
}
/** The structured result of `parseMidi`. */
export interface ParsedMidi {
    format: number;
    division: number;
    tickType: 'tpqn' | 'smpte';
    ticksPerFrame: number;
    fps: number;
    tracks: ParsedTrack[];
    durationTicks: number;
}
/**
 * A note-model input record: beat-based or tick-based position and duration.
 * `beat`/`beats` are translated against the file's division; `tick`/`duration`
 * are exact ticks. `pitch` is required.
 */
export interface NoteInput {
    beat?: number;
    tick?: number;
    offsetTicks?: number;
    pitch: number;
    beats?: number;
    duration?: number;
    velocity?: number;
    channel?: number;
    /** @internal pseudo-note marker used by format-0 program reinjection */
    _programChange?: boolean;
}
/** A track in the build model accepted by `buildMidi`. */
export interface TrackInput {
    name?: string;
    channel?: number;
    program?: number;
    notes: NoteInput[];
}
/** The `meta` object accepted by `buildMidi`. */
export interface BuildMidiMeta {
    format?: number;
    division?: number;
    tempoBpm?: number;
    timeSignature?: number[];
    keySignature?: number[];
}
/** One paired, playable note produced by `notesFromParsed`. */
export interface Note {
    tick: number;
    pitch: number;
    velocity: number;
    channel: number;
    duration: number;
    track: number;
    trackName: string;
    program: number | undefined;
}
/** One tempo segment of the computed tempo map. */
export interface TempoSegment {
    tick: number;
    bpm: number;
    usPerQuarter: number;
}
/** The tempo map returned by `tempoMap`: segments plus tick↔seconds helpers. */
export interface TempoMap {
    segments: TempoSegment[];
    division: number;
    tickToSeconds(tick: number): number;
    durationSeconds(ticks: number): number;
}
/** A sampled note in a track summary (per `summarize`). */
export interface NoteSample {
    tick: number;
    beat: number | null;
    pitch: number;
    note: string;
    duration: number;
    velocity: number;
}
/** One track's summary row (per `summarize`). */
export interface TrackSummary {
    index: number;
    name: string;
    channel: number;
    program: number | null;
    noteCount: number;
    firstTick: number | null;
    lastTick: number | null;
    minPitch: number | null;
    maxPitch: number | null;
    samples: NoteSample[];
}
/** The JSON-serializable summary `summarize` returns (midi_inspect result). */
export interface MidiSummary {
    format: number;
    tickType: 'tpqn' | 'smpte';
    division: number;
    ticksPerQuarter: number | null;
    durationTicks: number;
    durationBeats: number | null;
    durationSeconds: number;
    trackCount: number;
    noteCount: number;
    tracks: TrackSummary[];
}
/** A `where` filter narrowing an edit op or query to matching notes. */
export interface WhereFilter {
    track?: number;
    channel?: number;
    pitch?: number;
    pitchMin?: number;
    pitchMax?: number;
    tickMin?: number;
    tickMax?: number;
    beatMin?: number;
    beatMax?: number;
}
/** One edit operation accepted by `applyEdits` (discriminated on `op`). */
export type EditOp = {
    op: 'merge_file';
    file: string;
    track?: number;
    offsetBeats?: number;
    offsetTicks?: number;
    appendAtEnd?: boolean;
    channelOffset?: number;
    program?: number;
    name?: string;
} | {
    op: 'add_notes';
    track?: number;
    notes: NoteInput[];
} | {
    op: 'remove_notes';
    track?: number;
    where?: WhereFilter;
} | {
    op: 'transpose';
    track?: number;
    where?: WhereFilter;
    semitones: number;
} | {
    op: 'set_velocity';
    track?: number;
    where?: WhereFilter;
    value?: number;
    offset?: number;
    scale?: number;
} | {
    op: 'set_duration';
    track?: number;
    where?: WhereFilter;
    beats?: number;
    ticks?: number;
    scale?: number;
} | {
    op: 'move';
    track?: number;
    where?: WhereFilter;
    deltaTicks?: number;
} | {
    op: 'quantize';
    track?: number;
    where?: WhereFilter;
    grid?: number;
} | {
    op: 'set_channel';
    track?: number;
    where?: WhereFilter;
    channel: number;
} | {
    op: 'set_program';
    track?: number;
    program: number;
};
/** `applyEdits` meta: pre-resolved merge sources plus an optional division override. */
export interface EditMeta {
    files?: Record<string, ParsedMidi>;
    division?: number;
}
/** A note-as-viewed inside a compare/change list. */
export interface NoteView {
    tick: number;
    beat: number;
    pitch: number;
    note: string;
    duration: number;
    durationBeats: number;
    velocity: number;
    channel: number;
    track: number;
    trackName: string;
}
/** A modified matched pair in a compare result. */
export interface ModifiedView extends NoteView {
    was: {
        duration: number;
        durationBeats: number;
        velocity: number;
    };
}
/** A suggested retune entry (re-pitched in place). */
export interface SuggestedRetune {
    channel: number;
    beat: number;
    from: {
        pitch: number;
        note: string;
    };
    to: {
        pitch: number;
        note: string;
    };
}
/** A suggested move entry (dragged note). */
export interface SuggestedMove {
    pitch: number;
    note: string;
    channel: number;
    from: {
        tick: number;
        beat: number;
    };
    to: {
        tick: number;
        beat: number;
    };
}
/** A change list with an optional cap applied (`truncated` reports capping). */
export interface ChangeList<T> {
    count: number;
    shown: T[];
    truncated: boolean;
}
/** One track's comparison row. */
export interface TrackDiff {
    index: number;
    in: 'both' | 'removed' | 'added';
    nameA: string | null;
    nameB: string | null;
    nameChanged: boolean | null;
    programA: number | null;
    programB: number | null;
    programChanged: boolean | null;
    channelA: number | null;
    channelB: number | null;
    channelChanged: boolean | null;
    noteCountA: number;
    noteCountB: number;
}
/** The whole-file comparison (`compareMidi` result). */
export interface CompareResult {
    normalized: boolean;
    meta: {
        formatA: number;
        formatB: number;
        divisionA: number;
        divisionB: number;
        durationBeatsA: number;
        durationBeatsB: number;
        durationSecondsA: number;
        durationSecondsB: number;
    };
    summary: {
        trackCountA: number;
        trackCountB: number;
        noteCountA: number;
        noteCountB: number;
        added: number;
        removed: number;
        modified: number;
        suggestedRetunes: number;
        suggestedMoves: number;
        unchanged: number;
    };
    tracks: TrackDiff[];
    changes: {
        added: ChangeList<NoteView>;
        removed: ChangeList<NoteView>;
        modified: ChangeList<ModifiedView>;
        suggestedRetunes: ChangeList<SuggestedRetune>;
        suggestedMoves: ChangeList<SuggestedMove>;
    };
}
/** Read a big-endian unsigned 16-bit integer. */
export declare function u16(bytes: Uint8Array, offset: number): number;
/** Read a big-endian unsigned 32-bit integer. */
export declare function u32(bytes: Uint8Array, offset: number): number;
/** Write a big-endian unsigned 16-bit integer. */
export declare function w16(value: number): number[];
/** Write a big-endian unsigned 32-bit integer. */
export declare function w32(value: number): number[];
/**
 * Encode a non-negative integer as a MIDI variable-length quantity (7 bits
 * per byte, high bit = continuation). Returns a byte array.
 */
export declare function vlqEncode(value: number): number[];
/**
 * Decode a MIDI VLQ starting at `offset`. Returns `{ value, length }` where
 * `length` is the number of bytes consumed.
 */
export declare function vlqDecode(bytes: Uint8Array, offset: number): {
    value: number;
    length: number;
};
/**
 * Build a complete SMF (format 0 or 1) byte array from a note model.
 *
 * `meta` — `{ format?, division?, tempoBpm?, timeSignature?, keySignature? }`;
 * format defaults to 1 (multi-track), division to 480 ticks per quarter note,
 * tempo to 120 BPM, time signature to 4/4.
 * `tracks` — `{ name?, channel?, program?, notes: [{ tick|beat, pitch,
 * duration|beats, velocity?, channel? }] }`.
 */
export declare function buildMidi(meta?: BuildMidiMeta, tracks?: TrackInput[]): Buffer;
/**
 * Parse SMF bytes into a structured representation: `{ format, division,
 * tickType, ticksPerFrame, fps, tracks, durationTicks }` where each track is
 * `{ name, channel, program, raw: [event] }` and each raw event is
 * `{ tick, delta, type, ...fields }`.
 */
export declare function parseMidi(input: Buffer | Uint8Array | number[]): ParsedMidi;
/**
 * Pair note-on/note-off events (per channel) into playable notes.
 * Handles velocity-0 note-offs and unmatched events gracefully:
 * an unmatched note-on is closed at its own tick + 1 tick; a stray note-off
 * is dropped.
 *
 * Returns a flat list of `{ tick, pitch, duration, velocity, channel, track,
 * trackName, program }`.
 */
export declare function notesFromParsed(parsed: ParsedMidi): Note[];
/**
 * Compute the tick→seconds map honoring tempo changes. Returns a sorted list
 * of `{ tick, bpm, usPerQuarter }` segments and a helper to convert any tick.
 * `division` (ticks per quarter note) is required for time conversion; it
 * defaults to the parsed file's own value, but callers may pass it explicitly.
 */
export declare function tempoMap(parsed: ParsedMidi, defaultBpm?: number, divisionOverride?: number): TempoMap;
/**
 * Human-readable summary of a parsed MIDI for the agent's `midi_inspect`
 * tool. Returns plain data (JSON-serializable), not rendered text.
 */
export declare function summarize(parsed: ParsedMidi, { maxNotesPerTrack, division }?: {
    maxNotesPerTrack?: number;
    division?: number;
}): MidiSummary;
/** Convert a MIDI pitch (0..127) to a note name like "C4", "F#5". */
export declare function midiNoteName(pitch: number): string;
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
export declare function compareMidi(parsedA: ParsedMidi, parsedB: ParsedMidi, opts?: {
    maxChanges?: number;
}): CompareResult;
/** A note inside the editable track model. */
export interface EditNote {
    tick: number;
    pitch: number;
    duration: number;
    velocity: number;
    channel: number;
}
/** A track inside the editable note model passed back to `buildMidi`. */
export interface EditTrack {
    name: string;
    channel: number;
    program: number | undefined;
    notes: EditNote[];
}
/**
 * Apply a list of note-model edits to a parsed MIDI, returning a new build.
 *
 * `meta.files` optionally maps a path key → `parseMidi()` result so the
 * `merge_file` edit op can import tracks from other .mid files. The tool
 * layer resolves the paths and fills this map before calling.
 */
export declare function applyEdits(parsed: ParsedMidi, edits: EditOp[], meta?: EditMeta): Buffer;
//# sourceMappingURL=midi.d.ts.map