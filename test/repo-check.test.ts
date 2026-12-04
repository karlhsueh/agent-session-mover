import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkRepos } from '../src/main/core/repo-check'
import { makeTempDir, removeTempDir } from './fixtures/claude-store'

let dir: string
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' })

async function repoWithCommit(name: string): Promise<string> {
  const repo = path.join(dir, name)
  await mkdir(path.join(repo, 'src'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  await writeFile(path.join(repo, 'a.txt'), 'one\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'first')
  return repo
}

async function pushedRepo(name: string): Promise<string> {
  const repo = await repoWithCommit(name)
  const remote = path.join(dir, `${name}.git`)
  git(dir, 'init', '-q', '--bare', remote)
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', 'origin', 'main')
  return repo
}

beforeEach(async () => {
  dir = await makeTempDir('repo-check')
})
afterEach(async () => removeTempDir(dir))

describe('checkRepos', () => {
  it('says nothing about a pushed, clean repo or a folder outside any repo', async () => {
    const repo = await pushedRepo('clean')
    await mkdir(path.join(dir, 'loose'))
    expect(await checkRepos([repo, path.join(dir, 'loose')], process.platform)).toEqual([])
  })

  it('counts changed files and commits no remote has, once per repo', async () => {
    const repo = await pushedRepo('busy')
    await writeFile(path.join(repo, 'a.txt'), 'two\n')
    git(repo, 'commit', '-q', '-am', 'second')
    await writeFile(path.join(repo, 'a.txt'), 'three\n')
    await writeFile(path.join(repo, 'src', 'new.txt'), 'new\n')
    const [check, ...rest] = await checkRepos([repo, path.join(repo, 'src')], process.platform)
    expect(rest).toEqual([])
    expect(check).toMatchObject({ changedFiles: 2, unpushedCommits: 1 })
    expect(path.resolve(check!.folder)).toBe(path.resolve(repo))
  })

  it('lists a repo without a remote first, then the one with the most work left behind', async () => {
    const small = await pushedRepo('small')
    await writeFile(path.join(small, 'a.txt'), 'two\n')
    const large = await pushedRepo('large')
    for (const name of ['b', 'c', 'd']) await writeFile(path.join(large, `${name}.txt`), 'new\n')
    const local = await repoWithCommit('local')
    const order = (await checkRepos([small, large, local], process.platform)).map((check) => path.basename(check.folder))
    expect(order).toEqual(['local', 'large', 'small'])
  })

  it('reports a repo without a remote even when it is clean', async () => {
    const repo = await repoWithCommit('local')
    expect(await checkRepos([repo], process.platform)).toMatchObject([{ changedFiles: 0, unpushedCommits: null }])
  })
})
