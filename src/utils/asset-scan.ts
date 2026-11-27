import { existsSync } from 'node:fs'
import type { Database } from 'bun:sqlite'
import { join, relative, sep } from 'node:path'
import type { ModsManifest } from '../types'
import { getModByPackageId } from '../repositories/mods-repo'
import { listXmlFiles } from './load-folders'

/**
 * A file taking part in defs/patch indexing: absolute path to read plus the
 * dist/assets-relative path and the owning mod's identity.
 */
export interface AssetFileRef {
  /** absolute path to read */
  absPath: string
  /** dist/assets-relative path (aligns with rg output) */
  filePath: string
  modId: number
  loadOrder: number
}

export function collectXmlFiles(db: Database, manifest: ModsManifest, assets: string) {
  const files: Record<'Defs' | 'Patches', AssetFileRef[]> = { Defs: [], Patches: [] }
  for (const mod of manifest.mods) {
    const { modId, loadOrder } = getModByPackageId(db, mod.packageId)!
    if (mod.dataCategory) {
      for (const kind of ['Defs', 'Patches'] as const) {
        const root = join(assets, kind)
        const category = join(root, mod.dataCategory)
        if (!existsSync(category)) continue
        for (const absPath of listXmlFiles(category)) {
          const filePath = kind + '/' + relative(root, absPath).split(sep).join('/')
          files[kind].push({ modId, loadOrder, absPath, filePath })
        }
      }
    } else {
      const root = join(assets, mod.assetPath)
      for (const rel of mod.effectiveFiles) {
        const kind = /(?:^|\/)(Defs|Patches)\//.exec(rel)?.[1]
        if (kind !== 'Defs' && kind !== 'Patches') continue
        files[kind].push({
          modId, loadOrder, absPath: join(root, rel), filePath: mod.assetPath + '/' + rel,
        })
      }
    }
  }
  return files
}
