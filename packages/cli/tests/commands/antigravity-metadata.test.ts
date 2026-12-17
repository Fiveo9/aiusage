import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StatsRecord } from '@aiusage/core'
import { runMigrations } from '../../src/db/migrations/index.js'
import { getRecordById, insertRecord } from '../../src/db/records.js'
import { getSessionTitle } from '../../src/db/session-titles.js'
import { backfillSessionTitles } from '../../src/commands/session-titles.js'
import { backfillCwd } from '../../src/commands/parse.js'
import {
  antigravityRootDir,
  parsePbtxtTitle,
  parseWorkspaceUrisToCwd,
  readAntigravitySummaryDb,
  resolveAntigravityCwds,
  resolveAntigravityTitles,
} from '../../src/commands/antigravity-metadata.js'

vi.mock('../../src/config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/config.js')>(),
  loadConfig: () => null,
}))
vi.mock('../../src/auth.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/auth.js')>(),
  getDashboardPassword: () => undefined,
}))

let db: Database.Database
let fixtureDir: string

beforeEach(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'aiusage-ag-meta-'))
  db = new Database(':memory:')
  runMigrations(db)
})

afterEach(() => {
  db.close()
  rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

function agRecord(overrides: Partial<StatsRecord> = {}): StatsRecord {
  return {
    id: 'ag-r1',
    ts: 1700000000000,
    ingestedAt: 10,
    updatedAt: 10,
    lineOffset: 0,
    tool: 'antigravity',
    model: 'gemini-3.8-flash',
    provider: 'google',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    cost: 0.01,
    costSource: 'pricing',
    sessionId: 'conv-main',
    sourceFile: join(fixtureDir, 'antigravity', 'conversations', 'conv-main.db'),
    device: 'desktop',
    deviceInstanceId: 'device-a',
    origin: 'local',
    ...overrides,
  }
}

function createSummaryDb(rootName: string, rows: Array<{
  conversation_id: string
  title?: string
  preview?: string
  parent_conversation_id?: string
  agent_name?: string
  workspace_uris?: string
}>): string {
  const root = join(fixtureDir, rootName)
  mkdirSync(join(root, 'conversations'), { recursive: true })
  const dbPath = join(root, 'conversation_summaries.db')
  const sumDb = new Database(dbPath)
  try {
    sumDb.pragma('journal_mode = WAL')
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT ''
      )
    `)
    const insert = sumDb.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, parent_conversation_id, agent_name, workspace_uris
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)
    for (const row of rows) {
      insert.run(
        row.conversation_id,
        row.title ?? '',
        row.preview ?? '',
        row.parent_conversation_id ?? '',
        row.agent_name ?? '',
        row.workspace_uris ?? '',
      )
    }
    sumDb.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    sumDb.close()
  }
  return dbPath
}

function writeAnnotation(rootName: string, sessionId: string, body: string): string {
  const annDir = join(fixtureDir, rootName, 'annotations')
  mkdirSync(annDir, { recursive: true })
  const annPath = join(annDir, `${sessionId}.pbtxt`)
  writeFileSync(annPath, body, 'utf8')
  return annPath
}

describe('antigravity metadata helpers', () => {
  it('derives the Antigravity root from conversations/*.db and root paths', () => {
    expect(antigravityRootDir('/home/u/.gemini/antigravity/conversations/abc.db')).toBe('/home/u/.gemini/antigravity')
    expect(antigravityRootDir('C:\\Users\\u\\.gemini\\antigravity-cli\\conversations\\abc.db')).toBe('C:\\Users\\u\\.gemini\\antigravity-cli')
    expect(antigravityRootDir('/custom/dir/legacy.jsonl')).toBe('/custom/dir')
  })

  it('parses pbtxt top-level titles with UTF-8, escapes, octal bytes, adjacent strings, and ignores comments/nested blocks', () => {
    expect(parsePbtxtTitle('title:"更新 JCloud Magpie 版本"  archived:true')).toBe('更新 JCloud Magpie 版本')
    expect(parsePbtxtTitle('# title:"commented out"\nmeta { title: "nested title" }\ntitle: "Real \\"Title\\" \\\\ Path"')).toBe('Real "Title" \\ Path')
    // Octal UTF-8 for "中文"
    expect(parsePbtxtTitle('title: "\\344\\270\\255\\346\\226\\207"')).toBe('中文')
    expect(parsePbtxtTitle("title: 'Part 1 ' 'Part 2'")).toBe('Part 1 Part 2')
    expect(parsePbtxtTitle('last_user_view_time:{seconds:1797063798}\nplan_execute:true')).toBeUndefined()
  })

  it('converts workspace_uris to normalized cwd paths and skips bare home dirs when project paths exist', () => {
    expect(parseWorkspaceUrisToCwd('["file:///c%3A/Repositories/aiusage"]')).toBe('C:\\Repositories\\aiusage')
    expect(parseWorkspaceUrisToCwd('["file:///d%3A/00_Server%20management"]')).toBe('D:\\00_Server management')
    expect(parseWorkspaceUrisToCwd('["file:///Users/alice/app/"]')).toBe('/Users/alice/app')
    expect(parseWorkspaceUrisToCwd('["file:///C:/Users/Administrator","file:///C:/Repositories/NoteBoard"]')).toBe('C:\\Repositories\\NoteBoard')
    expect(parseWorkspaceUrisToCwd('["file:///Users/alice"]')).toBe('/Users/alice')
    expect(parseWorkspaceUrisToCwd('')).toBeUndefined()
    expect(parseWorkspaceUrisToCwd('[]')).toBeUndefined()
  })

  it('protects against circular parent chains in title and cwd resolution', () => {
    const summaries = {
      a: { parentId: 'b', agentName: 'research' },
      b: { parentId: 'a', agentName: 'browser' },
    }
    expect(resolveAntigravityTitles(summaries)).toEqual({})
    expect(resolveAntigravityCwds(summaries)).toEqual({})
  })
})

describe('antigravity session titles and cwd backfill', () => {
  it('backfills explicit titles from conversation_summaries.db without falling back to preview prompts', async () => {
    createSummaryDb('antigravity', [
      { conversation_id: 'conv-main', title: '架构梳理', preview: '原始提示词' },
      { conversation_id: 'conv-prompt-only', title: '', preview: '千万别把这个提示词当标题' },
    ])
    insertRecord(db, agRecord({ id: 'r-main', sessionId: 'conv-main', syncedAt: 100 }))
    insertRecord(db, agRecord({
      id: 'r-prompt-only',
      sessionId: 'conv-prompt-only',
      sourceFile: join(fixtureDir, 'antigravity', 'conversations', 'conv-prompt-only.db'),
    }))

    expect(await backfillSessionTitles(db, 'device-a')).toBe(1)
    expect(getRecordById(db, 'r-main')).toMatchObject({ sessionTitle: '架构梳理' })
    expect(getRecordById(db, 'r-main')!.updatedAt).toBeGreaterThan(100)
    expect(getSessionTitle(db, 'conv-main', 'device-a', 'antigravity')).toBe('架构梳理')
    expect(getRecordById(db, 'r-prompt-only')?.sessionTitle).toBeUndefined()
  })

  it('prefers annotations/*.pbtxt over conversation_summaries.db and works even without summaries db', async () => {
    createSummaryDb('antigravity', [
      { conversation_id: 'conv-main', title: '旧摘要标题' },
    ])
    writeAnnotation('antigravity', 'conv-main', 'title:"手动重命名标题"\narchived:false')
    writeAnnotation('antigravity-only-ann', 'conv-ann', 'title:"仅注解文件标题"')

    insertRecord(db, agRecord({ id: 'r-main', sessionId: 'conv-main' }))
    insertRecord(db, agRecord({
      id: 'r-ann',
      sessionId: 'conv-ann',
      sourceFile: join(fixtureDir, 'antigravity-only-ann', 'conversations', 'conv-ann.db'),
    }))

    expect(await backfillSessionTitles(db, 'device-a')).toBe(2)
    expect(getRecordById(db, 'r-main')?.sessionTitle).toBe('手动重命名标题')
    expect(getRecordById(db, 'r-ann')?.sessionTitle).toBe('仅注解文件标题')
  })

  it('inherits parent title with agent_name or default subagent tag, honoring parent pbtxt rename', async () => {
    createSummaryDb('antigravity', [
      { conversation_id: 'parent-1', title: '主会话原标题' },
      { conversation_id: 'child-research', title: '', parent_conversation_id: 'parent-1', agent_name: 'research' },
      { conversation_id: 'child-nested', title: '', parent_conversation_id: 'child-research', agent_name: '' },
    ])
    writeAnnotation('antigravity', 'parent-1', 'title:"主会话重命名"')

    insertRecord(db, agRecord({
      id: 'r-sub-1',
      sessionId: 'child-research',
      sourceFile: join(fixtureDir, 'antigravity', 'conversations', 'child-research.db'),
    }))
    insertRecord(db, agRecord({
      id: 'r-sub-2',
      sessionId: 'child-nested',
      sourceFile: join(fixtureDir, 'antigravity', 'conversations', 'child-nested.db'),
    }))

    expect(await backfillSessionTitles(db, 'device-a')).toBe(2)
    expect(getRecordById(db, 'r-sub-1')?.sessionTitle).toBe('主会话重命名 (research)')
    expect(getRecordById(db, 'r-sub-2')?.sessionTitle).toBe('主会话重命名 (subagent)')
  })

  it('detects uncheckpointed WAL updates in conversation_summaries.db', async () => {
    const sumPath = createSummaryDb('antigravity', [
      { conversation_id: 'conv-main', title: '初始标题' },
    ])
    insertRecord(db, agRecord({ id: 'r-main', sessionId: 'conv-main' }))

    expect(await backfillSessionTitles(db, 'device-a')).toBe(1)
    expect(getRecordById(db, 'r-main')?.sessionTitle).toBe('初始标题')
    expect(await backfillSessionTitles(db, 'device-a')).toBe(0)

    const liveDb = new Database(sumPath)
    try {
      liveDb.pragma('wal_checkpoint(TRUNCATE)')
      liveDb.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('WAL新标题', 'conv-main')
      expect(await backfillSessionTitles(db, 'device-a')).toBe(1)
      expect(getRecordById(db, 'r-main')?.sessionTitle).toBe('WAL新标题')
    } finally {
      liveDb.close()
    }
  })

  it('ignores older summary schemas missing optional columns gracefully', () => {
    const root = join(fixtureDir, 'legacy-ag')
    mkdirSync(root, { recursive: true })
    const legacyDbPath = join(root, 'conversation_summaries.db')
    const legacy = new Database(legacyDbPath)
    legacy.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)')
    legacy.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('c1', '旧结构标题')
    legacy.close()

    expect(readAntigravitySummaryDb(legacyDbPath)).toEqual({
      c1: { title: '旧结构标题', parentId: undefined, agentName: undefined, cwd: undefined },
    })
  })

  it('backfills Antigravity cwd (including subagent inheritance), bumps updated_at, and preserves synced/existing cwds', () => {
    createSummaryDb('antigravity', [
      {
        conversation_id: 'conv-main',
        title: '项目开发',
        workspace_uris: '["file:///C:/Users/Administrator","file:///c%3A/Repositories/aiusage"]',
      },
      {
        conversation_id: 'conv-sub',
        title: '',
        parent_conversation_id: 'conv-main',
        agent_name: 'research',
        workspace_uris: '',
      },
    ])

    insertRecord(db, agRecord({
      id: 'r-local-main',
      sessionId: 'conv-main',
      syncedAt: 500,
    }))
    insertRecord(db, agRecord({
      id: 'r-local-sub',
      sessionId: 'conv-sub',
      sourceFile: join(fixtureDir, 'antigravity', 'conversations', 'conv-sub.db'),
      syncedAt: 500,
    }))
    insertRecord(db, agRecord({
      id: 'r-already-set',
      sessionId: 'conv-main',
      cwd: 'D:\\KeepExisting',
      syncedAt: 500,
    }))
    insertRecord(db, agRecord({
      id: 'r-remote-synced',
      sessionId: 'conv-main',
      origin: 'synced',
      deviceInstanceId: 'remote-device',
    }))

    backfillCwd(db, 'antigravity')

    expect(getRecordById(db, 'r-local-main')).toMatchObject({ cwd: 'C:\\Repositories\\aiusage' })
    expect(getRecordById(db, 'r-local-main')!.updatedAt).toBeGreaterThan(500)
    expect(getRecordById(db, 'r-local-sub')).toMatchObject({ cwd: 'C:\\Repositories\\aiusage' })
    expect(getRecordById(db, 'r-already-set')).toMatchObject({ cwd: 'D:\\KeepExisting', updatedAt: 10 })
    expect(getRecordById(db, 'r-remote-synced')?.cwd).toBeUndefined()
  })
})
