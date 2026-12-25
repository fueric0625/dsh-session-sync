import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceIndexStore } from '../lib/workspace-index.js'

test('Markdown import, structured editing, JSON persistence and regenerated Markdown keep one workspace model', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workspace-index-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const mdPath = join(root, 'WORKSPACE-INDEX.md')
  await mkdir(join(root, 'alpha'))
  await mkdir(join(root, 'records'))
  const markdown = [
    '---', 'title: Test index', 'type: workspace-index', 'last-reviewed: 2026-12-23', 'maintainer: "Tester"', '---', '',
    '# Test index', '', '## 项目详情', '',
    '### alpha', '', '- **状态：** active', '- **类型：** project', '- **用途：** A project', '- **当前是否继续：** 是',
    '- **Git 或备份：** local git', '- **备注 / 注意事项：** keep me', '',
    '### records', '', '- **状态：** unknown', '- **类型：** records', '- **用途：** Work records', '- **内容是否仍需保留：** 待确认',
    '- **可清理范围 / 保留条件：** invoices must stay', '',
  ].join('\n')
  await writeFile(mdPath, markdown, 'utf8')
  const statePath = join(root, '.data', 'workspace-index.json')
  const store = await new WorkspaceIndexStore({ statePath }).init()
  const imported = await store.importMarkdown(mdPath)
  assert.equal(imported.projects.length, 2)
  assert.equal(imported.projects[0].path, join(root, 'alpha'))
  assert.equal(imported.projects[0].purpose, 'A project')
  assert.equal(imported.projects[1].continueStatus, '待确认')
  assert.equal(imported.projects[1].cleanupRange, 'invoices must stay')

  const updated = await store.updateProject('alpha', { status: 'paused', purpose: 'Edited purpose', notes: 'Edited note' })
  assert.equal(updated.projects[0].status, 'paused')
  assert.equal(updated.projects[0].purpose, 'Edited purpose')
  assert.equal(updated.lastExportError, null)
  const json = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(json.projects[0].notes, 'Edited note')
  const regenerated = await readFile(mdPath, 'utf8')
  assert.match(regenerated, /\*\*状态：\*\* paused/)
  assert.match(regenerated, /\*\*用途：\*\* Edited purpose/)
  assert.match(regenerated, /invoices must stay/)
  assert.match(regenerated, /自动生成/)

  await mkdir(join(root, 'beta'))
  await mkdir(join(root, '.hidden'))
  await mkdir(join(root, 'node_modules'))
  const discovered = await store.discover()
  assert.equal(discovered.added, 1)
  assert.equal(discovered.projects.some(project => project.directory === 'beta' && project.type === 'unknown'), true)
  assert.equal(discovered.projects.some(project => project.directory === '.hidden'), false)
  assert.equal(discovered.projects.some(project => project.directory === 'node_modules'), false)
})

test('updating with an unknown enum falls back conservatively instead of inventing a state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workspace-index-enum-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'p'))
  const mdPath = join(root, 'index.md')
  await writeFile(mdPath, '# x\n\n### p\n\n- **状态：** active\n- **类型：** project\n- **用途：** x\n', 'utf8')
  const store = await new WorkspaceIndexStore({ statePath: join(root, '.data', 'index.json') }).init()
  await store.importMarkdown(mdPath)
  const snapshot = await store.updateProject('p', { status: 'something-new', type: 'not-a-type' })
  assert.equal(snapshot.projects[0].status, 'unknown')
  assert.equal(snapshot.projects[0].type, 'unknown')
})

test('an empty new-computer index can be imported and populated through directory discovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workspace-index-empty-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'home-project'))
  const mdPath = join(root, 'WORKSPACE-INDEX.md')
  await writeFile(mdPath, '---\ntitle: 家里电脑工作区索引\ntype: workspace-index\nlast-reviewed: 2026-12-23\nmaintainer: ""\n---\n\n# 家里电脑工作区索引\n', 'utf8')
  const store = await new WorkspaceIndexStore({ statePath: join(root, '.data', 'index.json') }).init()
  const imported = await store.importMarkdown(mdPath)
  assert.equal(imported.projects.length, 0)
  const discovered = await store.discover()
  assert.equal(discovered.added, 1)
  assert.equal(discovered.projects[0].directory, 'home-project')
  assert.equal(discovered.projects[0].type, 'unknown')
})
