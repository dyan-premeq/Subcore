import type { Database } from 'bun:sqlite'
import type { SqlNamedParams } from '../types'

interface DefSourceRow {
  defName: string
  defType: string
  modId: number
  loadOrder: number
  label: string | null
  filePath: string | null
}

export interface DefInsertRow extends DefSourceRow {
  rawPayload: string
}

export interface FinalDefInsertRow extends DefSourceRow {
  filePath: string
  payload: string
  changedBy: number[]
}

export function insertRawDefs(db: Database, rows: DefInsertRow[]): void {
  // Rows arrive in game order. A duplicate in the same mod keeps its first authored definition.
  const insert = db.prepare(`
    INSERT INTO defs (defType, defName, modId, loadOrder, filePath, label, rawPayload)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(defName, defType, modId) DO NOTHING
  `)
  db.transaction(() => {
    for (const row of rows) {
      insert.run(row.defType, row.defName, row.modId, row.loadOrder, row.filePath, row.label, row.rawPayload)
    }
  })()
}

export function insertFinalDefs(db: Database, rows: FinalDefInsertRow[]): void {
  const insert = db.prepare(`
    INSERT INTO final_defs (defType, defName, modId, loadOrder, filePath, label, payload, changedBy)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  db.transaction(() => {
    for (const row of rows) {
      insert.run(row.defType, row.defName, row.modId, row.loadOrder, row.filePath, row.label,
        row.payload, JSON.stringify(row.changedBy))
    }
  })()
}

export interface DefSearchResultRow {
  defName: string
  defType: string
  label: string | null
  packageId: string
  /** This version plus the other authored definitions of the same (type, name). */
  versions: number
  total: number
}

export function searchDefRows(
  db: Database, query: string, defType?: string, mod?: string,
  limit = 20, dup: 'effective' | 'all' = 'effective',
): DefSearchResultRow[] {
  const params: SqlNamedParams = { $q: `%${query}%`, $limit: limit }
  if (defType) params.$type = defType
  if (mod) params.$mod = mod.toLowerCase()
  return db.query<DefSearchResultRow, SqlNamedParams>(`
    SELECT d.defName, d.defType, d.label, m.packageId,
      1 + (SELECT COUNT(*) FROM defs a WHERE a.defName = d.defName AND a.defType = d.defType
           AND (a.modId <> d.modId OR a.filePath IS NOT d.filePath)) AS versions,
      COUNT(*) OVER () AS total
    FROM ${dup === 'all' ? 'defs' : 'final_defs'} d JOIN mods m ON m.modId = d.modId
    WHERE (d.defName LIKE $q OR d.label LIKE $q)
      ${defType ? 'AND d.defType = $type' : ''}
      ${mod ? 'AND m.packageId = $mod' : ''}
    ORDER BY d.defName, d.defType, d.loadOrder
    LIMIT $limit
  `).all(params)
}

export interface DefLineageRow {
  defType: string
  packageId: string
  loadOrder: number
}

export interface DefDetailResultRow extends DefLineageRow {
  filePath: string | null
  payload: string
  changedBy: string | null
}

export interface DefDetailOptions {
  view?: 'patched' | 'raw'
  mod?: string
  /** In the raw view, select the last authored definition or the entire chain. */
  dup?: 'effective' | 'all'
}

export function getDefDetailsRows(
  db: Database, defName: string, defType?: string, options: DefDetailOptions = {},
): DefDetailResultRow[] {
  const raw = options.view === 'raw'
  const params: SqlNamedParams = { $name: defName }
  if (defType) params.$type = defType
  if (options.mod) params.$mod = options.mod.toLowerCase()
  return db.query<DefDetailResultRow, SqlNamedParams>(`
    SELECT d.defType, m.packageId, d.loadOrder, d.filePath,
           ${raw ? 'd.rawPayload AS payload, NULL AS changedBy' : 'd.payload, d.changedBy'}
    FROM ${raw ? 'defs' : 'final_defs'} d JOIN mods m ON m.modId = d.modId
    WHERE d.defName = $name
      ${defType ? 'AND d.defType = $type' : ''}
      ${options.mod ? 'AND m.packageId = $mod' : ''}
      ${raw && options.dup !== 'all' ? `AND d.loadOrder = (
        SELECT MAX(a.loadOrder) FROM defs a WHERE a.defName = d.defName AND a.defType = d.defType
      )` : ''}
    ORDER BY d.defType, d.loadOrder
  `).all(params)
}

/** Authored versions of one exact def, even if a patch later changed or removed a version. */
export function getDefLineage(db: Database, defName: string, defType: string): DefLineageRow[] {
  return db.query<DefLineageRow, [string, string]>(`
    SELECT d.defType, m.packageId, d.loadOrder FROM defs d JOIN mods m ON m.modId = d.modId
    WHERE d.defName = ? AND d.defType = ? ORDER BY d.loadOrder
  `).all(defName, defType)
}
