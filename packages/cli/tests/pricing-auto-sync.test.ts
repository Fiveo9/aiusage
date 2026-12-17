import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import Database from 'better-sqlite3'
import { getBasePriceTable, getUserOverrides, setRuntimePriceTable, type StatsRecord } from '@aiusage/core'
import type { Config } from '../src/config.js'

const state = vi.hoisted(() => ({ config: {} as Config }))
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>()
  return {
    ...actual,
    loadConfig: vi.fn(() => structuredClone(state.config)),
    saveConfig: vi.fn((config: Config) => {
      state.config = structuredClone(config)
    }),
    updateConfig: vi.fn((update: (config: Config) => unknown) => {
      const config = structuredClone(state.config)
      update(config)
      state.config = config
      return config
    }),
    buildConsentConfig: vi.fn(() => null),
  }
})

import { initializeDatabase } from '../src/db/index.js'
import { insertRecord } from '../src/db/records.js'
import { insertSyncedRecord } from '../src/db/synced-records.js'
import { mapStatsRecordToSyncRecord } from '../src/sync/mapper.js'
import { recalcPricing, recalcUnknownCosts } from '../src/commands/recalc.js'
import {
  LITELLM_PRICING_MIRROR_URL,
  createAutoPricingSync,
  fetchLitellmPricingWithFallback,
  getLastPricingSyncedAt,
  hasSyncedLitellmPrices,
} from '../src/pricing-registry.js'
import { RuntimeSettingsController } from '../src/runtime/settings-controller.js'
import { createApiServer } from '../src/api/server.js'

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
    model: 'gpt-6-astra',
    provider: 'openai',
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

function insertPrice(db: Database.Database, modelKey: string, input: number, output: number, source = 'litellm', lastSyncedAt: number | null = Date.now()): void {
  const now = Date.now()
  db.prepare(`
    INSERT OR REPLACE INTO model_prices (
      model_key, provider, input, output, cache_read, cache_write, currency, source, source_model_id,
      source_url, origin, status, last_synced_at, created_at, updated_at
    ) VALUES (?, 'openai', ?, ?, NULL, NULL, 'USD', ?, ?, NULL, 'builtin', 'active', ?, ?, ?)
  `).run(modelKey, input, output, source, modelKey, lastSyncedAt, now, now)
}

