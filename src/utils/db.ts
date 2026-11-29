import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { indexDbPath } from './env'

let db: Database | undefined

export function openReadDb(path = indexDbPath): Database {
  if (!existsSync(path)) {
    throw new Error(
      'Subcore index not found (dist/index.db is missing). Call the "sync_profile" tool or run "bun run sync" first.',
    )
  }
  return new Database(path, { readonly: true })
}

export function readDb(): Database {
  return db ??= openReadDb()
}
