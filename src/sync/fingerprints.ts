import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { modContentTree } from './mod-assets'
import { resolveManagedDir, VANILLA_ASSEMBLIES } from './vanilla'
import type { ModInfo } from '../types'
import { listXmlFiles } from '../utils/load-folders'
import { compareStrings } from '../utils/compare'

export interface VanillaStatFingerprints {
  xmlStat: string
  sourceStat: string
}

export interface VanillaFingerprints extends VanillaStatFingerprints {
  xml: string
  source: string
}

export function digest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function hashValues(data: unknown): string {
  return digest(JSON.stringify(data))
}

export function statFingerprintMod(mod: ModInfo, activeFolders: string[]): string {
  const files: [string, number, number, number][] = []
  for (const dir of modContentTree(mod, activeFolders)) {
    for (const entry of dir.entries) {
      const name = join(dir.destDir, entry.destName).replaceAll('\\', '/')
      if (entry.directory) {
        files.push([name, -1, 0, 0])
      } else {
        const stat = statSync(join(dir.srcDir, entry.name))
        files.push([name, stat.mtimeMs, stat.ctimeMs, stat.size])
      }
    }
  }
  return hashValues(files.sort(([a], [b]) => compareStrings(a, b)))
}

export function fingerprintMod(
  mod: ModInfo, activeFolders: string[], xmlPaths: string[], assemblyPaths: string[],
  sourcePaths: Set<string>, sourceBuffers: Map<string, Buffer>,
) {
  const files: [string, string | null][] = []
  const hashes = new Map<string, string>()
  for (const dir of modContentTree(mod, activeFolders)) {
    for (const entry of dir.entries) {
      const path = join(dir.srcDir, entry.name)
      const name = join(dir.destDir, entry.destName).replaceAll('\\', '/')
      const bytes = entry.directory ? null : readFileSync(path)
      const hash = bytes === null ? null : digest(bytes)
      files.push([name, hash])
      if (hash !== null && bytes !== null) {
        const rel = relative(mod.rootPath, path).replaceAll('\\', '/')
        const key = process.platform === 'win32' ? rel.toLowerCase() : rel
        hashes.set(key, hash)
        if (sourcePaths.has(key)) sourceBuffers.set(key, bytes)
      }
    }
  }
  const hashFile = (path: string) => hashes.get(process.platform === 'win32' ? path.toLowerCase() : path) ??
    digest(readFileSync(join(mod.rootPath, path)))
  return {
    fingerprint: hashValues(files.sort(([a], [b]) => compareStrings(a, b))),
    xmlFingerprint: hashValues(xmlPaths.map(path => [path, hashFile(path)])),
    assemblyHashes: Object.fromEntries(assemblyPaths.map(path => [path, hashFile(path)])),
  }
}

function vanillaXmlPaths(mods: ModInfo[]): string[] {
  const paths: string[] = []
  for (const mod of mods) {
    if (!mod.dataCategory) continue
    for (const kind of ['Defs', 'Patches']) {
      const dir = join(mod.rootPath, kind)
      if (!existsSync(dir)) continue
      for (const path of listXmlFiles(dir)) paths.push(path)
    }
  }
  return paths
}

export function statVanilla(gameRoot: string, mods: ModInfo[]): VanillaStatFingerprints {
  const xml: [string, number, number, number][] = vanillaXmlPaths(mods).map(path => {
    const stat = statSync(path)
    return [relative(gameRoot, path).replaceAll('\\', '/'), stat.mtimeMs, stat.ctimeMs, stat.size]
  })
  const managedDir = resolveManagedDir(gameRoot)
  const assemblies: [string, number, number, number][] = []
  for (const name of VANILLA_ASSEMBLIES) {
    const path = join(managedDir, name + '.dll')
    if (!existsSync(path)) continue
    const stat = statSync(path)
    assemblies.push([name, stat.mtimeMs, stat.ctimeMs, stat.size])
  }
  return { xmlStat: hashValues(xml), sourceStat: hashValues(assemblies) }
}

export function fingerprintVanillaXml(gameRoot: string, mods: ModInfo[]): string {
  const xml: [string, string][] = vanillaXmlPaths(mods).map(path => [
    relative(gameRoot, path).replaceAll('\\', '/'),
    digest(readFileSync(path)),
  ])
  return hashValues(xml)
}

export function fingerprintVanillaSource(gameRoot: string): string {
  const managedDir = resolveManagedDir(gameRoot)
  const assemblies: [string, string][] = []
  for (const name of VANILLA_ASSEMBLIES) {
    const path = join(managedDir, name + '.dll')
    if (!existsSync(path)) continue
    assemblies.push([name, digest(readFileSync(path))])
  }
  return hashValues(assemblies)
}
