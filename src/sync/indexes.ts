import type { Database } from 'bun:sqlite'
import { getModByPackageId, insertFromManifest, listProfileMods } from '../repositories/mods-repo'
import type { ModsManifest } from '../types'
import { conditionResults, XmlConditions, type XmlPredicates } from '../utils/xml-conditions'
import { hashValues } from './fingerprints'

function xmlOwners(manifest: ModsManifest) {
  return manifest.mods.filter(m => m.dataCategory || m.effectiveFiles.length)
    .map(m => [m.packageId, m.dataCategory, m.fingerprint])
}

function activeDataCategories(manifest: ModsManifest | null): string {
  return manifest?.mods
    .filter(m => m.dataCategory)
    .map(m => `${m.dataCategory}:${m.rootPath}`)
    .join('\0') ?? ''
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
  decompiledDir: string,
) {
  const { full, vanillaSource, vanillaXml, foldersChanged, changed } = update
  const before = listProfileMods(db)
  const mods = manifest.mods
  const active = new Set(mods.map(m => m.packageId))
  insertFromManifest(db, manifest)
  const removed = before.filter(row => row.assetPath && !active.has(row.packageId))
  const changedPackages = new Set(changed)
  const changedMods = mods.filter(m => m.assetPath && changedPackages.has(m.packageId))

  const ids: (number | null)[] = [
    ...removed.map(m => m.modId),
    ...changedMods.map(m => getModByPackageId(db, m.packageId)!.modId),
  ]
  if (vanillaSource) ids.push(null)
  if (full || vanillaSource || changedMods.length || removed.length) {
    const { indexCsharp } = await import('./csharp-index')
    await indexCsharp(db, {
      decompiledDir,
      vanillaSource,
      mods: changedMods,
      changedIds: ids,
      clearAll: full,
    })
  }

  const vanillaXmlChanged = full || vanillaXml || activeDataCategories(prior) !== activeDataCategories(manifest)
  if (full || vanillaSource || vanillaXmlChanged || changedMods.length || removed.length) {
    console.error('[sync] Indexing full-text source files...')
    const { indexSourceFiles } = await import('./source-index')
    const ftsCount = await indexSourceFiles(db, {
      decompiledDir,
      vanillaSource,
      vanillaXmlMods: vanillaXmlChanged ? mods.filter(m => Boolean(m.dataCategory)) : null,
      changedMods,
      removedPrefixes: removed.map(m => m.assetPath),
      clearAll: full,
    })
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
    await indexXml(db, manifest, trace)
    predicates = trace.snapshot()
  } else if (before.some(row => manifest.mods[row.loadOrder]?.packageId !== row.packageId)) {
    // XML owners retain relative order, but a code-only insertion can shift their published order numbers.
    for (const table of ['defs', 'final_defs']) {
      db.run('UPDATE ' + table + ' AS d SET loadOrder=m.loadOrder FROM mods m WHERE d.modId=m.modId AND d.loadOrder<>m.loadOrder')
    }
  }
  return { removedMods: removed.map(m => m.packageId), xmlRebuilt, predicates }
}
