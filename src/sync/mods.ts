import { existsSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, join } from 'node:path'
import { decompileMod } from './mod-assets'
import type { ManifestMod, ModsManifest, ResolvedLoadOrder } from '../types'
import { HARMONY_LIBRARIES, resolveAssemblyOutputNames } from '../utils/decompile'
import { computeEffectiveAssemblies, computeEffectiveFiles, selectLoadFolders } from '../utils/load-folders'
import { escapePackageDirName } from '../utils/mod-discovery'
import { digest, type ModFingerprint } from './fingerprints'

interface DecompileJob {
  next: ManifestMod
  baseWarnings: string[]
  assemblies: string[]
  sourceRoot: string
  outDir: string
}

export async function prepareMods(
  resolved: ResolvedLoadOrder, fingerprints: Map<string, ModFingerprint>,
  previous: ModsManifest | null, gameRoot: string, gameVersion: string, ilspy: string | null,
  decompiledDir: string,
) {
  const active = new Set(resolved.ordered.map(m => m.packageId))
  const before = new Map(previous?.mods.map(m => [m.packageId, m]))
  const changed: string[] = []
  let foldersChanged = false
  const paths = new Set<string>()
  const jobs: DecompileJob[] = []
  const mods = resolved.ordered.map((mod, loadOrder): ManifestMod => {
    const next: ManifestMod = {
      ...mod, loadOrder, inProfile: true,
      assetPath: '', activeFolders: [], effectiveFiles: [], shadowedFiles: [],
      issues: resolved.issues.filter(i => i.packageId === mod.packageId),
    }
    const fp = fingerprints.get(mod.packageId)
    if (!fp) return next
    const dirName = escapePackageDirName(mod.packageId)
    if (!dirName || dirName === '.' || dirName === '..' || paths.has(dirName)) {
      throw new Error('Ambiguous asset directory for ' + mod.packageId)
    }
    paths.add(dirName)
    next.assetPath = 'Mods/' + dirName
    next.fingerprint = fp.fingerprint
    next.statFingerprint = fp.statFingerprint
    next.activeFolders = selectLoadFolders(mod, gameVersion, active)
    const old = before.get(mod.packageId)
    const sameFolders = old && JSON.stringify(old.activeFolders) === JSON.stringify(next.activeFolders)
    if (old && !sameFolders) foldersChanged = true
    const decompiledOut = join(decompiledDir, next.assetPath)
    const oldAssemblies = old?.assemblyHashes ? Object.keys(old.assemblyHashes) : []
    const oldOutputNames = resolveAssemblyOutputNames(oldAssemblies)
    const expectedDirs = ilspy
      ? oldAssemblies
          .filter(dll => !HARMONY_LIBRARIES.has(basename(dll).toLowerCase()))
          .map(dll => join(decompiledOut, oldOutputNames.get(dll)!))
      : []
    const decompiledReady = expectedDirs.length === 0 || (
      Boolean(old?.decompileWarnings?.length)
        ? existsSync(decompiledOut)
        : expectedDirs.every(dir => existsSync(dir))
    )
    if (sameFolders && old.fingerprint === next.fingerprint && decompiledReady) {
      next.effectiveFiles = old.effectiveFiles
      next.shadowedFiles = old.shadowedFiles
      next.assemblyHashes = old.assemblyHashes
      next.decompileWarnings = old.decompileWarnings
      next.warnings = [...mod.warnings, ...(next.decompileWarnings ?? [])]
    } else {
      const files = computeEffectiveFiles(mod.rootPath, next.activeFolders)
      next.effectiveFiles = files.effective
      next.shadowedFiles = files.shadowed
      const assemblies = computeEffectiveAssemblies(mod.rootPath, next.activeFolders)
      const outputNames = resolveAssemblyOutputNames(assemblies)
      next.assemblyHashes = {}
      for (const dll of assemblies) {
        const hash = digest(readFileSync(join(mod.rootPath, dll)))
        next.assemblyHashes[dll] = hash
        const asmName = outputNames.get(dll)!
        if (old?.assemblyHashes?.[dll] !== hash) {
          rmSync(join(decompiledOut, asmName), { recursive: true, force: true })
        }
      }
      jobs.push({ next, baseWarnings: mod.warnings, assemblies, sourceRoot: mod.rootPath, outDir: decompiledOut })
      changed.push(mod.packageId)
    }
    return next
  })

  if (jobs.length > 0) {
    const withDlls = jobs.filter(j => j.assemblies.length > 0).length
    if (ilspy && withDlls > 0) {
      console.error(`[sync] Checking/decompiling C# assemblies across ${withDlls} mod(s)...`)
    }
    let cursor = 0
    let completedDllMods = 0
    const concurrency = Math.min(availableParallelism(), 6)
    const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++]!
        const warnings = await decompileMod(
          ilspy,
          job.assemblies,
          job.sourceRoot,
          job.outDir,
          gameRoot,
          job.assemblies.length > 0 ? () => `[${++completedDllMods}/${withDlls}]` : undefined,
        )
        job.next.decompileWarnings = warnings
        job.next.warnings = [...job.baseWarnings, ...warnings]
      }
    })
    await Promise.all(workers)
  }

  return { mods, changed, foldersChanged }
}
