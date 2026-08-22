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

import { statSync } from 'node:fs'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { parseMidi, tempoMap } from './midi.js'

// ── constants ────────────────────────────────────────────────────────────────

export const DEFAULT_SAMPLE_RATE = 44100
const A4 = 440.0
const MIDI_A4 = 69

/** max voices a channel can emit simultaneously (stops runaway RAM) */
const MAX_ACTIVE_VOICES = 96

// ── instrument families (GM program ranges → timbre) ─────────────────────────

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
  harmonics: [number, number, number][]
  attack: number
  release: number
  sustain: number
  brightness: number
}

export const FAMILIES: Record<string, FamilyRecipe> = {
  piano: {
    harmonics: [[1, 1.0, 2.2], [2, 0.5, 3.4], [3, 0.28, 4.5], [4, 0.16, 5.6], [5, 0.09, 6.5]],
    attack: 0.004, release: 0.25, sustain: 0.35, brightness: 0.9,
  },
  chromatic: {
    harmonics: [[1, 1.0, 3.0], [2, 0.45, 4.0], [3, 0.22, 5.0]],
    attack: 0.004, release: 0.2, sustain: 0.2, brightness: 0.8,
  },
  organ: {
    harmonics: [[1, 1.0, 0.0], [2, 0.4, 0.0], [3, 0.55, 0.0], [4, 0.2, 0.0], [6, 0.12, 0.0]],
    attack: 0.02, release: 0.1, sustain: 1.0, brightness: 0.75,
  },
  guitar: {
    harmonics: [[1, 1.0, 2.0], [2, 0.55, 3.1], [3, 0.32, 4.2], [4, 0.18, 5.2]],
    attack: 0.003, release: 0.18, sustain: 0.25, brightness: 0.95,
  },
  bass: {
    harmonics: [[1, 1.0, 1.4], [2, 0.5, 2.3], [3, 0.24, 3.1], [4, 0.12, 3.9]],
    attack: 0.006, release: 0.15, sustain: 0.8, brightness: 0.85,
  },
  strings: {
    harmonics: [[1, 1.0, 0.5], [2, 0.5, 0.9], [3, 0.33, 1.3], [4, 0.25, 1.7], [5, 0.2, 2.1], [6, 0.15, 2.5]],
    attack: 0.08, release: 0.35, sustain: 0.9, brightness: 0.7,
  },
  ensemble: {
    harmonics: [[1, 1.0, 0.6], [2, 0.45, 1.0], [3, 0.3, 1.4], [4, 0.22, 1.8]],
    attack: 0.05, release: 0.3, sustain: 0.95, brightness: 0.8,
  },
  brass: {
    harmonics: [[1, 1.0, 1.0], [2, 0.6, 1.5], [3, 0.4, 2.0], [4, 0.2, 2.6]],
    attack: 0.04, release: 0.2, sustain: 0.85, brightness: 0.9,
  },
  reed: {
    harmonics: [[1, 1.0, 1.2], [2, 0.65, 1.7], [3, 0.45, 2.2]],
    attack: 0.05, release: 0.15, sustain: 0.8, brightness: 0.85,
  },
  flute: {
    harmonics: [[1, 1.0, 0.4], [2, 0.12, 0.7], [3, 0.03, 1.0]],
    attack: 0.06, release: 0.12, sustain: 0.95, brightness: 0.7,
  },
  percussion: {
    harmonics: [[1, 1.0, 5.0], [2, 0.7, 7.0], [3, 0.45, 9.0]],
    attack: 0.002, release: 0.12, sustain: 0.0, brightness: 1.0,
  },
  lead: {
    harmonics: [[1, 1.0, 0.8], [2, 0.35, 1.2], [3, 0.2, 1.6]],
    attack: 0.01, release: 0.12, sustain: 0.9, brightness: 0.9,
  },
  pad: {
    harmonics: [[1, 1.0, 0.3], [2, 0.5, 0.4], [3, 0.35, 0.5], [4, 0.25, 0.6]],
    attack: 0.15, release: 0.5, sustain: 1.0, brightness: 0.65,
  },
  default: {
    harmonics: [[1, 1.0, 1.0], [2, 0.4, 1.6], [3, 0.2, 2.2]],
    attack: 0.01, release: 0.15, sustain: 0.8, brightness: 0.8,
  },
}

