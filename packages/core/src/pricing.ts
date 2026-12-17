import { FALLBACK_RATE, convertToUSD } from './exchange-rate.js'

export interface PriceEntry {
  input: number        // per 1M tokens (in currency unit)
  output: number       // per 1M tokens (in currency unit)
  cacheRead?: number   // per 1M tokens (in currency unit)
  cacheWrite?: number  // per 1M tokens (in currency unit)
  currency?: 'CNY' | 'USD'  // defaults to 'USD' if omitted
}

// Runtime-mutable price table. Hosts such as the CLI and site load this from
// their pricing registry database instead of relying on package-bundled data.
let basePriceTable: Record<string, PriceEntry> = {}
let userOverrides: Record<string, PriceEntry> = {}
let basePrefixPriceTable: Record<string, PriceEntry> = {}
let prefixUserOverrides: Record<string, PriceEntry> = {}
let prefixPriceTable: Record<string, PriceEntry> = {}
const resolvedPriceCache = new Map<string, PriceEntry | undefined>()

export const DEFAULT_PRICE_TABLE: Record<string, PriceEntry> = {}

export let PRICE_TABLE: Record<string, PriceEntry> = {}

export function getPriceTable(): Record<string, PriceEntry> {
  return { ...basePriceTable, ...userOverrides }
}

export function setBasePriceTable(table: Record<string, PriceEntry>): void {
  basePriceTable = { ...table }
  basePrefixPriceTable = { ...table }
  PRICE_TABLE = { ...basePriceTable, ...userOverrides }
  prefixPriceTable = { ...basePrefixPriceTable, ...prefixUserOverrides }
  resolvedPriceCache.clear()
}

export function setRuntimePriceTable(
  base: Record<string, PriceEntry>,
  overrides: Record<string, PriceEntry> = {},
  prefixTables?: { base: Record<string, PriceEntry>; overrides: Record<string, PriceEntry> },
): void {
  basePriceTable = { ...base }
  userOverrides = { ...overrides }
  basePrefixPriceTable = { ...(prefixTables?.base ?? base) }
  prefixUserOverrides = { ...(prefixTables?.overrides ?? overrides) }
  PRICE_TABLE = { ...basePriceTable, ...userOverrides }
  prefixPriceTable = { ...basePrefixPriceTable, ...prefixUserOverrides }
  resolvedPriceCache.clear()
}

export function getBasePriceTable(): Record<string, PriceEntry> {
  return { ...basePriceTable }
}

export function setPriceOverride(model: string, entry: PriceEntry): void {
  userOverrides = { ...userOverrides, [model]: entry }
  prefixUserOverrides = { ...prefixUserOverrides, [model]: entry }
  PRICE_TABLE = { ...basePriceTable, ...userOverrides }
  prefixPriceTable = { ...basePrefixPriceTable, ...prefixUserOverrides }
  resolvedPriceCache.clear()
}

export function removePriceOverride(model: string): void {
  const { [model]: _, ...rest } = userOverrides
  const { [model]: _prefix, ...prefixRest } = prefixUserOverrides
  userOverrides = rest
  prefixUserOverrides = prefixRest
  PRICE_TABLE = { ...basePriceTable, ...userOverrides }
  prefixPriceTable = { ...basePrefixPriceTable, ...prefixUserOverrides }
  resolvedPriceCache.clear()
}

export function getUserOverrides(): Record<string, PriceEntry> {
  return { ...userOverrides }
}

/**
 * Pricing aliases for model names that tools report but that no pricing source
 * lists under that exact key. LiteLLM prices Gemini 3.x Pro only under its
 * `-preview` key, and prefix matching only helps a model name that is *longer*
 * than a registry key, so `gemini-3.1-pro` and Antigravity's effort-qualified
 * `-high`/`-low` variants resolved to nothing and cost $0 (issue #69).
 * Hosts seed these as builtin aliases whenever the target price exists and
 * never override an alias a user or a pricing sync already defined. The
 * record's model name is left untouched; only price resolution follows the alias.
 */
export const CURATED_PRICE_ALIASES: ReadonlyArray<{ alias: string; modelKey: string }> = [
  { alias: 'gemini-3.1-pro', modelKey: 'gemini-3.1-pro-preview' },
  { alias: 'gemini-3.1-pro-high', modelKey: 'gemini-3.1-pro-preview' },
  { alias: 'gemini-3.1-pro-low', modelKey: 'gemini-3.1-pro-preview' },
  { alias: 'gemini-3-pro', modelKey: 'gemini-3-pro-preview' },
  { alias: 'gemini-3-pro-high', modelKey: 'gemini-3-pro-preview' },
  { alias: 'gemini-3-pro-low', modelKey: 'gemini-3-pro-preview' },
  { alias: 'gemini-3-flash', modelKey: 'gemini-3-flash-preview' },
  { alias: 'gemini-pro-orchestrator-neon', modelKey: 'gemini-4-neon' },
]

