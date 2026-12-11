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

interface Cache extends ReadContext {
  dataVersion: number
  readers: number
}

let cached: Cache | undefined

export function openReadDb(path = indexDbPath): Database {
  if (!existsSync(path)) {
    throw new Error('Subcore index not found (dist/index.db is missing). Call the "sync_profile" tool or run "bun run sync" first.')
  }
  return new Database(path, { readonly: true })
}

function dataVersion(db: Database): number {
  return db.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version
}

function currentCache(): Cache {
  if (cached && dataVersion(cached.db) === cached.dataVersion) return cached
  invalidateReadDb()

  const db = openReadDb()
  try {
    const version = dataVersion(db)
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name='meta'").get() ||
        Number(getMeta(db, SCHEMA_VERSION_META_KEY)) !== SCHEMA_VERSION) {
      throw new Error(`Subcore requires index schema v${SCHEMA_VERSION}. Call "sync_profile" or run "bun run sync".`)
    }
    const sandbox = PathSandbox.fromDb(db)
    cached = { db, sandbox, dataVersion: version, readers: 0 }
    return cached
  } catch (error) {
    db.close(true)
    throw error
  }
}

export function readContext(): ReadContext {
  return currentCache()
}

/** 异步文件查询完成后，才关闭已经失效的连接。 */
export async function withReadContext<T>(run: (context: ReadContext) => Promise<T>): Promise<T> {
  const context = currentCache()
  context.readers++
  try {
    return await run(context)
  } finally {
    if (--context.readers === 0 && context !== cached) context.db.close(true)
  }
}

export function invalidateReadDb(): void {
  const previous = cached
  cached = undefined
  if (previous && previous.readers === 0) previous.db.close(true)
}
