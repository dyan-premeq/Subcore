import { Glob } from 'bun'
import { existsSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { ModInfo } from '../types'

const CONTENT_DIRS = ['About', 'Defs', 'Patches', 'Source', 'Assemblies'] as const
type ContentDir = (typeof CONTENT_DIRS)[number]

const ALLOWED_EXTS: Record<ContentDir, readonly string[]> = {
  About: ['.xml'],
  Defs: ['.xml'],
  Patches: ['.xml'],
  Source: ['.cs'],
  Assemblies: ['.dll'],
}

const IGNORED_SOURCE_DIRS = new Set(['bin', 'obj'])

const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

/** 仅遍历 Mod 根和启用的加载目录。 */
export function* modContentTree(mod: ModInfo, activeFolders: string[]) {
  const folders = new Set(['.', ...activeFolders].map(pathKey))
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
        ? CONTENT_DIRS.find(dir => dir === 'About' ? name.toLowerCase() === 'about' : pathKey(dir) === pathKey(name)) ?? null
        : null
      const destName = contentDir ?? name
      if (entry.isDirectory()) {
        if (name.startsWith('.') && section !== 'Defs' && section !== 'Patches') continue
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

export function isIgnoredModSourcePath(relativePath: string): boolean {
  const parts = relativePath.split('/')
  return parts.some((part, i) => part.startsWith('.') ||
    (i < parts.length - 1 && IGNORED_SOURCE_DIRS.has(part.toLowerCase())))
}

export function handwrittenSourcePaths(rootPath: string, activeFolders: string[]): string[] {
  const paths = new Map<string, string>()
  for (const folder of new Set(['.', ...activeFolders])) {
    const prefix = folder === '.' ? 'Source' : `${folder}/Source`
    const sourceDir = join(rootPath, prefix)
    if (!existsSync(sourceDir)) continue
    for (const entry of new Glob('**/*').scanSync({ cwd: sourceDir, onlyFiles: true })) {
      const relativePath = entry.replaceAll('\\', '/')
      if (!relativePath.toLowerCase().endsWith('.cs') || isIgnoredModSourcePath(relativePath)) continue
      const path = `${prefix}/${relativePath}`
      paths.set(pathKey(path), path)
    }
  }
  return [...paths.values()]
}