export interface CuratedPrice {
  modelKey: string
  provider: string
  price: PriceEntry
  sourceUrl: string
}

const ANTHROPIC_PRICING_URL = 'https://platform.claude.com/docs/en/about-claude/pricing'
const OPENAI_PRICING_URL = 'https://developers.openai.com/api/docs/pricing'

/**
 * Prices for models that hosts should know without waiting for a LiteLLM sync.
 * A registry synced before a model launched has no row for it, and prefix
 * matching then prices it as an older sibling: `claude-opus-5-5` resolved to
 * `claude-opus-5` and showed $5/$25 instead of $4/$20. Hosts seed these as
 * builtin prices when no row exists for the key; a later LiteLLM sync or a user
 * price takes over from there. Rates are USD per 1M tokens at the standard
 * (short-context, global) tier; `cacheWrite` is the 5-minute write rate.
 */
export const CURATED_PRICES: ReadonlyArray<CuratedPrice> = [
  {
    modelKey: 'claude-opus-5-5',
    provider: 'anthropic',
    price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, currency: 'USD' },
    sourceUrl: ANTHROPIC_PRICING_URL,
  },
  {
    modelKey: 'gpt-6-sol',
    provider: 'openai',
    price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, currency: 'USD' },
    sourceUrl: OPENAI_PRICING_URL,
  },
  {
    modelKey: 'gpt-6-luna',
    provider: 'openai',
    price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, currency: 'USD' },
    sourceUrl: OPENAI_PRICING_URL,
  },
]

const PREFIX_BOUNDARY = /[-_.:/@]/
const SNAPSHOT_DATE_SUFFIX = /(?:-20\d{6}|-20\d{2}-\d{2}-\d{2}|-\d{6}|-\d{4}|@\d{8})$/
const EFFORT_OR_ROUTING_SUFFIX = /-(?:tiered-(?:extra-low|low|medium|high|xhigh)|extra-low|xhigh|high|medium|low|max|thinking|latest)$/
const CLAUDE_VERSION_FIRST = /^claude-(\d+(?:[.-]\d+)?)-(opus|sonnet|haiku)(.*)$/
const CLAUDE_FAMILY_FIRST = /^claude-(opus|sonnet|haiku)-(\d+(?:[.-]\d+)?)(.*)$/

/**
 * Progressive `/` suffix candidates ordered from most specific (full name)
 * to least specific (final segment after the last `/`), allowing arbitrary
 * single- or multi-level relay prefixes to fall back to canonical pricing keys
 * while preserving exact matches on provider-qualified entries.
 */
function slashSuffixCandidates(model: string): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const add = (value: string) => {
    if (value && !seen.has(value)) {
      seen.add(value)
      candidates.push(value)
    }
  }
  add(model)
  let slash = model.indexOf('/')
  while (slash >= 0) {
    add(model.slice(slash + 1))
    slash = model.indexOf('/', slash + 1)
  }
  return candidates
}

/** Explicit free variants (`*-free`, `*:free`) must not silently fall back to paid models. */
function isExplicitFreeModel(model: string): boolean {
  const slash = model.lastIndexOf('/')
  const tail = (slash >= 0 ? model.slice(slash + 1) : model).toLowerCase()
  return /(?:^|[-_.:])free$/.test(tail)
}

function dotHyphenVariants(value: string): string[] {
  const variants = [value]
  const dotted = value.replace(/(\d)-(\d)/g, '$1.$2')
  if (dotted !== value) variants.push(dotted)
  const hyphened = value.replace(/(\d)\.(\d)/g, '$1-$2')
  if (hyphened !== value) variants.push(hyphened)
  return variants
}

function stripDateOrQualifierOnce(value: string): string {
  const withoutDate = value.replace(SNAPSHOT_DATE_SUFFIX, '')
  if (withoutDate !== value) return withoutDate
  return value.replace(EFFORT_OR_ROUTING_SUFFIX, '')
}

function claudeOrderVariants(value: string): string[] {
  const out: string[] = []
  const vFirst = CLAUDE_VERSION_FIRST.exec(value)
  if (vFirst) out.push(`claude-${vFirst[2]}-${vFirst[1]}${vFirst[3]}`)
  const fFirst = CLAUDE_FAMILY_FIRST.exec(value)
  if (fFirst) out.push(`claude-${fFirst[2]}-${fFirst[1]}${fFirst[3]}`)
  return out
}

/**
 * Safe normalized exact candidates (Tier 2) generated when Tier 1 misses:
 * strips snapshot dates / effort qualifiers, normalizes version dot vs hyphen,
 * swaps Claude version/family order, and toggles `-preview`.
 */
