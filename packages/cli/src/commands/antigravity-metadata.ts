import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { normalizeSessionTitle, type Titles } from './session-titles.js'

export interface AntigravitySummaryEntry {
  title?: string
  parentId?: string
  agentName?: string
  cwd?: string
}

const MAX_PARENT_DEPTH = 8

/** Derive the Antigravity data root from a conversation DB or legacy file path. */
export function antigravityRootDir(sourceFile: string): string {
  const dir = dirname(sourceFile)
  return basename(dir).toLowerCase() === 'conversations' ? dirname(dir) : dir
}

const SIMPLE_PBTXT_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '\\': 0x5c,
  '"': 0x22,
  "'": 0x27,
  '?': 0x3f,
}

function decodePbtxtStringBytes(content: string, start: number): { bytes: number[]; nextPos: number } {
  const quote = content[start]
  let pos = start + 1
  const bytes: number[] = []
  while (pos < content.length) {
    const ch = content[pos]
    if (ch === quote) return { bytes, nextPos: pos + 1 }
    if (ch === '\\') {
      pos++
      if (pos >= content.length) break
      const esc = content[pos]
      if (esc >= '0' && esc <= '7') {
        let oct = esc
        pos++
        for (let i = 0; i < 2 && pos < content.length && content[pos] >= '0' && content[pos] <= '7'; i++) {
          oct += content[pos++]
        }
        bytes.push(parseInt(oct, 8) & 0xff)
        continue
      }
      if (esc === 'x' || esc === 'X') {
        pos++
        const hex = content.slice(pos, pos + 2).match(/^[0-9a-fA-F]{1,2}/)?.[0]
        if (hex) {
          pos += hex.length
          bytes.push(parseInt(hex, 16) & 0xff)
        }
        continue
      }
      if (esc === 'u' || esc === 'U') {
        const digits = esc === 'u' ? 4 : 8
        pos++
        const hex = content.slice(pos, pos + digits)
        if (/^[0-9a-fA-F]+$/.test(hex) && hex.length === digits) {
          pos += digits
          let cp = parseInt(hex, 16)
          if (esc === 'u' && cp >= 0xd800 && cp <= 0xdbff && content.slice(pos, pos + 2) === '\\u') {
            const lowHex = content.slice(pos + 2, pos + 6)
            if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
              const low = parseInt(lowHex, 16)
              if (low >= 0xdc00 && low <= 0xdfff) {
                pos += 6
                cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00)
              }
            }
          }
          if (cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
            bytes.push(...Buffer.from(String.fromCodePoint(cp), 'utf8'))
          }
          continue
        }
        bytes.push(...Buffer.from(esc, 'utf8'))
        continue
      }
      if (Object.hasOwn(SIMPLE_PBTXT_ESCAPES, esc)) {
        bytes.push(SIMPLE_PBTXT_ESCAPES[esc])
      } else {
        bytes.push(...Buffer.from(esc, 'utf8'))
      }
      pos++
      continue
    }
    const cp = content.codePointAt(pos)!
    const str = String.fromCodePoint(cp)
    bytes.push(...Buffer.from(str, 'utf8'))
    pos += str.length
  }
  return { bytes, nextPos: pos }
}

function skipPbtxtTrivia(content: string, pos: number): number {
  while (pos < content.length) {
    const ch = content[pos]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      pos++
    } else if (ch === '#') {
      const nl = content.indexOf('\n', pos + 1)
      pos = nl === -1 ? content.length : nl + 1
    } else {
      break
    }
  }
  return pos
}

