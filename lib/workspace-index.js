import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { assert, clone, error, nowIso } from './util.js'

export const WORKSPACE_TYPES = ['unknown', 'project', 'container', 'backup', 'records', 'scratch']
export const WORKSPACE_STATUSES = ['unknown', 'active', 'paused', 'archived', 'scratch']

const FIELD_KEYS = {
  '类型': 'type',
  '状态': 'status',
  '用途': 'purpose',
  '当前是否继续': 'continueStatus',
  '内容是否仍需保留': 'continueStatus',
  '当前进展 / 待办': 'progress',
  '项目内容或技术栈': 'stack',
  '入口或常用命令': 'entry',
  '重要文件 / 先读文档': 'docs',
  'Git 或备份': 'git',
  '是否作为独立 DSH 工作区': 'dshWorkspace',
  '跨电脑同步': 'sync',
  '备注 / 注意事项': 'notes',
  '可清理范围 / 保留条件': 'cleanupRange',
}

const EDITABLE_FIELDS = [
  'type', 'status', 'purpose', 'continueStatus', 'progress', 'stack', 'entry',
  'docs', 'git', 'dshWorkspace', 'sync', 'notes', 'cleanupRange',
]

function today() {
  return nowIso().slice(0, 10)
}

function cleanValue(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, 8000)
}

function enumValue(value, allowed, fallback = 'unknown') {
  const cleaned = cleanValue(value).replace(/^`|`$/g, '')
  return allowed.includes(cleaned) ? cleaned : fallback
}

function unquote(value) {
  const text = value.trim()
  if (text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text) } catch { /* treat as plain */ }
  }
  return text
}

function projectPath(baseDir, directory) {
  if (isAbsolute(directory)) return resolve(directory)
  return resolve(baseDir, ...directory.split(/[\\/]+/).filter(Boolean))
}

/**
 * The Markdown file is a human-readable projection. Structured fields are
 * kept in plugin-local JSON and edited through the authenticated Host API.
 */
export class WorkspaceIndexStore {
  constructor(options) {
    assert(options?.statePath, 'A workspace index state path is required')
    this.statePath = options.statePath
    this.state = null
    this._queue = Promise.resolve()
  }

  async init() {
    await mkdir(dirname(this.statePath), { recursive: true })
    try {
      this.state = JSON.parse(await readFile(this.statePath, 'utf8'))
      this.state.projects ??= []
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause
      this.state = {
        version: 1, filePath: '', title: 'E 盘工作区索引', maintainer: '', lastReviewed: '',
        updatedAt: null, lastExportError: null, projects: [],
      }
      await this._saveJson()
    }
    assert(this.state.version === 1 && Array.isArray(this.state.projects), 'Unsupported workspace index state', 'unsupported-format', 422)
    return this
  }

  _exclusive(operation) {
    const current = this._queue.then(operation, operation)
    this._queue = current.catch(() => {})
    return current
  }

  async _saveJson() {
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
    await rename(tmp, this.statePath)
  }

  _project(project) {
    const baseDir = this.state.filePath ? dirname(this.state.filePath) : ''
    return { ...clone(project), path: baseDir ? projectPath(baseDir, project.directory) : project.directory }
  }

  snapshot() {
    return {
      version: this.state.version, title: this.state.title, filePath: this.state.filePath,
      maintainer: this.state.maintainer, lastReviewed: this.state.lastReviewed,
      updatedAt: this.state.updatedAt, lastExportError: this.state.lastExportError,
      projects: this.state.projects.map(project => this._project(project)),
      types: [...WORKSPACE_TYPES], statuses: [...WORKSPACE_STATUSES],
    }
  }

