/**
 * midi-studio plugin surface tests — loader contract, tool registration and
 * the full human-AI collaboration loop (create → inspect → compare → merge →
 * render → play) exercised through the registered tool surface.
 *
 * Migrated 1:1 from src/self-test.ts section 11 (including the negative /
 * path-escape probes and the session-cwd resolution test).
 */
import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as plugin from '../src/index.js'

let tmp: string
let registered: any[] = []
let sections: any[] = []

const fakeCtx = {
  get: (k: string): unknown => {
    if (k === 'tools') return { register: (t: unknown) => registered.push(t) }
    if (k === 'systemPrompt') return { section: (s: unknown) => sections.push(s) }
    if (k === 'fs') return {}
    return undefined
  },
}

const tool = (name: string) => registered.find((t) => t.name === name)

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'midi-studio-plugin-'))
  await plugin.apply(fakeCtx as never, { root: tmp })
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('11) plugin surface', () => {
  it('exports the loader contract (name / inject / apply)', () => {
    expect(plugin.name).toBe('midi-studio')
    expect(Array.isArray(plugin.inject)).toBe(true)
    expect(typeof plugin.apply).toBe('function')
  })

  it('registers the six model tools', () => {
    const names = registered.map((t) => t.name).sort()
    expect(names).toEqual(['midi_compare', 'midi_create', 'midi_edit', 'midi_inspect', 'midi_play', 'midi_render'])
  })

  it('adds the workflow prompt section', () => {
    expect(sections).toHaveLength(1)
    expect(sections[0].name).toBe('midi-studio:workflow')
  })

  it('creates files through the registered tool', async () => {
    const result = await tool('midi_create').execute({
      path: 'demo.mid',
      tracks: [{ name: 'x', channel: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] }],
    })
    expect(result.status).toBe('created')
    expect(existsSync(join(tmp, 'demo.mid'))).toBe(true)
  })

  it('resolves to the session cwd when no config.root is set', async () => {
    const r2: unknown[] = []
    await plugin.apply({
      get: (k: string) => (k === 'tools' ? { register: (t: unknown) => r2.push(t) } : undefined),
    } as never, {})
    const sessTool = (name: string) => r2.find((t: any) => t.name === name)
    const s2 = join(process.cwd(), '.vitest-session')
    rmSync(s2, { recursive: true, force: true })
    mkdirSync(s2, { recursive: true })
    try {
      const r = await sessTool('midi_create').execute(
        { path: 'in-session.mid', tracks: [{ name: 'x', channel: 0, notes: [{ beat: 0, pitch: 60, beats: 1 }] }] },
        { agent: { session: { header: { cwd: s2 } } } },
      )
      expect(r.status).toBe('created')
      expect(existsSync(join(s2, 'in-session.mid'))).toBe(true)
      expect(existsSync(join(process.cwd(), 'in-session.mid'))).toBe(false)
    } finally {
      rmSync(s2, { recursive: true, force: true })
    }
  })

  it('compares through the registered tool (velocity change keeps the note matched)', async () => {
    await tool('midi_edit').execute({
      path: 'demo.mid',
      outPath: 'demo2.mid',
      edits: [{ op: 'set_velocity', where: { track: 0 }, value: 60 }],
    })
    const compared = await tool('midi_compare').execute({ pathA: 'demo.mid', pathB: 'demo2.mid' })
    expect(compared.status).toBe('compared')
    expect(compared.data.summary.modified).toBe(1)
  })

  it('merges through the registered tool (demo2.mid pulled into a new file)', async () => {
    const merged = await tool('midi_edit').execute({
      path: 'demo.mid',
      outPath: 'demo-merged.mid',
      edits: [
        { op: 'merge_file', file: 'demo2.mid', appendAtEnd: true },
        { op: 'set_velocity', where: { track: 1 }, value: 90 },
      ],
    })
    expect(merged.status).toBe('edited')
    expect(merged.data.summary.trackCount).toBe(2)
    expect(merged.data.summary.noteCount).toBe(2)
  })

  it('blocks path-escape attempts', async () => {
    await expect(tool('midi_inspect').execute({ path: '../../etc/passwd' })).rejects.toThrow()
  })
})

