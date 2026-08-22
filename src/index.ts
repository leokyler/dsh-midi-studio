/**
 * midi-studio — create / edit / play / render MIDI for human-AI music coproduction.
 *
 * A DSH Host plugin that gives any agent preset a full MIDI working surface:
 *
 *   - `midi_create`   author new .mid files from a structured note model
 *   - `midi_inspect`  parse + summarize any .mid (tracks, notes, tempo, ...)
 *   - `midi_edit`     note-level edits: transpose, velocity, duration, move,
 *                     quantize, add/remove notes, retrack, set program…
 *   - `midi_compare`  structural diff between two .mid files (added / removed /
 *                     modified / suggested moves) — the "what did the human
 *                     change?" primitive for the collaboration loop.
 *   - `midi_play`     real-time playback via the host's audio backend
 *                     (aplay/paplay/play/ffplay/afplay), with an honest
 *                     capability probe and automatic WAV fallback when no
 *                     device exists.
 *   - `midi_render`   offline synthesis to WAV (16-bit stereo PCM) for
 *                     listen-back, stems, or sharing.
 *
 * Plane / realm note: like `skill-learner`, this plugin PUBLISHES NO SERVICE.
 * It only consumes host capabilities (`tools`, `fs`, `systemPrompt`) and
 * registers model tools + prompt sections into the calling scope's layers, so
 * it can be mounted per-preset without an isolate realm.
 *
 * Config (all optional):
 *   - root        default process.cwd() — files created by tools live here.
 *   - playable    default auto — force real-time playback on/off.
 *   - sampleRate  default 44100 — synth render rate.
 *
 * Runtime contract notes:
 *   - `tools.register` and `systemPrompt.section` are declared structurally
 *     below (the plugin stays dependency-free at runtime — no `@deepseek-ai/*`
 *     imports); the loader (`cordis-plugin-loader` `unwrapExports`) accepts
 *     this module's named `name` / `inject` / `apply` exports.
 *   - Tool `parameters` must be strict JSON Schema: an object root with
 *     `type: 'object'`, a `properties` map, and `required` as an ARRAY. The
 *     tools registry projects them to model providers verbatim, and providers
 *     validate them — parameter names must not collide with JSON-Schema
 *     keywords at the same node level (e.g. a parameter literally named
 *     `format`), and per-property `required: true` is not accepted.
 *
 * @module midi-studio
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve as resolvePath, dirname, extname, sep as pathSep } from 'node:path'
import {
  buildMidi,
  parseMidi,
  summarize,
  applyEdits,
  compareMidi,
  notesFromParsed,
} from './midi.js'
import {
  renderMidi,
  encodeWav,
  detectPlayback,
  streamPlayback,
  playFile,
  DEFAULT_SAMPLE_RATE,
} from './synth.js'
import type {
  BuildMidiMeta,
  CompareResult,
  EditOp,
  MidiSummary,
  ParsedMidi,
  TrackInput,
} from './midi.js'
import type { ProbeResult, PlaybackHandle, RenderResult } from './synth.js'

export const name = 'midi-studio'

export const inject = ['tools', 'fs', 'systemPrompt']

// ── service / tool shapes (structural, dependency-free) ─────────────────────

/**
 * A strict JSON-Schema node for tool `parameters`: object roots declare
 * `type: 'object'` + a `required` ARRAY (JSON-Schema keyword placement, the
 * form the tools registry projects to model providers verbatim).
 */
export interface PropertySpec {
  type?: 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array' | 'null'
  description?: string
  enum?: readonly (string | number)[]
  properties?: Record<string, PropertySpec>
  items?: PropertySpec
  additionalProperties?: boolean
  /** JSON-Schema `required`: names of required properties (object nodes only). */
  required?: string[]
}

/** Tool parameter schema: a strict JSON-Schema object root. */
export type ParametersSpec = PropertySpec

/** The output schema slot of a registered tool (`output.schema`). */
export interface ToolOutputSchema {
  type: 'object'
  additionalProperties: boolean
  required: string[]
  properties: Record<string, { type: string }>
}

/** Canonical result every midi-studio tool returns to the model. */
export interface ToolResult {
  status: string
  path?: string
  message?: string
  data?: Record<string, any>
}

