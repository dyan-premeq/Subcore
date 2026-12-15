import { file } from 'bun'
import type { Database } from 'bun:sqlite'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { SyncMod } from '../types'
import { replaceCsharpIndex } from '../repositories/csharp-repo'
import { replaceHarmonyPatches } from '../repositories/harmony-repo'
import { compressText } from '../utils/compress'
import { listXmlFiles } from '../utils/load-folders'
import { analyzeCsharp } from './csharp-index'

export interface SourceEntry {
  path: string
  text: string
  symbols?: ReturnType<typeof analyzeCsharp>
}

export function scanCsharpFile(path: string, text: string, skipHarmony: boolean): SourceEntry {
  return { path, text, symbols: analyzeCsharp(text, skipHarmony) }
}

/** 一个路径范围内同时撤销源码、符号、Harmony 和 FTS 记录。 */
export function clearSourcePrefix(db: Database, prefix: string, except?: string): void {
  const range = [prefix + '/', prefix + '0']
  const args = except ? [...range, except + '/', except + '0'] : range
  const where = (column: string) => `${column} >= ? AND ${column} < ?${except ? ` AND NOT (${column} >= ? AND ${column} < ?)` : ''}`
  db.run(`DELETE FROM source_fts WHERE rowid IN (SELECT id FROM source_files WHERE ${where('path')})`, args)
  db.run(`DELETE FROM source_files WHERE ${where('path')}`, args)
  db.run(`DELETE FROM csharp_index WHERE ${where('filePath')}`, args)
  db.run(`DELETE FROM harmony_patches WHERE ${where('filePath')}`, args)
}

export function sourceWriter(db: Database) {
  const insertFile = db.prepare('INSERT INTO source_files (path, content) VALUES (?, ?)')
  const insertFts = db.prepare('INSERT INTO source_fts (rowid, body) VALUES (?, ?)')
  function writeText(path: string, text: string) {
    const { lastInsertRowid } = insertFile.run(path, compressText(text))
    insertFts.run(lastInsertRowid, text)
  }
  return {
    writeText,
    writeCsharp(entries: SourceEntry[], modId: number | null) {
      for (const entry of entries) {
        writeText(entry.path, entry.text)
      }
      replaceCsharpIndex(db, entries.flatMap(({ path: filePath, symbols }) =>
        symbols?.types.map(row => ({ ...row, filePath, modId })) ?? []))
      replaceHarmonyPatches(db, entries.flatMap(({ path: filePath, symbols }) =>
        symbols?.patches.map(row => ({ ...row, filePath, modId })) ?? []))
    },
  }
}

function findCaseInsensitiveFile(rootDir: string, ...segments: string[]): string | null {
  let current = rootDir
  const actual: string[] = []
  for (let i = 0; i < segments.length; i++) {
    const wanted = segments[i]!
    if (!existsSync(current)) return null
    const entries = readdirSync(current, { withFileTypes: true })
    const match = entries.find(e => e.name === wanted)
      ?? entries.find(e => e.name.toLowerCase() === wanted.toLowerCase())
    if (!match) return null
    const isLast = i === segments.length - 1
    if (isLast ? !match.isFile() : !match.isDirectory()) return null
    actual.push(match.name)
    current = join(current, match.name)
  }
  return actual.join('/')
}

export async function indexSourceXml(
  writeText: (path: string, text: string) => void, vanilla: SyncMod[], mods: SyncMod[],
): Promise<void> {
  const seen = new Set<string>()
  async function add(path: string, absolute: string) {
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    if (seen.has(key)) return
    seen.add(key)
    writeText(path, await file(absolute).text())
  }

  for (const mod of vanilla) {
    for (const kind of ['Defs', 'Patches']) {
      const dir = join(mod.rootPath, kind)
      if (!existsSync(dir)) continue
      for (const path of listXmlFiles(dir)) {
        await add(`${kind}/${mod.dataCategory}/${relative(dir, path).split(sep).join('/')}`, path)
      }
    }
  }
  for (const mod of mods) {
    const paths = [findCaseInsensitiveFile(mod.rootPath, 'About', 'About.xml'),
      findCaseInsensitiveFile(mod.rootPath, 'LoadFolders.xml'), ...mod.sync!.effectiveFiles]
    for (const path of paths) {
      if (path) await add(`${mod.assetPath}/${path}`, join(mod.rootPath, path))
    }
  }
}
