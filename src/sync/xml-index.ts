import type { Database } from 'bun:sqlite'
import { XmlElement } from 'libxml2-wasm'
import type { SyncMod } from '../types'
import {
  insertRawDefs,
  insertFinalDefs,
  type DefInsertRow,
  type FinalDefInsertRow,
} from '../repositories/defs-repo'
import { replacePatchOps } from '../repositories/patches-repo'
import { collectXmlFiles } from '../utils/asset-scan'
import { directChildText, isMayRequireSatisfied, processDefs } from '../utils/def-resolver'
import { packageIdNoSuffix } from '../utils/mod-discovery'
import { PatchEvaluator, type SurvivingDefNode } from '../utils/patch-evaluator'
import type { XmlConditions } from '../utils/xml-conditions'

export async function indexXml(
  db: Database,
  mods: SyncMod[],
  conditions: XmlConditions,
): Promise<void> {
  const files = collectXmlFiles(db, mods)
  const active = new Set(mods.map(mod => packageIdNoSuffix(mod.packageId)))
  const evaluator = new PatchEvaluator({
    activeModNames: new Set(mods.map(mod => mod.name)),
    activePackageIds: active,
    onFindMod: names => conditions.findMod(names),
    onMayRequire: (all, any) => conditions.require(all, any),
  })
  try {
    const raw: DefInsertRow[] = []
    const authored = new Map<string, string>()
    await evaluator.buildTree(files.Defs, ({ modId, loadOrder, filePath }, defs, root) => {
      recordElementRequirement(root, conditions)
      for (const el of defs) {
        collectRequirements(el, conditions)
        const defName = directChildText(el, 'defName')
        const mayRequire = el.attr('MayRequire')?.value
        const mayRequireAnyOf = el.attr('MayRequireAnyOf')?.value
        if (!defName || !isMayRequireSatisfied(mayRequire, mayRequireAnyOf, active)) continue
        const rawXml = el.toString({ format: true })
        const key = JSON.stringify([el.name, defName, modId])
        if (!authored.has(key)) authored.set(key, rawXml)
        raw.push({
          defType: el.name,
          defName,
          modId,
          loadOrder,
          filePath,
          label: directChildText(el, 'label'),
          rawXml,
        })
      }
    })
    db.run('DELETE FROM defs')
    insertRawDefs(db, raw)
    await evaluator.applyPatches(files.Patches)
    replacePatchOps(db, evaluator.opRecords)

    const entries: SurvivingDefNode[] = []
    for (const node of evaluator.survivingNodes()) {
      const { element } = node
      collectRequirements(element, conditions)
      // TryRegister checks MayRequire alone. A named template can still supply children
      // while its own MayRequireAnyOf prevents it from loading as a concrete def.
      const required = element.attr('MayRequire')?.value
      if (required && element.attr('Name') && element.attr('MayRequireAnyOf')) {
        conditions.require(required)
      }
      if (isMayRequireSatisfied(required, undefined, active)) entries.push(node)
    }

    // AddAllInMods visits each mod first, then all patch-created nodes in XML order.
    // A patch's mod remains its source even when it wins over a later-loaded mod.
    entries.sort((a, b) => Number(a.patchAdded) - Number(b.patchAdded))

    const resolution = processDefs(entries)
    try {
      const winners = new Map<string, Omit<FinalDefInsertRow, 'xml'> & { resolvedEl: XmlElement }>()
      entries.forEach((entry, i) => {
        const { element, modId, loadOrder, filePath } = entry
        if (
          element.attr('Abstract')?.value.toLowerCase() === 'true' ||
          !isMayRequireSatisfied(undefined, element.attr('MayRequireAnyOf')?.value, active)
        ) {
          return
        }
        const { element: resolvedEl, changedBy } = resolution.resolved[i]!
        const defName = directChildText(resolvedEl, 'defName')
        if (!defName) return
        const defType = element.name
        const key = defType + '|' + defName
        // The game keeps the first duplicate within a mod. Patch-created defs are each added unconditionally.
        if (!entry.patchAdded && winners.get(key)?.modId === modId) return
        winners.set(key, {
          defType,
          defName,
          modId,
          loadOrder,
          filePath,
          label: directChildText(resolvedEl, 'label'),
          changedBy,
          resolvedEl,
        })
      })
      const finalRows: FinalDefInsertRow[] = []
      for (const { resolvedEl, ...meta } of winners.values()) {
        const xml = resolvedEl.toString({ format: true })
        const key = JSON.stringify([meta.defType, meta.defName, meta.modId])
        finalRows.push({ ...meta, xml: authored.get(key) === xml ? null : xml })
      }
      db.run('DELETE FROM final_defs')
      insertFinalDefs(db, finalRows)
      console.error(
        `Indexed ${files.Defs.length} Def files, ${evaluator.opRecords.length} patch operations and ${winners.size} final defs.`,
      )
    } finally {
      resolution.dispose()
    }
  } finally {
    evaluator.dispose()
  }
}

function recordElementRequirement(el: XmlElement, conditions: XmlConditions): void {
  const all = el.attr('MayRequire')?.value
  const any = el.attr('MayRequireAnyOf')?.value
  if (all !== undefined || any !== undefined) {
    conditions.require(all, any)
  }
}

function collectRequirements(el: XmlElement, conditions: XmlConditions): void {
  recordElementRequirement(el, conditions)
  for (let child = el.firstChild; child; child = child.next) {
    if (child instanceof XmlElement) collectRequirements(child, conditions)
  }
}
