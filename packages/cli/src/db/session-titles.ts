import type Database from 'better-sqlite3'

export interface SessionTitleRow {
  session_title: string
  updated_at: number
  id: string
}

export interface SessionTitleFilterOptions {
  tool?: string
  localWhere?: string
  syncedWhere?: string
  params?: Record<string, unknown>
}

function pickNewerTitleRow(localRow?: SessionTitleRow, syncedRow?: SessionTitleRow): string | undefined {
  if (!localRow) return syncedRow?.session_title || undefined
  if (!syncedRow) return localRow.session_title || undefined
  const newer = localRow.updated_at !== syncedRow.updated_at
    ? (localRow.updated_at > syncedRow.updated_at ? localRow : syncedRow)
    : (localRow.id >= syncedRow.id ? localRow : syncedRow)
  return newer.session_title || undefined
}

/** Query latest nonempty title directly through partial title indexes on `records` and `synced_records`. */
export function getSessionTitleFiltered(
  db: Database.Database,
  sessionId: string,
  options: SessionTitleFilterOptions = {},
): string | undefined {
  const { tool, localWhere = '', syncedWhere = '', params = {} } = options
  const queryParams: Record<string, unknown> = { ...params, sessionId }
  if (tool) queryParams.tool = tool

  const localRow = db.prepare(`
    SELECT lr.session_title, lr.updated_at, lr.id
    FROM records lr
    WHERE lr.session_id = @sessionId
      AND lr.session_title != ''
      ${localWhere}
      ${tool ? 'AND lr.tool = @tool' : ''}
    ORDER BY lr.updated_at DESC, lr.id DESC
    LIMIT 1
  `).get(queryParams) as SessionTitleRow | undefined

  const syncedRow = db.prepare(`
    SELECT sr.session_title, sr.updated_at, sr.id
    FROM synced_records sr
    WHERE sr.session_key = @sessionId
      AND sr.session_title != ''
      ${syncedWhere}
      ${tool ? 'AND sr.tool = @tool' : ''}
      AND NOT EXISTS (SELECT 1 FROM records r WHERE r.id = sr.id)
    ORDER BY sr.updated_at DESC, sr.id DESC
    LIMIT 1
  `).get(queryParams) as SessionTitleRow | undefined

  return pickNewerTitleRow(localRow, syncedRow)
}

/** Latest nonempty title for this session, including records outside the date filter. */
export function getSessionTitle(db: Database.Database, sessionId: string, deviceInstanceId?: string, tool?: string): string | undefined {
  return getSessionTitleFiltered(db, sessionId, {
    tool,
    localWhere: deviceInstanceId ? 'AND lr.device_instance_id = @deviceInstanceId' : '',
    syncedWhere: deviceInstanceId ? 'AND sr.device_instance_id = @deviceInstanceId' : '',
    params: deviceInstanceId ? { deviceInstanceId } : {},
  })
}
