import { afterEach, describe, expect, it } from 'vitest'
import { calculateCost, compileModelPriceMatcher, getBasePriceTable, getUserOverrides, removePriceOverride, resolveModelPriceMatch, resolvePrice, resolvePriceFromTable, setPriceOverride, setRuntimePriceTable } from '../../src/pricing.js'

const base = getBasePriceTable()
const overrides = getUserOverrides()
afterEach(() => setRuntimePriceTable(base, overrides))

describe('price key boundaries', () => {
  it.each(['constructor', 'toString', '__proto__'])('does not resolve inherited object key %s as a price', model => {
    const table = { 'synthetic-model': { input: 2, output: 4 } }
    expect(resolvePriceFromTable(model, table)).toBeUndefined()
    setRuntimePriceTable(table)
    expect(calculateCost(model, { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0 })).toBe(0)
  })
  it('still accepts a real own price whose name is constructor', () => {
    const price = { input: 2, output: 4 }
    expect(resolvePriceFromTable('constructor', { constructor: price })).toBe(price)
  })
  it('strips known routed provider prefixes case-insensitively', () => {
    const price = { input: 2, output: 4 }
    expect(resolvePriceFromTable('GLINK/SYNTHETIC-MODEL-20270101', { 'synthetic-model': price })).toBe(price)
  })
  it('keeps exact aliases distinct from original prefix prices across manual override and removal', () => {
    const exact = { input: 3, output: 4 }
    const prefix = { input: 1, output: 4 }
    setRuntimePriceTable({ 'synthetic-alias': exact }, {}, { base: { 'synthetic-alias': prefix }, overrides: {} })
    expect(resolvePrice('synthetic-alias')).toBe(exact)
    expect(resolvePrice('synthetic-alias-suffix')).toBe(prefix)
    const manual = { input: 5, output: 4 }
    setPriceOverride('synthetic-alias', manual)
    expect(resolvePrice('synthetic-alias-suffix')).toBe(manual)
    removePriceOverride('synthetic-alias')
    expect(resolvePrice('synthetic-alias')).toBe(exact)
    expect(resolvePrice('synthetic-alias-suffix')).toBe(prefix)
  })
  it('enforces prefix boundaries and protects explicit free models from paid fallbacks while keeping compiled parity', () => {
    const exactTable = {
      hy4: { input: 0.4, output: 1.2 },
      'gpt-4': { input: 30, output: 60 },
      'ox-alpha': { input: 1, output: 2 },
      'deepseek-r1': { input: 0.5, output: 2 },
      'exact-free-model-free': { input: 0, output: 0 },
    }
    const prefixTable = {
      ...exactTable,
      'workbuddy-ai/': { input: 0.1, output: 0.2 },
    }
    const matcher = compileModelPriceMatcher(exactTable, prefixTable)

    for (const model of [
      'hy4free',
      'gpt-4o',
      'ox-alpha-free',
      'deepseek-r1:free',
      'workbuddy-ai/hy4free',
      'exact-free-model-free',
    ]) {
      expect(matcher(model)).toEqual(resolveModelPriceMatch(model, exactTable, prefixTable))
    }

    expect(resolveModelPriceMatch('hy4free', exactTable)).toBeUndefined()
    expect(resolveModelPriceMatch('gpt-4o', exactTable)).toBeUndefined()
    expect(resolveModelPriceMatch('ox-alpha-free', exactTable)).toBeUndefined()
    expect(resolveModelPriceMatch('deepseek-r1:free', exactTable)).toBeUndefined()
    expect(resolveModelPriceMatch('exact-free-model-free', exactTable)?.entry).toEqual({ input: 0, output: 0 })
    expect(resolveModelPriceMatch('workbuddy-ai/hy4free', exactTable, prefixTable)).toMatchObject({
      key: 'workbuddy-ai/',
      matchType: 'prefix',
      entry: { input: 0.1, output: 0.2 },
    })
  })
})
