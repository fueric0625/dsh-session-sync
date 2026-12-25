import { execFile, spawn } from 'node:child_process'
import { mkdir, writeFile, chmod, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { error, safeErrorText } from './util.js'

const execFileAsync = promisify(execFile)
const GIT_MAX_BUFFER = 128 * 1024 * 1024

const ASKPASS = [
  "const prompt = process.argv.slice(2).join(' ')",
  "const username = /username/i.test(prompt)",
  'process.stdout.write(String(username ? process.env.DSH_SYNC_GIT_USERNAME : process.env.DSH_SYNC_GIT_TOKEN ?? "") + "\\n")',
  '',
].join('\n')

export async function createGitAskpass(dataDir) {
  const dir = join(dataDir, 'git-auth')
  await mkdir(dir, { recursive: true })
  const code = join(dir, 'askpass.cjs')
  await writeFile(code, ASKPASS, 'utf8')
  if (process.platform === 'win32') {
    const wrapper = join(dir, 'askpass.cmd')
    await writeFile(wrapper, '@echo off\r\n"%DSH_SYNC_GIT_NODE%" "%DSH_SYNC_GIT_ASKPASS_CODE%" %*\r\n', 'utf8')
    return { path: wrapper, code }
  }
  const wrapper = join(dir, 'askpass.sh')
  await writeFile(wrapper, '#!/bin/sh\nexec "$DSH_SYNC_GIT_NODE" "$DSH_SYNC_GIT_ASKPASS_CODE" "$@"\n', 'utf8')
  await chmod(wrapper, 0o700)
  return { path: wrapper, code }
}

function cleanGitMessage(stderr, stdout) {
  return safeErrorText([stderr, stdout].filter(Boolean).join('\n')).replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://[redacted]@').trim()
}

/**
 * A small Git plumbing adapter. It never checks out the user's project and
 * never merges files: it fetches one branch, reads an immutable tree, writes a
 * new snapshot commit, and pushes it without force.
 */
export class GitTransport {
  constructor(options) {
    this.cacheDir = options.cacheDir
    this.remoteUrl = options.remoteUrl
    this.username = options.username || 'x-access-token'
    this.getToken = options.getToken ?? (async () => undefined)
    this.askpass = options.askpass ?? null
    this.emptyGlobalConfig = join(options.cacheDir, 'dsh-sync-empty-global.gitconfig')
  }

  async _env(extra = {}) {
    const token = await this.getToken()
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: this.emptyGlobalConfig,
      GIT_AUTHOR_NAME: 'DSH Session Sync',
      GIT_AUTHOR_EMAIL: 'dsh-session-sync@localhost',
      GIT_COMMITTER_NAME: 'DSH Session Sync',
      GIT_COMMITTER_EMAIL: 'dsh-session-sync@localhost',
      ...extra,
    }
    if (token) {
      env.DSH_SYNC_GIT_TOKEN = token
      env.DSH_SYNC_GIT_USERNAME = this.username
      if (this.askpass) {
        env.GIT_ASKPASS = this.askpass.path
        env.GIT_ASKPASS_REQUIRE = 'force'
        env.DSH_SYNC_GIT_NODE = process.execPath
        env.DSH_SYNC_GIT_ASKPASS_CODE = this.askpass.code
        env.ELECTRON_RUN_AS_NODE = process.env.ELECTRON_RUN_AS_NODE ?? '1'
      }
    }
    return env
  }

  async run(args, options = {}) {
    const env = await this._env(options.env)
    if (options.input !== undefined) {
      return await new Promise((resolve, reject) => {
        const child = spawn('git', args, { cwd: this.cacheDir, env, windowsHide: true })
        const out = []
        const err = []
        let size = 0
        child.stdout.on('data', chunk => { size += chunk.length; if (size <= GIT_MAX_BUFFER) out.push(chunk) })
        child.stderr.on('data', chunk => err.push(chunk))
        child.on('error', reject)
        child.on('close', codeValue => {
          const stdout = Buffer.concat(out)
          const stderr = Buffer.concat(err).toString('utf8')
          if (codeValue === 0) return resolve({ stdout, stderr })
          reject(this._classify(stderr, `git exited with code ${codeValue}`))
        })
        child.stdin.end(options.input)
      })
    }
    try {
      const result = await execFileAsync('git', args, {
        cwd: this.cacheDir,
        env,
        encoding: 'buffer',
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
      })
      return { stdout: result.stdout, stderr: result.stderr }
    } catch (cause) {
      const stderr = Buffer.isBuffer(cause.stderr) ? cause.stderr.toString('utf8') : cause.stderr
      const stdout = Buffer.isBuffer(cause.stdout) ? cause.stdout.toString('utf8') : cause.stdout
      throw this._classify(stderr, stdout || cause.message)
    }
  }

  _classify(stderr, stdout) {
      const message = cleanGitMessage(stderr, stdout) || safeErrorText(stdout)
      return /Authentication failed|could not read Username|terminal prompts disabled|HTTP Basic: Access denied|401|403/i.test(message)
        ? error('Git authentication failed. Check the connection token and repository access.', 'git-auth', 401)
        : /non-fast-forward|fetch first|rejected/i.test(message)
          ? error('The remote advanced while uploading. Download the new progress before uploading again.', 'git-rejected', 409)
          : /not a git repository|does not appear to be a git repository|repository not found|404/i.test(message)
            ? error('The Git repository could not be reached. Check its address and access.', 'git-remote', 404)
            : error(`Git operation failed: ${message}`, 'git-failed', 502)
  }

  async init() {
    await mkdir(this.cacheDir, { recursive: true })
    await writeFile(this.emptyGlobalConfig, '', 'utf8')
    await this.run(['init', '--quiet'])
    await this.run(['config', 'remote.origin.url', this.remoteUrl])
    await this.run(['config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main'])
    await this.run(['config', 'core.autocrlf', 'false'])
  }

  async fetch() {
    const listed = await this.run(['ls-remote', '--heads', 'origin', 'refs/heads/main'])
    const line = listed.stdout.toString('utf8').trim()
    if (!line) return null
    const remote = line.split(/\s+/)[0]
    await this.run(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'])
    const resolved = (await this.run(['rev-parse', 'refs/remotes/origin/main'])).stdout.toString('utf8').trim()
    if (resolved !== remote) throw error('Git returned inconsistent branch information', 'git-inconsistent', 502)
    return resolved
  }

  async readFile(rev, path) {
    const result = await this.run(['show', `${rev}:${path}`])
    return result.stdout
  }

  async exists(rev, path) {
    try {
      await this.run(['cat-file', '-e', `${rev}:${path}`])
      return true
    } catch { return false }
  }

  async listFiles(rev) {
    const result = await this.run(['ls-tree', '-r', '-z', '--name-only', rev])
    return result.stdout.toString('utf8').split('\0').filter(Boolean)
  }

  async commitParents(rev) {
    const line = (await this.run(['rev-list', '--parents', '-n', '1', rev])).stdout.toString('utf8').trim()
    return line.split(/\s+/).slice(1)
  }

  async isAncestor(ancestor, descendant) {
    if (!ancestor || !descendant) return false
    if (ancestor === descendant) return true
    try {
      const result = (await this.run(['merge-base', ancestor, descendant])).stdout.toString('utf8').trim()
      return result === ancestor
    } catch (cause) {
      if (cause?.code === 'git-failed') return false
      throw cause
    }
  }

  async _putFile(env, path, data) {
    let oid
    if (data && typeof data === 'object' && !Buffer.isBuffer(data) && typeof data.path === 'string') {
      oid = (await this.run(['hash-object', '-w', '--no-filters', '--', data.path], { env })).stdout.toString('utf8').trim()
    } else {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
      oid = (await this.run(['hash-object', '-w', '--no-filters', '--stdin'], { env, input: bytes })).stdout.toString('utf8').trim()
    }
    if (!/^[a-f0-9]{40,64}$/.test(oid)) throw error('Git returned an invalid blob id', 'git-inconsistent', 502)
    await this.run(['update-index', '--add', '--cacheinfo', `100644,${oid},${path}`], { env })
  }

  async _tempIndex() {
    await mkdir(join(this.cacheDir, '.git'), { recursive: true })
    return join(this.cacheDir, '.git', `dsh-sync-index-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  }

  async _commitTree(tree, parentRev, message) {
    const args = ['commit-tree', tree]
    if (parentRev) args.push('-p', parentRev)
    args.push('-m', message)
    const commit = (await this.run(args)).stdout.toString('utf8').trim()
    if (!/^[a-f0-9]{40,64}$/.test(commit)) throw error('Git returned an invalid commit id', 'git-inconsistent', 502)
    try { await this.run(['update-ref', 'refs/heads/main', commit]) } catch { /* the push is the authority */ }
    return commit
  }

  async commitSnapshot(parentRev, files, message) {
    const indexFile = await this._tempIndex()
    const env = { GIT_INDEX_FILE: indexFile }
    try {
      if (parentRev) await this.run(['read-tree', parentRev], { env })
      for (const [path, data] of Object.entries(files)) await this._putFile(env, path, data)
      const tree = (await this.run(['write-tree'], { env })).stdout.toString('utf8').trim()
      return await this._commitTree(tree, parentRev, message)
    } finally {
      await rm(indexFile, { force: true })
    }
  }

  /**
   * Build a content tree first, let the caller encrypt a small root that
   * authenticates that tree, then add the root and commit both. The root binds
   * every changed and unchanged object to one immutable snapshot.
   */
  async commitSnapshotV2(parentRev, files, removePaths, message, makeRoot) {
    const indexFile = await this._tempIndex()
    const env = { GIT_INDEX_FILE: indexFile }
    try {
      if (parentRev) await this.run(['read-tree', parentRev], { env })
      for (const path of removePaths ?? []) await this.run(['update-index', '--force-remove', '--', path], { env })
      for (const [path, data] of Object.entries(files)) await this._putFile(env, path, data)
      const contentTree = (await this.run(['write-tree'], { env })).stdout.toString('utf8').trim()
      const rootBytes = Buffer.from(await makeRoot(contentTree), 'utf8')
      await this._putFile(env, 'root.enc', rootBytes)
      const tree = (await this.run(['write-tree'], { env })).stdout.toString('utf8').trim()
      const commit = await this._commitTree(tree, parentRev, message)
      return { commit, contentTree, rootBytes }
    } finally {
      await rm(indexFile, { force: true })
    }
  }

  /** Recompute the tree of a commit after omitting one root file. */
  async treeWithout(rev, omittedPath) {
    const indexFile = await this._tempIndex()
    const env = { GIT_INDEX_FILE: indexFile }
    try {
      await this.run(['read-tree', rev], { env })
      await this.run(['update-index', '--force-remove', '--', omittedPath], { env })
      return (await this.run(['write-tree'], { env })).stdout.toString('utf8').trim()
    } finally {
      await rm(indexFile, { force: true })
    }
  }

  async push(commit) {
    await this.run(['push', '--porcelain', 'origin', `${commit}:refs/heads/main`])
    await this.run(['update-ref', 'refs/remotes/origin/main', commit])
  }
}
