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
import type { EditOp, TrackInput } from './midi.js';
export declare const name = "midi-studio";
export declare const inject: string[];
/**
 * A strict JSON-Schema node for tool `parameters`: object roots declare
 * `type: 'object'` + a `required` ARRAY (JSON-Schema keyword placement, the
 * form the tools registry projects to model providers verbatim).
 */
export interface PropertySpec {
    type?: 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array' | 'null';
    description?: string;
    enum?: readonly (string | number)[];
    properties?: Record<string, PropertySpec>;
    items?: PropertySpec;
    additionalProperties?: boolean;
    /** JSON-Schema `required`: names of required properties (object nodes only). */
    required?: string[];
}
/** Tool parameter schema: a strict JSON-Schema object root. */
export type ParametersSpec = PropertySpec;
/** The output schema slot of a registered tool (`output.schema`). */
export interface ToolOutputSchema {
    type: 'object';
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, {
        type: string;
    }>;
}
/** Canonical result every midi-studio tool returns to the model. */
export interface ToolResult {
    status: string;
    path?: string;
    message?: string;
    data?: Record<string, any>;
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
                cwd?: string;
            };
        };
    };
}
/** The tool-shape subset this plugin registers into the `tools` registry. */
export interface ToolDef<A = Record<string, unknown>> {
    name: string;
    description: string;
    parameters: ParametersSpec;
    output: {
        schema: ToolOutputSchema;
        render(args: unknown, value: unknown): {
            type: 'text';
            text: string;
        }[];
    };
    execute(args: A, exec?: ToolExec): Promise<ToolResult>;
}
/** The `tools` service surface this plugin consumes. */
export interface ToolsLike {
    register(definition: ToolDef<any>): void;
}
/** The `systemPrompt` service surface this plugin consumes. */
export interface SystemPromptLike {
    section(section: {
        name: string;
        order: number;
        text: string;
    }): unknown;
}
/**
 * The loader-injected Cordis context this plugin reads. Only `tools`, `fs`,
 * and `systemPrompt` are consumed; everything else stays untyped.
 */
export interface PluginCtx {
    get(name: 'tools'): ToolsLike | undefined;
    get(name: 'systemPrompt'): SystemPromptLike | undefined;
    get(name: string): unknown;
}
/** Plugin config; every field is optional. */
export interface MidiStudioConfig {
    /**
     * Explicit fallback root for files created by the tools. When unset (or when
     * the executing session exposes a workspace cwd), each tool call resolves
     * paths against the calling session's workspace instead — the DSH convention.
     */
    root?: string;
    /** 'auto' probes the host; true forces real-time playback attempt; false always renders a WAV. */
    playable?: boolean | 'auto';
    /** Synth render sample rate (default 44100). */
    sampleRate?: number;
}
export interface CreateArgs {
    path: string;
    tracks: TrackInput[];
    format?: number;
    division?: number;
    tempoBpm?: number;
    timeSignature?: number[];
}
export interface InspectArgs {
    path: string;
    maxNotesPerTrack?: number;
    full?: boolean;
}
export interface EditArgs {
    path: string;
    outPath?: string;
    edits: EditOp[];
}
export interface PlayArgs {
    path: string;
    exportWav?: string;
    stopAfter?: number;
    gain?: number;
    sampleRate?: number;
}
export interface RenderArgs {
    path: string;
    outPath: string;
    sampleRate?: number;
    gain?: number;
}
export interface CompareArgs {
    pathA: string;
    pathB: string;
    maxChanges?: number;
}
export declare function apply(ctx: PluginCtx, config?: MidiStudioConfig): Promise<void>;
//# sourceMappingURL=index.d.ts.map