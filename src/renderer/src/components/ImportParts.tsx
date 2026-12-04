import { useState, type ReactNode } from 'react'
import type { MemoryImportOutcome, MemoryImportPreview } from '../../../shared/sessions'
import { tildePath } from '../model/format'
import { type FolderHint, memoryRow } from '../model/importing'
import { CommandText, CopyButton } from './common'

export function HintLine({ hint }: { hint: FolderHint }) {
  return (
    <span className="hint-line">
      <span>{hint.text}</span>
      {hint.command && (
        <span className="hint-command">
          <CommandText command={hint.command} />
          <CopyButton text={hint.command} label="Copy" />
        </span>
      )}
    </span>
  )
}

/** A quiet group that opens on demand, such as the sessions import leaves alone. */
export function Fold({ id, summary, children }: { id: string; summary: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={open ? 'fold open' : 'fold'}>
      <button type="button" className="fold-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span>{summary}</span>
      </button>
      {open && (
        <div className="fold-body" id={id}>
          {children}
        </div>
      )}
    </div>
  )
}

/** Claude Code's notes for each project, which import adds beside the sessions and never overwrites. */
export function MemoryPanel({ memory, home }: { memory: readonly (MemoryImportPreview | MemoryImportOutcome)[]; home: string }) {
  if (memory.length === 0) return null
  return (
    <section className="panel" aria-labelledby="memory-heading">
      <header className="panel-head">
        <h2 id="memory-heading">Project memory</h2>
        <span className="dim">Notes Claude Code saved about each project. Import adds the ones this computer lacks.</span>
      </header>
      <ul className="plan">
        {memory.map((entry) => {
          const { badge, text } = memoryRow(entry)
          return (
            <li key={entry.folder} className="outcome" data-folder={entry.folder}>
              <span className="outcome-head">
                <span className={`badge tone-${badge.tone}`}>{badge.label}</span>
                <span className="plan-title truncate" title={entry.targetFolder ?? entry.folder}>
                  {tildePath(entry.targetFolder ?? entry.folder, home)}
                </span>
              </span>
              <span className="plan-message">{text}</span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
