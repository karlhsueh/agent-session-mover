import { execFile } from 'node:child_process'
import type { RepoCheck } from '../../shared/sessions'
import { projectFolder } from './origin'

const TIMEOUT_MS = 5000

function git(dir: string, args: string[]): Promise<string | null> {
  // Without optional locks git writes no index refresh, and with fsmonitor off it starts no watcher. Filters still run, as in a terminal.
  const argv = ['-C', dir, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args]
  return new Promise((resolve) => {
    execFile('git', argv, { timeout: TIMEOUT_MS, encoding: 'utf8', windowsHide: true }, (error, stdout) => resolve(error ? null : stdout))
  })
}

/** On macOS `/usr/bin/git` without the command line tools opens an install prompt, so check for them first. */
async function hasGit(platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== 'darwin') return (await git('.', ['--version'])) !== null
  return new Promise((resolve) => execFile('xcode-select', ['-p'], { timeout: TIMEOUT_MS }, (error) => resolve(!error)))
}

/** The repos holding these folders whose latest work is not on a remote. Never throws. */
export async function checkRepos(folders: Iterable<string>, platform: NodeJS.Platform): Promise<RepoCheck[]> {
  if (!(await hasGit(platform))) return []
  const roots = new Set<string>()
  for (const folder of folders) roots.add(await projectFolder(folder).catch(() => folder))
  const checks: RepoCheck[] = []
  for (const folder of [...roots].sort()) {
    const top = (await git(folder, ['rev-parse', '--show-toplevel']))?.trim()
    if (!top) continue
    const status = await git(folder, ['status', '--porcelain'])
    if (status === null) continue
    const changedFiles = status.split('\n').filter((line) => line.trim() !== '').length
    const remotes = (await git(folder, ['remote']))?.trim()
    // An unborn branch has no commits, so none are unpushed.
    const unpushedCommits = remotes ? Number.parseInt((await git(folder, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])) ?? '0', 10) || 0 : null
    if (changedFiles > 0 || unpushedCommits !== 0) checks.push({ folder, changedFiles, unpushedCommits })
  }
  // A repo with no remote has nothing the other computer can pull, then the most work left behind comes first.
  const weight = ({ changedFiles, unpushedCommits }: RepoCheck) => (unpushedCommits === null ? Number.POSITIVE_INFINITY : changedFiles + unpushedCommits)
  return checks.sort((a, b) => weight(b) - weight(a) || b.changedFiles - a.changedFiles || a.folder.localeCompare(b.folder))
}
