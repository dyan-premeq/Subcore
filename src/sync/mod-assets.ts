import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import type { ModInfo } from '../types'
import { normalizeFolderPath } from '../utils/load-folders'
import { decompileAssembliesAsync } from '../utils/decompile'

/** Content copied at each declared or legacy load root. */
const COPY_DIRS = ['About', 'Defs', 'Patches', 'Source', 'Assemblies', 'Languages'] as const
type ContentDir = (typeof COPY_DIRS)[number]

const ALLOWED_EXTS: Record<ContentDir, readonly string[]> = {
  About: ['.xml'],
  Defs: ['.xml'],
  Patches: ['.xml'],
  Languages: ['.xml', '.txt'],
  Source: ['.cs'],
  Assemblies: ['.dll'],
}

const IGNORED_SOURCE_DIRS = new Set(['bin', 'obj'])

const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

/** The copy and the fingerprint must visit exactly the same source tree. */
export function* modContentTree(mod: ModInfo) {
  const folders = new Set(['.', 'Common', ...mod.versionDirs].map(pathKey))
  for (const entries of Object.values(mod.loadFolders)) {
    for (const entry of entries) {
      if (entry.folderName) folders.add(pathKey(normalizeFolderPath(entry.folderName)))
    }
  }
  const prefixes = new Set<string>()
  for (const folder of folders) {
    const parts = folder.split('/')
    for (let i = 1; i <= parts.length; i++) prefixes.add(parts.slice(0, i).join('/'))
  }

  function* walk(relative: string, destDir: string, section: ContentDir | null): Generator<{
    srcDir: string; destDir: string; entries: { name: string; destName: string; directory: boolean }[]
  }> {
    const srcDir = join(mod.rootPath, relative)
    const entries = []
    const children = []
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const name = entry.name
      const child = relative === '.' ? name : relative + '/' + name
      const contentDir = !section && folders.has(pathKey(relative))
        ? COPY_DIRS.find(dir => dir === 'About' ? name.toLowerCase() === 'about' : pathKey(dir) === pathKey(name)) ?? null
        : null
      const destName = contentDir ?? name
      if (entry.isDirectory()) {
        if (name.startsWith('.')) continue
        if (section === 'Source' && IGNORED_SOURCE_DIRS.has(name.toLowerCase())) continue
        if (!section && !contentDir && !prefixes.has(pathKey(child))) continue
      } else if (entry.isFile()) {
        if (!section) {
          if (relative !== '.' || name.toLowerCase() !== 'loadfolders.xml') continue
        } else {
          if (name.startsWith('.') && section !== 'Assemblies') continue
          if (!ALLOWED_EXTS[section].includes(extname(name).toLowerCase())) continue
        }
      } else {
        continue
      }

      entries.push({ name, destName, directory: entry.isDirectory() })
      if (entry.isDirectory()) children.push({ child, dir: join(destDir, destName), section: section ?? contentDir })
    }
    yield { srcDir, destDir, entries }
    for (const c of children) yield* walk(c.child, c.dir, c.section)
  }

  yield* walk('.', '', null)
}

/** Sync a mod's content tree in place, preserving Source-decompiled for unchanged DLLs. */
export function syncModTree(mod: ModInfo, destRoot: string): void {
  for (const dir of modContentTree(mod)) {
    const destDir = join(destRoot, dir.destDir)
    mkdirSync(destDir, { recursive: true })
    const keep = new Map(dir.entries.map(e => [pathKey(e.destName), e.directory]))
    if (!dir.destDir) keep.set(pathKey('Source-decompiled'), true)
    for (const old of readdirSync(destDir, { withFileTypes: true })) {
      if (keep.get(pathKey(old.name)) !== old.isDirectory()) {
        rmSync(join(destDir, old.name), { recursive: true, force: true })
      }
    }
    for (const { name, destName, directory } of dir.entries) {
      if (directory) continue
      const src = join(dir.srcDir, name)
      const dest = join(destDir, destName)
      copyFileSync(src, dest)
      const source = statSync(src)
      utimesSync(dest, source.atime, source.mtime)
    }
  }
}

export async function decompileMod(
  ilspyCmd: string | null,
  assemblies: string[],
  destRoot: string,
  gameRoot: string,
  progressTag?: () => string,
): Promise<string[]> {
  const stats = await decompileAssembliesAsync(ilspyCmd, assemblies, destRoot, false, gameRoot)
  const tag = progressTag ? ` ${progressTag()}` : ''
  if (stats.decompiled || stats.failed.length) {
    const skippedNote = stats.skipped ? `, ${stats.skipped} skipped` : ''
    console.error(`[decompile]${tag} ${basename(destRoot)}: ${stats.decompiled} decompiled, ${stats.unchanged} unchanged${skippedNote}, ${stats.failed.length} failed.`)
  }
  if (!ilspyCmd && assemblies.length) return ['assemblies not decompiled (ilspycmd not installed)']
  return stats.failed.length
    ? [`${stats.failed.length} assembly(ies) failed to decompile: ${stats.failed.join(', ')}`]
    : []
}
