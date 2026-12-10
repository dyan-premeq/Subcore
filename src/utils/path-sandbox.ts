import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { getMeta } from '../repositories/meta-repo'
import { listProfileMods } from '../repositories/mods-repo'
import { compareStrings } from './compare'
import { decompiledPath } from './env'
import { escapePackageDirName } from './mod-discovery'

export interface SandboxMount {
  /** Virtual posix prefix without leading/trailing slash (e.g. 'Defs/Core', 'Source', 'Mods/foo.bar'). */
  virtualPrefix: string
  /** Absolute directory path on disk. */
  realDir: string
  /** Layer category used for scope resolution. */
  kind: 'vanilla' | 'mod'
  /** Lowercase packageId for mod/official mounts. */
  packageId?: string
}

export interface VirtualDirEntry {
  name: string
  type: 'directory' | 'file'
}

export interface VirtualRoot {
  virtualPrefix: string
  realDir: string
}

const isWin = process.platform === 'win32'
const pathKey = (p: string) => (isWin ? p.toLowerCase() : p)

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

function isWithinDir(fullPath: string, baseDir: string): boolean {
  const normFull = pathKey(fullPath)
  const normBase = pathKey(baseDir)
  if (normFull === normBase) return true
  const prefix = normBase.endsWith(sep) ? normBase : normBase + sep
  return normFull.startsWith(prefix)
}

function traversalError(rawPath: string): Error {
  return new Error(`Path traversal detected: "${rawPath}" attempts to escape mount directory`)
}

function errnoError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

export class PathSandbox {
  readonly #mounts: readonly SandboxMount[]
  readonly #byVirtual: readonly SandboxMount[]
  readonly #byReal: readonly SandboxMount[]

  constructor(mounts: readonly SandboxMount[]) {
    const normalized = mounts.map((m): SandboxMount => {
      const virtualPrefix = m.virtualPrefix.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
      if (!virtualPrefix) throw new Error('SandboxMount virtualPrefix must not be empty')
      return {
        virtualPrefix,
        realDir: resolve(m.realDir),
        kind: m.kind,
        packageId: m.packageId?.toLowerCase(),
      }
    })
    this.#mounts = normalized
    this.#byVirtual = [...normalized].sort((a, b) => b.virtualPrefix.length - a.virtualPrefix.length)
    this.#byReal = [...normalized].sort((a, b) => b.realDir.length - a.realDir.length)
  }

  static fromDb(db: Database, decompiledRoot: string = decompiledPath): PathSandbox {
    const gameRoot = getMeta(db, 'game_root')
    const mounts: SandboxMount[] = [
      { virtualPrefix: 'Source', realDir: join(decompiledRoot, 'Source'), kind: 'vanilla' },
    ]
    for (const row of listProfileMods(db)) {
      if (row.dataCategory) {
        const categoryRoot = row.rootPath || (gameRoot ? join(gameRoot, 'Data', row.dataCategory) : '')
        if (!categoryRoot) continue
        mounts.push(
          {
            virtualPrefix: `Defs/${row.dataCategory}`,
            realDir: join(categoryRoot, 'Defs'),
            kind: 'vanilla',
            packageId: row.packageId,
          },
          {
            virtualPrefix: `Patches/${row.dataCategory}`,
            realDir: join(categoryRoot, 'Patches'),
            kind: 'vanilla',
            packageId: row.packageId,
          },
        )
      } else if (row.assetPath && row.rootPath) {
        mounts.push(
          {
            virtualPrefix: `${row.assetPath}/Source-decompiled`,
            realDir: join(decompiledRoot, row.assetPath),
            kind: 'mod',
            packageId: row.packageId,
          },
          {
            virtualPrefix: row.assetPath,
            realDir: row.rootPath,
            kind: 'mod',
            packageId: row.packageId,
          },
        )
      }
    }
    return new PathSandbox(mounts)
  }

  get mounts(): readonly SandboxMount[] {
    return this.#mounts
  }

  validateAndResolve(virtualPath: string): string {
    const { cleaned, segments } = this.#cleanVirtual(virtualPath)
    const mount = this.#matchMount(cleaned)
    if (!mount) {
      if (segments.includes('..')) throw traversalError(virtualPath)
      if (cleaned === '' || this.#childMounts(cleaned).length > 0) {
        throw errnoError(`Path is a directory: ${virtualPath || '/'}`, 'EISDIR')
      }
      throw errnoError(`File not found: ${virtualPath}`, 'ENOENT')
    }

    const rest = cleaned.length === mount.virtualPrefix.length
      ? ''
      : cleaned.slice(mount.virtualPrefix.length + 1)
    const fullPath = rest ? resolve(mount.realDir, rest) : mount.realDir
    if (!isWithinDir(fullPath, mount.realDir)) {
      throw traversalError(virtualPath)
    }
    return fullPath
  }