/** Map a GM program number to a family key. Channel 9 (GM drums) → percussion. */
export function familyOfProgram(program: number | undefined, channel: number): string {
  if (channel === 9) return 'percussion'
  const p = program ?? 0
  if (p <= 7) return 'piano'
  if (p <= 15) return 'chromatic'
  if (p <= 23) return 'organ'
  if (p <= 31) return 'guitar'
  if (p <= 39) return 'bass'
  if (p <= 51) return 'strings'
  if (p <= 63) return 'ensemble'
  if (p <= 79) return 'brass'
  if (p <= 95) return 'reed'
  if (p <= 103) return 'flute'
  if (p <= 111) return 'lead'
  if (p <= 119) return 'pad'
  return 'default'
}

// ── local structural views of the parsed MIDI shape (see src/midi.ts) ───────

/** The raw-event slice this module reads off a parsed track. */
interface SynthMidiEvent {
  type?: string
  tick: number
  delta: number
  channel?: number
  pitch?: number
  velocity?: number
}

interface SynthTrack {
  name: string
  channel: number
  program: number | undefined
  raw: SynthMidiEvent[]
}

/** The parsed-MIDI slice this module consumes (structurally compatible with `ParsedMidi` in ./midi.ts). */
export interface ParsedMidiLike {
  format: number
  division: number
  tickType: 'tpqn' | 'smpte'
  ticksPerFrame: number
  fps: number
  tracks: SynthTrack[]
  durationTicks: number
}

/** The tempo-map surface returned by `tempoMap` in ./midi.ts. */
interface TempoMapLike {
  tickToSeconds(tick: number): number
  durationSeconds(ticks: number): number
}

// ── render ───────────────────────────────────────────────────────────────────

/** Render options: `{ sampleRate?, gain?, pan? }`. */
export interface RenderOptions {
  sampleRate?: number
  /** master multiplier (default 0.9). */
  gain?: number
  /** 0..1 (0 = left, 1 = right, 0.5 = centre) */
  pan?: number
}

/** The result of {@link renderMidi}: interleaved stereo Float32 PCM. */
export interface RenderResult {
  pcm: Float32Array
  sampleRate: number
  channels: number
  durationSeconds: number
}

interface SynthNote {
  channel: number
  pitch: number
  velocity: number
  start: number
  end: number
}

interface SynthVoice {
  family: FamilyRecipe
  freq: number
  startSample: number
  endSample: number
  velocity: number
  pan: number
}

interface SynthActiveVoice extends SynthVoice {
  phase: number
  t: number
  releaseT: number | null
}

/**
 * Render parsed MIDI to interleaved stereo Float32 audio.
 * `pan` 0..1 (0 = left, 1 = right, 0.5 = centre); even channels lean left,
 * odd channels right for a cheap stereo image. `gain` master multiplier
 * (default 0.9).
 */
