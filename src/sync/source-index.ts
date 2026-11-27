import { file, Glob } from 'bun'
import type { Database } from 'bun:sqlite'
import { join, posix } from 'node:path'

export interface AssetDirectory {
  /** Posix path relative to the asset root. */
  prefix: string
  /** Absolute directory path on disk. */
  dir: string
}

/** An absent directory in a partial update has only its old FTS rows removed. */
export async function indexSourceFiles(
  db: Database, directories: AssetDirectory[], removed: string[], clearAll: boolean,
): Promise<number> {
  if (!clearAll) {
    const deleteFts = db.prepare('DELETE FROM source_fts WHERE rowid IN (SELECT id FROM source_files WHERE path GLOB ?)')
    const deleteFiles = db.prepare('DELETE FROM source_files WHERE path GLOB ?')
    for (const prefix of [...directories.map(d => d.prefix), ...removed]) {
      // Imported package directory names contain only letters, digits, dots and underscores.
      deleteFts.run(prefix + '/*')
      deleteFiles.run(prefix + '/*')
    }
  } else {
    db.run("INSERT INTO source_fts(source_fts) VALUES('delete-all')")
    db.run('DELETE FROM source_files')
  }

  const insertFile = db.prepare('INSERT INTO source_files (path) VALUES (?)')
  const insertFts = db.prepare('INSERT INTO source_fts (rowid, body) VALUES (?, ?)')
  const decoder = new TextDecoder()
  let count = 0
  for (const { dir, prefix } of directories) {
    for await (const entry of new Glob('**/*').scan({ cwd: dir, onlyFiles: true })) {
      const buffer = await file(join(dir, entry)).arrayBuffer()
      // Same binary criterion as rg.
      if (new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8192)).includes(0)) continue
      const { lastInsertRowid } = insertFile.run(posix.join(prefix, entry.replaceAll('\\', '/')))
      insertFts.run(lastInsertRowid, decoder.decode(buffer))
      count++
    }
  }
  return count
}
