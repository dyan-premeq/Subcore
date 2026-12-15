import type { Database } from 'bun:sqlite'
import type { SqlNamedParams } from '../types'
import { decompressText } from '../utils/compress'

export function sourceText(db: Database, path: string): string {
  const row = db.query<{ content: Uint8Array }, [string]>(
    'SELECT content FROM source_files WHERE path = ?',
  ).get(path)
  if (!row) throw Object.assign(new Error('File not in snapshot: ' + path), { code: 'ENOENT' })
  return decompressText(row.content)
}

export function sourcePaths(db: Database, prefix = ''): string[] {
  if (!prefix) return db.query<{ path: string }, []>('SELECT path FROM source_files ORDER BY path')
    .all().map(row => row.path)
  // Sync inserts vanilla files in load order. Keep that order when reconstructing the XML tree.
  return db.query<{ path: string }, [string, string]>(
    'SELECT path FROM source_files WHERE path >= ? AND path < ? ORDER BY id',
  ).all(prefix + '/', prefix + '0').map(row => row.path)
}

/** Vocab expansion cap: beyond this the MATCH expression gets unwieldy, caller scans the snapshot. */
export const MAX_EXPANDED_TERMS = 500

/** Files whose token set covers every identifier token of `name` (superset of rg \b hits). */
export function findFilesContaining(db: Database, name: string): string[] {
  const tokens = name.split(/[^A-Za-z0-9_]+/).filter(Boolean)
  if (tokens.length === 0) return []
  const query = tokens.map(token => `"${token}"`).join(' AND ')

  return db
    .query<{ path: string }, SqlNamedParams>(
      `
      SELECT f.path FROM source_fts s JOIN source_files f ON f.id = s.rowid
      WHERE source_fts MATCH $query ORDER BY f.path
    `,
    )
    .all({ $query: query })
    .map(row => row.path)
}

/**
 * Files containing `fragment` as a substring of any token — a superset of rg's
 * substring hits because fragment chars all fall inside the token class.
 * Returns null when the fragment expands to more than MAX_EXPANDED_TERMS terms.
 */
export function findFilesContainingFragment(
  db: Database,
  fragment: string,
): string[] | null {
  // vocab table lives in temp for the connection's lifetime; IF NOT EXISTS is
  // idempotent and fts5vocab reads the live term index, so re-indexing needs
  // no recreation
  db.run(
    `CREATE VIRTUAL TABLE IF NOT EXISTS temp.source_fts_vocab USING fts5vocab(main, 'source_fts', 'row')`,
  )

  // LIKE's `_` wildcard only widens the superset; the caller's per-line regex
  // filters exactly, so the fragment is not escaped
  const terms = db
    .query<{ term: string }, SqlNamedParams>(
      `SELECT term FROM temp.source_fts_vocab WHERE term LIKE $pattern LIMIT ${MAX_EXPANDED_TERMS + 1}`,
    )
    .all({ $pattern: `%${fragment.toLowerCase()}%` })
    .map(row => row.term)

  if (terms.length > MAX_EXPANDED_TERMS) return null
  if (terms.length === 0) return []

  const query = terms.map(term => `"${term}"`).join(' OR ')

  return db
    .query<{ path: string }, SqlNamedParams>(
      `
      SELECT f.path FROM source_fts s JOIN source_files f ON f.id = s.rowid
      WHERE source_fts MATCH $query ORDER BY f.path
    `,
    )
    .all({ $query: query })
    .map(row => row.path)
}
