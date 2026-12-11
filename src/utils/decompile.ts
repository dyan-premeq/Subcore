import { Glob, spawn } from 'bun'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { root } from './env'

export const HARMONY_LIBRARIES = new Set(['0harmony.dll', 'harmonymod.runtimeil.dll'])

const IL_COMMENT_LINE = /^[^\S\r\n]*\/\/IL_[0-9A-Fa-f]+:[^\n]*(?:\n|$)/gm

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
 * 为虚拟反编译目录分配程序集名称；当 DLL 同名时用相对路径区分。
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

export async function decompileAssembly(
  ilspyCmd: string,
  dll: string,
  managedDir: string,
  onSource: (relativePath: string, content: string) => void,
): Promise<string | null> {
  const tempDir = mkdtempSync(join(tmpdir(), 'subcore-'))
  try {
    const proc = spawn([ilspyCmd, '-p', '-r', managedDir, '-o', tempDir, dll, '--disable-updatecheck'], {
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    if (exitCode !== 0) return `ilspycmd exit ${exitCode}: ${stderr.trim().slice(0, 400)}`

    let count = 0
    for (const path of new Glob('**/*').scanSync({ cwd: tempDir, onlyFiles: true, dot: true })) {
      if (!path.toLowerCase().endsWith('.cs')) continue
      const text = readFileSync(join(tempDir, path), 'utf8').replace(IL_COMMENT_LINE, '')
      onSource(path.replaceAll('\\', '/'), text)
      count++
    }
    return count ? null : 'ilspycmd produced no .cs files'
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
