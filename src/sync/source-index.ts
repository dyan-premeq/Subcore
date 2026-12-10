import { file, Glob } from 'bun'
import type { Database } from 'bun:sqlite'
import { existsSync, readdirSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'
import type { ManifestMod } from '../types'
import { listXmlFiles } from '../utils/load-folders'
import { isIgnoredModSourcePath } from './csharp-index'

export interface SourceIndexInput {
  decompiledDir: string
  vanillaSource: boolean
  vanillaXmlMods: ManifestMod[] | null
  changedMods: ManifestMod[]
  removedPrefixes: string[]
  clearAll: boolean
}

const pathKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)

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

/**
 * Indexes ONLY active corpus text files into contentless FTS5 (source_fts + source_files):
 * - Vanilla Defs, Patches, and decompiled Source
 * - Per-mod About/About.xml, LoadFolders.xml, Source-decompiled, effective Defs & Patches
 *   (activeFolders minus shadowedFiles), and hand-written Source (.cs in root + activeFolders).
 * Skips Languages/, inactive version dirs, shadowedFiles, and binary files.
 */
export async function indexSourceFiles(
  db: Database,
  input: SourceIndexInput,
): Promise<number> {
  const {
    decompiledDir,
    vanillaSource,
    vanillaXmlMods,
    changedMods,
    removedPrefixes,
    clearAll,
  } = input

  if (!clearAll) {
    const deleteFts = db.prepare('DELETE FROM source_fts WHERE rowid IN (SELECT id FROM source_files WHERE path GLOB ?)')
    const deleteFiles = db.prepare('DELETE FROM source_files WHERE path GLOB ?')
    const prefixes = new Set<string>()
    if (vanillaSource) prefixes.add('Source')
    if (vanillaXmlMods !== null) {
      prefixes.add('Defs')
      prefixes.add('Patches')
    }
    for (const mod of changedMods) {
      if (mod.assetPath) prefixes.add(mod.assetPath)
    }
    for (const prefix of removedPrefixes) {
      if (prefix) prefixes.add(prefix)
    }
    for (const prefix of prefixes) {
      // Virtual prefixes contain only letters, digits, dots, slashes and underscores.
      deleteFts.run(prefix + '/*')
      deleteFiles.run(prefix + '/*')
    }
  } else {
    db.run("INSERT INTO source_fts(source_fts) VALUES('delete-all')")
    db.run('DELETE FROM source_files')
  }

  const entries: { virtualPath: string; absPath: string }[] = []
  const seen = new Set<string>()
  const addFile = (virtualPath: string, absPath: string) => {
    const key = pathKey(virtualPath)
    if (seen.has(key)) return
    seen.add(key)
    entries.push({ virtualPath, absPath })
  }

  if (vanillaXmlMods !== null) {
    for (const mod of vanillaXmlMods) {
      if (!mod.dataCategory || !mod.rootPath) continue
      for (const kind of ['Defs', 'Patches'] as const) {
        const dir = join(mod.rootPath, kind)
        if (!existsSync(dir)) continue
        for (const absPath of listXmlFiles(dir)) {
          const rel = relative(dir, absPath).split(sep).join('/')
          addFile(`${kind}/${mod.dataCategory}/${rel}`, absPath)
        }
      }
    }
  }

  if (vanillaSource) {
    const vanillaSourceDir = join(decompiledDir, 'Source')
    if (existsSync(vanillaSourceDir)) {
      for await (const entry of new Glob('**/*').scan({ cwd: vanillaSourceDir, onlyFiles: true })) {
        addFile(posix.join('Source', entry.replaceAll('\\', '/')), join(vanillaSourceDir, entry))
      }
    }
  }

  for (const mod of changedMods) {
    if (!mod.assetPath || !existsSync(mod.rootPath)) continue

    const aboutRel = findCaseInsensitiveFile(mod.rootPath, 'About', 'About.xml')
    if (aboutRel) addFile(`${mod.assetPath}/${aboutRel}`, join(mod.rootPath, aboutRel))

    const loadFoldersRel = findCaseInsensitiveFile(mod.rootPath, 'LoadFolders.xml')
    if (loadFoldersRel) addFile(`${mod.assetPath}/${loadFoldersRel}`, join(mod.rootPath, loadFoldersRel))

    for (const rel of mod.effectiveFiles) {
      addFile(`${mod.assetPath}/${rel}`, join(mod.rootPath, rel))
    }

    for (const folder of new Set(['.', ...mod.activeFolders])) {
      const folderRel = folder === '.' ? 'Source' : `${folder}/Source`
      const sourceDir = join(mod.rootPath, folderRel)
      if (!existsSync(sourceDir)) continue
      for await (const entry of new Glob('**/*.cs').scan({ cwd: sourceDir, onlyFiles: true })) {
        const entryPosix = entry.replaceAll('\\', '/')
        if (isIgnoredModSourcePath(entryPosix)) continue
        addFile(posix.join(mod.assetPath, folderRel, entryPosix), join(sourceDir, entry))
      }
    }

    const decompiledModDir = join(decompiledDir, mod.assetPath)
    if (existsSync(decompiledModDir)) {
      for await (const entry of new Glob('**/*').scan({ cwd: decompiledModDir, onlyFiles: true })) {
        const rel = entry.replaceAll('\\', '/')
        addFile(posix.join(mod.assetPath, 'Source-decompiled', rel), join(decompiledModDir, entry))
      }
    }
  }

  const insertFile = db.prepare('INSERT INTO source_files (path) VALUES (?)')
  const insertFts = db.prepare('INSERT INTO source_fts (rowid, body) VALUES (?, ?)')
  const decoder = new TextDecoder()
  let count = 0
  for (const { virtualPath, absPath } of entries) {
    const buffer = await file(absPath).arrayBuffer()
    // Same binary criterion as rg.
    if (new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8192)).includes(0)) continue
    const { lastInsertRowid } = insertFile.run(virtualPath)
    insertFts.run(lastInsertRowid, decoder.decode(buffer))
    count++
  }
  return count
}
