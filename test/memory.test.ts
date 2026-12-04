import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { exportSessions } from '../src/main/core/export'
import { closeArchive, openArchive, previewImport, runImport, suggestMappings } from '../src/main/core/import'
import { ManifestError, parseManifest } from '../src/main/core/manifest'
import { mergeIndex } from '../src/main/core/memory'
import { memoryRow, memoryVerdict, runSummary } from '../src/renderer/src/model/importing'
import { encodeProjectDir } from '../src/main/providers/claude-code/encode'
import { requestsFor, sessionKey } from '../src/shared/sessions'
import { readArchiveEntries } from './fixtures/archive'
import { removeTempDir, writeLiveEntry, writeSession } from './fixtures/claude-store'
import { type Machine, makeMachine } from './fixtures/machine'

const S1 = '3a000000-0000-4000-8000-000000000001'
const S2 = '3b000000-0000-4000-8000-000000000002'
const key = (id: string) => sessionKey('claude-code', id)

const INDEX = '- [Style](style.md) — how the user wants code written\n- [Plan](plan.md) — the release plan\n'
const NOTES = { 'MEMORY.md': INDEX, 'style.md': 'Short functions.\n', 'plan.md': 'Ship on Friday.\n' }

let a: Machine
let b: Machine
let repo: string

async function writeNotes(machine: Machine, folder: string, notes: Record<string, string>): Promise<string> {
  const dir = path.join(machine.root, 'projects', encodeProjectDir(folder), 'memory')
  await mkdir(dir, { recursive: true })
  for (const [name, content] of Object.entries(notes)) await writeFile(path.join(dir, name), content)
  return dir
}

async function exportOf(ids: string[]): Promise<string> {
  const file = path.join(a.dir, `${ids.join('-')}.agentsessions`)
  await exportSessions(a.context, ids.map(key), file)
  return file
}

async function importInto(archive: string, ids: string[]) {
  const opened = await openArchive(b.context, archive)
  // Both fake computers share one disk, so the source folders would look present here.
  const mappings = suggestMappings(opened.manifest, { homeDir: b.home, sep: path.sep, exists: () => false })
  const preview = await previewImport(b.context, opened, mappings)
  const result = await runImport(b.context, opened, mappings, requestsFor(ids.map(key)))
  await closeArchive(opened)
  return { preview, result, notesDir: path.join(b.root, 'projects', encodeProjectDir(path.join(b.home, 'code', 'app')), 'memory') }
}

beforeEach(async () => {
  a = await makeMachine('source')
  b = await makeMachine('target')
  repo = path.join(a.home, 'code', 'app')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  // Claude Code keys memory by the repo's top folder, so a session in a subfolder reads the repo's notes.
  await writeSession(a.root, { id: S1, cwd: path.join(repo, 'web') })
  await writeSession(a.root, { id: S2, cwd: path.join(a.home, 'code', 'other') })
  await writeNotes(a, repo, NOTES)
})
afterEach(async () => {
  await removeTempDir(a.dir)
  await removeTempDir(b.dir)
})

