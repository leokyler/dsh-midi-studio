import { defineConfig } from 'vitest/config'

/**
 * midi-studio test configuration.
 *
 * - Pure Node environment: the library and plugin host-side code have no DOM
 *   or browser dependency, so tests run in the fast `node` environment.
 * - Coverage (v8) covers `src/**` — the same code the plugin ships. Thresholds
 *   are set to match the actually measured numbers; raise them as the suite
 *   grows rather than lowering them.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      reporter: ['text', 'json-summary'],
      reportsDirectory: 'coverage',
      // Gates sit a few points under the measured numbers (lines 86 / stmts 80
      // / branches 72 / funcs 79). synth.ts drags funcs down: its real-time
      // playback path (streamPlayback/playFile) cannot run headless in CI.
      // Raise these as the suite grows — never lower them.
      thresholds: {
        lines: 80,
        statements: 75,
        branches: 65,
        functions: 70,
      },
    },
  },
})