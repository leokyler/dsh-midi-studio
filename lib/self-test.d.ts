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
export {};
//# sourceMappingURL=self-test.d.ts.map