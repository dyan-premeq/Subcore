import type { Database } from 'bun:sqlite'
import type { SqlNamedParams } from '../types'
import type { PatchOpRecord } from '../utils/patch-evaluator'

// #region patch_ops

export type PatchOpInsertRow = Omit<PatchOpRecord, 'loadOrder'>

export function replacePatchOps(db: Database, rows: PatchOpInsertRow[]): void {
  const insert = db.prepare(`
    INSERT INTO patch_ops (modId, filePath, seq, opClass, xpath, targetDefs, status)
    VALUES ($modId, $filePath, $seq, $opClass, $xpath, $targetDefs, $status)
  `)

  db.transaction((all: PatchOpInsertRow[]) => {
    for (const row of all) {
      insert.run({
        $modId: row.modId,
        $filePath: row.filePath,
        $seq: row.seq,
        $opClass: row.opClass,
        $xpath: row.xpath,
        $targetDefs: JSON.stringify(row.targetDefs),
        $status: row.status,
      })
    }
  })(rows)
}

export interface PatchOpSearchRow {
  patchId: number
  modId: number
  packageId: string
  filePath: string
  seq: number
  opClass: string
  xpath: string | null
  targetDefs: string
  status: string
  total: number
}

/**
 * Reverse lookup over evaluated patches: which mod's which file and operation
 * touched a def / belongs to a mod / uses an op class. Any filter optional.
 * targetDefs matching is an exact JSON element match ('"defName"' inside the
 * stored JSON array). LIKE metacharacters in defName are ESCAPEd, so '_' in
 * names like Gun_A matches literally (not as a single-char wildcard).
 */
export function searchPatchOps(
  db: Database,
  filter: { defName?: string; packageId?: string; opClass?: string },
  limit = 50,
): PatchOpSearchRow[] {
  const clauses: string[] = []
  const params: SqlNamedParams = { $limit: limit }

  if (filter.defName) {
    clauses.push("p.targetDefs LIKE $target ESCAPE '\\'")
    params.$target = `%"${filter.defName.replace(/[\\%_]/g, '\\$&')}"%`
  }
  if (filter.packageId) {
    clauses.push('m.packageId = $packageId')
    params.$packageId = filter.packageId.toLowerCase()
  }
  if (filter.opClass) {
    clauses.push('p.opClass = $opClass')
    params.$opClass = filter.opClass.toLowerCase()
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''

  return db
    .query<PatchOpSearchRow, SqlNamedParams>(
      `
      SELECT p.patchId, p.modId, m.packageId, p.filePath, p.seq, p.opClass,
             p.xpath, p.targetDefs, p.status,
             COUNT(*) OVER () AS total
      FROM patch_ops p
      JOIN mods m ON m.modId = p.modId
      ${where}
      ORDER BY p.modId, p.filePath, p.seq
      LIMIT $limit
    `,
    )
    .all(params)
}

export function countPatchOpsByStatus(db: Database): { status: string; n: number }[] {
  return db
    .query<{ status: string; n: number }, SqlNamedParams>(
      'SELECT status, COUNT(*) AS n FROM patch_ops GROUP BY status ORDER BY n DESC',
    )
    .all({})
}

// #endregion