export function renderMidi(parsed: ParsedMidiLike, opts: RenderOptions = {}): RenderResult {
  const sampleRate = opts.sampleRate || DEFAULT_SAMPLE_RATE
  const gain = opts.gain ?? 0.9
  const tempo: TempoMapLike = tempoMap(parsed)

  // Instrument per channel (first-seen program wins).
  const programByChannel = new Map<number, number>()
  for (const track of parsed.tracks) {
    const prog = track.program !== undefined ? track.program : 0
    if (!programByChannel.has(track.channel)) programByChannel.set(track.channel, prog)
  }

  // Collect note events with wall-clock seconds (honoring tempo changes).
  const notes: SynthNote[] = []
  for (const track of parsed.tracks) {
    for (const ev of track.raw) {
      if (ev.type !== 'note_on' || ev.velocity === 0) continue
      let offTick: number | null = null
      for (const ev2 of track.raw) {
        if (ev2 === ev) continue
        const isOff = ev2.type === 'note_off' || (ev2.type === 'note_on' && ev2.velocity === 0)
        if (isOff && ev2.channel === ev.channel && ev2.pitch === ev.pitch && ev2.tick > ev.tick) {
          offTick = ev2.tick
          break
        }
      }
      notes.push({
        channel: ev.channel as number,
        pitch: ev.pitch as number,
        velocity: ev.velocity as number,
        start: tempo.tickToSeconds(ev.tick),
        end: tempo.tickToSeconds(offTick ?? ev.tick + 1),
      })
    }
  }

  const duration = tempo.durationSeconds(parsed.durationTicks) + 1.0
  const totalSamples = Math.ceil(duration * sampleRate)
  const pcm = new Float32Array(totalSamples * 2)

  // Precompute voices sorted by start sample, then sweep a sample cursor,
  // managing the active-voice set inline — O(samples × activeVoices).
  const voices: SynthVoice[] = []
  for (const n of notes) {
    const familyName = familyOfProgram(programByChannel.get(n.channel), n.channel)
    const family = FAMILIES[familyName] || FAMILIES.default
    const freq = A4 * Math.pow(2, (n.pitch - MIDI_A4) / 12)
    const startSample = Math.floor(n.start * sampleRate)
    const endSample = Math.min(totalSamples, Math.floor(n.end * sampleRate))
    if (endSample <= startSample) continue
    // cheap stereo: even channels → left, odd → right
    const voicePan = n.channel % 2 === 0 ? 0.35 : 0.65
    voices.push({ family, freq, startSample, endSample, velocity: n.velocity, pan: voicePan })
  }
  voices.sort((a, b) => a.startSample - b.startSample)

  const active: SynthActiveVoice[] = []
  let vi = 0
  const dt = 1 / sampleRate

  for (let s = 0; s < totalSamples; s += 1) {
    while (vi < voices.length && voices[vi].startSample <= s) {
      const nv = voices[vi]
      vi += 1
      if (active.length >= MAX_ACTIVE_VOICES) active.shift()
      active.push({ ...nv, phase: 0, t: 0, releaseT: null })
    }

    let l = 0
    let r = 0
    for (let i = 0; i < active.length; i += 1) {
      const sv = active[i]
      const fam = sv.family

      // Voice clock: without advancing sv.t the attack never completes and
      // the note stays silent for its whole duration — only the release tail
      // (at the note's END) sounded, a decaying blip instead of the note.
      sv.t += dt

      let env: number
      let finished = false
      if (sv.releaseT !== null) {
        sv.releaseT += dt
        env = 1 - sv.releaseT / fam.release
        if (env <= 0) finished = true
        else env = Math.max(0, env)
      } else if (sv.t < fam.attack) {
        env = sv.t / fam.attack
      } else {
        env = fam.sustain
      }
      if (finished) {
        active.splice(i, 1)
        i -= 1
        continue
      }
      if (s >= sv.endSample && sv.releaseT === null) sv.releaseT = 0

      const velAmp = 0.2 + 0.8 * (sv.velocity / 127)
      const amp = env * velAmp * fam.brightness * gain

      // Advance the (shared) fundamental phase once per sample; harmonic k's
      // argument is k× the phase, so with integer multipliers each harmonic
      // oscillates at its own exact frequency. (The old code advanced the
      // shared phase once per HARMONIC, making every voice sound at
      // Σmult × freq — e.g. piano A4 came out as 6600 Hz instead of 440 Hz.)
      let sample = 0
      sv.phase = (sv.phase + 2 * Math.PI * sv.freq * dt) % (2 * Math.PI)
      for (const [mult, amp0, decay] of fam.harmonics) {
        const dec = Math.exp(-decay * sv.t)
        sample += amp0 * dec * Math.sin(sv.phase * mult + mult)
      }

      const pl = Math.sqrt(1 - sv.pan)
      const pr = Math.sqrt(sv.pan)
      l += sample * amp * pl
      r += sample * amp * pr
    }

    const idx = s * 2
    pcm[idx] = l
    pcm[idx + 1] = r
  }

  // soft saturation to keep dense chords below clipping
  for (let i = 0; i < pcm.length; i += 1) {
    pcm[i] = Math.tanh(pcm[i] * 1.2) * 0.85
  }

  return { pcm, sampleRate, channels: 2, durationSeconds: Math.max(0, duration - 1.0) }
}

