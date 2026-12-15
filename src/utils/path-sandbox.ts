import { file } from 'bun'
import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { getMeta } from '../repositories/meta-repo'
import { listProfileMods } from '../repositories/mods-repo'
import { compareStrings } from './compare'
import { sourcePaths, sourceText } from '../repositories/source-fts-repo'
import { escapePackageDirName } from './mod-discovery'

interface ScopedRoot {
  virtualPrefix: string
  kind: 'vanilla' | 'mod'
  packageId?: string
}

export interface SandboxMount extends ScopedRoot {
  realDir: string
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

  private readonly db: Database

  private constructor(db: Database, mounts: SandboxMount[]) {
    this.db = db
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

  static fromDb(db: Database): PathSandbox {
    const gameRoot = getMeta(db, 'game_root')
    const mounts: SandboxMount[] = []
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
        mounts.push({ virtualPrefix: row.assetPath, realDir: row.rootPath, kind: 'mod', packageId: row.packageId })
      }
    }
    return new PathSandbox(db, mounts)
  }

  readText(virtualPath: string): string {
    const { cleaned } = this.#cleanVirtual(virtualPath)
    return sourceText(this.db, cleaned)
  }

  async readDiskText(virtualPath: string): Promise<string> {
    const fullPath = this.validateAndResolve(virtualPath)
    if ((await stat(fullPath)).isDirectory()) throw errnoError('Path is a directory: ' + virtualPath, 'EISDIR')
    return file(fullPath).text()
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

  async listVirtualDir(virtualPath = '', loadedOnly = true): Promise<VirtualDirEntry[]> {
    const { cleaned, segments } = this.#cleanVirtual(virtualPath)
    if (loadedOnly) {
      const paths = sourcePaths(this.db, cleaned)
      if (paths.length || !cleaned) return immediateChildren(cleaned, paths)
      const exists = this.db.query('SELECT 1 FROM source_files WHERE path = ?').get(cleaned)
      throw exists ? errnoError('Path is not a directory: ' + virtualPath, 'ENOTDIR')
        : errnoError('Directory not found: ' + virtualPath, 'ENOENT')
    }
    if (segments.includes('..')) {
      // Allow '..' only when it resolves cleanly inside a matched mount.
      const resolvedReal = this.validateAndResolve(virtualPath)
      const resolvedVirtual = this.toVirtualPath(resolvedReal)
      if (resolvedVirtual === null) throw traversalError(virtualPath)
      return this.listVirtualDir(resolvedVirtual, false)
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

  resolveScopeMounts(scope: string = 'all'): SandboxMount[] {
    return scopeRoots(this.#mounts, scope)
  }

  /** Rewrites an absolute on-disk path back to its virtual posix path, or null if outside all mounts. */
  toVirtualPath(realPath: string): string | null {
    const resolved = resolve(realPath)
    for (const mount of this.#byReal) {
      if (!isWithinDir(resolved, mount.realDir)) continue
      if (samePath(resolved, mount.realDir)) return mount.virtualPrefix
      const offset = mount.realDir.endsWith(sep) ? mount.realDir.length : mount.realDir.length + 1
      const virtual = `${mount.virtualPrefix}/${resolved.slice(offset).replaceAll('\\', '/')}`
      return virtual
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

function scopeRoots<T extends ScopedRoot>(roots: readonly T[], scope: string): T[] {
  const lower = scope.trim().replace(/^mods\//i, '').toLowerCase()
  if (lower === '' || lower === 'all') return [...roots]
  if (lower === 'vanilla' || lower === 'mods') {
    return roots.filter(root => root.kind === (lower === 'mods' ? 'mod' : 'vanilla'))
  }
  const escaped = `mods/${escapePackageDirName(lower)}`
  return roots.filter(root => root.kind === 'mod' && (root.packageId === lower ||
    root.virtualPrefix.toLowerCase() === escaped || root.virtualPrefix.toLowerCase().startsWith(escaped + '/')))
}

function immediateChildren(parent: string, paths: string[]): VirtualDirEntry[] {
  const prefix = parent === '' ? '' : parent + '/'
  const entries = new Map<string, VirtualDirEntry>()
  for (const path of paths) {
    if (!path.toLowerCase().startsWith(prefix.toLowerCase())) continue
    const suffix = path.slice(prefix.length)
    const [name] = suffix.split('/', 1)
    if (!name || name.startsWith('.')) continue
    entries.set(pathKey(name), { name, type: suffix.includes('/') ? 'directory' : 'file' })
  }
  return sortEntries([...entries.values()])
}

function sortEntries(entries: VirtualDirEntry[]): VirtualDirEntry[] {
  return entries.sort((a, b) =>
    a.type !== b.type
      ? (a.type === 'directory' ? -1 : 1)
      : compareStrings(a.name, b.name),
  )
}