  async listVirtualDir(virtualPath: string = ''): Promise<VirtualDirEntry[]> {
    const { cleaned, segments } = this.#cleanVirtual(virtualPath)
    if (segments.includes('..')) {
      // Allow '..' only when it resolves cleanly inside a matched mount.
      const resolvedReal = this.validateAndResolve(virtualPath)
      const resolvedVirtual = this.toVirtualPath(resolvedReal)
      if (resolvedVirtual === null) throw traversalError(virtualPath)
      return this.listVirtualDir(resolvedVirtual)
    }

    const mount = this.#matchMount(cleaned)
    const children = this.#childMounts(cleaned)

    if (mount) {
      const realPath = this.validateAndResolve(cleaned)
      const dirents = await readdir(realPath, { withFileTypes: true })
      const byName = new Map<string, VirtualDirEntry>()
      for (const entry of dirents) {
        if (entry.name.startsWith('.')) continue
        byName.set(pathKey(entry.name), {
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
        })
      }
      for (const child of children) {
        if (!existsSync(child.realDir)) continue
        const rel = child.virtualPrefix.slice(cleaned.length + 1)
        const name = rel.split('/')[0]!
        if (!name.startsWith('.')) {
          byName.set(pathKey(name), { name, type: 'directory' })
        }
      }
      return sortEntries([...byName.values()])
    }

    if (cleaned !== '' && children.length === 0) {
      throw errnoError(`Directory not found: ${virtualPath || '/'}`, 'ENOENT')
    }

    const byName = new Map<string, VirtualDirEntry>()
    for (const child of children) {
      if (!existsSync(child.realDir)) continue
      const rel = cleaned === '' ? child.virtualPrefix : child.virtualPrefix.slice(cleaned.length + 1)
      const name = rel.split('/')[0]!
      if (!name.startsWith('.')) {
        byName.set(pathKey(name), { name, type: 'directory' })
      }
    }
    return sortEntries([...byName.values()])
  }

  /**
   * Resolves a search scope ('all', 'vanilla', 'mods', or a packageId / 'Mods/<packageId>')
   * to its configured SandboxMounts. Returns [] when no active mounts match the scope.
   */
  resolveScopeMounts(scope: string = 'all'): SandboxMount[] {
    const trimmed = scope.trim().replace(/^mods\//i, '')
    const lower = trimmed.toLowerCase()
    if (lower === '' || lower === 'all') return [...this.#mounts]
    if (lower === 'vanilla') return this.#mounts.filter(m => m.kind === 'vanilla')
    if (lower === 'mods') return this.#mounts.filter(m => m.kind === 'mod')

    const escaped = `mods/${escapePackageDirName(lower)}`
    return this.#mounts.filter(m => {
      if (m.kind !== 'mod') return false
      if (m.packageId === lower) return true
      const vp = m.virtualPrefix.toLowerCase()
      return vp === escaped || vp.startsWith(escaped + '/')
    })
  }

  /** Rewrites an absolute on-disk path back to its virtual posix path, or null if outside all mounts. */
  toVirtualPath(realPath: string): string | null {
    const resolved = resolve(realPath)
    for (const mount of this.#byReal) {
      if (!isWithinDir(resolved, mount.realDir)) continue
      if (samePath(resolved, mount.realDir)) return mount.virtualPrefix
      const offset = mount.realDir.endsWith(sep) ? mount.realDir.length : mount.realDir.length + 1
      return `${mount.virtualPrefix}/${resolved.slice(offset).replaceAll('\\', '/')}`
    }
    return null
  }

  #cleanVirtual(rawPath: string): { cleaned: string; segments: string[] } {
    if (
      rawPath.includes('\0') ||
      rawPath.startsWith('/') ||
      rawPath.startsWith('\\') ||
      /^[A-Za-z]:/.test(rawPath)
    ) {
      throw traversalError(rawPath)
    }
    const segments: string[] = []
    for (const part of rawPath.split(/[/\\]+/)) {
      if (part === '' || part === '.') continue
      if (/^[A-Za-z]:/.test(part)) throw traversalError(rawPath)
      segments.push(part)
    }
    return { cleaned: segments.join('/'), segments }
  }

  #matchMount(cleaned: string): SandboxMount | undefined {
    if (cleaned === '') return undefined
    const lower = cleaned.toLowerCase()
    return this.#byVirtual.find(m => {
      const prefix = m.virtualPrefix.toLowerCase()
      return lower === prefix || lower.startsWith(prefix + '/')
    })
  }

  #childMounts(cleaned: string): SandboxMount[] {
    if (cleaned === '') return [...this.#mounts]
    const prefix = cleaned.toLowerCase() + '/'
    return this.#mounts.filter(m => m.virtualPrefix.toLowerCase().startsWith(prefix))
  }
}

function sortEntries(entries: VirtualDirEntry[]): VirtualDirEntry[] {
  return entries.sort((a, b) =>
    a.type !== b.type
      ? (a.type === 'directory' ? -1 : 1)
      : compareStrings(a.name, b.name),
  )
}