function normalizedExactCandidates(tier1Candidates: string[]): string[] {
  const tier1Lower = new Set(tier1Candidates.map((candidate) => candidate.toLowerCase()))
  const normalized: string[] = []
  const seen = new Set<string>(tier1Lower)
  const add = (value: string) => {
    if (value && !seen.has(value)) {
      seen.add(value)
      normalized.push(value)
    }
  }

  const baseForms: string[] = []
  const baseSeen = new Set<string>()
  const pushBase = (value: string) => {
    if (value && !baseSeen.has(value)) {
      baseSeen.add(value)
      baseForms.push(value)
    }
  }

  for (const candidate of tier1Candidates) {
    let current = candidate.toLowerCase()
    pushBase(current)
    for (let pass = 0; pass < 2; pass++) {
      const stripped = stripDateOrQualifierOnce(current)
      if (!stripped || stripped === current) break
      pushBase(stripped)
      current = stripped
    }
  }

  const expanded: string[] = []
  for (const form of baseForms) {
    for (const v of dotHyphenVariants(form)) {
      expanded.push(v)
      add(v)
    }
    for (const claudeAlt of claudeOrderVariants(form)) {
      for (const v of dotHyphenVariants(claudeAlt)) {
        expanded.push(v)
        add(v)
      }
    }
  }

  for (const form of expanded) {
    if (form.endsWith('-preview')) {
      add(form.slice(0, -'-preview'.length))
    } else {
      add(`${form}-preview`)
    }
  }

  return normalized
}

function prefixSearchCandidates(tier1Candidates: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const candidate of tier1Candidates) {
    for (const variant of dotHyphenVariants(candidate.toLowerCase())) {
      if (variant && !seen.has(variant)) {
        seen.add(variant)
        out.push(variant)
      }
    }
  }
  return out
}

function isPrefixBoundary(keyLower: string, candidateLower: string): boolean {
  if (!keyLower) return false
  if (candidateLower.length === keyLower.length) return true
  return PREFIX_BOUNDARY.test(keyLower[keyLower.length - 1])
    || PREFIX_BOUNDARY.test(candidateLower[keyLower.length])
}

/**
 * Resolve price for a model: exact match first (across progressive `/` suffixes),
 * then safe normalized variants, then boundary-safe longest prefix match.
 * e.g. 'claude-haiku-4-5-20251001' matches 'claude-haiku-4-5'
 *      'la-magpie/zzzcoding-2/gpt-6-astra' matches 'gpt-6-astra'
 *      'ds-aidock/deepseek-v4-1-flash-261017' matches 'deepseek-v4.1-flash'
 */
export function resolvePrice(model: string): PriceEntry | undefined {
  if (resolvedPriceCache.has(model)) return resolvedPriceCache.get(model)
  const price = resolvePriceFromTable(model, PRICE_TABLE, prefixPriceTable)
  resolvedPriceCache.set(model, price)
  return price
}

export { resolvePriceFromTable }

/** Shared key selection for price values and registry/UI metadata. */
export function resolveModelPriceMatch<T>(
  model: string,
  exactTable: Readonly<Record<string, T>>,
  prefixTable: Readonly<Record<string, T>> = exactTable,
): { key: string; entry: T; matchType: 'exact' | 'prefix' } | undefined {
  // Compatibility calls accept mutable tables/getters. Only the chosen value
  // is read, and no object-identity cache changes their existing semantics.
  const candidates = slashSuffixCandidates(model)
  for (const key of candidates) if (Object.hasOwn(exactTable, key)) return { key, entry: exactTable[key], matchType: 'exact' }
  const exactKeys = Object.keys(exactTable).sort()
  const folded = new Map<string, string>()
  for (const key of exactKeys) {
    const lower = key.toLowerCase()
    if (!folded.has(lower)) folded.set(lower, key)
  }
  for (const candidate of candidates) {
    const key = folded.get(candidate.toLowerCase())
    if (key !== undefined) return { key, entry: exactTable[key], matchType: 'exact' }
  }
  if (isExplicitFreeModel(model)) return undefined
  for (const candidate of normalizedExactCandidates(candidates)) {
    const key = folded.get(candidate)
    if (key !== undefined) return { key, entry: exactTable[key], matchType: 'exact' }
  }
  const prefixCandidates = prefixSearchCandidates(candidates)
  let best: string | undefined
  for (const key of Object.keys(prefixTable).sort()) {
    const keyLower = key.toLowerCase()
    if (prefixCandidates.some((candidate) => candidate.startsWith(keyLower) && isPrefixBoundary(keyLower, candidate))
      && (best === undefined || key.length > best.length)) best = key
  }
  return best === undefined ? undefined : { key: best, entry: prefixTable[best], matchType: 'prefix' }
}

export type ModelPriceMatcher<T> = (model: string) => { key: string; entry: T; matchType: 'exact' | 'prefix' } | undefined