/** Extract the top-level `title` field from an Antigravity `.pbtxt` annotation file. */
export function parsePbtxtTitle(content: string): string | undefined {
  let pos = 0
  let depth = 0
  let result: string | undefined

  while (pos < content.length) {
    pos = skipPbtxtTrivia(content, pos)
    if (pos >= content.length) break
    const ch = content[pos]
    if (ch === '"' || ch === "'") {
      pos = decodePbtxtStringBytes(content, pos).nextPos
      continue
    }
    if (ch === '{' || ch === '<') {
      depth++
      pos++
      continue
    }
    if (ch === '}' || ch === '>') {
      if (depth > 0) depth--
      pos++
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = pos
      pos++
      while (pos < content.length && /[A-Za-z0-9_]/.test(content[pos])) pos++
      const ident = content.slice(start, pos)
      pos = skipPbtxtTrivia(content, pos)
      if (depth === 0 && ident === 'title' && content[pos] === ':') {
        pos = skipPbtxtTrivia(content, pos + 1)
        const bytes: number[] = []
        let hasString = false
        while (pos < content.length && (content[pos] === '"' || content[pos] === "'")) {
          hasString = true
          const decoded = decodePbtxtStringBytes(content, pos)
          bytes.push(...decoded.bytes)
          pos = skipPbtxtTrivia(content, decoded.nextPos)
        }
        if (hasString) {
          const title = normalizeSessionTitle(Buffer.from(bytes).toString('utf8'))
          if (title) result = title
        }
      }
      continue
    }
    pos++
  }

  return result
}

export function readAntigravityAnnotationTitle(annPath: string): string | undefined {
  return parsePbtxtTitle(readFileSync(annPath, 'utf8'))
}

function fileUriToLocalPath(uri: string): string | undefined {
  const trimmed = uri.trim()
  if (!trimmed) return undefined
  const match = /^file:\/\/([^/]*)(.*)$/i.exec(trimmed)
  if (!match) {
    if (/^[A-Za-z]:[/\\]/.test(trimmed)) {
      const win = trimmed.replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/\//g, '\\')
      return win.length > 3 ? win.replace(/\\+$/, '') : win
    }
    if (trimmed.startsWith('/')) {
      return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
    }
    return undefined
  }

  const host = match[1]
  let decodedPath = match[2]
  try {
    decodedPath = decodeURIComponent(decodedPath)
  } catch {
    // Keep undecoded segments if malformed percent encoding appears.
  }
  if (!decodedPath) return undefined

  if (host && host.toLowerCase() !== 'localhost') {
    const unc = `\\\\${host}${decodedPath.replace(/\//g, '\\')}`
    return unc.replace(/\\+$/, '')
  }

  if (/^\/[A-Za-z]:(?:\/|$)/.test(decodedPath)) {
    const win = decodedPath.slice(1).replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/\//g, '\\')
    return win.length > 3 ? win.replace(/\\+$/, '') : win
  }

  return decodedPath.length > 1 ? decodedPath.replace(/\/+$/, '') : decodedPath
}

function isBareHomeDir(pathValue: string): boolean {
  return /^[A-Za-z]:\\Users\\[^\\]+$/i.test(pathValue)
    || /^\/(?:Users|home)\/[^/]+$/.test(pathValue)
    || pathValue === '/root'
}

/** Convert Antigravity `workspace_uris` column values into a normalized `cwd`. */
export function parseWorkspaceUrisToCwd(raw: unknown): string | undefined {
  let uris: unknown[]
  if (Array.isArray(raw)) {
    uris = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (!Array.isArray(parsed)) return undefined
        uris = parsed
      } catch {
        return undefined
      }
    } else {
      uris = [trimmed]
    }
  } else {
    return undefined
  }

  const paths = uris
    .filter((item): item is string => typeof item === 'string')
    .map(fileUriToLocalPath)
    .filter((item): item is string => Boolean(item))

  if (paths.length === 0) return undefined
  return paths.find((pathValue) => !isBareHomeDir(pathValue)) ?? paths[0]
}

/**
 * Read explicit Antigravity conversation summaries without reading `preview`
 * (which can contain raw user prompt text).
 */
