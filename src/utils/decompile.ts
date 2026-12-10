// Decompile each mod assembly to a single C# file for indexing.

import { spawn, spawnSync } from 'bun'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

function prepareDecompileTargets(assemblies: string[], outDir: string) {
  const targets = assemblies.filter(path =>
    !HARMONY_LIBRARIES.has(basename(path).toLowerCase()))
  const skipped = assemblies.length - targets.length
  const outputName = (dll: string) => basename(dll).replace(/\.dll$/i, '.decompiled.cs')
  const outputs = new Set(targets.map(outputName))
  if (existsSync(outDir)) {
    for (const name of readdirSync(outDir)) {
      if (name.endsWith('.decompiled.cs') && !outputs.has(name)) rmSync(join(outDir, name))
    }
    if (readdirSync(outDir).length === 0) rmSync(outDir, { recursive: true, force: true })
  }
  return { targets, skipped, outputName }
}

function resolveDecompilePlan(
  relativeDll: string,
  sourceRoot: string,
  outDir: string,
  outputName: (dll: string) => string,
  full: boolean,
) {
  const dllName = basename(relativeDll)
  const srcDll = join(sourceRoot, relativeDll)
  if (!existsSync(srcDll)) return { action: 'missing' as const }

  const outPath = join(outDir, outputName(relativeDll))
  if (!full && existsSync(outPath) &&
      statSync(outPath).mtimeMs >= statSync(srcDll).mtimeMs) {
    return { action: 'unchanged' as const }
  }
  return { action: 'run' as const, dllName, srcDll, outPath }
}

function finalizeDecompileResult(
  exitCode: number,
  relativeDll: string,
  dllName: string,
  outPath: string,
  stats: DecompileStats,
): void {
  if (exitCode !== 0 || !existsSync(outPath)) {
    // drop partial output so the incremental check never caches a failure
    if (existsSync(outPath)) rmSync(outPath)
    console.warn(
      `[decompile] ilspycmd failed on ${relativeDll} (exit ${exitCode}) — skipped.`,
    )
    stats.failed.push(dllName)
    return
  }

  stripIlComments(outPath)
  stats.decompiled += 1
}

/**
 * Decompiles `assemblies` (mod-root-relative dll paths, as returned by
 * computeEffectiveAssemblies) from `sourceRoot` directly into `outDir`.
 * Incremental: an existing output newer than its dll is kept. Obsolete outputs
 * are pruned even when ilspycmd is missing.
 */
export function decompileAssemblies(
  ilspyCmd: string | null,
  assemblies: string[],
  sourceRoot: string,
  outDir: string,
  full = false,
  gameRoot?: string,
): DecompileStats {
  const { targets, skipped, outputName } = prepareDecompileTargets(assemblies, outDir)
  const stats: DecompileStats = { decompiled: 0, unchanged: 0, skipped, failed: [] }
  if (!ilspyCmd) return stats
  const references = gameRoot && existsSync(gameRoot) ? ['-r', gameRoot] : []
  for (const relativeDll of targets) {
    const plan = resolveDecompilePlan(relativeDll, sourceRoot, outDir, outputName, full)
    if (plan.action === 'missing') continue
    if (plan.action === 'unchanged') {
      stats.unchanged += 1
      continue
    }
    mkdirSync(outDir, { recursive: true })
    const result = spawnSync({
      cmd: [ilspyCmd, ...references, '-o', outDir, plan.srcDll, '--disable-updatecheck'],
      stdout: 'ignore',
      stderr: 'pipe',
    })
    finalizeDecompileResult(result.exitCode, relativeDll, plan.dllName, plan.outPath, stats)
  }
  if (existsSync(outDir) && readdirSync(outDir).length === 0) rmSync(outDir, { recursive: true, force: true })

  return stats
}

/** Async variant used by parallel mod preparation during full/incremental sync. */
export async function decompileAssembliesAsync(
  ilspyCmd: string | null,
  assemblies: string[],
  sourceRoot: string,
  outDir: string,
  full = false,
  gameRoot?: string,
): Promise<DecompileStats> {
  const { targets, skipped, outputName } = prepareDecompileTargets(assemblies, outDir)
  const stats: DecompileStats = { decompiled: 0, unchanged: 0, skipped, failed: [] }
  if (!ilspyCmd) return stats
  const references = gameRoot && existsSync(gameRoot) ? ['-r', gameRoot] : []
  for (const relativeDll of targets) {
    const plan = resolveDecompilePlan(relativeDll, sourceRoot, outDir, outputName, full)
    if (plan.action === 'missing') continue
    if (plan.action === 'unchanged') {
      stats.unchanged += 1
      continue
    }
    mkdirSync(outDir, { recursive: true })
    const proc = spawn([ilspyCmd, ...references, '-o', outDir, plan.srcDll, '--disable-updatecheck'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const exitCode = await proc.exited
    finalizeDecompileResult(exitCode, relativeDll, plan.dllName, plan.outPath, stats)
  }
  if (existsSync(outDir) && readdirSync(outDir).length === 0) rmSync(outDir, { recursive: true, force: true })

  return stats
}
