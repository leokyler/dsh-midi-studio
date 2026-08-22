/**
 * midi-studio/lib/synth — built-in software synthesizer + playback.
 *
 * Renders parsed MIDI into 16-bit PCM (stereo, 44.1kHz by default) using a
 * small dependency-free additive synth: per-note harmonic series with
 * per-instrument-family decay/envelope, velocity mapping, and channel pan.
 * Also encodes WAV and drives real-time playback through whatever audio
 * backend the host has (ffplay / aplay / paplay / play / afplay).
 *
 * The synth is deliberately lightweight (a few hundred lines, no samples, no
 * external deps) so MIDI files created/edited by the agent become audible
 * without installing soundfonts or DAWs. Quality is "sketch-grade": good
 * enough to review a composition in the loop, clearly not a production
 * instrument. On hosts without an audio device the render path still works —
 * it exports a WAV the human can open anywhere.
 *
 * @module midi-studio/lib/synth
 */
import { type ChildProcess } from 'node:child_process';
export declare const DEFAULT_SAMPLE_RATE = 44100;
/**
 * Every GM program maps to a small timbre recipe:
 *   harmonics      — [multiplier, amplitude, decayRate] triples; decayRate is
 *                    the exponential envelope's λ per second.
 *   attack         — seconds to full amplitude (0 ≈ instant).
 *   release        — seconds of decay after note-off.
 *   sustain        — 0..1 fraction of peak held while the note is on.
 *   brightness     — global gain multiplier.
 */
export interface FamilyRecipe {
    harmonics: [number, number, number][];
    attack: number;
    release: number;
    sustain: number;
    brightness: number;
}
export declare const FAMILIES: Record<string, FamilyRecipe>;
/** Map a GM program number to a family key. Channel 9 (GM drums) → percussion. */
export declare function familyOfProgram(program: number | undefined, channel: number): string;
/** The raw-event slice this module reads off a parsed track. */
interface SynthMidiEvent {
    type?: string;
    tick: number;
    delta: number;
    channel?: number;
    pitch?: number;
    velocity?: number;
}
interface SynthTrack {
    name: string;
    channel: number;
    program: number | undefined;
    raw: SynthMidiEvent[];
}
/** The parsed-MIDI slice this module consumes (structurally compatible with `ParsedMidi` in ./midi.ts). */
export interface ParsedMidiLike {
    format: number;
    division: number;
    tickType: 'tpqn' | 'smpte';
    ticksPerFrame: number;
    fps: number;
    tracks: SynthTrack[];
    durationTicks: number;
}
/** Render options: `{ sampleRate?, gain?, pan? }`. */
export interface RenderOptions {
    sampleRate?: number;
    /** master multiplier (default 0.9). */
    gain?: number;
    /** 0..1 (0 = left, 1 = right, 0.5 = centre) */
    pan?: number;
}
/** The result of {@link renderMidi}: interleaved stereo Float32 PCM. */
export interface RenderResult {
    pcm: Float32Array;
    sampleRate: number;
    channels: number;
    durationSeconds: number;
}
/**
 * Render parsed MIDI to interleaved stereo Float32 audio.
 * `pan` 0..1 (0 = left, 1 = right, 0.5 = centre); even channels lean left,
 * odd channels right for a cheap stereo image. `gain` master multiplier
 * (default 0.9).
 */
export declare function renderMidi(parsed: ParsedMidiLike, opts?: RenderOptions): RenderResult;
/** Encode Float32 stereo PCM as a 16-bit PCM WAV (RIFF) Buffer. */
export declare function encodeWav(pcm: Float32Array, sampleRate?: number): Buffer;
/** Honest host capability facts: which players exist and whether a device is present. */
export interface ProbeResult {
    players: string[];
    backend: string | null;
    device: boolean;
    details: string;
}
/**
 * Detect available audio players + whether a real output device appears to
 * exist (sync probes, so capability can be reported before playback).
 */
export declare function detectPlayback(): ProbeResult;
/** A settled playback outcome. */
export interface PlaybackResult {
    status: string;
    playedSeconds?: number;
}
/** The handle returned by {@link streamPlayback}: stop it or await its completion. */
export interface PlaybackHandle {
    done: Promise<PlaybackResult>;
    stop(): void;
}
/**
 * Play interleaved Float32 stereo PCM through a backend player in real time,
 * streaming 100 ms chunks paced to audio time. Not supported for afplay
 * (file-only player) — callers should render to WAV and use `playFile` for it.
 */
export declare function streamPlayback(pcm: Float32Array, sampleRate: number, backend: string): PlaybackHandle;
/** The handle returned by {@link playFile}: either a live player or an honest refusal. */
export type PlayFileHandle = {
    ok: false;
    reason: string;
    backend: string | null;
} | {
    ok: true;
    backend: string;
    process: ChildProcess;
    done: Promise<PlaybackResult>;
    stop(): void;
};
/** Play a local audio file through the best available player. */
export declare function playFile(filePath: string): PlayFileHandle;
/** The result of {@link renderMidiToWav}: WAV bytes plus the render facts. */
export interface RenderMidiToWavResult {
    wav: Buffer;
    parsed: ParsedMidiLike;
    sampleRate: number;
    durationSeconds: number;
}
/** Parse a MIDI buffer → render → encode WAV in one shot. */
export declare function renderMidiToWav(midiBuffer: Uint8Array, opts?: RenderOptions): RenderMidiToWavResult;
export {};
//# sourceMappingURL=synth.d.ts.map