describe('project memory', () => {
  it('exports the notes of the repo a session ran in, and keeps version 1 for an archive without notes', async () => {
    const withNotes = JSON.parse((await readArchiveEntries(await exportOf([S1]))).get('manifest.json')!.toString())
    expect(withNotes.version).toBe(2)
    expect(withNotes.memories).toHaveLength(1)
    expect(withNotes.memories[0].folder).toBe(repo)
    expect(withNotes.memories[0].files.map((file: { name: string }) => file.name)).toEqual(['MEMORY.md', 'plan.md', 'style.md'])

    const without = JSON.parse((await readArchiveEntries(await exportOf([S2]))).get('manifest.json')!.toString())
    expect(without.version).toBe(1)
  })

  it('previews the notes without writing, then adds every one to the mapped project', async () => {
    const { preview, result, notesDir } = await importInto(await exportOf([S1]), [S1])
    expect(preview.memory).toEqual([
      { folder: repo, targetFolder: path.join(b.home, 'code', 'app'), sessions: [key(S1)], added: 3, kept: 0, unchanged: 0, indexUpdated: false, problem: null },
    ])
    expect(result.memory).toMatchObject([{ status: 'imported', added: 3 }])
    expect((await readdir(notesDir)).sort()).toEqual(['MEMORY.md', 'plan.md', 'style.md'])
    expect(await readFile(path.join(notesDir, 'MEMORY.md'), 'utf8')).toBe(INDEX)
  })

  it('never overwrites a note here, and adds the index lines for the notes it adds', async () => {
    const mine = '- [Style](style.md) — my own wording\n'
    await writeNotes(b, path.join(b.home, 'code', 'app'), { 'MEMORY.md': mine, 'style.md': 'Long functions.\n' })
    const { result, notesDir } = await importInto(await exportOf([S1]), [S1])
    expect(result.memory).toMatchObject([{ status: 'imported', added: 1, kept: 1, indexUpdated: true }])
    expect(await readFile(path.join(notesDir, 'style.md'), 'utf8')).toBe('Long functions.\n')
    expect(await readFile(path.join(notesDir, 'plan.md'), 'utf8')).toBe('Ship on Friday.\n')
    expect(await readFile(path.join(notesDir, 'MEMORY.md'), 'utf8')).toBe(`${mine}- [Plan](plan.md) — the release plan\n`)
    expect(result.backupDir).not.toBeNull()
    const backup = path.join(result.backupDir!, 'claude-code', 'projects', encodeProjectDir(path.join(b.home, 'code', 'app')), 'memory', 'MEMORY.md')
    expect(await readFile(backup, 'utf8')).toBe(mine)
  })

  it('reports notes already here as unchanged and writes nothing', async () => {
    await writeNotes(b, path.join(b.home, 'code', 'app'), NOTES)
    const { result } = await importInto(await exportOf([S1]), [S1])
    expect(result.memory).toMatchObject([{ status: 'unchanged', added: 0, kept: 0, unchanged: 3 }])
    expect(result.backupDir).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('keeps the session import when a note here cannot be read', async () => {
    const dir = await writeNotes(b, path.join(b.home, 'code', 'app'), { 'style.md': 'Long functions.\n' })
    await chmod(path.join(dir, 'style.md'), 0o000)
    try {
      const { result } = await importInto(await exportOf([S1]), [S1])
      expect(result.outcomes[0]).toMatchObject({ status: 'created' })
      expect(result.memory).toMatchObject([{ status: 'refused', problem: expect.stringMatching(/^The notes here could not be read/) }])
    } finally {
      await chmod(path.join(dir, 'style.md'), 0o644)
    }
  })

  it('refuses the notes when a note\'s name is a folder here', async () => {
    await mkdir(path.join(await writeNotes(b, path.join(b.home, 'code', 'app'), {}), 'plan.md'))
    const { result } = await importInto(await exportOf([S1]), [S1])
    expect(result.outcomes[0]).toMatchObject({ status: 'created' })
    expect(result.memory).toMatchObject([{ status: 'refused', problem: expect.stringMatching(/^A folder named plan\.md is in the way/) }])
  })

  it('leaves the notes behind when import refuses the session', async () => {
    await writeLiveEntry(b.root, process.pid, S1)
    await writeSession(b.root, { id: S1, cwd: path.join(b.home, 'code', 'app', 'web') })
    const { result, notesDir } = await importInto(await exportOf([S1]), [S1])
    expect(result.outcomes[0]).toMatchObject({ status: 'refused' })
    expect(result.memory).toEqual([])
    expect(await readdir(notesDir).catch(() => [])).toEqual([])
  })

  it('rejects an archive whose note name is a path or repeats another in a different case', async () => {
    const manifest = JSON.parse((await readArchiveEntries(await exportOf([S1]))).get('manifest.json')!.toString())
    const withName = (names: string[]) => ({
      ...manifest,
      memories: [{ ...manifest.memories[0], files: names.map((name, index) => ({ ...manifest.memories[0].files[index], name })) }],
    })
    expect(() => parseManifest(withName(['../MEMORY.md']))).toThrow(ManifestError)
    expect(() => parseManifest(withName(['.hidden']))).toThrow(ManifestError)
    expect(() => parseManifest(withName(['plan.md', 'PLAN.md']))).toThrow(ManifestError)
    expect(parseManifest({ ...manifest, version: 1 }).memories).toEqual([])
  })
})

describe('mergeIndex', () => {
  const added = new Set(['plan.md'])
  it('appends only lines that link an added note not already listed', () => {
    expect(mergeIndex('- [Style](style.md)\n', INDEX, added)).toBe('- [Style](style.md)\n- [Plan](plan.md) — the release plan\n')
    expect(mergeIndex('- [Plan](plan.md) — mine\n', INDEX, added)).toBeNull()
    expect(mergeIndex('- [Style](style.md)\n', INDEX, new Set())).toBeNull()
  })

  it('keeps the line endings of the copy here and adds a newline the copy lacked', () => {
    expect(mergeIndex('# Notes\r\n', INDEX, added)).toBe('# Notes\r\n- [Plan](plan.md) — the release plan\r\n')
    expect(mergeIndex('# Notes', INDEX, added)).toBe('# Notes\n- [Plan](plan.md) — the release plan\n')
    expect(mergeIndex('', INDEX, added)).toBe('- [Plan](plan.md) — the release plan\n')
  })
})

describe('memoryRow', () => {
  const base = { folder: '/a/app', targetFolder: '/b/app', sessions: [], added: 0, kept: 0, unchanged: 0, indexUpdated: false, problem: null }
  it('says what import adds, keeps, and lists in the index', () => {
    expect(memoryRow({ ...base, added: 2, kept: 1, indexUpdated: true })).toEqual({
      badge: { label: 'Add', tone: 'good' },
      text: "Adds 2 notes and lists them in MEMORY.md here. Keeps this computer's copy of 1 note that differs.",
    })
    expect(memoryRow({ ...base, added: 2, kept: 1, indexUpdated: true, status: 'imported' }).text).toBe(
      "Added 2 notes and listed them in MEMORY.md here. Kept this computer's copy of 1 note that differs.",
    )
    expect(memoryRow({ ...base, unchanged: 3, status: 'unchanged' }).badge.label).toBe('Identical')
    expect(memoryRow({ ...base, targetFolder: null, problem: 'Choose a folder.' })).toEqual({ badge: { label: 'Blocked', tone: 'neutral' }, text: 'Adds no notes. Choose a folder.' })
    expect(memoryRow({ ...base, problem: 'A folder named plan.md is in the way.' }).badge).toEqual({ label: 'Blocked', tone: 'bad' })
    expect(memoryVerdict([{ ...base, added: 2 }, { ...base, problem: 'In the way.' }])).toEqual({ text: 'notes for 1 project blocked', blocked: true })
    expect(memoryVerdict([{ ...base, added: 2 }, { ...base, unchanged: 3 }])).toEqual({ text: '2 notes will be added', blocked: false })
    expect(memoryVerdict([{ ...base, unchanged: 3 }])).toBeNull()
    const merging = { sessions: [], memory: [{ ...base, sessions: [key(S1)], added: 1, indexUpdated: true }] }
    expect(runSummary(merging, requestsFor([key(S1)])).backups).toBe('Adding lines to MEMORY.md keeps a backup of it.')
    expect(runSummary(merging, requestsFor([key(S2)])).backups).toBeNull()
    expect(memoryRow({ ...base, added: 1, status: 'failed', problem: 'Disk full.' })).toEqual({ badge: { label: 'Failed', tone: 'bad' }, text: 'No notes were added. Disk full.' })
  })
})
