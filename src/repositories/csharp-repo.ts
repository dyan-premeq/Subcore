import type { Database } from 'bun:sqlite'
import type { SqlNamedParams } from '../types'

export interface CsharpInsertRow {
  namespace: string
  typeName: string
  /** Virtual posix path ('Source/...', 'Mods/<pkg>/...') */
  filePath: string
  startLine: number
  modId: number | null
}

export interface CsharpSearchRow {
  namespace: string
  typeName: string
  filePath: string
  startLine: number
  modId: number | null
  packageId: string | null
}

export function replaceCsharpIndex(db: Database, rows: CsharpInsertRow[]): void {
  const insert = db.prepare(`
    INSERT OR REPLACE INTO csharp_index (namespace, typeName, filePath, startLine, modId)
    VALUES ($namespace, $typeName, $filePath, $startLine, $modId)
  `)

  db.transaction((all: CsharpInsertRow[]) => {
    for (const row of all) {
      insert.run({
        $namespace: row.namespace,
        $typeName: row.typeName,
        $filePath: row.filePath,
        $startLine: row.startLine,
        $modId: row.modId,
      })
    }
  })(rows)
}

export function findCsharpTypes(db: Database, typeName: string, namespace?: string): CsharpSearchRow[] {
  const namespaceClause = namespace === undefined ? '' : 'AND c.namespace = $namespace'
  return db
    .query<CsharpSearchRow, SqlNamedParams>(
      `
      SELECT c.namespace, c.typeName, c.filePath, c.startLine, c.modId, m.packageId
      FROM csharp_index c
      LEFT JOIN mods m ON m.modId = c.modId
      WHERE c.typeName = $typeName ${namespaceClause}
      ORDER BY c.filePath, c.startLine, c.namespace
    `,
    )
    .all(namespace === undefined ? { $typeName: typeName } : { $typeName: typeName, $namespace: namespace })
}