// ── WAV ─────────────────────────────────────────────────────────────────────

/** Encode Float32 stereo PCM as a 16-bit PCM WAV (RIFF) Buffer. */
export function encodeWav(pcm: Float32Array, sampleRate: number = DEFAULT_SAMPLE_RATE): Buffer {
  const channels = 2
  const bytesPerSample = 2
  const dataSize = pcm.length * bytesPerSample
  const buffer = Buffer.alloc(44 + dataSize)

  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16) // fmt chunk size
  buffer.writeUInt16LE(1, 20) // PCM
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * bytesPerSample, 28) // byte rate
  buffer.writeUInt16LE(channels * bytesPerSample, 32) // block align
  buffer.writeUInt16LE(16, 34) // bits per sample
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataSize, 40)

  let o = 44
  for (let i = 0; i < pcm.length; i += 1) {
    const x = Math.max(-1, Math.min(1, pcm[i]))
    buffer.writeInt16LE(Math.round(x * 32767), o)
    o += 2
  }
  return buffer
}

// ── playback backends ────────────────────────────────────────────────────────

/** Order players prefer: native ALSA first, then PipeWire/Pulse, sox, ffmpeg. */
const PLAYER_ORDER = ['aplay', 'paplay', 'play', 'ffplay', 'afplay']
const PLAYER_PROBE_ARGS: Record<string, string[]> = {
  aplay: ['--version'],
  paplay: ['--version'],
  play: ['--version'],
  ffplay: ['-version'],
  afplay: ['-h'],
}

/** Honest host capability facts: which players exist and whether a device is present. */
export interface ProbeResult {
  players: string[]
  backend: string | null
  device: boolean
  details: string
}

/**
 * Detect available audio players + whether a real output device appears to
 * exist (sync probes, so capability can be reported before playback).
 */
export function detectPlayback(): ProbeResult {
  const players: string[] = []
  for (const cmd of PLAYER_ORDER) {
    try {
      execFileSync(cmd, PLAYER_PROBE_ARGS[cmd], { stdio: 'ignore', timeout: 1500 })
      players.push(cmd)
    } catch { /* not installed or unusable */ }
  }

  let device = false
  if (process.platform === 'linux') {
    try {
      device = statSync('/dev/snd').isDirectory()
    } catch {
      device = false
    }
  } else if (process.platform === 'darwin') {
    device = players.includes('afplay')
  } else if (process.platform === 'win32') {
    // no raw-streaming backend mapped; rendering to WAV is the fallback
    device = false
  }

  const backend = device && players.length > 0 ? players[0] : null
  const details = [
    `players found: ${players.length ? players.join(', ') : 'none'}`,
    `audio device: ${device ? 'present' : 'absent'}`,
  ].join('; ')
  return { players, backend, device, details }
}

// ── real-time streaming ──────────────────────────────────────────────────────

/** A settled playback outcome. */
export interface PlaybackResult {
  status: string
  playedSeconds?: number
}

/** The handle returned by {@link streamPlayback}: stop it or await its completion. */
export interface PlaybackHandle {
  done: Promise<PlaybackResult>
  stop(): void
}

/**
 * Play interleaved Float32 stereo PCM through a backend player in real time,
 * streaming 100 ms chunks paced to audio time. Not supported for afplay
 * (file-only player) — callers should render to WAV and use `playFile` for it.
 */
