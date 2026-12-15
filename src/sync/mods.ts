import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, join } from 'node:path'
import type { ModSyncState, ResolvedLoadOrder, SyncMod } from '../types'
import { decompileAssembly, HARMONY_LIBRARIES, resolveAssemblyOutputNames, resolveManagedDir } from '../utils/decompile'
import { computeEffectiveAssemblies, computeEffectiveFiles, selectLoadFolders } from '../utils/load-folders'
import { escapePackageDirName } from '../utils/mod-discovery'
import { fingerprintMod, hashValues, statFingerprintMod } from './fingerprints'
import { handwrittenSourcePaths } from './mod-assets'
import { scanCsharpFile, type SourceEntry } from './source-index'

export function prepareMods(resolved: ResolvedLoadOrder, known: Map<string, ModSyncState>, gameVersion: string) {
  const active = new Set(resolved.ordered.map(mod => mod.packageId))
  const paths = new Set<string>()
  const states: ModSyncState[] = []
  const changed: SyncMod[] = []
  const handwritten = new Map<string, SourceEntry[]>()
  let statsRefreshed = false

  const mods = resolved.ordered.map((mod, loadOrder): SyncMod => {
    const next: SyncMod = {
      ...mod, loadOrder, assetPath: '', sync: null,
      issues: resolved.issues.filter(issue => issue.packageId === mod.packageId),
    }
    if (mod.dataCategory) return next

    const dirName = escapePackageDirName(mod.packageId)
    if (!dirName || dirName === '.' || dirName === '..' || paths.has(dirName)) {
      throw new Error('Ambiguous asset directory for ' + mod.packageId)
    }
    paths.add(dirName)
    next.assetPath = 'Mods/' + dirName

    const old = known.get(mod.packageId)
    const activeFolders = selectLoadFolders(mod, gameVersion, active)
    const statFingerprint = statFingerprintMod(mod, activeFolders)
    const sameSelection = old?.rootPath === mod.rootPath &&
      hashValues(old.activeFolders) === hashValues(activeFolders)
    let sync: ModSyncState
    if (sameSelection && old.statFingerprint === statFingerprint) {
      sync = old
    } else {
      statsRefreshed = true
      const files = computeEffectiveFiles(mod.rootPath, activeFolders)
      const assemblies = computeEffectiveAssemblies(mod.rootPath, activeFolders)
      const sourcePaths = handwrittenSourcePaths(mod.rootPath, activeFolders)
      const buffers = new Map<string, Buffer>()
      const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
      const fingerprints = fingerprintMod(mod, activeFolders, files.effective, assemblies, new Set(sourcePaths.map(pathKey)), buffers)
      sync = {
        packageId: mod.packageId, rootPath: mod.rootPath, activeFolders, statFingerprint,
        effectiveFiles: files.effective, shadowedFiles: files.shadowed,
        ...fingerprints,
        decompileWarnings: old?.decompileWarnings ?? [],
      }
      if (!sameSelection || old.fingerprint !== sync.fingerprint || old.xmlFingerprint !== sync.xmlFingerprint) {
        changed.push(next)
        // Bundled source stays searchable. Only the shipped assemblies describe executable code.
        const hasDll = assemblyDirs(sync, next.assetPath).size > 0
        handwritten.set(mod.packageId, sourcePaths.flatMap(path => {
          const bytes = buffers.get(pathKey(path)) ?? readFileSync(join(mod.rootPath, path))
          if (bytes.subarray(0, 8192).includes(0)) return []
          const filePath = next.assetPath + '/' + path
          const text = bytes.toString('utf8')
          return [hasDll ? { path: filePath, text } : scanCsharpFile(filePath, text, true)]
        }))
      }
    }
    states.push(sync)
    next.sync = sync
    next.warnings = [...mod.warnings, ...sync.decompileWarnings]
    return next
  })
  return { mods, states, changed, statsRefreshed, handwritten }
}

function assemblyDirs(state: ModSyncState | undefined, assetPath: string): Map<string, string> {
  if (!state) return new Map()
  const assemblies = Object.keys(state.assemblyHashes)
  const names = resolveAssemblyOutputNames(assemblies)
  return new Map(assemblies.filter(path => !HARMONY_LIBRARIES.has(basename(path).toLowerCase()))
    .map(path => [path, `${assetPath}/Source-decompiled/${names.get(path)!}`]))
}

export async function prepareModDecompilation(
  changed: SyncMod[], known: Map<string, ModSyncState>, gameRoot: string, ilspy: string | null,
) {
  const managedDir = resolveManagedDir(gameRoot)
  const deletedPrefixes = new Set<string>()
  const files = new Map<string, SourceEntry[]>()
  let cursor = 0

  const workers = Array.from({ length: Math.min(availableParallelism(), 6, changed.length) }, async () => {
    while (cursor < changed.length) {
      const mod = changed[cursor++]!
      const state = mod.sync!
      const old = known.get(mod.packageId)
      const previous = assemblyDirs(old, mod.assetPath)
      const next = assemblyDirs(state, mod.assetPath)
      const result: SourceEntry[] = []
      const failed: string[] = []
      for (const [dll, prefix] of previous) {
        if (next.get(dll) !== prefix) deletedPrefixes.add(prefix)
      }
      for (const [dll, prefix] of next) {
        if (old?.rootPath === state.rootPath && previous.get(dll) === prefix &&
            old.assemblyHashes[dll] === state.assemblyHashes[dll] && !old.decompileWarnings.length) continue
        deletedPrefixes.add(prefix)
        if (!ilspy) continue
        const error = await decompileAssembly(ilspy, join(mod.rootPath, dll), managedDir, (path, text) => {
          result.push(scanCsharpFile(`${prefix}/${path}`, text, false))
        })
        if (error) {
          failed.push(basename(dll))
          console.warn(`[decompile] ${mod.packageId}/${dll}: ${error}`)
        }
      }
      state.decompileWarnings = !ilspy && next.size
        ? ['assemblies not decompiled (ilspycmd not installed)']
        : failed.length ? [`${failed.length} assembly(ies) failed to decompile: ${failed.join(', ')}`] : []
      mod.warnings = [...mod.warnings.slice(0, mod.warnings.length - (old?.decompileWarnings.length ?? 0)), ...state.decompileWarnings]
      files.set(mod.packageId, result)
    }
  })
  const results = await Promise.allSettled(workers)
  for (const result of results) if (result.status === 'rejected') throw result.reason
  return { deletedPrefixes, files }
}