export function readAntigravitySummaryDb(dbPath: string): Record<string, AntigravitySummaryEntry> {
  const source = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const columns = new Set(
      (source.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    )
    if (!columns.has('conversation_id') || !columns.has('title')) return {}

    const selectCols = ['conversation_id', 'title']
    const hasParent = columns.has('parent_conversation_id')
    const hasAgent = columns.has('agent_name')
    const hasUris = columns.has('workspace_uris')
    if (hasParent) selectCols.push('parent_conversation_id')
    if (hasAgent) selectCols.push('agent_name')
    if (hasUris) selectCols.push('workspace_uris')

    const rows = source.prepare(`SELECT ${selectCols.join(', ')} FROM conversation_summaries`).all() as Array<Record<string, unknown>>
    const entries: Record<string, AntigravitySummaryEntry> = Object.create(null)
    for (const row of rows) {
      const id = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
      if (!id) continue
      const title = normalizeSessionTitle(row.title)
      const parentId = typeof row.parent_conversation_id === 'string' && row.parent_conversation_id.trim()
        ? row.parent_conversation_id.trim()
        : undefined
      const agentName = typeof row.agent_name === 'string' && row.agent_name.trim()
        ? row.agent_name.trim()
        : undefined
      const cwd = hasUris ? parseWorkspaceUrisToCwd(row.workspace_uris) : undefined
      entries[id] = { title, parentId, agentName, cwd }
    }
    return entries
  } finally {
    source.close()
  }
}

function findAncestorValue<T>(
  id: string,
  summaries: Record<string, AntigravitySummaryEntry>,
  pick: (ancestorId: string) => T | undefined,
): T | undefined {
  let curr = summaries[id]?.parentId
  const visited = new Set<string>([id])
  let depth = 0
  while (curr && depth < MAX_PARENT_DEPTH && !visited.has(curr)) {
    visited.add(curr)
    const value = pick(curr)
    if (value !== undefined) return value
    curr = summaries[curr]?.parentId
    depth++
  }
  return undefined
}

/** Resolve explicit Antigravity titles and inherit parent titles for untitled subagents. */
export function resolveAntigravityTitles(
  summaries: Record<string, AntigravitySummaryEntry>,
  annotationTitles?: ReadonlyMap<string, string>,
): Titles {
  const ownTitles = new Map<string, string>()
  for (const [id, entry] of Object.entries(summaries)) {
    const title = normalizeSessionTitle(annotationTitles?.get(id)) ?? normalizeSessionTitle(entry.title)
    if (title) ownTitles.set(id, title)
  }
  if (annotationTitles) {
    for (const [id, rawTitle] of annotationTitles) {
      if (ownTitles.has(id)) continue
      const title = normalizeSessionTitle(rawTitle)
      if (title) ownTitles.set(id, title)
    }
  }

  const titles: Titles = Object.create(null)
  for (const [id, title] of ownTitles) titles[id] = title

  for (const [id, entry] of Object.entries(summaries)) {
    if (ownTitles.has(id) || !entry.parentId) continue
    const parentTitle = findAncestorValue(id, summaries, (ancestorId) => ownTitles.get(ancestorId))
    if (!parentTitle) continue
    const tag = entry.agentName?.trim() || 'subagent'
    titles[id] = `${parentTitle} (${tag})`
  }
  return titles
}

/** Resolve `cwd` per Antigravity session, falling back to an ancestor's workspace when unset. */
export function resolveAntigravityCwds(summaries: Record<string, AntigravitySummaryEntry>): Record<string, string> {
  const cwds: Record<string, string> = Object.create(null)
  for (const [id, entry] of Object.entries(summaries)) {
    const cwd = entry.cwd ?? findAncestorValue(id, summaries, (ancestorId) => summaries[ancestorId]?.cwd)
    if (cwd) cwds[id] = cwd
  }
  return cwds
}

/** Load Antigravity titles from `conversation_summaries.db`, honoring parent `.pbtxt` overrides. */
export function readAntigravitySummaryTitles(summaryDbPath: string, rootDir: string): Titles {
  const summaries = readAntigravitySummaryDb(summaryDbPath)
  const parentAnnotations = new Map<string, string>()
  for (const entry of Object.values(summaries)) {
    let curr = entry.parentId
    const seen = new Set<string>()
    let depth = 0
    while (curr && depth < MAX_PARENT_DEPTH && !seen.has(curr)) {
      seen.add(curr)
      if (!parentAnnotations.has(curr)) {
        const annPath = join(rootDir, 'annotations', `${curr}.pbtxt`)
        if (existsSync(annPath)) {
          try {
            const title = readAntigravityAnnotationTitle(annPath)
            if (title) parentAnnotations.set(curr, title)
          } catch {}
        }
      }
      curr = summaries[curr]?.parentId
      depth++
    }
  }
  return resolveAntigravityTitles(summaries, parentAnnotations)
}