describe('Layer 2 pricing automation', () => {
  let db: Database.Database

  beforeEach(() => {
    state.config = {}
    db = new Database(':memory:')
    initializeDatabase(db)
  })

  afterEach(() => {
    db.close()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.restoreAllMocks()
    setRuntimePriceTable(originalBase, originalOverrides)
  })

  it('recalcUnknownCosts updates only unknown rows and mirrors synced records while leaving priced/log rows untouched', async () => {
    insertPrice(db, 'gpt-6-astra', 2, 10)
    insertRecord(db, makeRecord('unk-local', { model: 'gpt-6-astra', cost: 0, costSource: 'unknown' }))
    insertRecord(db, makeRecord('priced-stale', { model: 'gpt-6-astra', cost: 99, costSource: 'pricing' }))
    insertRecord(db, makeRecord('logged-row', { model: 'gpt-6-astra', cost: 42, costSource: 'log' }))

    const syncedRec = makeRecord('unk-synced', {
      model: 'gpt-6-astra',
      cost: 0,
      costSource: 'unknown',
      deviceInstanceId: 'device-b',
      origin: 'synced',
    })
    insertRecord(db, syncedRec)
    insertSyncedRecord(db, mapStatsRecordToSyncRecord(syncedRec))

    const result = await recalcUnknownCosts(db, { currentDeviceInstanceId: 'device-a' })
    expect(result).toEqual({ updatedCount: 2, skippedCount: 0, syncedUpdatedCount: 1 })

    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('unk-local')).toEqual({ cost: 7, cost_source: 'pricing' })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('priced-stale')).toEqual({ cost: 99, cost_source: 'pricing' })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('logged-row')).toEqual({ cost: 42, cost_source: 'log' })
    expect(db.prepare('SELECT cost, cost_source FROM synced_records WHERE id = ?').get('unk-synced')).toEqual({ cost: 7, cost_source: 'pricing' })
  })

  it('recalcPricing({ models }) updates only the targeted models and short-circuits empty model lists', async () => {
    insertPrice(db, 'm1', 1, 2)
    insertPrice(db, 'm2', 3, 6)
    insertRecord(db, makeRecord('r1', { model: 'm1', cost: 0, costSource: 'unknown' }))
    insertRecord(db, makeRecord('r2', { model: 'm2', cost: 0, costSource: 'unknown' }))

    expect(await recalcPricing(db, { models: [] })).toEqual({ updatedCount: 0, skippedCount: 0, syncedUpdatedCount: 0 })
    const result = await recalcPricing(db, { models: ['m1'] })
    expect(result).toEqual({ updatedCount: 1, skippedCount: 0, syncedUpdatedCount: 0 })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r1')).toEqual({ cost: 2, cost_source: 'pricing' })
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r2')).toEqual({ cost: 0, cost_source: 'unknown' })
  })

  it('fetchLitellmPricingWithFallback falls back to jsDelivr mirror on primary failure and respects AIUSAGE_PRICING_URL', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === LITELLM_PRICING_MIRROR_URL) {
        return new Response(JSON.stringify({ 'm-mirror': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } }), { status: 200 })
      }
      return new Response('unavailable', { status: 503 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const mirrored = await fetchLitellmPricingWithFallback()
    expect(mirrored['m-mirror']).toBeDefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][0]).toBe(LITELLM_PRICING_MIRROR_URL)

    fetchMock.mockClear()
    vi.stubEnv('AIUSAGE_PRICING_URL', 'https://custom.example/prices.json')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ 'm-custom': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } }), { status: 200 }))
    const custom = await fetchLitellmPricingWithFallback()
    expect(custom['m-custom']).toBeDefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://custom.example/prices.json')
  })

  it('createAutoPricingSync syncs stale registries, reprices unknown records, skips fresh/disabled, and enforces failure cooldown', async () => {
    let clock = Date.now()
    insertRecord(db, makeRecord('r-unk', { model: 'relay/auto-model', cost: 0, costSource: 'unknown' }))
    const fetchPricing = vi.fn(async () => ({
      'auto-model': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 4e-6 },
    }))
    const runner = createAutoPricingSync({
      db,
      loadConfig: () => state.config,
      now: () => clock,
      cooldownMs: 60_000,
      fetchPricing,
      recalcUnknown: recalcUnknownCosts,
    })

    // 1. Disabled via pricingSyncInterval = 0
    state.config = { pricingSyncInterval: 0 }
    expect(await runner.syncIfStale()).toEqual({ synced: false, reason: 'disabled' })
    expect(fetchPricing).not.toHaveBeenCalled()

    // 2. Empty registry -> auto syncs and reprices unknown record
    state.config = {}
    const first = await runner.syncIfStale()
    expect(first).toMatchObject({ synced: true, summary: { added: 1 }, recalc: { updatedCount: 1 } })
    expect(hasSyncedLitellmPrices(db)).toBe(true)
    expect(getLastPricingSyncedAt(db)).not.toBeNull()
    expect(db.prepare('SELECT cost, cost_source FROM records WHERE id = ?').get('r-unk')).toEqual({ cost: 4, cost_source: 'pricing' })

    // 3. Immediately fresh -> skips
    expect(await runner.syncIfStale()).toEqual({ synced: false, reason: 'fresh' })
    expect(fetchPricing).toHaveBeenCalledTimes(1)

    // 4. Advance past 24h -> becomes stale, simulate fetch failure and verify cooldown
    clock += 25 * 60 * 60 * 1000
    fetchPricing.mockRejectedValueOnce(new Error('network down'))
    const failed = await runner.syncIfStale()
    expect(failed).toEqual({ synced: false, reason: 'error', error: 'network down' })

    clock += 30_000
    expect(await runner.syncIfStale()).toEqual({ synced: false, reason: 'cooldown' })
    expect(fetchPricing).toHaveBeenCalledTimes(2)

    clock += 40_000
    const recovered = await runner.syncIfStale()
    expect(recovered.synced).toBe(true)
    expect(fetchPricing).toHaveBeenCalledTimes(3)
  })

  it('RuntimeSettingsController schedules and disables runPricingSync based on pricingSyncInterval', async () => {
    vi.useFakeTimers()
    let config: Config = { pricingSyncInterval: 120_000 }
    const runPricingSync = vi.fn(async () => {})
    const controller = new RuntimeSettingsController({
      db: {} as any,
      loadConfig: () => config,
      runParse: vi.fn(async () => {}),
      runCleanup: vi.fn(),
      runPricingSync,
    })

    controller.start()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(runPricingSync).toHaveBeenCalledTimes(1)

    config = { pricingSyncInterval: 0 }
    controller.reload()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(runPricingSync).toHaveBeenCalledTimes(1)

    controller.stop()
  })

  it('GET and PUT /api/config persist pricingSyncInterval (0, custom ms, null) and validate bounds', async () => {
    const server = createApiServer(db)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    try {
      const initial = await (await fetch(`${baseUrl}/api/config`)).json()
      expect(initial.pricingSyncInterval).toBeNull()

      const setCustom = await fetch(`${baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pricingSyncInterval: 43_200_000 }),
      })
      expect(setCustom.status).toBe(200)
      expect((await (await fetch(`${baseUrl}/api/config`)).json()).pricingSyncInterval).toBe(43_200_000)

      const disable = await fetch(`${baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pricingSyncInterval: 0 }),
      })
      expect(disable.status).toBe(200)
      expect((await (await fetch(`${baseUrl}/api/config`)).json()).pricingSyncInterval).toBe(0)

      const resetDefault = await fetch(`${baseUrl}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pricingSyncInterval: null }),
      })
      expect(resetDefault.status).toBe(200)
      expect((await (await fetch(`${baseUrl}/api/config`)).json()).pricingSyncInterval).toBeNull()

      for (const bad of [-1, 1000, 'abc']) {
        const res = await fetch(`${baseUrl}/api/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pricingSyncInterval: bad }),
        })
        expect(res.status).toBe(400)
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
