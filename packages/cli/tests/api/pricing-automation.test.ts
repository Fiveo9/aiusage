import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import Database from 'better-sqlite3'
import { getBasePriceTable, getUserOverrides, setRuntimePriceTable, type StatsRecord } from '@aiusage/core'
import { initializeDatabase } from '../../src/db/index.js'
import { insertRecord } from '../../src/db/records.js'
import { createApiServer } from '../../src/api/server.js'

const originalBase = getBasePriceTable()
const originalOverrides = getUserOverrides()

function makeRecord(id: string, overrides: Partial<StatsRecord> = {}): StatsRecord {
  return {
    id,
    ts: 1_700_000_000_000,
    ingestedAt: 1000,
    updatedAt: 1000,
    lineOffset: 0,
    tool: 'codex',
    model: 'unmatched-model',
    provider: 'unknown',
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    cost: 0,
    costSource: 'unknown',
    sessionId: `session-${id}`,
    sourceFile: `/logs/${id}.jsonl`,
    device: 'desktop',
    deviceInstanceId: 'device-a',
    origin: 'local',
    ...overrides,
  }
}

function insertPrice(db: Database.Database, modelKey: string, provider: string, input: number, output: number): void {
  const now = Date.now()
  db.prepare(`
    INSERT OR REPLACE INTO model_prices (
      model_key, provider, input, output, cache_read, cache_write, currency, source, source_model_id,
      source_url, origin, status, last_synced_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, NULL, 'USD', 'litellm', ?, NULL, 'builtin', 'active', ?, ?, ?)
  `).run(modelKey, provider, input, output, modelKey, now, now, now)
}

describe('Layer 3 pricing automation API', () => {
  let db: Database.Database
  let server: http.Server
  let baseUrl: string

  beforeEach(async () => {
    db = new Database(':memory:')
    initializeDatabase(db)
    server = createApiServer(db, { currentDeviceInstanceId: 'device-a' })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    db.close()
    setRuntimePriceTable(originalBase, originalOverrides)
  })

  it('suggests free_model, family_sibling, and similar_name for unresolved local models in GET /api/pricing', async () => {
    insertPrice(db, 'gpt-6.2-astra', 'openai', 2, 10)
    insertPrice(db, 'gpt-6.1-sol', 'openai', 1.5, 8)
    insertPrice(db, 'my-custom-v2', 'custom', 1, 2)

    insertRecord(db, makeRecord('r-free', { model: 'workbuddy-ai/hy4free' }))
    insertRecord(db, makeRecord('r-sib', { model: 'gpt-6.3-astra', lineOffset: 1 }))
    insertRecord(db, makeRecord('r-sim', { model: 'my-custom-alpha-v2', lineOffset: 2 }))
    insertRecord(db, makeRecord('r-bare', { model: 'deepseek', lineOffset: 3 }))

    const res = await fetch(`${baseUrl}/api/pricing`)
    expect(res.status).toBe(200)
    const data = await res.json()

    const byModel = new Map<string, any>(data.localBindings.map((b: any) => [b.model, b]))
    expect(byModel.get('workbuddy-ai/hy4free')).toMatchObject({
      hasPrice: false,
      suggestedModelKey: null,
      suggestionReason: 'free_model',
    })
    expect(byModel.get('gpt-6.3-astra')).toMatchObject({
      hasPrice: false,
      suggestedModelKey: 'gpt-6.2-astra',
      suggestionReason: 'family_sibling',
    })
    expect(byModel.get('my-custom-alpha-v2')).toMatchObject({
      hasPrice: false,
      suggestedModelKey: 'my-custom-v2',
      suggestionReason: 'similar_name',
    })
    expect(byModel.get('deepseek')).toMatchObject({
      hasPrice: false,
      suggestedModelKey: null,
      suggestionReason: null,
    })
  })

  it('supports prefix alias rules with opt-in autoRecalc and backwards-compatible default needsRecalc', async () => {
    insertPrice(db, 'gpt-6.2-astra', 'openai', 2, 10)
    insertRecord(db, makeRecord('r1', { model: 'workbuddy-ai/m1' }))
    insertRecord(db, makeRecord('r2', { model: 'workbuddy-ai/m2', lineOffset: 1 }))
    insertRecord(db, makeRecord('r3', { model: 'other-gw/m1', lineOffset: 2 }))

    const bad = await fetch(`${baseUrl}/api/pricing/alias`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: 'workbuddy-ai/', modelKey: 'gpt-6.2-astra', matchType: 'regex' }),
    })
    expect(bad.status).toBe(400)

    const bind = await fetch(`${baseUrl}/api/pricing/alias`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        alias: 'workbuddy-ai/',
        modelKey: 'gpt-6.2-astra',
        matchType: 'prefix',
        autoRecalc: true,
      }),
    })
    expect(bind.status).toBe(200)
    expect(await bind.json()).toEqual({ ok: true, recalcUpdated: 2, needsRecalc: false })

    // 1M * 2 + 0.5M * 10 = 7
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r1')).toEqual({ cost: 7, cost_source: 'pricing' })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r2')).toEqual({ cost: 7, cost_source: 'pricing' })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r3')).toEqual({ cost: 0, cost_source: 'unknown' })

    const view = await (await fetch(`${baseUrl}/api/pricing`)).json()
    expect(view.aliasBindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ alias: 'workbuddy-ai/', modelKey: 'gpt-6.2-astra', matchType: 'prefix' }),
    ]))
    expect(view.localBindings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        model: 'workbuddy-ai/m1',
        bindingType: 'manual',
        aliasKey: 'workbuddy-ai/',
        aliasMatchType: 'prefix',
        hasPrice: true,
      }),
    ]))

    const unbind = await fetch(`${baseUrl}/api/pricing/alias?alias=${encodeURIComponent('workbuddy-ai/')}&recalc=1`, {
      method: 'DELETE',
    })
    expect(unbind.status).toBe(200)
    expect(await unbind.json()).toEqual({ ok: true, recalcUpdated: 2, needsRecalc: false })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r1')).toEqual({ cost: 0, cost_source: 'unknown' })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r2')).toEqual({ cost: 0, cost_source: 'unknown' })

    // Default without autoRecalc preserves legacy needsRecalc: true behavior
    const legacyBind = await fetch(`${baseUrl}/api/pricing/alias`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: 'other-gw/m1', modelKey: 'gpt-6.2-astra' }),
    })
    expect(legacyBind.status).toBe(200)
    expect(await legacyBind.json()).toMatchObject({ ok: true, needsRecalc: true })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r3')).toEqual({ cost: 0, cost_source: 'unknown' })
  })

  it('supports Mark Free ($0) via PUT /api/pricing with autoRecalc: true', async () => {
    insertRecord(db, makeRecord('r-free', { model: 'ox-alpha-free' }))

    const put = await fetch(`${baseUrl}/api/pricing`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'ox-alpha-free',
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        currency: 'USD',
        autoRecalc: true,
      }),
    })
    expect(put.status).toBe(200)
    expect(await put.json()).toEqual({ ok: true, recalcUpdated: 1, needsRecalc: false })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r-free')).toEqual({ cost: 0, cost_source: 'pricing' })
  })
})
