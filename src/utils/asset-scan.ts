import type { Database } from 'bun:sqlite'
import type { SyncMod } from '../types'
import { getModByPackageId } from '../repositories/mods-repo'
import { sourcePaths, sourceText } from '../repositories/source-fts-repo'

export interface AssetFileRef {
  read: () => string
  filePath: string
  modId: number
  loadOrder: number
}

export function collectXmlFiles(db: Database, mods: SyncMod[]) {
  const files: Record<'Defs' | 'Patches', AssetFileRef[]> = { Defs: [], Patches: [] }
  for (const mod of mods) {
    const { modId, loadOrder } = getModByPackageId(db, mod.packageId)!
    function add(kind: 'Defs' | 'Patches', filePath: string) {
      files[kind].push({ modId, loadOrder, filePath, read: () => sourceText(db, filePath) })
    }
    if (mod.dataCategory) {
      for (const kind of ['Defs', 'Patches'] as const) {
        for (const path of sourcePaths(db, kind + '/' + mod.dataCategory)) add(kind, path)
      }
    } else {
      for (const rel of mod.sync!.effectiveFiles) {
        const kind = /(?:^|\/)(Defs|Patches)\//.exec(rel)?.[1]
        if (kind === 'Defs' || kind === 'Patches') add(kind, mod.assetPath + '/' + rel)
      }
    }
  }
  return files
}
