import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { isAtOrUnder, type MemoryImportPreview, type PathMapping, sessionKey } from '../../shared/sessions'
import type { BlobSource } from '../archive/archive'
import { isMemoryFileName, type Manifest, type ManifestMemory, type ManifestMemoryFile, type ManifestSession } from './manifest'
import { joinStorePath, listNames, mapPath, resolveInside, type StorePath, UnsafePathError, unlessMissing } from './paths'
import type { PlannedWrite } from './planner'
import type { MemoryLayout, Provider, ProviderEnv, ProviderRegistry } from './provider'
import { projectFolder } from './origin'
import { digest, readRange, sha256File } from './streams'

/** Larger files are not notes an agent wrote, so export leaves them out. */
const MAX_NOTE_BYTES = 1024 * 1024
const MAX_NOTES = 1000

interface Located {
  provider: Provider & { memory: MemoryLayout }
  root: string
  folder: string
}

/** The project folders of the sessions, once each, for agents that keep notes. */
async function locate(providers: ProviderRegistry, env: ProviderEnv, sessions: readonly Pick<ManifestSession, 'agent' | 'cwd'>[]): Promise<Located[]> {
  const found = new Map<string, Located>()
  for (const { agent, cwd } of sessions) {
    const provider = providers[agent]
    if (!provider.memory || !cwd || !path.isAbsolute(cwd)) continue
    const folder = await projectFolder(cwd)
    const key = `${agent}\0${folder}`
    if (!found.has(key)) found.set(key, { provider: provider as Located['provider'], root: provider.storeRoot(env), folder })
  }
  return [...found.values()]
}

/** The regular files in a project's memory folder that export can carry. Symlinks and subfolders are skipped. */
async function notesIn({ provider, root, folder }: Located): Promise<{ name: string; absPath: string; size: number; mtimeMs: number }[]> {
  const dir = path.join(root, ...provider.memory.dir(folder).split('/'))
  const notes = []
  for (const name of (await listNames(dir)).sort()) {
    if (!isMemoryFileName(name)) continue
    const info = await unlessMissing(lstat(path.join(dir, name)), null)
    if (!info?.isFile() || info.size > MAX_NOTE_BYTES) continue
    notes.push({ name, absPath: path.join(dir, name), size: info.size, mtimeMs: info.mtimeMs })
    if (notes.length === MAX_NOTES) break
  }
  return notes
}

/** How many notes export would carry for these sessions. */
export async function countMemoryNotes(providers: ProviderRegistry, env: ProviderEnv, sessions: readonly Pick<ManifestSession, 'agent' | 'cwd'>[]): Promise<number> {
  let count = 0
  for (const located of await locate(providers, env, sessions)) count += (await notesIn(located)).length
  return count
}

/** Reads the notes of each session's project. Source stores are only read. */
export async function collectMemories(
  providers: ProviderRegistry,
  env: ProviderEnv,
  sessions: readonly ManifestSession[],
): Promise<{ memories: ManifestMemory[]; blobs: BlobSource[] }> {
  const memories: ManifestMemory[] = []
  const blobs: BlobSource[] = []
  for (const located of await locate(providers, env, sessions)) {
    const files: ManifestMemoryFile[] = []
    for (const note of await notesIn(located)) {
      // A note that vanished or grew since it was listed is read up to the listed size.
      const read = await unlessMissing(digest(readRange(note.absPath, note.size)), null)
      if (!read || read.size !== note.size) continue
      files.push({ name: note.name, sha256: read.sha256, size: note.size, mtimeMs: note.mtimeMs })
      blobs.push({ absPath: note.absPath, size: note.size, sha256: read.sha256, mtimeMs: note.mtimeMs })
    }
    if (files.length > 0) memories.push({ agent: located.provider.agent, folder: located.folder, files })
  }
  return { memories, blobs }
}

export interface MemoryPlan {
  preview: MemoryImportPreview
  provider: Provider
  root: string
  writes: PlannedWrite[]
}

type BlobReader = (sha256: ManifestMemoryFile['sha256']) => AsyncIterable<Buffer>

/** Pure apart from reads: adds the notes this computer lacks and never overwrites one it has. */
export async function planMemory(
  providers: ProviderRegistry,
  env: ProviderEnv,
  manifest: Manifest,
  memory: ManifestMemory,
  mappings: readonly PathMapping[],
  readBlob: BlobReader,
): Promise<MemoryPlan> {
  const { sep } = manifest.source
  const provider = providers[memory.agent]
  const root = path.resolve(provider.storeRoot(env))
  const sessions = manifest.sessions
    .filter((session) => session.agent === memory.agent && session.cwd !== null && isAtOrUnder(session.cwd, memory.folder, sep))
    .map((session) => sessionKey(session.agent, session.id))
  const targetFolder = mapPath(memory.folder, mappings, sep, path.sep)
  const preview: MemoryImportPreview = { folder: memory.folder, targetFolder, sessions, added: 0, kept: 0, unchanged: 0, indexUpdated: false, problem: null }
  const plan = { preview, provider, root, writes: [] as PlannedWrite[] }
  if (!provider.memory) return { ...plan, preview: { ...preview, problem: 'This app does not import notes for this agent.' } }
  if (!targetFolder) return { ...plan, preview: { ...preview, problem: `Choose a folder on this machine for ${memory.folder}.` } }

  try {
    const { writes, counts } = await compareNotes(root, provider.memory, provider.memory.dir(targetFolder), memory, readBlob)
    return { ...plan, writes, preview: { ...preview, ...counts } }
  } catch (error) {
    // Notes are planned after sessions are written, so a failure here must not lose the run's result.
    const problem =
      error instanceof NoteInTheWay
        ? `${error.message} is in the way in this project's memory folder. Move or rename it, then import again.`
        : error instanceof UnsafePathError
          ? "This project's memory folder leads outside the agent's folder, so import does not write there."
          : `The notes here could not be read. ${error instanceof Error ? error.message : String(error)}`
    return { ...plan, preview: { ...preview, problem } }
  }
}

