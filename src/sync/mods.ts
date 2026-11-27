import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { decompileMod, syncModTree } from './mod-assets'
import type { ManifestMod, ModsManifest, ResolvedLoadOrder } from '../types'
import { computeEffectiveAssemblies, computeEffectiveFiles, selectLoadFolders } from '../utils/load-folders'
import { escapePackageDirName } from '../utils/mod-discovery'
import { digest } from './fingerprints'

export function prepareMods(
  resolved: ResolvedLoadOrder, fingerprints: Map<string, string>,
  previous: ModsManifest | null, gameRoot: string, gameVersion: string, ilspy: string | null,
  assets: string,
) {
  const active = new Set(resolved.ordered.map(m => m.packageId))
  const before = new Map(previous?.mods.map(m => [m.packageId, m]))
  const changed: string[] = []
  let foldersChanged = false
  const paths = new Set<string>()
  const mods = resolved.ordered.map((mod, loadOrder): ManifestMod => {
    const next: ManifestMod = {
      ...mod, loadOrder, inProfile: true,
      assetPath: '', activeFolders: [], effectiveFiles: [], shadowedFiles: [],
      issues: resolved.issues.filter(i => i.packageId === mod.packageId),
    }
    const content = fingerprints.get(mod.packageId)
    if (!content) return next
    const dirName = escapePackageDirName(mod.packageId)
    if (!dirName || dirName === '.' || dirName === '..' || paths.has(dirName)) {
      throw new Error('Ambiguous asset directory for ' + mod.packageId)
    }
    paths.add(dirName)
    next.assetPath = 'Mods/' + dirName
    next.fingerprint = content
    next.activeFolders = selectLoadFolders(mod, gameVersion, active)
    const old = before.get(mod.packageId)
    const sameFolders = old && JSON.stringify(old.activeFolders) === JSON.stringify(next.activeFolders)
    if (old && !sameFolders) foldersChanged = true
    const dest = join(assets, next.assetPath)
    if (sameFolders && old.fingerprint === next.fingerprint && existsSync(dest)) {
      next.effectiveFiles = old.effectiveFiles
      next.shadowedFiles = old.shadowedFiles
      next.assemblyHashes = old.assemblyHashes
      next.decompileWarnings = old.decompileWarnings
    } else {
      syncModTree(mod, dest)
      const files = computeEffectiveFiles(dest, next.activeFolders)
      next.effectiveFiles = files.effective
      next.shadowedFiles = files.shadowed
      const assemblies = computeEffectiveAssemblies(dest, next.activeFolders)
      next.assemblyHashes = {}
      for (const dll of assemblies) {
        const hash = digest(readFileSync(join(dest, dll)))
        next.assemblyHashes[dll] = hash
        const output = basename(dll).replace(/\.dll$/i, '.decompiled.cs')
        const unique = assemblies.filter(p => basename(p).toLowerCase() === basename(dll).toLowerCase()).length === 1
        if (!unique || old?.assemblyHashes?.[dll] !== hash) {
          rmSync(join(dest, 'Source-decompiled', output), { force: true })
        }
      }
      next.decompileWarnings = decompileMod(ilspy, assemblies, dest, gameRoot)
      changed.push(mod.packageId)
    }
    next.warnings = [...mod.warnings, ...(next.decompileWarnings ?? [])]
    return next
  })
  return { mods, changed, foldersChanged }
}
