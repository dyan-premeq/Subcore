import type { Database } from 'bun:sqlite'
import type { ModSyncState } from '../types'

type JsonField = 'activeFolders' | 'effectiveFiles' | 'shadowedFiles' | 'assemblyHashes' | 'decompileWarnings'
type ModSyncRow = Omit<ModSyncState, JsonField | 'usesHandwrittenSource'> & Record<JsonField, string> & {
  usesHandwrittenSource: number
}

export function readModSyncState(db: Database): Map<string, ModSyncState> {
  return new Map(db.query<ModSyncRow, []>('SELECT * FROM mod_sync_state').all().map(row => [row.packageId, {
    ...row,
    activeFolders: JSON.parse(row.activeFolders),
    effectiveFiles: JSON.parse(row.effectiveFiles),
    shadowedFiles: JSON.parse(row.shadowedFiles),
    assemblyHashes: JSON.parse(row.assemblyHashes),
    decompileWarnings: JSON.parse(row.decompileWarnings),
    usesHandwrittenSource: Boolean(row.usesHandwrittenSource),
  }]))
}

export function writeModSyncState(db: Database, states: Iterable<ModSyncState>): void {
  db.run('DELETE FROM mod_sync_state')
  const insert = db.prepare(`INSERT INTO mod_sync_state (
    packageId, rootPath, activeFolders, effectiveFiles, shadowedFiles, fingerprint, xmlFingerprint,
    statFingerprint, assemblyHashes, decompileWarnings, usesHandwrittenSource
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  for (const mod of states) {
    insert.run(mod.packageId, mod.rootPath, JSON.stringify(mod.activeFolders),
      JSON.stringify(mod.effectiveFiles), JSON.stringify(mod.shadowedFiles), mod.fingerprint,
      mod.xmlFingerprint, mod.statFingerprint, JSON.stringify(mod.assemblyHashes),
      JSON.stringify(mod.decompileWarnings), Number(mod.usesHandwrittenSource))
  }
}
