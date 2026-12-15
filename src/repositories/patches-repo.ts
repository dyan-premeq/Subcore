import type { Database } from 'bun:sqlite'
import type { SqlNamedParams } from '../types'
import type { PatchOpRecord } from '../utils/patch-evaluator'

const UNRESOLVED = "p.status IN ('unsupported-custom', 'error')"

export function unresolvedPatchCount(db: Database): number {
  return db.query<{ n: number }, []>(
    'SELECT COUNT(*) AS n FROM patch_ops p WHERE ' + UNRESOLVED,
  ).get()!.n
}


export type PatchOpInsertRow = Omit<PatchOpRecord, 'loadOrder'>

export function replacePatchOps(db: Database, rows: PatchOpInsertRow[]): void {
  const insert = db.prepare(`
    INSERT INTO patch_ops (modId, filePath, seq, opClass, xpath, targetDefs, possibleDefs, status)
    VALUES ($modId, $filePath, $seq, $opClass, $xpath, $targetDefs, $possibleDefs, $status)
  `)

  const insertTarget = db.prepare('INSERT INTO patch_op_targets (defName, patchId) VALUES (?, ?)')
  db.transaction((all: PatchOpInsertRow[]) => {
    db.run('DELETE FROM patch_op_targets')
    db.run('DELETE FROM patch_ops')
    for (const row of all) {
      const { lastInsertRowid } = insert.run({
        $modId: row.modId,
        $filePath: row.filePath,
        $seq: row.seq,
        $opClass: row.opClass,
        $xpath: row.xpath,
        $targetDefs: JSON.stringify(row.targetDefs),
        $possibleDefs: JSON.stringify(row.possibleDefs ?? []),
        $status: row.status,
      })
      for (const name of new Set([...row.targetDefs, ...(row.possibleDefs ?? [])])) insertTarget.run(name, lastInsertRowid)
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
  possibleDefs: string
  status: string
  total: number
}

/**
 * Reverse lookup over applied targets and unresolved mentions: which mod's which file and operation
 * touched a def / belongs to a mod / uses an op class. Any filter optional.
 */
export function searchPatchOps(
  db: Database,
  filter: { defName?: string; packageId?: string; opClass?: string; unresolvedOnly?: boolean },
  limit = 50,
): PatchOpSearchRow[] {
  const clauses: string[] = []
  const params: SqlNamedParams = { $limit: limit }

  if (filter.unresolvedOnly) clauses.push(UNRESOLVED)
  if (filter.defName) params.$defName = filter.defName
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
             p.xpath, p.targetDefs, p.possibleDefs, p.status,
             COUNT(*) OVER () AS total
      FROM patch_ops p
      ${filter.defName ? 'JOIN patch_op_targets pt ON pt.patchId = p.patchId AND pt.defName = $defName' : ''}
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