export function streamPlayback(pcm: Float32Array, sampleRate: number, backend: string): PlaybackHandle {
  const CHUNK_SECONDS = 0.1
  const chunkSamples = Math.floor(CHUNK_SECONDS * sampleRate)

  const argsMap: Record<string, string[] | null> = {
    aplay: ['-q', '-f', 'S16_LE', '-r', String(sampleRate), '-c', '2', '-t', 'raw'],
    paplay: ['--raw', '--format=s16le', '--rate=' + String(sampleRate), '--channels=2'],
    play: ['-q', '-t', 'raw', '-r', String(sampleRate), '-e', 'signed', '-b', '16', '-c', '2', '-'],
    ffplay: ['-nodisp', '-autoexit', '-loglevel', 'quiet', '-f', 's16le', '-ar', String(sampleRate), '-ac', '2', '-i', 'pipe:0'],
    afplay: null,
  }
  const args = argsMap[backend]

  if (!args) {
    return { stop() {}, done: Promise.reject(new Error(`backend ${backend} does not support raw streaming`)) }
  }

  const child = spawn(backend, args, { stdio: ['pipe', 'ignore', 'pipe'] as const })
  let stopped = false
  let offset = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let stderrTail = ''
  child.stderr?.on('data', (d: Buffer) => { stderrTail = (stderrTail + d.toString()).slice(-400) })

  const finish = (_status: string): void => {
    if (timer) clearTimeout(timer)
    try { child.stdin?.end() } catch { /* closed */ }
  }

  const done = new Promise<PlaybackResult>((resolve, reject) => {
    const writeNextChunk = (): void => {
      if (stopped || offset >= pcm.length) {
        finish(stopped ? 'stopped' : 'completed')
        return
      }
      const end = Math.min(offset + chunkSamples * 2, pcm.length)
      const chunk = Buffer.alloc((end - offset) * 2)
      let o = 0
      for (let i = offset; i < end; i += 1) {
        const x = Math.max(-1, Math.min(1, pcm[i]))
        chunk.writeInt16LE(Math.round(x * 32767), o)
        o += 2
      }
      child.stdin!.write(chunk)
      offset = end
      const chunkRealSeconds = (end - offset + chunkSamples * 2) / (sampleRate * 2)
      timer = setTimeout(writeNextChunk, Math.max(5, chunkRealSeconds * 1000))
    }
    child.on('error', (err: Error) => reject(err))
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (!stopped && code !== 0 && offset < pcm.length) {
        reject(new Error(`player ${backend} exited (code ${code}) before playback finished: ${stderrTail}`))
      } else {
        resolve({ status: stopped ? 'stopped' : 'completed', playedSeconds: offset / sampleRate })
      }
    })
    writeNextChunk()
  })

  return {
    done,
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      try { child.kill() } catch { /* already gone */ }
    },
  }
}

/** The handle returned by {@link playFile}: either a live player or an honest refusal. */
export type PlayFileHandle =
  | { ok: false; reason: string; backend: string | null }
  | { ok: true; backend: string; process: ChildProcess; done: Promise<PlaybackResult>; stop(): void }

/** Play a local audio file through the best available player. */
export function playFile(filePath: string): PlayFileHandle {
  const { backend, device } = detectPlayback()
  if (!device || !backend) {
    return { ok: false, reason: 'no audio device or player available', backend: backend ?? null }
  }
  const args = backend === 'ffplay'
    ? ['-nodisp', '-autoexit', '-loglevel', 'quiet', filePath]
    : [filePath]
  const child = spawn(backend, args, { stdio: 'ignore' })
  return {
    ok: true,
    backend,
    process: child,
    done: new Promise((resolve) => {
      child.on('error', () => resolve({ status: 'error' }))
      child.on('close', (code) => resolve({ status: code === 0 ? 'completed' : 'error' }))
    }),
    stop() { try { child.kill() } catch { /* gone */ } },
  }
}

// ── high-level entry ─────────────────────────────────────────────────────────

/** The result of {@link renderMidiToWav}: WAV bytes plus the render facts. */
export interface RenderMidiToWavResult {
  wav: Buffer
  parsed: ParsedMidiLike
  sampleRate: number
  durationSeconds: number
}

/** Parse a MIDI buffer → render → encode WAV in one shot. */
export function renderMidiToWav(midiBuffer: Uint8Array, opts: RenderOptions = {}): RenderMidiToWavResult {
  const parsed = parseMidi(midiBuffer)
  const audio = renderMidi(parsed, opts)
  const wav = encodeWav(audio.pcm, audio.sampleRate)
  return {
    wav,
    parsed,
    sampleRate: audio.sampleRate,
    durationSeconds: audio.durationSeconds,
  }
}