/**
 * The tool-execution context the registry passes as the second argument to
 * `execute`. Only the agent's per-session workspace cwd is read; this mirrors
 * how DSH's own fs/lsp/bash tools resolve paths (`exec.agent.session.header.cwd`).
 */
export interface ToolExec {
  agent?: {
    session?: {
      header?: {
        cwd?: string
      }
    }
  }
}

/** The tool-shape subset this plugin registers into the `tools` registry. */
export interface ToolDef<A = Record<string, unknown>> {
  name: string
  description: string
  parameters: ParametersSpec
  output: { schema: ToolOutputSchema; render(args: unknown, value: unknown): { type: 'text'; text: string }[] }
  execute(args: A, exec?: ToolExec): Promise<ToolResult>
}

/** The `tools` service surface this plugin consumes. */
export interface ToolsLike {
  register(definition: ToolDef<any>): void
}

/** The `systemPrompt` service surface this plugin consumes. */
export interface SystemPromptLike {
  section(section: { name: string; order: number; text: string }): unknown
}

/**
 * The loader-injected Cordis context this plugin reads. Only `tools`, `fs`,
 * and `systemPrompt` are consumed; everything else stays untyped.
 */
export interface PluginCtx {
  get(name: 'tools'): ToolsLike | undefined
  get(name: 'systemPrompt'): SystemPromptLike | undefined
  get(name: string): unknown
}

/** Plugin config; every field is optional. */
export interface MidiStudioConfig {
  /**
   * Explicit fallback root for files created by the tools. When unset (or when
   * the executing session exposes a workspace cwd), each tool call resolves
   * paths against the calling session's workspace instead — the DSH convention.
   */
  root?: string
  /** 'auto' probes the host; true forces real-time playback attempt; false always renders a WAV. */
  playable?: boolean | 'auto'
  /** Synth render sample rate (default 44100). */
  sampleRate?: number
}

// tool argument shapes (mirror the `parameters` schemas below)

export interface CreateArgs {
  path: string
  tracks: TrackInput[]
  format?: number
  division?: number
  tempoBpm?: number
  timeSignature?: number[]
}

export interface InspectArgs {
  path: string
  maxNotesPerTrack?: number
  full?: boolean
}

export interface EditArgs {
  path: string
  outPath?: string
  edits: EditOp[]
}

export interface PlayArgs {
  path: string
  exportWav?: string
  stopAfter?: number
  gain?: number
  sampleRate?: number
}

export interface RenderArgs {
  path: string
  outPath: string
  sampleRate?: number
  gain?: number
}

export interface CompareArgs {
  pathA: string
  pathB: string
  maxChanges?: number
}

// ── tiny helpers ─────────────────────────────────────────────────────────────

function renderResult(text: string): { type: 'text'; text: string }[] {
  return [{ type: 'text', text }]
}

function out(value: unknown): { type: 'text'; text: string }[] {
  return renderResult(JSON.stringify(value, null, 2))
}

/**
 * Resolve a tool-supplied path against the plugin root, enforcing that the
 * result stays inside the root (no `..` escapes).
 */
function resolveInRoot(root: string, p: unknown): string {
  if (typeof p !== 'string' || p.length === 0) throw new Error('path is required')
  const resolved = resolvePath(root, p)
  if (resolved !== root && !resolved.startsWith(root + pathSep)) {
    throw new Error(`path "${p}" escapes the plugin root (${root})`)
  }
  return resolved
}

/**
 * Pick the base directory for one tool call, in priority order:
 *   1. the calling session's workspace cwd (`exec.agent.session.header.cwd`),
 *   2. an explicit `config.root` override,
 *   3. `process.cwd()` (standalone / non-session runs).
 * This makes each call act on ITS session's workspace instead of a single
 * process-wide directory, matching how DSH's fs/lsp/bash tools behave.
 */
function resolveToolRoot(exec: ToolExec | undefined, configRoot: string): string {
  const cwd = exec?.agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim()) return resolvePath(cwd)
  return configRoot
}

/** Read a file, throw a friendly error if missing. */
function readBytes(path: string): Buffer {
  try {
    return readFileSync(path)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    throw new Error(`cannot read "${path}": ${err.code === 'ENOENT' ? 'not found' : err.message}`)
  }
}