/** Compile one request's immutable snapshot. Prefix lookup is O(model length), not O(price count). */
export function compileModelPriceMatcher<T>(
  exactTable: Readonly<Record<string, T>>,
  prefixTable: Readonly<Record<string, T>> = exactTable,
): ModelPriceMatcher<T> {
  const exactKeys = Object.keys(exactTable).sort()
  const exact = new Map(Object.getOwnPropertyNames(exactTable).map(key => [key, exactTable[key]]))
  const folded = new Map<string, string>()
  for (const key of exactKeys) if (!folded.has(key.toLowerCase())) folded.set(key.toLowerCase(), key)
  interface Node { children: Map<string, Node>; match?: { key: string; lower: string; entry: T } }
  const root: Node = { children: new Map() }
  const prefixKeys = prefixTable === exactTable ? exactKeys : Object.keys(prefixTable).sort()
  for (const key of prefixKeys) {
    let node = root
    const lower = key.toLowerCase()
    for (const character of lower) {
      let child = node.children.get(character)
      if (!child) { child = { children: new Map() }; node.children.set(character, child) }
      node = child
    }
    if (!node.match || key.length > node.match.key.length) node.match = { key, lower, entry: prefixTable[key] }
  }
  return (model) => {
    const candidates = slashSuffixCandidates(model)
    for (const key of candidates) if (exact.has(key)) return { key, entry: exact.get(key)!, matchType: 'exact' }
    for (const candidate of candidates) {
      const key = folded.get(candidate.toLowerCase())
      if (key !== undefined) return { key, entry: exact.get(key)!, matchType: 'exact' }
    }
    if (isExplicitFreeModel(model)) return undefined
    for (const candidate of normalizedExactCandidates(candidates)) {
      const key = folded.get(candidate)
      if (key !== undefined) return { key, entry: exact.get(key)!, matchType: 'exact' }
    }
    let best: { key: string; entry: T } | undefined
    const choose = (match: Node['match']) => {
      if (match && (!best || match.key.length > best.key.length || (match.key.length === best.key.length && match.key < best.key))) best = match
    }
    for (const candidate of prefixSearchCandidates(candidates)) {
      let node: Node | undefined = root
      if (node.match && isPrefixBoundary(node.match.lower, candidate)) choose(node.match)
      for (const character of candidate) {
        node = node.children.get(character)
        if (!node) break
        if (node.match && isPrefixBoundary(node.match.lower, candidate)) choose(node.match)
      }
    }
    return best ? { key: best.key, entry: best.entry, matchType: 'prefix' } : undefined
  }
}

function resolvePriceFromTable(
  model: string,
  table: Record<string, PriceEntry>,
  prefixTable: Record<string, PriceEntry> = table,
): PriceEntry | undefined {
  return resolveModelPriceMatch(model, table, prefixTable)?.entry
}

function calculateCostWithResolver(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    thinkingTokens: number
  },
  exchangeRate: number | undefined,
  resolver: (model: string) => PriceEntry | undefined
): number {
  const price = resolver(model)
  if (!price) return 0

  const inputCost = (tokens.inputTokens / 1_000_000) * price.input
  const outputCost = (tokens.outputTokens / 1_000_000) * price.output
  const cacheReadCost = (tokens.cacheReadTokens / 1_000_000) * (price.cacheRead ?? 0)
  const cacheWriteCost = (tokens.cacheWriteTokens / 1_000_000) * (price.cacheWrite ?? 0)
  const thinkingCost = (tokens.thinkingTokens / 1_000_000) * price.output

  const rawCost = inputCost + outputCost + cacheReadCost + cacheWriteCost + thinkingCost

  if (price.currency === 'CNY') {
    return convertToUSD(rawCost, exchangeRate ?? FALLBACK_RATE)
  }
  return rawCost
}

export function calculateCost(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    thinkingTokens: number
  },
  exchangeRate?: number
): number {
  return calculateCostWithResolver(model, tokens, exchangeRate, resolvePrice)
}

export function calculateCostForPrice(
  price: PriceEntry,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    thinkingTokens: number
  },
  exchangeRate?: number
): number {
  const inputCost = (tokens.inputTokens / 1_000_000) * price.input
  const outputCost = (tokens.outputTokens / 1_000_000) * price.output
  const cacheReadCost = (tokens.cacheReadTokens / 1_000_000) * (price.cacheRead ?? 0)
  const cacheWriteCost = (tokens.cacheWriteTokens / 1_000_000) * (price.cacheWrite ?? 0)
  const thinkingCost = (tokens.thinkingTokens / 1_000_000) * price.output
  const rawCost = inputCost + outputCost + cacheReadCost + cacheWriteCost + thinkingCost
  return price.currency === 'CNY' ? convertToUSD(rawCost, exchangeRate ?? FALLBACK_RATE) : rawCost
}
