import { existsSync } from 'node:fs'
import type { Database } from 'bun:sqlite'
import { join, relative, sep } from 'node:path'
import type { ModsManifest } from '../types'
import { getModByPackageId } from '../repositories/mods-repo'
import { listXmlFiles } from './load-folders'

/**
 * A file taking part in defs/patch indexing: absolute path to read plus the
 * virtual posix path and the owning mod's identity.
 */
export interface AssetFileRef {
  /** absolute path to read */
  absPath: string
  /** virtual posix path (Defs/<cat>/..., Patches/<cat>/..., Mods/<pkg>/...) */
  filePath: string
  modId: number
  loadOrder: number
}

export function collectXmlFiles(db: Database, manifest: ModsManifest) {
  const files: Record<'Defs' | 'Patches', AssetFileRef[]> = { Defs: [], Patches: [] }
  for (const mod of manifest.mods) {
    const { modId, loadOrder } = getModByPackageId(db, mod.packageId)!
    if (mod.dataCategory) {
      if (!mod.rootPath) continue
      for (const kind of ['Defs', 'Patches'] as const) {
        const input = join(mod.rootPath, kind)
        if (!existsSync(input)) continue
        for (const absPath of listXmlFiles(input)) {
          const filePath = `${kind}/${mod.dataCategory}/${relative(input, absPath).split(sep).join('/')}`
          files[kind].push({ modId, loadOrder, absPath, filePath })
        }
      }
    } else {
      for (const rel of mod.effectiveFiles) {
        const kind = /(?:^|\/)(Defs|Patches)\//.exec(rel)?.[1]
        if (kind !== 'Defs' && kind !== 'Patches') continue
        files[kind].push({
          modId, loadOrder, absPath: join(mod.rootPath, rel), filePath: mod.assetPath + '/' + rel,
        })
      }
    }
  }
  return files
}
