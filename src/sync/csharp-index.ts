import { CSHARP_TYPE_DECLARATION } from '../utils/csharp-type'
import { file, Glob } from 'bun'
import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { ManifestMod } from '../types'
import { replaceCsharpIndex, type CsharpInsertRow } from '../repositories/csharp-repo'
import { replaceHarmonyPatches, type HarmonyInsertRow } from '../repositories/harmony-repo'
import { extractHarmonyPatches } from '../utils/harmony-parse'

export interface CsharpIndexInput {
  decompiledDir: string
  vanillaSource: boolean
  mods: ManifestMod[]
  changedIds: (number | null)[]
  clearAll: boolean
}

interface CsharpScanTarget {
  dir: string
  prefix: string
  modId: number | null
  filterSourceTree: boolean
}

const pathKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)

export function isIgnoredModSourcePath(relPosix: string): boolean {
  const parts = relPosix.split('/')
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (part.startsWith('.')) return true
    if (i < parts.length - 1) {
      const lower = part.toLowerCase()
      if (lower === 'bin' || lower === 'obj') return true
    }
  }
  return false
}

export async function indexCsharp(db: Database, input: CsharpIndexInput): Promise<void> {
  const { decompiledDir, vanillaSource, mods, changedIds, clearAll } = input
  const modIdByPackage = loadModIdByPackage(db)

  if (!clearAll) {
    for (const id of changedIds) {
      db.query('DELETE FROM csharp_index WHERE modId IS ?').run(id)
      db.query('DELETE FROM harmony_patches WHERE modId IS ?').run(id)
    }
  } else {
    db.run('DELETE FROM csharp_index')
    db.run('DELETE FROM harmony_patches')
  }

  const targets: CsharpScanTarget[] = []
  if (vanillaSource) {
    const vanillaDir = join(decompiledDir, 'Source')
    if (existsSync(vanillaDir)) {
      targets.push({ dir: vanillaDir, prefix: 'Source', modId: null, filterSourceTree: false })
    }
  }

  for (const mod of mods) {
    if (!mod.assetPath) continue
    const modId = modIdByPackage.get(mod.packageId)
    if (modId === undefined) {
      throw new Error(`C# indexing unknown mod '${mod.packageId}'`)
    }

    for (const folder of new Set(['.', ...mod.activeFolders])) {
      const folderRel = folder === '.' ? 'Source' : `${folder}/Source`
      const sourceDir = join(mod.rootPath, folderRel)
      if (existsSync(sourceDir)) {
        targets.push({
          dir: sourceDir,
          prefix: posix.join(mod.assetPath, folderRel),
          modId,
          filterSourceTree: true,
        })
      }
    }

    const decompiledModDir = join(decompiledDir, mod.assetPath)
    if (existsSync(decompiledModDir)) {
      targets.push({
        dir: decompiledModDir,
        prefix: `${mod.assetPath}/Source-decompiled`,
        modId,
        filterSourceTree: false,
      })
    }
  }

  let fileCount = 0
  let typeCount = 0
  const typeRows: CsharpInsertRow[] = []
  const harmonyRows: HarmonyInsertRow[] = []
  const seenPaths = new Set<string>()

  for (const { dir, prefix, modId, filterSourceTree } of targets) {
    for await (const entry of new Glob('**/*.cs').scan({ cwd: dir, onlyFiles: true })) {
      const entryPosix = entry.replaceAll('\\', '/')
      if (filterSourceTree && isIgnoredModSourcePath(entryPosix)) continue
      const relativePath = posix.join(prefix, entryPosix)
      const key = pathKey(relativePath)
      if (seenPaths.has(key)) continue
      seenPaths.add(key)

      fileCount += 1

      // A partial index is invalid, so source read errors must abort the rebuild.
      const content = await file(join(dir, entry)).text()

      const patches = extractHarmonyPatches(content)
      for (const patch of patches) {
        harmonyRows.push({ ...patch, modId, filePath: relativePath })
      }

      const lines = content.split(/\r?\n/)
      lines.forEach((line, index) => {
        const match = line.match(CSHARP_TYPE_DECLARATION)
        if (match) {
          typeRows.push({
            typeName: match[1],
            filePath: relativePath,
            startLine: index, // 0-indexed
            modId,
          })
          typeCount++
        }
      })
    }
  }

  console.error(
    `Found ${fileCount} files / ${typeCount} types / ${harmonyRows.length} harmony patches. Writing to DB...`,
  )

  replaceCsharpIndex(db, typeRows)
  replaceHarmonyPatches(db, harmonyRows)
  console.error(`Indexing complete.`)
}

function loadModIdByPackage(db: Database): Map<string, number> {
  const rows = db
    .query<{ modId: number; packageId: string }, []>('SELECT modId, packageId FROM mods')
    .all()
  return new Map(rows.map(row => [row.packageId, row.modId]))
}