  _parseMarkdown(markdown, filePath) {
    const frontmatter = {}
    let bodyStart = 0
    if (markdown.startsWith('---')) {
      const close = markdown.indexOf('\n---', 3)
      if (close !== -1) {
        for (const line of markdown.slice(3, close).split(/\r?\n/)) {
          const match = /^([\w-]+):\s*(.*)$/.exec(line.trim())
          if (match) frontmatter[match[1]] = unquote(match[2])
        }
        bodyStart = close + 4
      }
    }
    const body = markdown.slice(bodyStart).split(/\r?\n/)
    let inCode = false
    let current = null
    const projects = []
    const baseDir = dirname(filePath)
    for (const line of body) {
      if (/^\s*```/.test(line)) { inCode = !inCode; continue }
      if (inCode) continue
      const heading = /^###\s+(.+?)\s*$/.exec(line)
      if (heading) {
        const directory = heading[1].trim()
        current = null
        if (!directory || /[<>]/.test(directory) || directory === '项目目录名') continue
        current = {
          directory, type: 'unknown', status: 'unknown', purpose: '', continueStatus: '', progress: '',
          stack: '', entry: '', docs: '', git: '', dshWorkspace: '', sync: '暂缓', notes: '', cleanupRange: '',
          lastConfirmed: '',
        }
        projects.push(current)
        continue
      }
      if (!current) continue
      const field = /^-\s+\*\*(.+?)：\*\*\s?(.*)$/.exec(line)
      if (!field) continue
      const key = FIELD_KEYS[field[1].trim()]
      if (key) current[key] = cleanValue(field[2])
    }
    const lastReviewed = /^\d{4}-\d{2}-\d{2}$/.test(frontmatter['last-reviewed'] ?? '') ? frontmatter['last-reviewed'] : ''
    for (const project of projects) {
      project.type = enumValue(project.type, WORKSPACE_TYPES)
      project.status = enumValue(project.status, WORKSPACE_STATUSES)
      project.lastConfirmed = lastReviewed || project.lastConfirmed
      project.path = projectPath(baseDir, project.directory)
    }
    return {
      title: frontmatter.title || '工作区索引',
      maintainer: frontmatter.maintainer || '',
      lastReviewed, projects,
    }
  }

  async importMarkdown(filePath) {
    return await this._exclusive(async () => {
      assert(isAbsolute(filePath), 'The workspace index path must be absolute.', 'invalid-index-path', 400)
      const resolvedPath = resolve(filePath)
      let markdown
      try { markdown = await readFile(resolvedPath, 'utf8') }
      catch { throw error('The selected Markdown index could not be read.', 'index-not-found', 404) }
      const parsed = this._parseMarkdown(markdown, resolvedPath)
      this.state = {
        version: 1, filePath: resolvedPath, title: parsed.title, maintainer: parsed.maintainer,
        lastReviewed: parsed.lastReviewed || today(), updatedAt: nowIso(), lastExportError: null,
        projects: parsed.projects,
      }
      await this._saveJson()
      await this._exportMarkdown()
      return this.snapshot()
    })
  }

  async updateProject(directory, patch) {
    return await this._exclusive(async () => {
      const project = this.state.projects.find(item => item.directory === directory)
      assert(project, 'The workspace index entry was not found.', 'project-not-found', 404)
      for (const [key, value] of Object.entries(patch ?? {})) {
        if (!EDITABLE_FIELDS.includes(key)) continue
        if (key === 'type') project.type = enumValue(value, WORKSPACE_TYPES)
        else if (key === 'status') project.status = enumValue(value, WORKSPACE_STATUSES)
        else project[key] = cleanValue(value)
      }
      project.lastConfirmed = today()
      this.state.lastReviewed = today()
      this.state.updatedAt = nowIso()
      await this._saveJson()
      await this._exportMarkdown()
      return this.snapshot()
    })
  }

  async discover() {
    return await this._exclusive(async () => {
      assert(this.state.filePath, 'Import or choose a Markdown index path first.', 'index-path-missing', 409)
      const root = dirname(this.state.filePath)
      let entries
      try { entries = await readdir(root, { withFileTypes: true }) }
      catch { throw error('The workspace root directory is unavailable.', 'index-root-unavailable', 404) }
      const existing = new Set(this.state.projects.map(project => project.directory.toLowerCase()))
      const ignored = new Set(['$recycle.bin', 'system volume information', 'node_modules'])
      let added = 0
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || ignored.has(entry.name.toLowerCase())) continue
        if (existing.has(entry.name.toLowerCase())) continue
        this.state.projects.push({
          directory: entry.name, type: 'unknown', status: 'unknown', purpose: '', continueStatus: '', progress: '',
          stack: '', entry: '', docs: '', git: '', dshWorkspace: '', sync: '暂缓', notes: '', cleanupRange: '',
          lastConfirmed: today(),
        })
        added += 1
      }
      if (added > 0) {
        this.state.updatedAt = nowIso()
        this.state.lastReviewed = today()
        await this._saveJson()
        await this._exportMarkdown()
      }
      return { ...this.snapshot(), added }
    })
  }

  async _exportMarkdown() {
    try {
      await writeFile(this.state.filePath, this._renderMarkdown(), 'utf8')
      this.state.lastExportError = null
    } catch (cause) {
      this.state.lastExportError = cause instanceof Error ? cause.message : String(cause)
    }
    this.state.updatedAt = nowIso()
    await this._saveJson()
  }

  _renderMarkdown() {
    const projects = this.state.projects
    const value = input => String(input ?? '').replace(/\n/g, ' ')
    const lines = [
      '---',
      `title: ${this.state.title}`,
      'type: workspace-index',
      `last-reviewed: ${this.state.lastReviewed || today()}`,
      `maintainer: ${JSON.stringify(this.state.maintainer || '')}`,
      '---',
      '',
      `# ${this.state.title}`,
      '',
      '> 本文件由 DSH Session Sync 的「工作区」页面自动生成。结构化数据保存在本机插件数据目录的 `workspace-index.json`；请在插件页面编辑，直接修改本文件不会自动回写结构化数据。',
      '',
      '## 状态与类型',
      '',
      '| 字段 | 取值 | 说明 |',
      '|---|---|---|',
      '| 状态 | `active` / `paused` / `archived` / `scratch` / `unknown` | 当前是否继续维护或使用 |',
      '| 类型 | `project` / `container` / `backup` / `records` / `scratch` / `unknown` | 目录在项目组合中的角色 |',
      '',
      '## 快速索引',
      '',
      '| 目录 | 类型 | 状态 | 一句话用途 | 跨电脑同步 | 最近确认 |',
      '|---|---|---|---|---|---|',
    ]
    for (const p of projects) {
      lines.push(`| \`${p.directory}\` | ${p.type} | ${p.status} | ${value(p.purpose) || '待填写'} | ${value(p.sync) || '暂缓'} | ${p.lastConfirmed || ''} |`)
    }
    lines.push('', '## 项目详情', '')
    for (const p of projects) {
      lines.push(`### ${p.directory}`, '', `- **状态：** ${p.status}`, `- **类型：** ${p.type}`, `- **用途：** ${p.purpose}`)
      if (p.type === 'records' || p.type === 'scratch') {
        if (p.continueStatus) lines.push(`- **${p.type === 'records' ? '内容是否仍需保留' : '当前是否继续'}：** ${p.continueStatus}`)
        if (p.cleanupRange) lines.push(`- **可清理范围 / 保留条件：** ${p.cleanupRange}`)
      } else {
        lines.push(`- **当前是否继续：** ${p.continueStatus}`)
        lines.push(`- **当前进展 / 待办：** ${p.progress}`)
        lines.push(`- **项目内容或技术栈：** ${p.stack}`)
        lines.push(`- **入口或常用命令：** ${p.entry}`)
      }
      lines.push(`- **重要文件 / 先读文档：** ${p.docs}`)
      lines.push(`- **Git 或备份：** ${p.git}`)
      if (p.type === 'project' || p.type === 'container' || p.type === 'backup' || p.type === 'unknown') {
        lines.push(`- **是否作为独立 DSH 工作区：** ${p.dshWorkspace}`)
        lines.push(`- **跨电脑同步：** ${p.sync}`)
      }
      lines.push(`- **备注 / 注意事项：** ${p.notes}`, '')
    }
    return `${lines.join('\n').trimEnd()}\n`
  }
}