describe('11.5) full human-AI collaboration loop', () => {
  it('runs create → inspect → compare → merge → render → play end-to-end', async () => {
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
        ]},
        { name: 'bass', channel: 1, program: 32, notes: [
          { beat: 0, pitch: 36, beats: 2 },
          { beat: 2, pitch: 40, beats: 2 },
        ]},
      ],
    })
    expect(draft.status).toBe('created')
    expect(existsSync(join(tmp, 'draft.mid'))).toBe(true)
    expect(draft.data.summary.noteCount).toBe(6)
    expect(draft.data.summary.trackCount).toBe(2)

    // 2. inspect reports the structure back
    const insp = await tool('midi_inspect').execute({ path: 'draft.mid' })
    expect(insp.status).toBe('ok')
    expect(insp.data.noteCount).toBe(6)
    expect(insp.data.tracks[0].name).toBe('melody')
    expect(insp.data.tracks[1].program).toBe(32)

    // 3. human brings back an edited version: velocity bump, deletion, retune,
    //    a moved note and a brand-new note
    const human = await tool('midi_create').execute({
      path: 'human.mid',
      format: 1, division: 480, tempoBpm: 120,
      tracks: [
        { name: 'melody', channel: 0, program: 0, notes: [
          { beat: 0, pitch: 60, beats: 0.5, velocity: 105 },
          { beat: 1, pitch: 64, beats: 0.5 },
          { beat: 1.5, pitch: 63, beats: 1 },   // retune 67→63
          { beat: 3, pitch: 57, beats: 0.5 },   // brand new
          { beat: 2, pitch: 62, beats: 0.5 },   // moved 62 from beat 0.5
        ]},
      ],
    })
    expect(human.status).toBe('created')

    // 4. compare — "what did the human change?"
    const diff = await tool('midi_compare').execute({ pathA: 'draft.mid', pathB: 'human.mid' })
    const s = diff.data.summary
    expect(s.suggestedMoves).toBe(1)
    expect(s.suggestedRetunes).toBe(1)
    expect(s.modified).toBe(1)
    expect(s.added).toBe(1)
    expect(s.removed).toBe(2) // the deleted bass track counts as removed
    expect(s.unchanged).toBe(1)

    // 5. merge the human track back into the draft (AI + human sheet)
    const mergedFinal = await tool('midi_edit').execute({
      path: 'draft.mid',
      outPath: 'final.mid',
      edits: [
        { op: 'merge_file', file: 'human.mid', appendAtEnd: true, channelOffset: 2, name: 'human-melody' },
      ],
    })
    expect(mergedFinal.status).toBe('edited')
    expect(mergedFinal.data.summary.trackCount).toBe(3)
    expect(mergedFinal.data.summary.noteCount).toBe(11)

    // 6. render to WAV (offline path)
    const rendered = await tool('midi_render').execute({ path: 'final.mid', outPath: 'final.wav' })
    const wav = readFileSync(join(tmp, 'final.wav'))
    expect(rendered.status).toBe('rendered')
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
    expect(wav.length).toBeGreaterThan(44)
    expect(rendered.data.noteCount).toBe(11)

    // 7. play — no audio device in most CI containers → honest rendered-only fallback
    const played = await tool('midi_play').execute({ path: 'final.mid' })
    expect(played.status).toBe('rendered-only')
    expect(played.data.played).toBe(false)
    expect(existsSync(played.data.wavPath)).toBe(true)
  })

  describe('8) negative / security probes through the tool surface', () => {
    it('inspect: missing file is a friendly error', async () => {
      await expect(tool('midi_inspect').execute({ path: 'nope.mid' })).rejects.toThrow(/not found/)
    })

    it('inspect: .. escape blocked', async () => {
      await expect(tool('midi_inspect').execute({ path: '../../etc/passwd' })).rejects.toThrow(/escapes/)
    })

    it('edit: outPath .. escape blocked', async () => {
      await expect(tool('midi_edit').execute({ path: 'draft.mid', outPath: '../evil.mid', edits: [] })).rejects.toThrow(/escapes/)
    })

    it('edit: merge_file source .. escape blocked', async () => {
      await expect(tool('midi_edit').execute({ path: 'draft.mid', edits: [{ op: 'merge_file', file: '../../x.mid' }] })).rejects.toThrow(/escapes/)
    })

    it('render: non-wav outPath rejected', async () => {
      await expect(tool('midi_render').execute({ path: 'draft.mid', outPath: 'final.txt' })).rejects.toThrow(/must end in .wav/)
    })

    it('create: sub/../.. path escape blocked', async () => {
      await expect(tool('midi_create').execute({ path: 'sub/../../x.mid', tracks: [{ notes: [{ beat: 0, pitch: 60, beats: 1 }] }] })).rejects.toThrow(/escapes/)
    })

    it('render: absolute path inside root works', async () => {
      const ok = await tool('midi_render').execute({ path: join(tmp, 'draft.mid'), outPath: join(tmp, 'abs.wav') })
        .then(() => existsSync(join(tmp, 'abs.wav')))
      expect(ok).toBe(true)
    })
  })
})