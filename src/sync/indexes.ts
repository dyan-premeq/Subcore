import type { Database } from 'bun:sqlite'
import { getModByPackageId, listProfileMods, publishMods } from '../repositories/mods-repo'
import type { ModInfo, SyncMod } from '../types'
import { conditionResults, XmlConditions, type XmlPredicates } from '../utils/xml-conditions'
import { hashValues } from './fingerprints'
import { clearSourcePrefix, indexSourceXml, sourceWriter, type SourceEntry } from './source-index'
import { indexXml } from './xml-index'

function xmlOwners(mods: SyncMod[]): string {
  return hashValues(mods.filter(mod => mod.dataCategory || mod.sync?.effectiveFiles.length)
    .map(mod => [mod.packageId, mod.dataCategory, mod.sync?.xmlFingerprint]))
}

export interface XmlIndexState {
  owners: string
  predicates: XmlPredicates
  conditions: string
}

interface IndexUpdate {
  mods: SyncMod[]
  discovered: ModInfo[]
  changed: SyncMod[]
  vanillaXml: boolean
  vanillaSource: SourceEntry[] | null
  handwritten: Map<string, SourceEntry[]>
  decompiled: Map<string, SourceEntry[]>
  deletedPrefixes: Set<string>
  xml?: XmlIndexState
}

export async function refreshIndexes(db: Database, update: IndexUpdate) {
  const { mods, discovered, changed, vanillaXml, vanillaSource } = update
  const before = listProfileMods(db)
  const active = new Set(mods.map(mod => mod.packageId))
  const removed = before.filter(mod => !active.has(mod.packageId))
  publishMods(db, mods, discovered)

  for (const mod of removed) if (mod.assetPath) clearSourcePrefix(db, mod.assetPath)
  for (const mod of changed) clearSourcePrefix(db, mod.assetPath, `${mod.assetPath}/Source-decompiled`)
  for (const prefix of update.deletedPrefixes) clearSourcePrefix(db, prefix)
  if (vanillaSource !== null) clearSourcePrefix(db, 'Source')
  if (vanillaXml) {
    clearSourcePrefix(db, 'Defs')
    clearSourcePrefix(db, 'Patches')
  }

  const writer = sourceWriter(db)
  if (vanillaSource !== null) writer.writeCsharp(vanillaSource, null)
  for (const mod of changed) {
    const { modId } = getModByPackageId(db, mod.packageId)!
    writer.writeCsharp(update.handwritten.get(mod.packageId) ?? [], modId)
    writer.writeCsharp(update.decompiled.get(mod.packageId) ?? [], modId)
  }
  await indexSourceXml(writer.writeText, vanillaXml ? mods.filter(mod => mod.dataCategory) : [], changed)

  const owners = xmlOwners(mods)
  let xml = update.xml
  const xmlRebuilt = !xml || vanillaXml || xml.owners !== owners ||
    hashValues(conditionResults(xml.predicates, mods)) !== xml.conditions
  if (xmlRebuilt) {
    console.error('[sync] Evaluating XML Defs, PatchOperations & inheritance...')
    const trace = new XmlConditions()
    await indexXml(db, mods, trace)
    const predicates = trace.snapshot()
    xml = { owners, predicates, conditions: hashValues(conditionResults(predicates, mods)) }
  } else if (before.some(row => mods[row.loadOrder]?.packageId !== row.packageId)) {
    // 插入只含代码的 Mod 时，XML 内容不变，但已发布的加载序号可能改变。
    for (const table of ['defs', 'final_defs']) {
      db.run(`UPDATE ${table} AS d SET loadOrder=m.loadOrder FROM mods m WHERE d.modId=m.modId AND d.loadOrder<>m.loadOrder`)
    }
  }
  return { xml: xml!, xmlRebuilt }
}
