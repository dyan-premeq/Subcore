// Decompile mod assemblies to per-type C# project trees via ilspycmd -p.

import { Glob, spawn } from 'bun'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { root } from './env'

export interface DecompileStats {
  decompiled: number
  unchanged: number
  skipped: number
  /** Basenames of dlls ilspycmd failed on; drives mod.warnings. */
  failed: string[]
}

export const HARMONY_LIBRARIES = new Set(['0harmony.dll', 'harmonymod.runtimeil.dll'])

const IL_COMMENT_LINE = /^\s*\/\/IL_[0-9A-Fa-f]+:/
const pathKey = (name: string) => (process.platform === 'win32' ? name.toLowerCase() : name)

/**
 * Resolves the directory containing vanilla managed assemblies across
 * RimWorld 1.7 (Waylith, DLLs in gameRoot) and RimWorld 1.6 (Unity Mono,
 * DLLs in platform-specific Managed directories).
 */
export function resolveManagedDir(gameRoot: string): string {
  const candidates = [
    gameRoot,
    join(gameRoot, 'RimWorldWin64_Data', 'Managed'),
    join(gameRoot, 'RimWorldLinux_Data', 'Managed'),
    join(gameRoot, 'RimWorldMac.app', 'Contents', 'Resources', 'Data', 'Managed'),
    join(gameRoot, 'Data', 'Managed'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'Assembly-CSharp.dll'))) return dir
  }
  return gameRoot
}

/**
 * Rewrites `path` without ilspycmd's `//IL_xxxx: Unknown result type...` noise
 * lines (2354 in one observed file). Must happen at build time, before the
 * csharp index bakes `startLine`, so served line numbers stay in sync with the
 * file.
 */
export function stripIlComments(path: string): void {
  const lines = readFileSync(path, 'utf8').split('\n')
  const kept = lines.filter((line) => !IL_COMMENT_LINE.test(line))
  if (kept.length !== lines.length) writeFileSync(path, kept.join('\n'))
}

export function findIlspycmd(binDir = join(root, 'bin')): string | null {
  const bundled = join(binDir, process.platform === 'win32' ? 'ilspycmd.exe' : 'ilspycmd')
  if (existsSync(bundled)) return bundled
  return Bun.which('ilspycmd')
}

function safeAssemblyBaseName(relativeDll: string): string {
  const raw = basename(relativeDll).replace(/\.dll$/i, '')
  return !raw || raw === '.' || raw === '..' ? '_assembly' : raw
}

/**
 * Maps each effective mod-root-relative DLL path to its per-assembly output
 * subdirectory name under `<decompiledDir>/Mods/<escapedPkg>/`.
 * Uses the DLL basename (without `.dll`) when unique across `assemblies`, or
 * disambiguates colliding basenames using the sanitized relative path.
 */
