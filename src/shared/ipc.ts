import type {
  AgentId,
  ArchiveSummary,
  ArchiveToken,
  ExportCheck,
  ExportResult,
  ImportPreview,
  ImportRequest,
  ImportResult,
  PathMapping,
  ProgressEvent,
  SessionKey,
  SessionList,
  SessionPreview,
} from './sessions'

export const CHANNELS = {
  listSessions: 'sessions:list',
  previewSession: 'sessions:preview',
  checkExport: 'sessions:check-export',
  exportSessions: 'sessions:export',
  openArchive: 'archive:open',
  previewImport: 'import:preview',
  previewArchiveSession: 'archive:preview-session',
  runImport: 'import:run',
  createFolder: 'import:create-folder',
  progress: 'progress',
  storeRoots: 'stores:roots',
  chooseFolder: 'dialog:folder',
  revealExport: 'export:reveal',
  revealBackups: 'import:reveal-backups',
  copyText: 'clipboard:write',
  homeDir: 'env:home',
  updateStatus: 'update:status',
  updateChanged: 'update:changed',
  downloadUpdate: 'update:download',
  installUpdate: 'update:install',
} as const

export type ApiErrorCode =
  | 'invalid-input'
  | 'unknown-archive'
  | 'invalid-archive'
  | 'busy'
  | 'io'

export interface ApiError {
  code: ApiErrorCode
  message: string
}

export type ApiResult<T> = { ok: true; value: T } | { ok: false; error: ApiError }

/** A dialog the user closed without choosing a file. */
export type Cancelled = { kind: 'cancelled' }

export type ExportOutcome = Cancelled | ({ kind: 'saved' } & ExportResult)

export type OpenArchiveOutcome =
  | Cancelled
  | { kind: 'opened'; token: ArchiveToken; archive: ArchiveSummary; suggestedMappings: PathMapping[] }

/**
 * The renderer never sends a file path. Main shows the save and open dialogs itself and hands back
 * an opaque archive token. Session keys and mappings are checked in main before use.
 */
export interface DesktopApi {
  /**
   * One agent's sessions. Files the last pass read and that have not changed since are not read again.
   * While files are read, `scan` events arrive on `onProgress`.
   */
  listSessions(agent: AgentId): Promise<ApiResult<SessionList>>
  /** The Conversation preview of a session on this machine. */
  previewSession(key: SessionKey): Promise<ApiResult<SessionPreview>>
  /** Project memory notes and unpushed git work for the sessions about to be exported. */
  checkExport(keys: SessionKey[]): Promise<ApiResult<ExportCheck>>
  exportSessions(keys: SessionKey[]): Promise<ApiResult<ExportOutcome>>
  openArchive(): Promise<ApiResult<OpenArchiveOutcome>>
  previewImport(token: ArchiveToken, mappings: PathMapping[]): Promise<ApiResult<ImportPreview>>
  /** The Conversation preview of a session in the open archive. */
  previewArchiveSession(token: ArchiveToken, key: SessionKey): Promise<ApiResult<SessionPreview>>
  /** Plans each session again first. A conflict is replaced only when its request says `replace`. */
  runImport(token: ArchiveToken, mappings: PathMapping[], requests: ImportRequest[]): Promise<ApiResult<ImportResult>>
  /** Creates a missing mapping target and its parents while that archive is open. An existing folder is left as it is. */
  createFolder(token: ArchiveToken, target: string): Promise<ApiResult<void>>
  /** Returns the unsubscribe function. */
  onProgress(callback: (event: ProgressEvent) => void): () => void
  /** The store folder each provider reads on this machine. */
  storeRoots(): Promise<StoreRoot[]>
  /** Shows the folder picker. Returns the chosen folder, or null when the user closed it. */
  chooseFolder(startIn: string | null): Promise<string | null>
  /** Shows the archive this window saved last in Finder or Explorer. */
  revealExport(): Promise<void>
  /** Shows the backup folder of the last import run that replaced files. */
  revealBackups(): Promise<void>
  copyText(text: string): Promise<void>
  /** This machine's home folder, so paths can show as `~/…`. */
  homeDir(): Promise<string>
  /** Returns the unsubscribe function. */
  onUpdateStatus(callback: (status: UpdateStatus) => void): () => void
  updateStatus(): Promise<UpdateStatus>
  /** Downloads the update the last check found. Does nothing unless the status is `available`. */
  downloadUpdate(): Promise<void>
  /** Quits and installs a downloaded update. Does nothing unless the status is `ready`. */
  installUpdate(): Promise<void>
}

/** What the renderer shows about an update. Checking, no update, a failed check, and unpackaged builds are all `idle`, so a background check never interrupts. */
export type UpdateStatus =
  | { kind: 'idle' }
  | { kind: 'available'; version: string }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'ready'; version: string }

export interface StoreRoot {
  agent: AgentId
  path: string
}