/** Write bytes, creating parent dirs. */
function writeBytes(path: string, buffer: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, buffer)
}

// ── the plugin ───────────────────────────────────────────────────────────────

export async function apply(ctx: PluginCtx, config: MidiStudioConfig = {}): Promise<void> {
  const tools = ctx.get('tools')
  const systemPrompt = ctx.get('systemPrompt')
  // Explicit override when set; otherwise each tool call falls back to the
  // calling session's workspace cwd (resolveToolRoot), then process.cwd().
  const configuredRoot = typeof config.root === 'string' && config.root.trim()
    ? resolvePath(config.root)
    : process.cwd()
  // playable: 'auto' probes the host; true forces real-time playback attempt;
  // false always renders (WAV) without touching the audio device.
  const playableMode: boolean | 'auto' = config.playable === true || config.playable === false
    ? config.playable
    : 'auto'
  const configSampleRate = config.sampleRate || DEFAULT_SAMPLE_RATE

  // ── shared tool output skeleton ────────────────────────────────────────────

  const summarySchema: ToolOutputSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['status'],
    properties: {
      status: { type: 'string' },
      path: { type: 'string' },
      message: { type: 'string' },
      data: { type: 'object' },
    },
  }

  // ── midi_create ────────────────────────────────────────────────────────────

  const midiCreateTool: ToolDef<CreateArgs> = {
    name: 'midi_create',
    description:
      'Create a new Standard MIDI File (.mid) from a structured note model. ' +
      'Provide tracks (each with optional name, channel 0-15, GM program 0-127) ' +
      'and notes as { beat, pitch, beats|duration, velocity? }. Beat positions ' +
      'and durations are in beats (e.g. 0.5 = eighth note at 4/4), which keeps ' +
      'the model free of tick math. Returns the written path + a summary.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output .mid path (relative to the plugin root).' },
        tracks: {
          type: 'array',
          description: 'Tracks to write; each is { name?, channel?, program?, notes: [...] }.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['notes'],
            properties: {
              name: { type: 'string' },
              channel: { type: 'integer' },
              program: { type: 'integer', description: 'GM program: 0 piano, 40 violin, 32 bass, …' },
              notes: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['pitch'],
                  properties: {
                    beat: { type: 'number', description: 'Start position in beats (0 = first beat).' },
                    tick: { type: 'integer', description: 'Alternative to beat: exact MIDI tick.' },
                    pitch: { type: 'integer', description: 'MIDI note number (60 = C4).' },
                    beats: { type: 'number', description: 'Duration in beats.' },
                    duration: { type: 'integer', description: 'Alternative to beats: exact tick duration.' },
                    velocity: { type: 'integer', description: 'Attack velocity; default 100.' },
                    channel: { type: 'integer' },
                  },
                },
              },
            },
          },
        },
        format: { type: 'integer', enum: [0, 1], description: 'SMF format; default 1 (multi-track).' },
        division: { type: 'integer', description: 'Ticks per quarter note; default 480.' },
        tempoBpm: { type: 'number', description: 'Tempo in BPM; default 120.' },
        timeSignature: { type: 'array', description: '[numerator, denominatorExponent]; default [4, 2] (4/4).' },
      },
      required: ['path', 'tracks'],
    },
    output: { schema: summarySchema, render(_args, value) { return out(value) } },
    async execute(args: CreateArgs, exec?: ToolExec): Promise<ToolResult> {
      const root = resolveToolRoot(exec, configuredRoot)
      const target = resolveInRoot(root, args.path)
      if (extname(target).toLowerCase() !== '.mid') {
        throw new Error('path must end in .mid')
      }
      const buffer = buildMidi(
        {
          format: args.format,
          division: args.division,
          tempoBpm: args.tempoBpm,
          timeSignature: args.timeSignature,
        } as BuildMidiMeta,
        args.tracks,
      )
      writeBytes(target, buffer)
      const parsed = parseMidi(buffer)
      const summary: MidiSummary = summarize(parsed)
      return {
        status: 'created',
        path: target,
        message: `created ${summary.trackCount} track(s), ${summary.noteCount} note(s), ${summary.durationBeats} beats`,
        data: { summary, bytes: buffer.length },
      }
    },
  }

  // ── midi_inspect ───────────────────────────────────────────────────────────

  const midiInspectTool: ToolDef<InspectArgs> = {
    name: 'midi_inspect',
    description:
      'Parse and summarize a .mid file: format, division, tracks (name, channel, ' +
      'program, note count, pitch range), duration in beats & seconds, and a ' +
      'sample of notes per track (tick, beat, pitch, note name, duration, velocity).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the .mid file.' },
        maxNotesPerTrack: { type: 'integer', description: 'Cap on sample notes per track; default 40.' },
        full: { type: 'boolean', description: 'Include the complete note list instead of a sample.' },
      },
      required: ['path'],
    },
    output: { schema: summarySchema, render(_args, value) { return out(value) } },
    async execute(args: InspectArgs, exec?: ToolExec): Promise<ToolResult> {
      const root = resolveToolRoot(exec, configuredRoot)
      const target = resolveInRoot(root, args.path)
      const buffer = readBytes(target)
      const parsed = parseMidi(buffer)
      const summary: MidiSummary = summarize(parsed, {
        maxNotesPerTrack: args.full ? Number.MAX_SAFE_INTEGER : (args.maxNotesPerTrack || 40),
      })
      return { status: 'ok', path: target, data: summary as unknown as Record<string, any> }
    },
  }

  // ── midi_edit ──────────────────────────────────────────────────────────────

  const midiEditTool: ToolDef<EditArgs> = {
    name: 'midi_edit',
    description:
      'Edit an existing .mid file with a list of operations. Operations run in ' +
      'order against the note model rebuilt from the file, then the file is ' +
      'rewritten. Available ops: add_notes (track), remove_notes (where), ' +
      'transpose (semitones, where), set_velocity (value|offset|scale, where), ' +
      'set_duration (beats|ticks|scale, where), move (deltaTicks, where), ' +
      'quantize (grid beats, where), set_channel (channel, where), ' +
      'set_program (program, track), merge_file (file, track?, offsetBeats?|' +
      'appendAtEnd?, channelOffset?, program?, name?) — import tracks from ' +
      'another .mid to close the human-AI loop (merge the AI draft with the ' +
      'human version). A `where` filter narrows an op: ' +
      '{ track?, channel?, pitch?, pitchMin?, pitchMax?, tickMin?, tickMax? }.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Source .mid path.' },
        outPath: { type: 'string', description: 'Output path; defaults to a new ".edit.mid" sibling.' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['op'],
            properties: {
              op: { type: 'string', description: 'One of add_notes, remove_notes, transpose, set_velocity, set_duration, move, quantize, set_channel, set_program, merge_file.' },
              track: { type: 'integer', description: 'Track index (0-based) for ops that target one track; for merge_file, the source track to pull (default all).' },
              where: { type: 'object', additionalProperties: true, description: 'Optional filter { track, channel, pitch, pitchMin, pitchMax, tickMin, tickMax }.' },
              notes: {
                type: 'array',
                description: 'For add_notes: [{ beat|tick, pitch, beats|duration, velocity?, channel? }].',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['pitch'],
                  properties: {
                    beat: { type: 'number', description: 'Start position in beats.' },
                    tick: { type: 'integer', description: 'Exact tick start (alternative to beat).' },
                    pitch: { type: 'integer' },
                    beats: { type: 'number', description: 'Duration in beats (alternative to duration).' },
                    duration: { type: 'integer', description: 'Exact tick duration.' },
                    velocity: { type: 'integer', description: 'Attack velocity; 0 would encode a note-off and drop the note.' },
                    channel: { type: 'integer' },
                  },
                },
              },
              file: { type: 'string', description: 'For merge_file: path (relative to the plugin root) of the .mid to import tracks from.' },
              offsetBeats: { type: 'number', description: 'For merge_file: start imported notes N beats later (default 0).' },
              offsetTicks: { type: 'integer', description: 'For merge_file: alternative to offsetBeats, exact tick offset.' },
              appendAtEnd: { type: 'boolean', description: 'For merge_file: place imported notes after the current content end.' },
              channelOffset: { type: 'integer', description: 'For merge_file: shift imported channels (avoid clashes, clamped 0-15).' },
              name: { type: 'string', description: 'For merge_file: override the imported track name.' },
              semitones: { type: 'integer', description: 'For transpose.' },
              value: { type: 'integer', description: 'For set_velocity: exact velocity (0 would encode a note-off and drop the note).' },
              offset: { type: 'integer', description: 'For set_velocity: +/- velocity delta.' },
              scale: { type: 'number', description: 'For set_velocity / set_duration: multiplicative factor.' },
              beats: { type: 'number', description: 'For set_duration / add_notes: duration in beats.' },
              duration: { type: 'integer', description: 'For add_notes: duration in ticks.' },
              ticks: { type: 'integer', description: 'For set_duration: exact tick duration.' },
              deltaTicks: { type: 'integer', description: 'For move: tick offset (negative moves earlier).' },
              grid: { type: 'number', description: 'For quantize: grid size in beats (default 1).' },
              channel: { type: 'integer', description: 'For set_channel.' },
              program: { type: 'integer', description: 'For set_program / merge_file (GM program).' },
            },
          },
        },
      },
      required: ['path', 'edits'],
    },
    output: { schema: summarySchema, render(_args, value) { return out(value) } },
    async execute(args: EditArgs, exec?: ToolExec): Promise<ToolResult> {
      const root = resolveToolRoot(exec, configuredRoot)
      const source = resolveInRoot(root, args.path)
      const buffer = readBytes(source)
      const parsed = parseMidi(buffer)

      // Resolve merge_file sources: read + parse each referenced file once,
      // keyed by its resolved path, and pass the map as applyEdits meta.files.
      const files: Record<string, ParsedMidi> = {}
      const edits = args.edits.map((edit) => {
        if (edit.op !== 'merge_file') return edit
        const resolved = resolveInRoot(root, (edit as Extract<EditOp, { op: 'merge_file' }>).file)
        if (!files[resolved]) files[resolved] = parseMidi(readBytes(resolved))
        return { ...edit, file: resolved } as EditOp
      })

      const edited = applyEdits(parsed, edits, { files })
      const target = args.outPath
        ? resolveInRoot(root, args.outPath)
        : source.replace(/\.mid$/i, '') + '.edit.mid'
      writeBytes(target, edited)
      const summary: MidiSummary = summarize(parseMidi(edited))
      return {
        status: 'edited',
        path: target,
        message: `applied ${args.edits.length} edit op(s) → ${summary.trackCount} track(s), ${summary.noteCount} note(s)`,
        data: { summary, editsApplied: args.edits.length },
      }
    },
  }

  // ── midi_play ──────────────────────────────────────────────────────────────

  const midiPlayTool: ToolDef<PlayArgs> = {
    name: 'midi_play',
    description:
      'Play a .mid (or .wav) through the host audio backend in real time. ' +
      'MIDI is synthesized in-process with a built-in soft synth. First probes ' +
      'the host for a player (aplay/paplay/play/ffplay/afplay) and an audio ' +
      'device (/dev/snd). If a device exists, PCM is streamed to the player; ' +
      'otherwise (or when `exportWav` is set) a WAV is rendered to disk so the ' +
      'human can listen later. Returns what happened + the probe facts.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to .mid or .wav.' },
        exportWav: { type: 'string', description: 'Also render/export a WAV here. Always written when no audio device exists.' },
        stopAfter: { type: 'number', description: 'Stop playback after N seconds.' },
        gain: { type: 'number', description: 'Master gain for synthesis (default 0.9).' },
        sampleRate: { type: 'integer', description: 'Synth sample rate (default 44100).' },
      },
      required: ['path'],
    },
    output: { schema: summarySchema, render(_args, value) { return out(value) } },
    async execute(args: PlayArgs, exec?: ToolExec): Promise<ToolResult> {
      const root = resolveToolRoot(exec, configuredRoot)
      const target = resolveInRoot(root, args.path)
      const extension = extname(target).toLowerCase()
      const probe: ProbeResult = detectPlayback()

      // WAV file: play the file directly (copy to export path first if asked).
      if (extension === '.wav') {
        if (args.exportWav) {
          writeBytes(resolveInRoot(root, args.exportWav), readBytes(target))
        }
        if (playableMode === false || !probe.device || !probe.backend) {
          return {
            status: 'no-device',
            path: target,
            message: (playableMode === false
              ? 'playback disabled by config; '
              : `audio device absent (${probe.details}); `) +
              `WAV kept at ${target}.`,
            data: { probe, played: false },
          }
        }
        const handle = playFile(target) as unknown as PlaybackHandle & { backend: string }
        const result = await handle.done
        return {
          status: result.status,
          path: target,
          message: `played ${target} via ${handle.backend}`,
          data: { probe, backend: handle.backend, result },
        }
      }

      // MIDI: parse → render → stream or export.
      const buffer = readBytes(target)
      const parsed = parseMidi(buffer)
      const sampleRate = args.sampleRate || configSampleRate
      const audio: RenderResult = renderMidi(parsed, { sampleRate, gain: args.gain })
      const wavBuffer = encodeWav(audio.pcm, sampleRate)

      const exportPath = args.exportWav
        ? resolveInRoot(root, args.exportWav)
        : target.replace(/\.mid$/i, '') + '.wav'
      writeBytes(exportPath, wavBuffer)

      const noteCount = notesFromParsed(parsed).length
      const dur = audio.durationSeconds

      // Decide whether to attempt real-time playback. `playable: false`
      // always renders instead; otherwise we need both a detected player and
      // an audio device — the honest capability check.
      const canPlayRealTime = probe.device && probe.backend !== null
      const mayPlay = playableMode !== false && canPlayRealTime

      if (!mayPlay) {
        return {
          status: 'rendered-only',
          path: exportPath,
          message: (playableMode === false
            ? 'playback disabled by config; '
            : `no audio device on this host (${probe.details}); `) +
            `synthesized WAV written to ${exportPath} for later listening.`,
          data: {
            probe,
            played: false,
            durationSeconds: Number(dur.toFixed(2)),
            noteCount,
            wavPath: exportPath,
            wavBytes: wavBuffer.length,
          },
        }
      }

      const handle: PlaybackHandle = streamPlayback(audio.pcm, sampleRate, probe.backend as string)
      let stopTimer: ReturnType<typeof setTimeout> | null = null
      if (args.stopAfter && args.stopAfter > 0) {
        stopTimer = setTimeout(() => handle.stop(), args.stopAfter * 1000)
      }
      const result = await handle.done
      if (stopTimer) clearTimeout(stopTimer)
      return {
        status: result.status,
        path: target,
        message: `${result.status} playback via ${probe.backend} (${dur.toFixed(1)}s of audio); WAV also at ${exportPath}`,
        data: {
          probe,
          played: true,
          backend: probe.backend,
          result,
          durationSeconds: Number(dur.toFixed(2)),
          noteCount,
          wavPath: exportPath,
        },
      }
    },
  }

  // ── midi_render ────────────────────────────────────────────────────────────

  const midiRenderTool: ToolDef<RenderArgs> = {
    name: 'midi_render',
    description:
      'Render a .mid file to a 16-bit stereo WAV using the built-in soft synth ' +
      '— for listen-back, stems, or sharing. Deterministic and offline: no audio ' +
      'device required. Gains are per-instrument-family; quality is sketch-grade.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Input .mid path.' },
        outPath: { type: 'string', description: 'Output .wav path.' },
        sampleRate: { type: 'integer', description: 'Sample rate; default 44100.' },
        gain: { type: 'number', description: 'Master gain (default 0.9).' },
      },
      required: ['path', 'outPath'],
    },
    output: { schema: summarySchema, render(_args, value) { return out(value) } },
    async execute(args: RenderArgs, exec?: ToolExec): Promise<ToolResult> {
      const root = resolveToolRoot(exec, configuredRoot)
      const target = resolveInRoot(root, args.path)
      const outTarget = resolveInRoot(root, args.outPath)
      if (extname(outTarget).toLowerCase() !== '.wav') throw new Error('outPath must end in .wav')
      const buffer = readBytes(target)
      const parsed = parseMidi(buffer)
      const sampleRate = args.sampleRate || DEFAULT_SAMPLE_RATE
      const audio: RenderResult = renderMidi(parsed, { sampleRate, gain: args.gain })
      const wav = encodeWav(audio.pcm, sampleRate)
      writeBytes(outTarget, wav)
      const noteCount = notesFromParsed(parsed).length
      return {
        status: 'rendered',
        path: outTarget,
        message: `${noteCount} note(s) → ${audio.durationSeconds.toFixed(1)}s WAV at ${outTarget}`,
        data: {
          sampleRate,
          durationSeconds: Number(audio.durationSeconds.toFixed(2)),
          noteCount,
          bytes: wav.length,
        },
      }
    },
  }

  // ── midi_compare ───────────────────────────────────────────────────────────

  const midiCompareTool: ToolDef<CompareArgs> = {
    name: 'midi_compare',
    description:
      'Structural diff between two Standard MIDI Files — the "what did the human ' +
      'change?" primitive for the human-AI loop. Returns summary counts (added / ' +
      'removed / modified / suggested retunes / suggested moves), a track-level ' +
      'overview, and bounded note-level change lists (beat positions + MIDI note ' +
      'names). Notes are matched on (pitch, channel, tick); matched pairs whose ' +
      'duration or velocity differ count as modified; an added note sharing ' +
      'pitch+channel with a removed note is a suggested move (dragged), and an ' +
      'added note sharing channel+tick with a different pitch is a suggested ' +
      'retune (re-pitched in place). When the two files use different divisions, ' +
      'positions are compared in a normalized 480-tick space.',
    parameters: {
      type: 'object',
      properties: {
        pathA: { type: 'string', description: 'Earlier .mid path (e.g. the AI draft).' },
        pathB: { type: 'string', description: 'Later .mid path (e.g. the humanised version).' },
        maxChanges: { type: 'integer', description: 'Cap on notes shown per change category; default 30.' },
      },
      required: ['pathA', 'pathB'],
    },
    output: { schema: summarySchema, render(_args, value) { return out(value) } },
    async execute(args: CompareArgs, exec?: ToolExec): Promise<ToolResult> {
      const root = resolveToolRoot(exec, configuredRoot)
      const targetA = resolveInRoot(root, args.pathA)
      const targetB = resolveInRoot(root, args.pathB)
      const parsedA = parseMidi(readBytes(targetA))
      const parsedB = parseMidi(readBytes(targetB))
      const diff: CompareResult = compareMidi(parsedA, parsedB, { maxChanges: args.maxChanges })
      const s = diff.summary
      return {
        status: 'compared',
        path: args.pathB,
        message: `A→B: ${s.removed} removed, ${s.modified} modified, ${s.added} added` +
          (s.suggestedMoves > 0 ? `, ${s.suggestedMoves} suggested move(s)` : ''),
        data: diff as unknown as Record<string, any>,
      }
    },
  }

  // register all tools into the calling scope
  for (const tool of [midiCreateTool, midiInspectTool, midiEditTool, midiPlayTool, midiRenderTool, midiCompareTool]) {
    tools!.register(tool)
  }

  // ── prompt section: workflow guidance ──────────────────────────────────────

  if (systemPrompt !== undefined) {
    systemPrompt.section({
      name: 'midi-studio:workflow',
      order: 860,
      text:
        'You can create, edit, inspect, compare, play, and render MIDI files ' +
        'with the `midi_create`, `midi_inspect`, `midi_edit`, `midi_compare`, ' +
        '`midi_play`, and `midi_render` tools (plugin: midi-studio). Notes use ' +
        'beat positions (`beat: 2.5`, `beats: 0.5`) and MIDI pitches (60 = C4). ' +
        'Suggested human-AI workflow: (1) `midi_create` a draft; (2) ' +
        '`midi_inspect` to verify and to report structure back to the human; ' +
        '(3) iterate with `midi_edit` ops based on feedback (transpose, ' +
        'velocity, quantize, add/remove); (4) when the human brings back their ' +
        'own edited version, run `midi_compare` against the draft to see ' +
        'exactly what they changed; (5) merge both sides with `midi_edit` ' +
        '`merge_file` (import the human\'s new tracks, use `track` to pick one, ' +
        '`appendAtEnd`/`offsetBeats` to place them, `channelOffset` to avoid ' +
        'channel clashes); then (6) `midi_play` to audition when a device ' +
        'exists, or `midi_render` to export a WAV for the human. Files default ' +
        `to the calling session's workspace; always write under that root.` +
        (configuredRoot !== process.cwd() ? ` (explicit root: \`${configuredRoot}\`)` : ''),
    })
  }

  // fs service is injected for scope consistency; tools may use it in future.
  void ctx.get('fs')
}