export function resolveAssemblyOutputNames(assemblies: string[]): Map<string, string> {
  const counts = new Map<string, number>()
  for (const dll of assemblies) {
    const key = safeAssemblyBaseName(dll).toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  const usedLower = new Set<string>()
  const names = new Map<string, string>()

  for (const dll of assemblies) {
    const base = safeAssemblyBaseName(dll)
    if (counts.get(base.toLowerCase()) === 1) {
      usedLower.add(base.toLowerCase())
      names.set(dll, base)
    }
  }

  for (const dll of assemblies) {
    if (names.has(dll)) continue
    const base = safeAssemblyBaseName(dll)
    const slug = dll
      .replace(/\.dll$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
    const baseName = slug && slug !== '.' && slug !== '..' ? slug : `${base}_asm`
    let candidate = baseName
    let suffix = 2
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${baseName}_${suffix++}`
    }
    usedLower.add(candidate.toLowerCase())
    names.set(dll, candidate)
  }

  return names
}

function hasDecompiledCs(dir: string): boolean {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return false
  for (const _ of new Glob('**/*.cs').scanSync({ cwd: dir, onlyFiles: true })) {
    return true
  }
  return false
}

function prepareDecompileTargets(assemblies: string[], outDir: string) {
  const targets = assemblies.filter(path =>
    !HARMONY_LIBRARIES.has(basename(path).toLowerCase()))
  const skipped = assemblies.length - targets.length
  const outputNames = resolveAssemblyOutputNames(assemblies)
  const expectedDirs = new Set(targets.map(dll => pathKey(outputNames.get(dll)!)))
  if (existsSync(outDir)) {
    for (const entry of readdirSync(outDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !expectedDirs.has(pathKey(entry.name))) {
        rmSync(join(outDir, entry.name), { recursive: true, force: true })
      }
    }
    if (readdirSync(outDir).length === 0) rmSync(outDir, { recursive: true, force: true })
  }
  return { targets, skipped, outputNames }
}

/**
 * Decompiles `assemblies` (mod-root-relative dll paths, as returned by
 * computeEffectiveAssemblies) from `sourceRoot` into `<outDir>/<asmName>/`
 * per-type C# trees via `ilspycmd -p`.
 * Incremental: existing `<outDir>/<asmName>` directories containing `.cs` files
 * are kept unless `full` is set (mods.ts deletes stale dirs when hashes change).
 * Obsolete entries in `outDir` are pruned even when ilspycmd is missing.
 */
export async function decompileAssembliesAsync(
  ilspyCmd: string | null,
  assemblies: string[],
  sourceRoot: string,
  outDir: string,
  full = false,
  gameRoot?: string,
): Promise<DecompileStats> {
  const { targets, skipped, outputNames } = prepareDecompileTargets(assemblies, outDir)
  const stats: DecompileStats = { decompiled: 0, unchanged: 0, skipped, failed: [] }
  if (!ilspyCmd) return stats
  const managedDir = gameRoot ? resolveManagedDir(gameRoot) : undefined
  const references = managedDir && existsSync(managedDir) ? ['-r', managedDir] : []

  for (const relativeDll of targets) {
    const dllName = basename(relativeDll)
    const srcDll = join(sourceRoot, relativeDll)
    if (!existsSync(srcDll)) continue

    const asmName = outputNames.get(relativeDll)!
    const asmOutDir = join(outDir, asmName)
    if (!full && hasDecompiledCs(asmOutDir)) {
      stats.unchanged += 1
      continue
    }

    const tempDir = `${asmOutDir}.partial`
    rmSync(tempDir, { recursive: true, force: true })
    mkdirSync(tempDir, { recursive: true })
    const proc = spawn([ilspyCmd, '-p', ...references, '-o', tempDir, srcDll, '--disable-updatecheck'], {
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const [exitCode, stderrText] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    if (exitCode !== 0) {
      rmSync(tempDir, { recursive: true, force: true })
      const trimmed = stderrText.trim()
      const detail = trimmed
        ? `: ${trimmed.length > 400 ? trimmed.slice(0, 400) + '...' : trimmed}`
        : ''
      console.warn(
        `[decompile] ilspycmd failed on ${relativeDll} (exit ${exitCode}) — skipped${detail}`,
      )
      stats.failed.push(dllName)
      continue
    }

    let csCount = 0
    for (const filePath of new Glob('**/*').scanSync({ cwd: tempDir, absolute: true, onlyFiles: true, dot: true })) {
      if (filePath.toLowerCase().endsWith('.cs')) {
        stripIlComments(filePath)
        csCount++
      } else {
        rmSync(filePath, { force: true })
      }
    }
    if (csCount === 0) {
      rmSync(tempDir, { recursive: true, force: true })
      console.warn(
        `[decompile] ilspycmd produced no .cs files for ${relativeDll} — skipped`,
      )
      stats.failed.push(dllName)
      continue
    }
    rmSync(asmOutDir, { recursive: true, force: true })
    renameSync(tempDir, asmOutDir)
    stats.decompiled += 1
  }

  if (existsSync(outDir) && readdirSync(outDir).length === 0) {
    rmSync(outDir, { recursive: true, force: true })
  }

  return stats
}
