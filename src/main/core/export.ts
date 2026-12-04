import path from 'node:path'
import type { AgentId, ExportCheck, ExportResult, ProgressEvent, SessionKey, SessionSummary } from '../../shared/sessions'
import { parseSessionKey } from '../../shared/sessions'
import { type BlobSource, writeArchive } from '../archive/archive'
import { MANIFEST_FORMAT, type Manifest, type ManifestSession, type Sha256 } from './manifest'
import { collectMemories, countMemoryNotes } from './memory'
import { readComputerName, readRepos } from './origin'
import { checkRepos } from './repo-check'
import { type ProviderEnv, type ProviderRegistry, shareReads } from './provider'

export interface CoreContext {
  providers: ProviderRegistry
  env: ProviderEnv
  /** Holds journals, backups, and staged archives. Electron passes `app.getPath('userData')`. */
  appDataDir: string
  appVersion: string
  /** Overrides how export reads this computer's name. Tests and screenshots pass a fixed one. */
  computerName?: () => Promise<string | null>
}

/** Reads each session's snapshot and writes one archive. Source stores are only read. */
export async function exportSessions(
  context: CoreContext,
  keys: readonly SessionKey[],
  destPath: string,
  onProgress?: (event: ProgressEvent) => void,
): Promise<ExportResult> {
  const sessions: ManifestSession[] = []
  const blobs = new Map<Sha256, BlobSource>()
  const storeRoots: Partial<Record<AgentId, string>> = {}
  const liveKeys: SessionKey[] = []
  const once = shareReads()
  for (const [index, key] of keys.entries()) {
    onProgress?.({ operation: 'export', phase: 'read', current: index + 1, total: keys.length })
    const parsed = parseSessionKey(key)
    if (!parsed) throw new Error(`Not a session key: ${key}`)
    const provider = context.providers[parsed.agent]
    const root = provider.storeRoot(context.env)
    storeRoots[parsed.agent] = root
    const collected = await provider.collect(root, parsed.id, context.env, once)
    if (collected.live) liveKeys.push(parsed.key)
    sessions.push({
      ...collected.session,
      files: collected.files.map(({ absPath: _absPath, start: _start, ...file }) => file),
    })
    for (const file of collected.files) {
      if (!blobs.has(file.sha256)) blobs.set(file.sha256, file)
    }
  }

  const { memories, blobs: notes } = await collectMemories(context.providers, context.env, sessions)
  for (const note of notes) {
    if (!blobs.has(note.sha256)) blobs.set(note.sha256, note)
  }

  const manifest: Manifest = {
    format: MANIFEST_FORMAT,
    version: memories.length > 0 ? 2 : 1,
    createdAt: new Date().toISOString(),
    appVersion: context.appVersion,
    source: {
      platform: context.env.platform,
      homeDir: context.env.homeDir,
      sep: path.sep === '\\' ? '\\' : '/',
      storeRoots,
      computerName: await (context.computerName?.() ?? readComputerName(context.env.platform)),
      repos: await readRepos(new Set(sessions.flatMap((session) => [...(session.cwd ? [session.cwd] : []), ...session.cwds]))),
    },
    sessions,
    memories,
  }
  const bytes = await writeArchive(destPath, manifest, blobs, (bytesDone, bytesTotal) =>
    onProgress?.({ operation: 'export', phase: 'write', bytesDone, bytesTotal }),
  )
  return {
    filePath: destPath,
    sessionCount: sessions.length,
    fileCount: sessions.reduce((sum, session) => sum + session.files.length, 0),
    bytes,
    liveKeys,
    memoryNotes: memories.reduce((sum, memory) => sum + memory.files.length, 0),
  }
}

/** What the export sheet shows before the user saves: the notes that go along, and repos with work to push. */
export async function checkExport(context: CoreContext, sessions: readonly Pick<SessionSummary, 'agent' | 'cwd'>[]): Promise<ExportCheck> {
  const folders = sessions.flatMap((session) => (session.cwd ? [session.cwd] : []))
  const [memoryNotes, repos] = await Promise.all([countMemoryNotes(context.providers, context.env, sessions), checkRepos(new Set(folders), context.env.platform)])
  return { memoryNotes, repos }
}
