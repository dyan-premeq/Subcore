import type { Database } from 'bun:sqlite'
import type { ModsManifest } from '../types'
import { insertRawDefs, insertFinalDefs, type DefInsertRow, type FinalDefInsertRow } from '../repositories/defs-repo'
import { replacePatchOps } from '../repositories/patches-repo'
import { collectXmlFiles } from '../utils/asset-scan'
import { isMayRequireSatisfied, processDefs, type DefEntry } from '../utils/def-resolver'
import { parseDefNodes } from '../utils/def-xml'
import { packageIdNoSuffix } from '../utils/mod-discovery'
import { PatchEvaluator } from '../utils/patch-evaluator'
import type { XmlConditions } from '../utils/xml-conditions'

interface PatchedNode extends DefEntry {
  defType: string
  filePath: string
}

export async function indexXml(
  db: Database, manifest: ModsManifest, assets: string, conditions: XmlConditions,
): Promise<void> {
  const files = collectXmlFiles(db, manifest, assets)
  const active = new Set(manifest.mods.map(mod => packageIdNoSuffix(mod.packageId)))
  const evaluator = new PatchEvaluator({
    activeModNames: new Set(manifest.mods.map(mod => mod.name)),
    activePackageIds: active,
    onFindMod: names => conditions.findMod(names),
    onMayRequire: (all, any) => conditions.require(all, any),
  })
  const entries: PatchedNode[] = []
  try {
    const raw: DefInsertRow[] = []
    await evaluator.buildTree(files.Defs, ({ modId, loadOrder, filePath }, xml) => {
      for (const { def, defType } of parseDefNodes(xml, conditions)) {
        if (!def.defName || !isMayRequireSatisfied(def['@_MayRequire'], def['@_MayRequireAnyOf'], active)) continue
        raw.push({
          defType, defName: def.defName, modId, loadOrder, filePath,
          label: def.label ?? null, rawPayload: JSON.stringify(def),
        })
      }
    })
    db.run('DELETE FROM defs')
    insertRawDefs(db, raw)
    await evaluator.applyPatches(files.Patches)
    db.run('DELETE FROM patch_ops')
    replacePatchOps(db, evaluator.opRecords)

    for (const { xml, ...source } of evaluator.serialize()) {
      const [node] = parseDefNodes('<Defs>' + xml + '</Defs>', conditions)
      if (!node) continue
      // TryRegister checks MayRequire alone. A named template can still supply children
      // while its own MayRequireAnyOf prevents it from loading as a concrete def.
      const required = node.def['@_MayRequire']
      if (required && node.def['@_Name'] && node.def['@_MayRequireAnyOf']) conditions.require(required)
      if (isMayRequireSatisfied(required, undefined, active)) entries.push({ ...node, ...source })
    }
  } finally {
    evaluator.dispose()
  }

  // AddAllInMods visits each mod first, then all patch-created nodes in XML order.
  // A patch's mod remains its source even when it wins over a later-loaded mod.
  entries.sort((a, b) => Number(a.patchAdded) - Number(b.patchAdded))
  const { resolved, issues } = processDefs(entries)
  for (const issue of issues) console.warn('[def-resolver] ' + issue.detail)
  const winners = new Map<string, FinalDefInsertRow>()
  entries.forEach((entry, i) => {
    const { modId, loadOrder, filePath, defType } = entry
    if (entry.def['@_Abstract']?.toLowerCase() === 'true' ||
        !isMayRequireSatisfied(undefined, entry.def['@_MayRequireAnyOf'], active)) return
    const { def, changedBy } = resolved[i]
    if (!def.defName) return
    const key = defType + '|' + def.defName
    // The game keeps the first duplicate within a mod. Patch-created defs are each added unconditionally.
    if (!entry.patchAdded && winners.get(key)?.modId === modId) return
    winners.set(key, {
      defType, defName: def.defName, modId, loadOrder, filePath,
      label: def.label ?? null, payload: JSON.stringify(def), changedBy,
    })
  })
  db.run('DELETE FROM final_defs')
  insertFinalDefs(db, [...winners.values()])
  console.error(`Indexed ${files.Defs.length} Def files, ${evaluator.opRecords.length} patch operations and ${winners.size} final defs.`)
}
