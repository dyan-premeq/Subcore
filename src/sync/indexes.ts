import type { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { getModByPackageId, insertFromManifest, listProfileMods } from '../repositories/mods-repo'
import type { ModsManifest } from '../types'
import { conditionResults, XmlConditions, type XmlPredicates } from '../utils/xml-conditions'
import { hashValues } from './fingerprints'

function xmlOwners(manifest: ModsManifest) {
  return manifest.mods.filter(m => m.dataCategory || m.effectiveFiles.length)
    .map(m => [m.packageId, m.dataCategory, m.fingerprint])
}

interface IndexUpdate {
  full: boolean
  changed: string[]
  foldersChanged: boolean
  vanillaXml: boolean
  vanillaSource: boolean
  predicates?: XmlPredicates
}

export async function refreshIndexes(
  db: Database, manifest: ModsManifest, prior: ModsManifest | null, update: IndexUpdate,
  assets: string,
) {
  const { full, vanillaSource, vanillaXml, foldersChanged, changed } = update
  const before = listProfileMods(db)
  const mods = manifest.mods
  const active = new Set(mods.map(m => m.packageId))
  insertFromManifest(db, manifest)
  const removed = before.filter(row => row.assetPath && !active.has(row.packageId))
  const changedPackages = new Set(changed)
  const localDirs = mods.filter(m => changedPackages.has(m.packageId)).map(m => m.assetPath)
  const directory = (prefix: string) => ({ prefix, dir: join(assets, prefix) })
  const codeDirs = (vanillaSource ? ['Source', ...localDirs] : localDirs).map(directory)
  const ids: (number | null)[] = [...removed.map(m => m.modId), ...changed.map(id => getModByPackageId(db, id)!.modId)]
  if (vanillaSource) ids.push(null)
  if (codeDirs.length || removed.length) {
    const { indexCsharp } = await import('./csharp-index')
    await indexCsharp(db, codeDirs, ids, full)
  }
  const sourceDirs = vanillaXml ? [...codeDirs, directory('Defs'), directory('Patches')] : codeDirs
  if (sourceDirs.length || removed.length) {
    console.error('[sync] Indexing full-text source files...')
    const { indexSourceFiles } = await import('./source-index')
    const ftsCount = await indexSourceFiles(db, sourceDirs, removed.map(m => m.assetPath), full)
    console.error(`[sync] Indexed ${ftsCount} source files into FTS5.`)
  }

  let predicates = update.predicates
  const xmlRebuilt = !prior || !predicates || vanillaXml || foldersChanged ||
    hashValues(xmlOwners(prior)) !== hashValues(xmlOwners(manifest)) ||
    hashValues(conditionResults(predicates, prior.mods)) !== hashValues(conditionResults(predicates, mods))
  if (xmlRebuilt) {
    console.error('[sync] Evaluating XML Defs, PatchOperations & inheritance...')
    const { indexXml } = await import('./xml-index')
    const trace = new XmlConditions()
    await indexXml(db, manifest, assets, trace)
    predicates = trace.snapshot()
  } else if (before.some(row => manifest.mods[row.loadOrder]?.packageId !== row.packageId)) {
    // XML owners retain relative order, but a code-only insertion can shift their published order numbers.
    for (const table of ['defs', 'final_defs']) {
      db.run('UPDATE ' + table + ' AS d SET loadOrder=m.loadOrder FROM mods m WHERE d.modId=m.modId AND d.loadOrder<>m.loadOrder')
    }
  }
  return { removedMods: removed.map(m => m.packageId), xmlRebuilt, predicates }
}
