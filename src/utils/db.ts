import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { SCHEMA_VERSION, SCHEMA_VERSION_META_KEY } from '../db/schema'
import { getMeta } from '../repositories/meta-repo'
import { indexDbPath } from './env'
import { PathSandbox } from './path-sandbox'

interface ReadContext {
  db: Database
  sandbox: PathSandbox
}

export function openReadDb(path = indexDbPath): Database {
  if (!existsSync(path)) {
    throw new Error('Subcore index not found (dist/index.db is missing). Call the "sync_profile" tool or run "bun run sync" first.')
  }
  return new Database(path, { readonly: true })
}

// A request may span multiple reads while another process publishes a new WAL commit.
export async function withReadDb<T>(run: (db: Database) => T | Promise<T>): Promise<T> {
  const db = openReadDb()
  try {
    db.run('BEGIN')
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name='meta'").get() ||
        Number(getMeta(db, SCHEMA_VERSION_META_KEY)) !== SCHEMA_VERSION) {
      throw new Error(`Subcore requires index schema v${SCHEMA_VERSION}. Call "sync_profile" or run "bun run sync".`)
    }
    return await run(db)
  } finally {
    db.close(true)
  }
}

export function withReadContext<T>(run: (context: ReadContext) => Promise<T>): Promise<T> {
  return withReadDb(db => run({ db, sandbox: PathSandbox.fromDb(db) }))
}