/** A note's name is taken by a folder or link here. Its message names what is in the way. */
class NoteInTheWay extends Error {}

type Counts = Pick<MemoryImportPreview, 'added' | 'kept' | 'unchanged' | 'indexUpdated'>

async function compareNotes(
  root: string,
  layout: MemoryLayout,
  dir: StorePath,
  memory: ManifestMemory,
  readBlob: BlobReader,
): Promise<{ writes: PlannedWrite[]; counts: Counts }> {
  const writes: PlannedWrite[] = []
  const added: ManifestMemoryFile[] = []
  const keptHere = new Map<string, { absPath: string; sha256: PlannedWrite['sha256'] }>()
  let unchanged = 0
  for (const file of memory.files) {
    const target = joinStorePath(dir, file.name)
    const absPath = await resolveInside(root, target)
    const info = await unlessMissing(lstat(absPath), null)
    if (info && !info.isFile()) throw new NoteInTheWay(`${info.isDirectory() ? 'A folder' : 'Something that is not a file'} named ${file.name}`)
    if (!info) {
      added.push(file)
      writes.push({ kind: 'create', file: { role: 'memory', path: target, sha256: file.sha256, transform: null, mtimeMs: file.mtimeMs }, sha256: file.sha256, size: file.size })
    } else {
      const sha256 = await sha256File(absPath)
      if (sha256 === file.sha256) unchanged += 1
      else keptHere.set(file.name, { absPath, sha256 })
    }
  }

  const index = memory.files.find((file) => file.name === layout.index)
  const hereIndex = index && keptHere.get(index.name)
  const merged = index && hereIndex && added.length > 0 ? mergeIndex(await readFile(hereIndex.absPath, 'utf8'), await text(readBlob(index.sha256)), new Set(added.map((file) => file.name))) : null
  if (index && hereIndex && merged !== null) {
    const bytes = Buffer.from(merged, 'utf8')
    writes.push({
      kind: 'replace',
      file: { role: 'memory', path: joinStorePath(dir, index.name), sha256: index.sha256, transform: (input) => replaceWith(input, bytes), mtimeMs: Date.now() },
      sha256: (await digest(once(bytes))).sha256,
      size: bytes.length,
      existingSha256: hereIndex.sha256,
    })
  }
  return { writes, counts: { added: added.length, kept: keptHere.size - (merged !== null ? 1 : 0), unchanged, indexUpdated: merged !== null } }
}

/**
 * This computer's index with the archive's lines for the added notes appended, or null when it already
 * links every one. A line counts when it holds a markdown link to the note's file name.
 */
export function mergeIndex(here: string, archive: string, added: ReadonlySet<string>): string | null {
  const linked = (line: string) => [...line.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!)
  const present = new Set(here.split(/\r?\n/).flatMap(linked))
  const lines = archive.split(/\r?\n/).filter((line) => linked(line).some((name) => added.has(name) && !present.has(name)))
  if (lines.length === 0) return null
  const newline = here.includes('\r\n') ? '\r\n' : '\n'
  const body = here.replace(/(\r?\n)*$/, '')
  return `${body}${body === '' ? '' : newline}${lines.join(newline)}${newline}`
}

/** Plans each project's notes for the requested sessions. A project none of them is from is left out. */
export async function planMemories(
  providers: ProviderRegistry,
  env: ProviderEnv,
  manifest: Manifest,
  mappings: readonly PathMapping[],
  readBlob: BlobReader,
  requested?: ReadonlySet<string>,
): Promise<MemoryPlan[]> {
  const plans = []
  for (const memory of manifest.memories) {
    const plan = await planMemory(providers, env, manifest, memory, mappings, readBlob)
    if (!requested || plan.preview.sessions.some((key) => requested.has(key))) plans.push(plan)
  }
  return plans
}

async function text(chunks: AsyncIterable<Buffer>): Promise<string> {
  const parts: Buffer[] = []
  for await (const chunk of chunks) parts.push(chunk)
  return Buffer.concat(parts).toString('utf8')
}

async function* once(bytes: Buffer): AsyncIterable<Buffer> {
  yield bytes
}

/** Drains the archive blob, so its file closes, and writes the merged index instead. */
async function* replaceWith(input: AsyncIterable<Buffer>, bytes: Buffer): AsyncIterable<Buffer> {
  for await (const _chunk of input);
  yield bytes
}
